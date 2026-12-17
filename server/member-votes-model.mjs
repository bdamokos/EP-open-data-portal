import {namedVoters,voteCounts} from './vote-counts.mjs';
import {englishVoteLabel} from './vote-labels.mjs';
import {languagePreference} from './language-order.mjs';
import {personId} from './insights-model.mjs';
import {decodeCharacterReferences} from './character-references.mjs';
import {explicitVoteScope,isWholeProposalVote} from './vote-scope.mjs';

import {list,unique,term as tail,references,eventUri,identifier,labels,preferred,declaringResults,deriveVoteEvidence,holdVoteEvidence} from './vote-evidence.mjs';

const positions={for:'favor',against:'against',abstaining:'abstention'};

// Decision referenceText can contain escaped XML characters even when the
// adjacent activity_label is plain text. Decode one layer without parsing tags
// or treating percentages as URL escapes; source snapshots stay untouched.
function referenceText(value) {
  return decodeCharacterReferences(value,'vote-reference');
}

// A detailed decision read asks for full groups after projecting its row.
// Share only the exact-string resolver, never the positions of another row.
const heldResolvers=new WeakMap();
export function voterGroups(raw,prefix) {
  const resolve=heldResolvers.get(raw);
  return groupVoters(raw,prefix,resolve?value=>resolve(value)?.id:personId);
}
function groupVoters(raw,prefix,normalize) {
  const groups={},supplied={},byPerson=new Map();let malformedReferences=0;
  for(const [position,suffix] of Object.entries(positions)) {
    const field=prefix+suffix,values=prefix==='had_voter_'?namedVoters(raw,position):raw[field];supplied[position]=Array.isArray(values);
    if(values!==undefined&&!Array.isArray(values))malformedReferences++;
    const ids=new Set();
    if(Array.isArray(values))values.forEach(value=>{
      const id=normalize(value);
      if(id)ids.add(id);else malformedReferences++;
    });
    groups[position]=[...ids];
    for(const id of ids){
      const old=byPerson.get(id)||[];old.push(position);byPerson.set(id,old);
    }
  }
  return {groups,supplied,byPerson,malformedReferences};
}
function scope(raw,derived) {
  const explicit=explicitVoteScope(raw);if(explicit)return explicit;
  const referenceLabel=englishVoteLabel(raw.referenceText)?.trim()||'',labelBasis=typeof raw.referenceText?.en==='string'?'english':'french';
  if(isWholeProposalVote(raw,derived))return {kind:'whole-text',basis:labelBasis+'-proposal-label'};
  if(/^(?:Motion for a resolution|Draft legislative resolution|Legislative resolution) \(as a whole\)$/i.test(referenceLabel))return {kind:'whole-text',basis:labelBasis+'-reference-label'};
  if(/\b(?:Am(?:endment)?s?\s*\d|oral amendment|provisional agreement)\b/i.test(referenceLabel))return {kind:'amendment',basis:labelBasis+'-reference-label'};
  if(/^(?:Request|Referral|Motion to refer|Postponement|Closure|Adjournment)\b/i.test(referenceLabel))return {kind:'procedural',basis:labelBasis+'-reference-label'};
  return {kind:'unclassified',basis:'unclassified'};
}

// Result and agenda lookups shared by every decision projected from one evidence
// graph. Keyed weakly by that graph, so they live exactly as long as it does, and
// reused only for the same source arrays. Like the graph itself, they describe the
// sitting as first read: derive evidence again after changing a snapshot.
const sittingLinks=new WeakMap();
function linksFor(derived,snapshot) {
  const held=sittingLinks.get(derived);
  if(held&&held.results===snapshot.results&&held.agenda===snapshot.agenda)return held;
  const byUri=nodes=>new Map(list(nodes).map(node=>[eventUri(node),node]).filter(([uri])=>uri));
  const resultMap=byUri(snapshot.results);
  const links={results:snapshot.results,agenda:snapshot.agenda,resultMap,agendaMap:byUri(snapshot.agenda),
    declaredBy:declaringResults([...resultMap].map(([uri,node])=>[uri,[node]]))};
  sittingLinks.set(derived,links);
  return links;
}

