import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {mergeSourceNodes,deriveVoteEvidence,eventUri,exactReference,preferred,references} from './vote-evidence.mjs';
import {holdMemberSitting,projectMemberDecision,projectMemberSitting} from './member-votes-model.mjs';
const fixture=JSON.parse(readFileSync(new URL('./fixtures/member-votes-evidence.json',import.meta.url),'utf8'));
const clone=structuredClone;
const event=id=>'eli/dl/event/'+id;
const snapshot=()=>clone({sittingId:'MTG-PL-2026-10-07',date:'2026-10-07',results:fixture.resultSources.flatMap(source=>source.payload.data).filter(node=>node.had_activity_type.endsWith('PLENARY_VOTE_RESULTS')),requests:fixture.resultSources.flatMap(source=>source.payload.data).filter(node=>!node.had_activity_type.endsWith('PLENARY_VOTE_RESULTS')),decisions:fixture.decisionSources.flatMap(source=>source.payload.data),agenda:[],sources:{results:fixture.resultSources.map(({source})=>({url:source.url,fetchedAt:source.retrievedAt,contentHash:source.rawSha256,stale:false,refreshInProgress:false,refreshError:null})),decisions:fixture.decisionSources.map(({source})=>({url:source.url,fetchedAt:source.retrievedAt,contentHash:source.rawSha256,stale:false,refreshInProgress:false,refreshError:null}))}});
const byEnd=(nodes,suffix)=>nodes.find(node=>(node.activity_id||node.id).endsWith(suffix));
const project=state=>projectMemberSitting(state,'197591');
const vote=(state,suffix)=>byEnd(project(state).items.map(item=>({...item,activity_id:item.id})),suffix);

test('saved public split literals and exact requester edge reproduce the source without narrative scope joins',()=>{
  const state=snapshot(),first=vote(state,'197847'),am40=vote(state,'197866'),bound=vote(state,'197814');
  assert.equal(first.parts.length,1);
  assert.equal(first.parts[0].contentByLanguage.en.text,'‘and completing the European defence union’');
  assert(first.parts[0].contentByLanguage.en.sourceLiteral.includes('<partValue>'));
  assert.equal(first.parts[0].contextComponents.length,3);
  assert.equal(am40.parts.length,1);
  assert.match(am40.parts[0].contentByLanguage.en.text,/comprehensive strategic partnership/);
  assert.match(am40.parts[0].contentByLanguage.en.text,/policy/);
  assert.deepEqual(first.rollCallRequesters,[]);
  assert.deepEqual(am40.rollCallRequesters,[]);
  assert(first.evidenceGaps.some(gap=>gap.code==='roll-call-requester-not-established'));
  assert.equal(bound.rollCallRequesters.length,1);
  assert.equal(bound.rollCallRequesters[0].id,'MTG-PL-2026-10-07-VOT-ITM-993167-RCV-2');
  assert.equal(bound.rollCallRequesters[0].organizationLabels.en,'S&D');
  assert.equal(bound.rollCallRequesters[0].binding,'exact-decision-was_motivated_by');
  assert(bound.rollCallRequesters[0].evidencePaths.every(path=>path.sourceUrl.startsWith('https://data.europarl.europa.eu/')));
  assert.equal(JSON.stringify(snapshot()),JSON.stringify(state),'projection cannot mutate source nodes');
});

test('exact subject identity retains source titles/documents and independent whole-text decisions',()=>{
  const state=snapshot(),{subjects,items}=project(state),split=byEnd(items.map(item=>({...item,activity_id:item.id})),'197847');
  const subject=subjects.find(subject=>subject.id===split.subjectId);
  assert.equal(subject.id,'MTG-PL-2026-10-07-VOT-ITM-993151');
  assert(subject.documentIds.includes('A-10-2026-0237'));
  assert.deepEqual(subject.titles,byEnd(state.results,'993151').activity_label);
  assert.equal(subject.wholeTextDecisions.length,1);
  assert.equal(subject.wholeTextDecisions[0].id,'MTG-PL-2026-10-07-DEC-197457');
  assert.equal(subject.wholeTextDecisions[0].outcome,'ADOPTED');
  assert.equal(split.outcome,byEnd(state.decisions,'197847').decision_outcome.split('/').at(-1));
  byEnd(state.decisions,'197847').decision_outcome='def/ep-statuses/REJECTED';
  assert.equal(vote(state,'197847').outcome,'REJECTED');
  assert.equal(project(state).subjects.find(group=>group.id===subject.id).wholeTextDecisions[0].outcome,'ADOPTED');
  assert(subject.gaps.some(gap=>gap.code==='missing-declared-decision'));
  const procedural=vote(state,'197673');
  assert.equal(procedural.subjectId,'MTG-PL-2026-10-05-VOT-ITM-000001');
  assert.deepEqual(procedural.context.agendaItemIds,[]);
  assert.deepEqual(procedural.context.procedureIds,[]);
  state.results=state.results.filter(node=>!node.activity_id.endsWith('000001'));
  delete byEnd(state.decisions,'197673').inverse_consists_of;
  const unlinked=vote(state,'197673');
  assert.equal(unlinked.subjectId,null);assert.equal(unlinked.resultRelationship.binding,'unlinked');
  assert(unlinked.evidenceGaps.some(gap=>gap.code==='unlinked-result'));
});

test('ambiguous forward/inverse result parents withhold all subject, wording, requester and parent context enrichment',()=>{
  for(const suffix of ['197847','197814']) {
    const state=snapshot(),raw=byEnd(state.decisions,suffix);
    state.results.push({id:event('MTG-PL-2026-10-07-VOT-ITM-999999'),activity_id:'MTG-PL-2026-10-07-VOT-ITM-999999',had_activity_type:'def/ep-activities/PLENARY_VOTE_RESULTS',consists_of:[raw.id],activity_label:{en:'Similar title'},based_on_a_realization_of:['eli/dl/doc/WRONG']});
    const item=vote(state,suffix);
    assert.equal(item.subjectId,null);assert.equal(item.resultRelationship.binding,'ambiguous');
    assert.deepEqual(item.parts,[]);assert.deepEqual(item.rollCallRequesters,[]);
    assert(!item.context.documentIds.includes('WRONG'));
    assert.deepEqual(item.context.agendaItemIds,[]);
  }
});

test('malformed and missing component/request identities remain explicit gaps',()=>{
  const state=snapshot(),raw=byEnd(state.decisions,'197847');
  raw.decided_on_a_realization_of=[{id:raw.decided_on_a_realization_of[0],identifier:'contradictory'}];
  raw.was_motivated_by=['https://example.org/eli/dl/event/fake'];
  let item=vote(state,'197847');
  assert.deepEqual(item.parts,[]);assert.equal(item.scope.basis,'invalid-component-reference');
  assert.deepEqual(item.rollCallRequesters,[]);assert.equal(item.evidenceGaps.filter(gap=>gap.code==='invalid-reference').length,2);
  const missing=snapshot();
  missing.requests=missing.requests.filter(node=>!node.activity_id.endsWith('SPLIT-1'));
  byEnd(missing.results,'993151').was_motivated_by=[];
  item=vote(missing,'197847');
  assert.deepEqual(item.parts,[]);assert(item.evidenceGaps.some(gap=>gap.code==='missing-component'));
});

test('partial source copies can add fields but conflicting request and component copies never choose wording',()=>{
  const state=snapshot(),request=byEnd(state.requests,'993151-SPLIT-1');
  const partial={id:request.id,activity_id:request.activity_id};
  state.requests.push(partial);
  assert.equal(vote(state,'197847').parts.length,1);
  const conflicting=clone(request);
  conflicting.created_a_realization_of[1].expressionContent.en='<partValue>different</partValue>';
  state.requests.push(conflicting);
  const item=vote(state,'197847');
  assert.deepEqual(item.parts,[]);
  assert(item.evidenceGaps.some(gap=>gap.code==='ambiguous-component'));
});