// A retained day can recur across period refreshes. Standalone callers may
// edit their input, so only explicitly held days keep a graph and projections.
const heldSittings=new WeakMap();
export function holdMemberSitting(snapshot) {
  if(!heldSittings.has(snapshot)){
    holdVoteEvidence(snapshot);
    heldSittings.set(snapshot,{key:Symbol(),directory:voterDirectory()});
  }
}

function evidenceFor(snapshot) {
  const held=heldSittings.get(snapshot);
  if(!held)return deriveVoteEvidence(snapshot);
  return held.derived??=deriveVoteEvidence(snapshot);
}

// A roll call usually repeats the same few hundred references across hundreds
// of decisions. Intern exact source strings (including invalid references) and
// give equivalent person URIs the same slot. Unusual rosters spill into a Map.
const slotLimit=1024,positionNames=[undefined,'for','against','abstaining',null];
function voterDirectory(){
  const references=new Map(),slots=new Map();
  function resolve(value){
    const ref=typeof value==='string'?value:value?.id;
    if(typeof ref!=='string')return null;
    const known=references.get(ref);
    if(known!==undefined)return known;
    const id=personId(ref);
    if(id&&!slots.has(id)&&slots.size<slotLimit)slots.set(id,slots.size);
    const voter=id?{id,slot:slots.get(id)}:null;
    if(references.size<4096&&ref.length<=256)references.set(ref,voter);
    return voter;
  }
  return {resolve,slots};
}

// Weak decision keys release expired period data. Charge for the fixed-width
// vector as well as both variable-size maps, even on a very sparse ballot.
const voterIndexes=new Map(),maxSittings=8,maxEntries=300_000,ballotCost=64;
let indexedEntries=0;
function ballotFor(raw,held,directory) {
  if(!held)return ballotSummary(raw,directory??voterDirectory());
  if(held.oversized)return ballotSummary(raw,held.directory);
  const index=voterIndexes.get(held.key)||{rows:new WeakMap(),entries:0};
  const cached=index.rows.get(raw);
  voterIndexes.delete(held.key);
  voterIndexes.set(held.key,index);
  if(cached)return cached;
  const ballot=ballotSummary(raw,held.directory);
  heldResolvers.set(raw,held.directory.resolve);
  const cost=ballotCost+ballot.overflow.size+ballot.intended.size;
  if(index.entries+cost>maxEntries){
    held.oversized=true;
    voterIndexes.delete(held.key);
    indexedEntries-=index.entries;
    return ballot;
  }
  index.rows.set(raw,ballot);
  index.entries+=cost;
  indexedEntries+=cost;
  while(voterIndexes.size>maxSittings||indexedEntries>maxEntries){
    const oldest=voterIndexes.keys().next().value;
    indexedEntries-=voterIndexes.get(oldest).entries;
    voterIndexes.delete(oldest);
  }
  return ballot;
}