test('conflicting result snapshots cannot supply a subject or whole-text outcome',()=>{
  const state=snapshot(),result=byEnd(state.results,'993151');
  state.conflictingResults=[{...clone(result),activity_label:{en:'Different subject'}}];
  const projected=project(state),item=vote(state,'197847'),subject=projected.subjects.find(subject=>subject.id===result.activity_id);
  assert.equal(item.subjectId,null);assert.deepEqual(item.parts,[]);
  assert.deepEqual(subject.titles,{});assert.deepEqual(subject.documentIds,[]);assert.deepEqual(subject.wholeTextDecisions,[]);
  assert(subject.gaps.some(gap=>gap.code==='conflicting-result-source'));
});

test('a method-tagged lapsed whole-text decision remains not-conducted and nullable',()=>{
  const state=snapshot(),raw=byEnd(state.decisions,'197457');
  raw.decision_outcome='def/ep-statuses/LAPSED';raw.had_voter_favor=[];raw.had_voter_against=[];raw.had_voter_abstention=[];
  delete raw.number_of_votes_favor;delete raw.number_of_votes_against;delete raw.number_of_votes_abstention;
  const item=vote(state,'197457'),subject=project(state).subjects.find(subject=>subject.id===item.subjectId);
  assert.equal(item.ballotStatus,'not-conducted');assert.equal(item.actualPosition.status,'not-conducted');
  assert.deepEqual(subject.wholeTextDecisions[0].totals,{for:null,against:null,abstaining:null});
  assert.equal(subject.wholeTextDecisions[0].ballotStatus,'not-conducted');
});

test('official identity validation rejects malformed authorities and conflicting redundant IDs',()=>{
  for(const id of ['https://data.europarl.europa.eu:443/eli/dl/event/abc','https://example.com/eli/dl/event/abc','eli/dl/event/abc?x=1','https://data.europarl.europa.eu/eli/dl/event/abc#x'])assert.equal(exactReference(id),null);
  assert.equal(exactReference({id:event('abc'),activity_id:'def'}),null);
  assert.equal(exactReference(event('abc')),'https://data.europarl.europa.eu/'+event('abc'));
  assert.deepEqual(deriveVoteEvidence({results:[],decisions:[]}).subjects,[]);
});

test('malformed XML and missing split wording remain gaps rather than invented readable text',()=>{
  for(const literal of ['<partValue>broken','<partValue>&unknown;</partValue>','<!DOCTYPE x><partValue>text</partValue>']) {
    const state=snapshot();
    for(const node of [...state.requests,...state.results.flatMap(node=>node.was_motivated_by||[])])if(node.activity_id?.endsWith('993151-SPLIT-1'))node.created_a_realization_of.find(component=>component.identifier.endsWith('-1-2')).expressionContent={en:literal};
    const item=vote(state,'197847');
    assert.deepEqual(item.parts,[]);
    assert(item.evidenceGaps.some(gap=>gap.code==='ambiguous-component'&&gap.details.some(detail=>detail.code==='unsupported-expression-content')));
  }
  const out=deriveVoteEvidence({results:[null,{},'invalid'],decisions:[null,{}]});
  assert(out.gaps.some(gap=>gap.code==='invalid-source-node'));
  assert(out.gaps.some(gap=>gap.code==='invalid-decision-identity'));
});

// Read literals through the public transform: a readable sibling exposes every
// component of its request, including wording that could not be read.
function readLiterals(literals) {
  const request=event('REQ-1'),component=(number,expressionContent)=>({id:'eli/dl/doc/PART-'+number,number:String(number),expressionContent});
  const out=deriveVoteEvidence({
    results:[{id:event('VOT-1'),had_activity_type:'x/PLENARY_VOTE_RESULTS',was_motivated_by:[{id:request,had_activity_type:'x/REQUEST_VOTE_SPLIT',created_a_realization_of:[component(1,{en:'<partValue>readable</partValue>'}),component(2,{...literals})]}]}],
    decisions:[{id:event('DEC-1'),inverse_consists_of:[event('VOT-1')],decided_on_a_realization_of:['eli/dl/doc/PART-1']}]
  });
  const [,content]=[...out.decisions.values()][0].parts[0].contextComponents;
  return literals.map((_,index)=>content.contentByLanguage[index].text);
}
const wrap=text=>'<partValue>'+text+'</partValue>';

test('split wording reads as the XML parser reads it for any single character',()=>{
  const codes=[...Array(0x300).keys(),...Array.from({length:0x70},(_,index)=>0x2000+index),0xd7ff,0xd800,0xdbff,0xdc00,0xdfff,0xe000,0xfeff,0xfffd,0xfffe,0xffff,0x1f600,0x10ffff];
  const literals=codes.flatMap(code=>{const character=String.fromCodePoint(code);return [wrap(character),wrap(' a'+character+'b ')];});
  const parser=new XMLParser({trimValues:false,parseTagValue:false});
  const expected=literals.map(literal=>XMLValidator.validate(literal)===true?parser.parse(literal).partValue:null);
  assert(expected.includes(null)&&expected.includes(' a\u00a0b '));
  assert.deepEqual(readLiterals(literals),expected);
});

test('split wording keeps XML newlines, entities, nesting and boundaries',()=>{
  const cases=[
    [wrap(''),''],[wrap('  '),'  '],[wrap('a\r\nb\rc\td'),'a\nb\nc\td'],
    [wrap('a &amp; &lt;b&gt;'),'a & <b>'],[wrap('a & b'),null],[wrap('&nbsp;'),null],
    [wrap('a<b>c</b>'),'ac'],[wrap('a<!--c-->'),'a'],[wrap('a<b>'),null],
    [wrap('a')+'\n','a\n'],[wrap('a')+' tail','a tail'],[wrap('a')+wrap('b'),'ab'],
    ['<partValue x="1">a</partValue>','a'],['<other>a</other>','a'],['<partValue>a</other>',null],['a','a']
  ];
  assert.deepEqual(readLiterals(cases.map(([literal])=>literal)),cases.map(([,text])=>text));
});

test('each reference kind matches only its own identifiers on every call',()=>{
  const ids={event:'eli/dl/event/A-1',doc:'eli/dl/doc/A-1',proc:'eli/dl/proc/A-1',org:'org/A-1'};
  for(let pass=0;pass<2;pass++)for(const kind of Object.keys(ids))
    assert.deepEqual(references(Object.values(ids),kind),['https://data.europarl.europa.eu/'+ids[kind]]);
});

test('source comparisons preserve the order of locale ties inside reordered arrays',()=>{
  const text='é',decomposed='e\u0301';
  const original={labels:[{fr:[text,decomposed],en:['B','A']},{hu:'Á'}]};
  const reordered={labels:[{hu:'Á'},{en:['A','B'],fr:[text,decomposed]}]};
  assert.deepEqual(mergeSourceNodes(original,reordered).fields,[]);
  reordered.labels[1].fr.reverse();
  assert.deepEqual(mergeSourceNodes(original,reordered).fields,['labels']);
});

test('display titles prefer French to Bulgarian and preserve unknown-language text',()=>{
  const titles={bg:'Bulgarian title',fr:'French title'};
  assert.deepEqual(preferred(titles,'ga'),{title:'French title',titleLanguage:'fr'});
  assert.deepEqual(preferred(titles,'bg'),{title:'Bulgarian title',titleLanguage:'bg'});
  assert.deepEqual(preferred({'':'Unknown-language title'},'ga'),{title:'Unknown-language title',titleLanguage:null});
});