function ballotSummary(raw,{resolve,slots}) {
  const method=tail(raw.decision_method),outcome=tail(raw.decision_outcome);
  const actual=new Uint8Array(slotLimit),overflow=new Map(),conflictingPersonIds=[];
  const counts={for:0,against:0,abstaining:0};
  let malformedReferences=0,arraysAvailable=true;
  for(let code=1;code<=3;code++){
    const position=positionNames[code],values=namedVoters(raw,position);
    if(!Array.isArray(values)){
      arraysAvailable=false;
      if(values!==undefined)malformedReferences++;
      continue;
    }
    values.forEach(value=>{
      const voter=resolve(value);
      if(!voter){malformedReferences++;return;}
      const {id,slot}=voter,previous=slot===undefined?overflow.get(id):actual[slot];
      if(previous===code||previous===4)return;
      if(previous){
        counts[positionNames[previous]]--;
        conflictingPersonIds.push(id);
      }else counts[position]++;
      const next=previous?4:code;
      if(slot===undefined)overflow.set(id,next);else actual[slot]=next;
    });
  }
  const intended=groupVoters(raw,'had_voter_intended_',value=>resolve(value)?.id);
  const notConducted=['LAPSED','WITHDRAWN','CANCELLED','CANCELED','NOT_HELD'].includes(outcome);
  const type=tail(typeof raw.type==='string'?raw.type:raw['@type']);
  const nonNamedMethod=['VOTE_HAND','VOTE_ELECTRONIC','VOTE_ELECTRONIC_SECRET','VOTE_SECRET','VOTE_SECRET_BALLOT'].includes(method);
  const ballotStatus=notConducted?'not-conducted':type==='Vote'&&(arraysAvailable||nonNamedMethod)?'conducted':'unknown';
  const available=ballotStatus==='conducted'&&method==='VOTE_ELECTRONIC_ROLLCALL'&&arraysAvailable;
  conflictingPersonIds.sort((a,b)=>Number(a)-Number(b));
  const totals=voteCounts(raw);
  const totalsMatch=!available||Object.values(totals).some(value=>value===null)?null:malformedReferences>0||conflictingPersonIds.length>0?false:Object.keys(positions).every(position=>counts[position]===totals[position]);
  return {method,outcome,ballotStatus,available,nonNamedMethod,notConducted,counts:available?counts:null,totals,totalsMatch,conflictingPersonIds,
    slots,actual,overflow,intended:intended.byPerson,malformedReferences,malformedIntentions:intended.malformedReferences};
}

export function projectMemberDecision(raw,snapshot,memberId,language='en',derived=evidenceFor(snapshot),directory) {
  const held=heldSittings.get(snapshot),ballot=ballotFor(raw,held,directory);
  // Decision reads can supply a richer graph with binding conflicts. Never
  // substitute the member graph or retain that extra evidence on member rows.
  const base=held?.derived===derived
    ?ballot.base??=decisionBase(raw,snapshot,derived,ballot)
    :decisionBase(raw,snapshot,derived,ballot);
  const {ballotStatus,available,nonNamedMethod,notConducted,totalsMatch,malformedReferences}=ballot;
  const id=String(memberId),slot=ballot.slots.get(id);
  const position=positionNames[slot===undefined?ballot.overflow.get(id):ballot.actual[slot]];
  let actualPosition={status:'unavailable',position:null};
  if(base.sourceConflicts)actualPosition={status:'conflicting',position:null};
  else if(notConducted)actualPosition={status:'not-conducted',position:null};
  else if(position===null)actualPosition={status:'conflicting',position:null};
  else if(available&&position)actualPosition={status:'recorded',position};
  else if(available&&malformedReferences===0&&totalsMatch!==false)actualPosition={status:'no-record',position:null};
  else if(ballotStatus==='conducted'&&nonNamedMethod&&!Object.values(positions).some(suffix=>Object.hasOwn(raw,'had_voter_'+suffix))&&malformedReferences===0)actualPosition={status:'not-individually-recorded',position:null};
  const intendedPositions=ballot.intended.get(id)||[];
  const intention=base.sourceConflicts?{status:'unavailable',positions:[]}:{status:ballot.malformedIntentions>0?'unavailable':intendedPositions.length?'reported':'not-reported',positions:[...intendedPositions]};
  return {...base,...preferred(Object.keys(base.titles).length?base.titles:base.referenceTexts,language),actualPosition,intention};
}