// A sitting whose results overlap, repeat and contradict each other. Expected links
// come from a plain scan of every result for every decision.
const result=(number,fields={})=>({id:event('VOT-'+number),activity_id:'VOT-'+number,had_activity_type:'def/ep-activities/PLENARY_VOTE_RESULTS',activity_label:{en:'Result '+number,hu:'Eredmény '+number},consists_of:[],...fields});
const ballot=(number,fields={})=>({id:event('DEC-'+number),activity_id:'DEC-'+number,type:'Vote',decision_method:'def/ep-decision-methods/VOTE_HAND',decision_outcome:'def/ep-statuses/ADOPTED',activity_label:{en:'Decision '+number,hu:'Döntés '+number},...fields});
const tangled=()=>{
  const component=(request,number)=>({id:`eli/dl/doc/${request}-${number}`,number:String(number),expressionContent:{en:'<partValue>part '+number+'</partValue>'}});
  const split={id:event('VOT-1-SPLIT-1'),activity_id:'VOT-1-SPLIT-1',had_activity_type:'def/ep-activities/REQUEST_VOTE_SPLIT',activity_label:{en:'Split',hu:'Részenkénti'},created_a_realization_of:[10,2,1].map(number=>component('VOT-1-SPLIT-1',number))};
  return {sittingId:'MTG-PL-2026-10-07',date:'2026-10-07',requests:[],
    results:[
      result(3,{consists_of:[event('DEC-4'),event('DEC-3')]}),
      result(1,{consists_of:[event('DEC-1'),'https://data.europarl.europa.eu/'+event('DEC-1'),event('DEC-2'),event('DEC-3'),event('DEC-1'),'invalid'],was_motivated_by:[split],executed:[event('AGENDA-1')],recorded_in_a_realization_of:['eli/dl/doc/PV-1']}),
      result(2,{consists_of:[event('DEC-5'),event('DEC-404')]}),
      result(2,{consists_of:[event('DEC-6')]}),
    ],
    decisions:[
      ballot(1,{inverse_consists_of:[event('VOT-1')],decided_on_a_realization_of:['eli/dl/doc/VOT-1-SPLIT-1-2']}),
      ballot(2,{decided_on_a_realization_of:['eli/dl/doc/VOT-1-SPLIT-1-10']}),
      ballot(3),ballot(4,{inverse_consists_of:[event('VOT-404')]}),ballot(5),ballot(6),
      ballot(7,{inverse_consists_of:[event('VOT-1')]}),ballot(8),
    ],
    agenda:[{id:event('AGENDA-1'),based_on_a_realization_of:['eli/dl/doc/EARLIER']},{id:event('AGENDA-1'),based_on_a_realization_of:['eli/dl/doc/LATER']}],
    sources:{results:[],decisions:[]}};
};
const scan=(nodes,uri)=>[...new Set(nodes.filter(node=>references(node.consists_of).includes(uri)).map(node=>node.activity_id))];

test('indexed result links equal a full scan for repeated, shared, missing and contradictory edges',()=>{
  const state=tangled(),derived=deriveVoteEvidence(state),links=id=>derived.decisions.get(eventUri(ballot(id))).resultRelationship;
  for(const raw of state.decisions)assert.deepEqual(links(raw.activity_id.slice(4)).forwardResultIds,scan(state.results,eventUri(raw)),raw.activity_id);
  assert.deepEqual(links(1),{inverseResultIds:['VOT-1'],forwardResultIds:['VOT-1'],binding:'consistent'});
  assert.deepEqual(links(2),{inverseResultIds:[],forwardResultIds:['VOT-1'],binding:'single-direction'});
  assert.deepEqual(links(3),{inverseResultIds:[],forwardResultIds:['VOT-3','VOT-1'],binding:'ambiguous'},'links keep result order');
  assert.deepEqual(links(4),{inverseResultIds:['VOT-404'],forwardResultIds:['VOT-3'],binding:'ambiguous'});
  assert.deepEqual(links(7),{inverseResultIds:['VOT-1'],forwardResultIds:[],binding:'single-direction'});
  assert.equal(links(8).binding,'unlinked');
  const subject=id=>derived.subjects.find(subject=>subject.id===id),codes=id=>subject(id).gaps.filter(gap=>gap.code==='ambiguous-decision-result-binding').map(gap=>gap.id);
  assert.deepEqual(subject('VOT-1').declaredDecisionIds,['DEC-1','DEC-2','DEC-3']);
  assert.deepEqual(subject('VOT-1').observedDecisionIds,['DEC-1','DEC-2','DEC-7']);
  assert.deepEqual(codes('VOT-1'),['DEC-3']);assert.deepEqual(codes('VOT-3'),['DEC-3','DEC-4']);
  // Both copies of a contradictory result still place the decisions they name.
  assert.deepEqual([links(5).forwardResultIds,links(6).forwardResultIds],[['VOT-2'],['VOT-2']]);
  assert(derived.decisions.get(eventUri(ballot(5))).evidenceGaps.some(gap=>gap.code==='conflicting-result-source'));
  const parts=id=>derived.decisions.get(eventUri(ballot(id))).parts;
  assert.deepEqual(parts(1)[0].contextComponents.map(part=>part.number),['1','2','10']);
  assert.deepEqual(parts(2)[0].contextComponents,parts(1)[0].contextComponents);
  assert.notStrictEqual(parts(2)[0].contextComponents,parts(1)[0].contextComponents);
});

test('decisions sharing one evidence graph project exactly as decisions projected alone',()=>{
  for(const state of [tangled(),snapshot()])for(const language of ['en','hu']) {
    const before=clone(state),derived=deriveVoteEvidence(state);
    for(const raw of state.decisions)assert.deepEqual(projectMemberDecision(raw,state,'1',language,derived),projectMemberDecision(raw,clone(state),'1',language),raw.id);
    assert.deepEqual(state,before);
  }
  const {items}=projectMemberSitting(tangled(),'1','hu'),item=items.find(item=>item.id==='DEC-1');
  assert.equal(item.title,'Döntés 1');
  assert.deepEqual(item.context.resultIds,['VOT-1']);assert.deepEqual(item.context.agendaItemIds,['AGENDA-1']);
  assert.deepEqual(item.context.documentIds,['VOT-1-SPLIT-1-2','PV-1','LATER'],'the last copy of an agenda item supplies its documents');
  assert.deepEqual(item.context.relationships.filter(({field})=>field.endsWith('consists_of')).map(({field})=>field),['inverse_consists_of','consists_of']);
  // Only the last copy of a repeated result supplies context links.
  assert.deepEqual(items.filter(item=>['DEC-5','DEC-6'].includes(item.id)).map(item=>item.context.resultIds),[[],['VOT-2']]);
});

test('shared lookups follow the snapshot they are asked for, not an earlier one',()=>{
  const state=tangled(),derived=deriveVoteEvidence(state),raw=state.decisions[1];
  const ids=value=>projectMemberDecision(raw,value,'1','en',derived).context;
  assert.deepEqual(ids(state).resultIds,['VOT-1']);
  assert.deepEqual(ids({...state,results:[]}).resultIds,[]);
  assert.deepEqual(ids({...state,agenda:[]}).missingAgendaItemIds,['AGENDA-1']);
  assert.deepEqual(ids(state).missingAgendaItemIds,[]);
  // A changed snapshot is read afresh by the next projection of the sitting.
  state.results[1].consists_of=[];
  assert.deepEqual(projectMemberSitting(state,'1').items[1].context.resultIds,[]);
});

test('the first published copy of a repeated result names the chair for its votes',()=>{
  const state=tangled();state.chairing={status:'observed',byResultDocument:{'PV-1':'7','PV-2':'8'}};
  state.results.push({...clone(state.results[1]),recorded_in_a_realization_of:['eli/dl/doc/PV-1']});
  assert.deepEqual(projectMemberSitting(state,'7').omittedWhileChairing,['DEC-1','DEC-2','DEC-7']);
  assert.deepEqual(projectMemberSitting(state,'8').omittedWhileChairing,[]);
  const copy={...clone(state.results[1])};delete copy.recorded_in_a_realization_of;
  state.results.unshift(copy);
  assert.deepEqual(projectMemberSitting(state,'7').omittedWhileChairing,[]);
});

test('held decision and member reads share the graph without leaking binding evidence in either order',()=>{
  for(const firstBinding of [true,false]){
    const state=snapshot(),raw=byEnd(state.decisions,'197847');
    const before=JSON.stringify(project(state));
    holdMemberSitting(state);
    const first=deriveVoteEvidence(state,{includeBindingEvidence:firstBinding});
    const second=deriveVoteEvidence(state,{includeBindingEvidence:!firstBinding});
    assert.equal(first.subjects,second.subjects);
    const full=firstBinding?first:second;
    assert.deepEqual(projectMemberDecision(raw,state,'197591','en',full).bindingConflicts,[]);
    assert.equal(JSON.stringify(project(state)),before);
    assert.equal(Object.hasOwn(projectMemberDecision(raw,state,'197591'),'bindingConflicts'),false);
  }
});