function decisionBase(raw,snapshot,derived,ballot){
  const uri=eventUri(raw),id=raw.activity_id||identifier(uri||'');
  const {method,outcome,ballotStatus,available,counts,totals,totalsMatch,conflictingPersonIds,malformedReferences}=ballot;
  const evidence=derived.decisions.get(uri)||{subjectId:null,resultRelationship:{inverseResultIds:[],forwardResultIds:[],binding:'unlinked'},parts:[],rollCallRequesters:[],evidenceGaps:[{code:'invalid-decision-identity'}],evidencePaths:[]};
  const conflicting=!!raw._conflictingSourceObservations;
  const relationships=[],relationKeys=new Set(),documentIds=[],procedureIds=[];
  function relation(from,field,to) {
    if(!from||!to)return;
    const key=[from,field,to].join('\n');if(relationKeys.has(key))return;
    relationKeys.add(key);relationships.push({from,field,to});
  }
  function contextReferences(node) {
    const from=eventUri(node);
    for(const field of ['based_on_a_realization_of','decided_on_a_realization_of','decided_on_a_part_of_a_realization_of','created_a_realization_of','documented_by_a_realization_of','recorded_in_a_realization_of'])
      for(const to of references(node[field],'doc')){documentIds.push(identifier(to));relation(from,field,to);}
    for(const field of ['inverse_consists_of','inverse_was_scheduled_in','was_scheduled_in'])
      for(const to of references(node[field],'proc')){procedureIds.push(identifier(to));relation(from,field,to);}
  }
  const inverseResultUris=references(raw.inverse_consists_of,'event');
  const {resultMap,agendaMap,declaredBy}=linksFor(derived,snapshot);
  const forwardResultUris=declaredBy.get(uri)||[];
  const resultUris=unique([...inverseResultUris,...forwardResultUris]);
  const agendaUris=[],missingResultIds=[],missingAgendaItemIds=[];
  if(!raw._conflictingSourceObservations)contextReferences(raw);
  for(const resultUri of resultUris) {
    if(!conflicting&&inverseResultUris.includes(resultUri))relation(uri,'inverse_consists_of',resultUri);
    const result=resultMap.get(resultUri);
    if(!result){missingResultIds.push(identifier(resultUri));continue;}
    if(evidence.subjectId!==identifier(resultUri))continue;
    if(forwardResultUris.includes(resultUri))relation(resultUri,'consists_of',uri);
    contextReferences(result);
    for(const agendaUri of references(result.executed,'event')) {
      agendaUris.push(agendaUri);relation(resultUri,'executed',agendaUri);
      const agenda=agendaMap.get(agendaUri);
      if(agenda)contextReferences(agenda);else missingAgendaItemIds.push(identifier(agendaUri));
    }
  }
  const decidedIds=conflicting?[]:references(raw.decided_on_a_realization_of,'doc').map(identifier);
  const titles=conflicting?{}:labels(raw.activity_label||raw.headingLabel),referenceTexts=conflicting?{}:Object.fromEntries(Object.entries(labels(raw.referenceText)).map(([language,text])=>[language,referenceText(text)]));
  return {
    id,uri,sittingId:snapshot.sittingId,date:raw.activity_date||snapshot.date,
    titles,referenceTexts,title:null,titleLanguage:null,
    scope:conflicting?{kind:'unclassified',basis:'unclassified'}:scope(raw,derived),method:conflicting?null:method,outcome:conflicting?null:outcome,ballotStatus:conflicting?'unknown':ballotStatus,actualPosition:null,intention:null,sourceConflicts:raw._conflictingSourceObservations||null,
    ...evidence,
    namedVoters:{available:conflicting?false:available,counts:conflicting||!counts?null:{...counts},totalsMatch:conflicting?null:totalsMatch,conflictingPersonIds:[...conflictingPersonIds],malformedReferences},totals:conflicting?{for:null,against:null,abstaining:null}:{...totals},
    context:{resultIds:conflicting?[]:resultUris.map(identifier),agendaItemIds:unique(agendaUris.map(identifier)),documentIds:unique(documentIds),procedureIds:unique(procedureIds),amendmentIds:decidedIds.filter(id=>/-AM-\d+(?:-\d+)?$/.test(id)),componentIds:decidedIds.filter(id=>/-SPLIT-\d+-\d+$/.test(id)),partialReferenceIds:conflicting?[]:references(raw.decided_on_a_part_of_a_realization_of,'doc').map(identifier),missingResultIds:conflicting?[]:missingResultIds,missingAgendaItemIds:conflicting?[]:unique(missingAgendaItemIds),relationships},
    historicalGroup:null,sources:{decisions:snapshot.sources?.decisions||[],results:snapshot.sources?.results||[],agenda:snapshot.sources?.agenda||[]}
  };
}


export function projectMemberSitting(snapshot,memberId,language='en',derived=evidenceFor(snapshot)) {
  const directory=heldSittings.get(snapshot)?.directory??voterDirectory();
  const omittedWhileChairing=[],resultById=new Map();
  // The first published copy of a result names its minutes.
  if(snapshot.chairing?.status==='observed')for(const raw of list(snapshot.results)) {
    const id=identifier(eventUri(raw)||'');
    if(id&&!resultById.has(id))resultById.set(id,raw);
  }
  const items=list(snapshot.decisions).map(raw=>projectMemberDecision(raw,snapshot,memberId,language,derived,directory)).filter(item=>{
    if(snapshot.chairing?.status!=='observed'||!['no-record','not-individually-recorded'].includes(item.actualPosition.status)||item.ballotStatus!=='conducted'||!item.subjectId||!['consistent','single-direction'].includes(item.resultRelationship.binding)||item.evidenceGaps.some(gap=>['conflicting-result-source','missing-result','invalid-reference'].includes(gap.code)))return true;
    const result=resultById.get(item.subjectId);
    const docs=references(result?.recorded_in_a_realization_of,'doc').map(identifier);
    if(docs.length!==1||snapshot.chairing.byResultDocument[docs[0]]!==String(memberId))return true;
    omittedWhileChairing.push(item.id);return false;
  }).map(item=>({...item,alignment:memberVoteAlignment(item)}));
  const wholeBySubject=new Map();
  for(const item of items)if(item.scope.kind==='whole-text'){
    if(!wholeBySubject.has(item.subjectId))wholeBySubject.set(item.subjectId,[]);
    wholeBySubject.get(item.subjectId).push(Object.fromEntries(['id','uri','date','scope','method','outcome','ballotStatus','actualPosition','intention','totals','evidencePaths','evidenceGaps'].map(key=>[key,item[key]])));
  }
  const subjects=derived.subjects.map(subject=>{
    const wholeTextDecisions=wholeBySubject.get(subject.id)||[];
    return {...subject,...preferred(subject.titles,language),wholeTextDecisions,gaps:wholeTextDecisions.length?subject.gaps:[...subject.gaps,{code:'whole-text-outcome-not-established'}],sources:{results:snapshot.sources?.results||[],decisions:snapshot.sources?.decisions||[]}};
  });
  return {items,subjects,omittedWhileChairing};
}

export function memberVoteAlignment(vote,line) {
  if(vote.ballotStatus!=='conducted'||vote.actualPosition?.status!=='recorded')return 'unclassified';
  const chosen=line===undefined?(vote.outcome==='ADOPTED'?'for':vote.outcome==='REJECTED'?'against':null):line;
  if(!['for','against','abstaining'].includes(chosen))return 'unclassified';
  const position=vote.actualPosition.position;
  if(position==='abstaining')return chosen==='abstaining'?'with':'abstained';
  if(!['for','against'].includes(position))return 'unclassified';
  return position===chosen?'with':'against';
}

// Transport projections only: never apply these to the held snapshot or its hash.
function rowLanguages(values,language) {
  const selected=Object.fromEntries(Object.entries(values).filter(([key])=>key===language||key==='en'));
  // Preserve the existing source-language fallback when neither preferred text exists.
  if(!Object.values(selected).some(value=>value?.trim())){
    const fallback=Object.entries(values).find(([,value])=>value?.trim());
    if(fallback)selected[fallback[0]]=fallback[1];
  }
  return selected;
}
// Titles also support the held multilingual agenda format and protocol fallback.
export function rowTitles(values,language) {
  const selected=rowLanguages(values,language);
  const fallback=languagePreference(Object.keys(values).filter(key=>key!=='mul'&&values[key]?.trim()),language)[0];
  for(const key of [fallback,...(Object.hasOwn(values,'mul')?['mul','fr']:[])])
    if(key&&Object.hasOwn(values,key))selected[key]=values[key];
  return selected;
}
export function memberVotePeriodRow(vote,language='en') {
  const {id,sittingId,date,scope,method,outcome,ballotStatus,actualPosition,intention,subjectId,alignment,totals,title,titleLanguage}=vote;
  return {id,sittingId,date,scope,method,outcome,ballotStatus,actualPosition,intention,subjectId,alignment,totals,title,titleLanguage,
    titles:rowTitles(vote.titles,language),referenceTexts:rowLanguages(vote.referenceTexts,language),
    namedVoters:{available:vote.namedVoters.available},resultRelationship:{binding:vote.resultRelationship.binding},
    context:{amendmentIds:vote.context.amendmentIds},parts:vote.parts.map(({number,requestScopeByLanguage})=>({number,requestScopeByLanguage:rowLanguages(requestScopeByLanguage,language)}))};
}
// A page row keeps its full evidence but only the requested language and English; the
// sitting-level source lists travel once in the response, not on every row.
export function memberVotePageRow(vote,language='en') {
  const {sources,...rest}=vote;
  const component=part=>({...part,contentByLanguage:inLanguage(part.contentByLanguage,language)});
  return {...rest,titles:rowTitles(vote.titles,language),referenceTexts:rowLanguages(vote.referenceTexts,language),
    parts:vote.parts.map(part=>({...component(part),requestScopeByLanguage:inLanguage(part.requestScopeByLanguage,language),contextComponents:part.contextComponents.map(component)})),
    rollCallRequesters:vote.rollCallRequesters.map(requester=>({...requester,scopeByLanguage:inLanguage(requester.scopeByLanguage,language),organizationLabels:inLanguage(requester.organizationLabels,language)}))};
}
export function memberVotePageSubject(subject,language='en') {
  const {sources,...rest}=subject;
  return {...rest,titles:rowTitles(subject.titles,language)};
}
export function memberVotePeriodSubject(subject,language='en') {
  const {id,uri,title,titleLanguage,documentIds,agendaItemIds,counts,wholeTextDecisions}=subject;
  return {id,uri,title,titleLanguage,documentIds,agendaItemIds,counts,titles:rowTitles(subject.titles,language),wholeTextDecisions:wholeTextDecisions.map(({id,date,scope,method,outcome,ballotStatus,actualPosition,intention,totals})=>({id,date,scope,method,outcome,ballotStatus,actualPosition,intention,totals}))};
}
// The requested language plus English, or everything held when neither exists.
export function inLanguage(values,language) {
  const kept=Object.fromEntries(Object.entries(values||{}).filter(([code])=>code===language||code==='en'));
  return Object.keys(kept).length?kept:values||{};
}
// One row of an item's votes. A row needs only its label: part wording stays with the requested vote.
export function voteRowFields(vote,language) {
  return {id:vote.id,scope:vote.scope,outcome:vote.outcome,method:vote.method,ballotStatus:vote.ballotStatus,totals:vote.totals,namedVotersAvailable:vote.namedVoters.available,referenceTexts:inLanguage(vote.referenceTexts,language),context:{amendmentIds:vote.context.amendmentIds},parts:vote.parts.map(({number,requestUri,requestId,requestScopeByLanguage})=>({number,requestUri,requestId,requestScopeByLanguage:inLanguage(requestScopeByLanguage,language)}))};
}
