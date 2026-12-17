import {InsightViewCache} from './insights-view-cache.mjs';
import {VoteSourceReader,pageCoverage,sourceEvidence} from './vote-source-reader.mjs';
import {meetingsReader,MeetingsReader} from './meetings-reader.mjs';
import {calendarYears,identifiedPlenarySitting,currentTermSittings,isPlenarySitting} from './plenary-calendar.mjs';
import {createHash} from 'node:crypto';
import {HttpError} from './http-utils.mjs';
import {odp,odpLanguage} from './odp.mjs';
import {CURRENT_TERM_START,brusselsDay} from './analysis-period.mjs';
import {requestSignal,runWithRequestSignal,sharedRequest,waitForRequest,isLocalRequestFailure} from './request-budget.mjs';
import {holdMemberSitting,projectMemberSitting,memberVoteAlignment,memberVotePeriodRow,memberVotePeriodSubject,memberVotePageRow,memberVotePageSubject} from './member-votes-model.mjs';
import {mergeSourceNodes,sourceNodeKey,decisionSourceConflicts} from './vote-evidence.mjs';
import {collectVoteChairs} from './vote-chairs.mjs';
import {sittingSnapshots,isReusableVoteDay,SITTING_CALENDAR_VERSION,SnapshotDecodeBudgetError,retryableSnapshotRefresh,sameSnapshotDeclarations,staleSnapshotSources,validSnapshotSources} from './sitting-snapshot-store.mjs';
import {calendarYearWithFallback} from './vote-periods.mjs';
import {sittingConfirmationDay} from './refresh-policy.mjs';

export const MEMBER_VOTES_VERSION=16;
import {MEMBER_VOTE_SNAPSHOT_VERSION} from './member-vote-snapshot-version.mjs';
export {MEMBER_VOTE_SNAPSHOT_VERSION};
export const VOTE_SNAPSHOT_VERSION=1;
// Period reads include every observed decision; keep a separate finite transport budget.
export const MEMBER_VOTES_PERIOD_RESPONSE_BYTES=8*1024*1024;
// Bound retained JSON across the whole period at the same scale as the period cache.
export const MEMBER_VOTES_LIMITS=Object.freeze({pageSize:50,decisionPageSize:250,cataloguePages:10,decisionPages:4,resultsPages:4,agendaPages:4,maxRows:4000,maxSittings:5,sourceBytes:8*1024*1024,periodBytes:24*1024*1024,retainedBytes:32*1024*1024,cacheBytes:32*1024*1024,cacheEntries:8,cacheMs:60_000,snapshotMs:10*60_000,sourceMs:15*60_000,timeoutMs:50_000});
const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value||'')&&Number.isFinite(Date.parse(value))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;
const dayOffset=(value,days)=>new Date(Date.parse(value+'T12:00:00Z')+days*86400_000).toISOString().slice(0,10);
const monday=value=>dayOffset(value,-((new Date(value+'T12:00:00Z').getUTCDay()+6)%7));
const tail=value=>String(value?.id||value||'').split('/').at(-1);
const relative=value=>String(value?.id||value||'').replace(/^https?:\/\/data\.europarl\.europa\.eu\//,'');
const refs=value=>(Array.isArray(value)?value:value==null?[]:[value]).map(relative);
const volatileFields=new Set(['fetchedAt','catalogue','stale','refreshInProgress','refreshError']);
const metadataKey=new RegExp('"('+[...volatileFields].join('|')+')":');
function periodIdentity(value) {
  // Stream the period envelope and each day's fields in JSON property order.
  // Large voter arrays serialize once without a per-element replacer. Only
  // chunks containing freshness keys need a filtered copy for the hash.
  const hash=createHash('sha256');
  let bytes=0;
  function append(json,linked=json) {
    bytes+=Buffer.byteLength(json);
    hash.update(linked);
  }
  function record(object) {
    const root=object===value;
    append('{',root?'{"version":'+VOTE_SNAPSHOT_VERSION:'{');
    let comma='',linkedComma=root?',':'';
    for(const [key,field] of Object.entries(object)){
      if(field===undefined)continue;
      const name=JSON.stringify(key)+':';
      if(volatileFields.has(key)){
        append(comma+name+JSON.stringify(field),'');
      }else{
        append(comma+name,linkedComma+name);
        linkedComma=',';
        if(root&&key==='days'){
          append('[');
          field.forEach((day,index)=>{if(index)append(',');record(day);});
          append(']');
        }else{
          const json=JSON.stringify(field);
          append(json,metadataKey.test(json)?JSON.stringify(field,(key,item)=>volatileFields.has(key)?undefined:item):json);
        }
      }
      comma=',';
    }
    append('}');
  }
  record(value);
  return {id:hash.digest('hex'),bytes};
}
const errorInfo=error=>({code:error?.code||'vote_source_unavailable',message:error?.message||'Parliament source could not be read.'});
const sourceStreams=['decisions','namedDecisions','results','agenda'];
const sittingSources=['decisions','results','agenda'];
export const sittingRefreshFailure=day=>{
  const errors=sourceStreams.map(key=>day.coverage[key].error).filter(Boolean);
  return errors.length&&errors.every(retryableSnapshotRefresh)?errors[0]:null;
};

export function matchesRetainedSitting(saved,id,node,day){
  const retained=saved?.day,entry=saved?.catalogue?.nodes?.[0];
  if(!saved?.node||!identifiedPlenarySitting(saved.node)||!isPlenarySitting(saved.node)||saved.node.activity_id!==id||
    !entry||saved.catalogue.nodes.length!==1||!identifiedPlenarySitting(entry)||!isPlenarySitting(entry)||entry.activity_id!==id||
    !sameSnapshotDeclarations(entry,saved.node)||saved.catalogue.coverage?.state!=='complete'||!validSnapshotSources(saved.catalogue.coverage.sources)||
    retained?.sittingId!==id||retained.date!==saved.node.activity_date||retained.coverage?.completeness?.complete!==true||
    !sourceStreams.every(key=>retained.coverage[key]?.state==='complete'&&validSnapshotSources(retained.coverage[key].sources))||
    !sittingSources.every(key=>Array.isArray(retained[key])&&validSnapshotSources(retained.sources?.[key]))||
    retained.decisions.length!==retained.coverage.observedDecisionCount||
    retained.chairing&&!validSnapshotSources(retained.chairing.sources)||node&&!sameSnapshotDeclarations(saved.node,node))return false;
  if(!day)return true;
  if(day.coverage.completeness.invalidSourceIds.length||day.coverage.completeness.conflictingDecisionIds.length||day.conflictingResults.length)return false;
  const results=new Map(saved.day.results.map(result=>[relative(result.id),result]));
  if((day.coverage.results.state==='complete'&&day.results.length!==results.size)||!day.results.every(result=>{
    const previous=results.get(relative(result.id));
    if(!previous||!sameSnapshotDeclarations(previous,result)||mergeSourceNodes(previous,result).fields.length)return false;
    return Object.keys(result).every(key=>key.startsWith('_')||Object.hasOwn(previous,key))&&Object.keys(previous).every(key=>key.startsWith('_')||Object.hasOwn(result,key));
  }))return false;
  const decisions=new Map(saved.day.decisions.map(decision=>[relative(decision.id),decision]));
  const fullNamed=day.coverage.namedDecisions.state==='complete';
  return (day.coverage.decisions.state!=='complete'||day.decisions.length===decisions.size)&&day.decisions.every(decision=>{
    const previous=decisions.get(relative(decision.id));
    if(!previous||mergeSourceNodes(previous,decision).fields.length)return false;
    if(!Object.keys(decision).every(key=>key.startsWith('_')||Object.hasOwn(previous,key)))return false;
    return !fullNamed||Object.keys(previous).every(key=>key.startsWith('_')||Object.hasOwn(decision,key));
  });
}

function staleSitting(day,error){
  const sources=Object.fromEntries(sittingSources.map(key=>[key,staleSnapshotSources(day.sources[key],error)]));
  const coverage={...day.coverage};
  for(const key of sourceStreams)coverage[key]={...coverage[key],sources:staleSnapshotSources(coverage[key].sources,error)};
  const chairing=day.chairing&&{...day.chairing,sources:staleSnapshotSources(day.chairing.sources,error)};
  if(chairing)coverage.chairing={...coverage.chairing,sources:chairing.sources};
  return {...day,sources,coverage,chairing};
}

export function memberVotesQuery(search,{now=Date.now()}={}) {
  const allowed=['lang','week','sitting','limit','offset','decision','snapshot','positions','alignment','view'];
  for(const key of search.keys())if(!allowed.includes(key)||search.getAll(key).length!==1)throw new HttpError(400,'invalid_query','Unsupported or repeated member-vote parameter.');
  const language=odpLanguage(search.get('lang')??'en'),today=brusselsDay(now);
  const sitting=search.get('sitting'),week=search.get('week');
  if(search.has('sitting')&&(!/^MTG-PL-\d{4}-\d{2}-\d{2}$/.test(sitting||'')||!validDate(sitting.slice(7))||sitting.slice(7)<CURRENT_TERM_START||sitting.slice(7)>today))throw new HttpError(400,'invalid_sitting','Choose a held plenary sitting in the current term.');
  if(search.has('week')&&(week!=='latest'&&(!validDate(week)||monday(week)!==week||dayOffset(week,6)<CURRENT_TERM_START||week>today)||search.has('sitting')))throw new HttpError(400,'invalid_week','Choose one held plenary week or sitting.');
  function integer(key,fallback,min,max){const raw=search.get(key)??String(fallback),value=Number(raw);if(!/^(0|[1-9]\d*)$/.test(raw)||!Number.isSafeInteger(value)||value<min||value>max)throw new HttpError(400,'invalid_query',`Invalid ${key}.`);return value;}
  const decision=search.get('decision'),snapshot=search.get('snapshot'),positions=search.get('positions')??'all';
  const alignment=search.get('alignment')??'all';
  if(!['all','with','against','abstained'].includes(alignment))throw new HttpError(400,'invalid_alignment','Choose all, with, against or abstained alignment.');
  if(!['all','recorded'].includes(positions))throw new HttpError(400,'invalid_positions','Choose all or recorded member positions.');
  if(search.has('decision')&&(!/^MTG-PL-\d{4}-\d{2}-\d{2}-DEC-\d+$/.test(decision||'')||!validDate(decision.slice(7,17))))throw new HttpError(400,'invalid_decision','Use an exact decision identifier.');
  if(search.has('snapshot')&&!/^[a-f0-9]{64}$/.test(snapshot||''))throw new HttpError(400,'invalid_snapshot','Use the snapshot identifier returned by this endpoint.');
  const view=search.get('view')??'page';
  if(!['page','period'].includes(view))throw new HttpError(400,'invalid_view','Choose page or period view.');
  return {language,positions,alignment,view,sitting:sitting||null,week:sitting?null:week||'latest',limit:integer('limit',25,1,100),offset:integer('offset',0,0,10000),decision:decision||null,snapshot:snapshot||null};
}

// Period snapshots are independent of the requested member, language, and page.
// No activity store or writer is opened by this reader.
export class MemberVotes extends VoteSourceReader {
  constructor({request=odp,clock=Date.now,limits={},meetings,readChairs=collectVoteChairs,snapshots=request===odp?sittingSnapshots:null}={}){super();this.diskSnapshots=snapshots;this.readChairs=readChairs;this.meetings=meetings||(request===odp&&clock===Date.now&&!Object.keys(limits).length?meetingsReader:new MeetingsReader({request,clock,limits}));this.request=request;this.clock=clock;this.limits={...MEMBER_VOTES_LIMITS,...limits};this.periods=new Map();this.snapshots=new Map();this.pending=new Map();this.cacheBytes=0;this.views=new InsightViewCache({directory:null,writable:false,clock,freshMs:Infinity,maxEntries:16,maxBytes:16*1024*1024,maxRecordBytes:MEMBER_VOTES_PERIOD_RESPONSE_BYTES});}

  readRetained(kind,version,id,budget,options){
    if(!this.diskSnapshots)return null;
    const decodedBudget=budget.decodedBudget??={remainingBytes:this.limits.retainedBytes};
    const remaining=decodedBudget.remainingBytes;
    const saved=this.diskSnapshots.read(kind,version,id,{...options,decodedBudget,reuse:kind==='votes'});
    // Alternate readers can supply already-decoded records.
    if(saved&&decodedBudget.remainingBytes===remaining){
      const bytes=Buffer.byteLength(JSON.stringify(saved));
      if(bytes>remaining)throw new SnapshotDecodeBudgetError();
      decodedBudget.remainingBytes-=bytes;
    }
    return saved;
  }

  readLastGoodSitting(id,budget,error,node,day){
    if(!retryableSnapshotRefresh(error))return null;
    requestSignal()?.throwIfAborted();
    const saved=this.readRetained('votes',MEMBER_VOTE_SNAPSHOT_VERSION,id,budget,{lastGood:true});
    if(!matchesRetainedSitting(saved,id,node,day))return null;
    return {...saved,catalogue:{...saved.catalogue,coverage:{...saved.catalogue.coverage,sources:staleSnapshotSources(saved.catalogue.coverage.sources,error)}},day:staleSitting(saved.day,error)};
  }

  async catalogue(query,budget) {
    if(query.sitting){
      const coverage=pageCoverage();
      try {
        const saved=this.readRetained('votes',MEMBER_VOTE_SNAPSHOT_VERSION,query.sitting,budget);
        if(saved){budget.savedSitting=saved;return saved.catalogue;}
        this.diskSnapshots?.enqueue('votes',MEMBER_VOTE_SNAPSHOT_VERSION,query.sitting);
        if(budget.bytes>=this.limits.periodBytes)throw new HttpError(502,'vote_period_budget','The selected period exceeds the bounded source budget.');
        const record=await this.request('/meetings/'+query.sitting,{}, {priority:'interactive',staleWhileRevalidate:true,ttl:this.limits.sourceMs});requestSignal()?.throwIfAborted();
        if(!Array.isArray(record.payload?.data))throw new HttpError(502,'vote_source_shape','Parliament returned an unreadable sitting.');
        const nodes=record.payload.data.filter(n=>relative(n.id)==='eli/dl/event/'+query.sitting&&n.activity_id===query.sitting&&n.activity_date===query.sitting.slice(7)&&tail(n.had_activity_type)==='PLENARY_SITTING');
        if(nodes.length!==1)throw new HttpError(502,'vote_sitting_identity','Parliament did not return the exact requested sitting.');
        const bytes=Buffer.byteLength(JSON.stringify(record.payload));if(bytes>this.limits.sourceBytes||budget.bytes+bytes>this.limits.periodBytes)throw new HttpError(502,'vote_source_size','Parliament sitting exceeds the bounded source size.');budget.bytes+=bytes;
        Object.assign(coverage,{state:'complete',pages:1,rows:1,stopReason:'end',sources:[sourceEvidence(record,record.payload)]});return {nodes,coverage};
      }catch(error){
        try {
          const saved=this.readLastGoodSitting(query.sitting,budget,error);
          if(saved){budget.savedSitting=saved;return saved.catalogue;}
        }catch(failure){
          if(!(failure instanceof SnapshotDecodeBudgetError))throw failure;
          error=failure;
        }
        if(isLocalRequestFailure(error))throw error;
        coverage.error=error instanceof SnapshotDecodeBudgetError?{code:'vote_snapshot_size',message:error.message}:errorInfo(error);
        coverage.stopReason='error';
        return {nodes:[],coverage};
      }
    }
    const today=brusselsDay(this.clock()),year=Number((query.week==='latest'?today:query.week).slice(0,4));
    const years=(query.week==='latest'?calendarYears(today).reverse():[...new Set([year,Number(dayOffset(query.week,6).slice(0,4))])]).filter(value=>value<=Number(today.slice(0,4)));
    let nodes=[],coverage=pageCoverage();
    for(const selectedYear of years){
      let result;
      try{
        result=this.readRetained('calendar',SITTING_CALENDAR_VERSION,String(selectedYear),budget);
        if(!result){
          const id=String(selectedYear);
          this.diskSnapshots?.enqueue('calendar',SITTING_CALENDAR_VERSION,id);
          result=await calendarYearWithFallback(selectedYear,onPartial=>this.meetings.year(selectedYear,{onPartial}),{
            readLastGood:()=>this.readRetained('calendar',SITTING_CALENDAR_VERSION,id,budget,{lastGood:true}),
            account:live=>{
              if(budget.bytes+live.bytes>this.limits.periodBytes)throw new HttpError(502,'vote_period_budget','The selected period exceeds the bounded source budget.');
              budget.bytes+=live.bytes;
            }
          });
        }
      }catch(error){
        if(!(error instanceof SnapshotDecodeBudgetError))throw error;
        coverage={...coverage,state:coverage.pages?'partial':'unavailable',stopReason:'error',error:{code:'vote_snapshot_size',message:error.message}};
        break;
      }
      nodes.push(...result.nodes);
      const priorPartial=coverage.state==='partial',retainedCompleteYear=Boolean(result.retained);
      const state=priorPartial||result.coverage.state!=='complete'?(coverage.pages||result.coverage.pages?'partial':'unavailable'):'complete';
      coverage={...result.coverage,state,stopReason:priorPartial?coverage.stopReason:result.coverage.stopReason,error:priorPartial?coverage.error:result.coverage.error,pages:coverage.pages+result.coverage.pages,rows:nodes.length,sources:[...coverage.sources,...result.coverage.sources]};
      if(result.coverage.state!=='complete'&&!retainedCompleteYear)break;
      if(query.week==='latest'&&nodes.some(n=>tail(n.had_activity_type)==='PLENARY_SITTING'&&validDate(n.activity_date)&&n.activity_date>=CURRENT_TERM_START&&n.activity_date<=today))break;
    }
    if(nodes.some(n=>isPlenarySitting(n)&&!identifiedPlenarySitting(n))){coverage.state='partial';coverage.error={code:'vote_sitting_identity',message:'Some listed plenary sittings have inconsistent identifiers or dates.'};}
    const valid=currentTermSittings(nodes,today);
    return {nodes:valid,coverage};
  }

  async sitting(node,budget){
    const sittingId=node.activity_id;
    const saved=budget.savedSitting?.node.activity_id===sittingId?budget.savedSitting:this.readRetained('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,budget);
    const changedDeclarations=saved&&!sameSnapshotDeclarations(node,saved.node);
    if(saved&&!changedDeclarations)return saved.day;
    this.diskSnapshots?.enqueue('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,{changedDeclarations:Boolean(changedDeclarations)});
    const observed={};
    let day;
    try{day=await this.collectSitting(node,budget,observed);}
    catch(error){
      const partial=observed.all||observed.named||observed.results?this.assembleSitting(node,observed):null;
      const fallback=!changedDeclarations&&this.readLastGoodSitting(sittingId,budget,error,node,partial);
      if(fallback)return fallback.day;
      throw error;
    }
    const failure=sittingRefreshFailure(day);
    let fallback=null;
    if(!changedDeclarations&&failure) {
      try{fallback=this.readLastGoodSitting(sittingId,budget,failure,node,day);}
      catch(error){if(!(error instanceof SnapshotDecodeBudgetError))throw error;}
    }
    return fallback?fallback.day:day;
  }

  async collectSitting(node,budget,observed={}){
    const sittingId=node.activity_id,date=node.activity_date;
    const failure=new AbortController(),signal=AbortSignal.any([requestSignal(),failure.signal].filter(Boolean));
    const track=(key,work)=>work.then(value=>(observed[key]=value));
    const onPartial=key=>partial=>{observed[key]=partial;};
    // A local failure ends this collection, so sibling reads must lose their
    // ownership too, before sharedRequest disposes the collection deadline.
    const [all,named,results,agenda]=await runWithRequestSignal(signal,()=>Promise.all([
      track('all',this.pages('/meetings/'+sittingId+'/decisions',{'filter-output':'voters'},'decisions',budget,{heldSitting:date,onPartial:onPartial('all')})),
      track('named',this.pages('/meetings/'+sittingId+'/decisions',{'vote-method':'ROLL_CALL_EV'},'decisions',budget,{heldSitting:date,onPartial:onPartial('named')})),
      track('results',this.pages('/meetings/'+sittingId+'/vote-results',{},'results',budget,{heldSitting:date,onPartial:onPartial('results')})),
      track('agenda',this.pages('/meetings/'+sittingId+'/foreseen-activities',{},'agenda',budget,{heldSitting:date,onPartial:onPartial('agenda')}))
    ]).catch(error=>{failure.abort(error);throw error;}));
    const day=this.assembleSitting(node,{all,named,results,agenda});
    const chairing=day.decisions.length?await this.readChairs(this.request,sittingId,{clock:this.clock,maxBytes:Math.max(0,this.limits.periodBytes-budget.bytes)}):null;
    budget.bytes+=chairing?.bytes||0;
    day.chairing=chairing;
    day.coverage.chairing=chairing?{status:chairing.status,sources:chairing.sources}:null;
    return day;
  }

  assembleSitting(node,streams){
    const sittingId=node.activity_id,date=node.activity_date;
    const empty=()=>({nodes:[],conflicts:[],evidence:{},nodeEvidence:{},firstPageRows:0,coverage:pageCoverage()});
    const all=streams.all||empty(),named=streams.named||empty(),results=streams.results||empty(),agenda=streams.agenda||empty();
    const errors=[];
    const eligible=(collection,suffix)=>collection.nodes.filter(n=>{
      const good=new RegExp('^eli/dl/event/'+sittingId+suffix+'$').test(relative(n.id))&&n.activity_id===tail(n.id)&&n.activity_date===date;
      if(!good)errors.push(relative(n.id));return good;
    });
    // Auxiliary requests are bounded by the same result-page/byte budgets.
    // Keep their exact edges and wording; they are never result parents.
    const resultCandidates={nodes:results.nodes.filter(n=>tail(n.had_activity_type)==='PLENARY_VOTE_RESULTS')};
    const allNodes=eligible(all,'-DEC-\\d+'),namedNodes=eligible(named,'-DEC-\\d+'),resultNodes=eligible(resultCandidates,'-VOT-ITM-\\d+');
    const requests=results.nodes.filter(n=>['REQUEST_VOTE_ROLLCALL','REQUEST_VOTE_SPLIT','REQUEST_VOTE_SEPARATE'].includes(tail(n.had_activity_type))).filter(n=>{const good=new RegExp('^eli/dl/event/'+sittingId+'-VOT-ITM-\\d+-(?:RCV|SPLIT|SEPARATE)-\\d+$').test(relative(n.id))&&n.activity_id===tail(n.id);if(!good)errors.push(relative(n.id));return good;});
    const voteErrors=[...errors];
    // MEETING_PART time slots can omit activity_date. They are scheduling
    // containers, never vote items; keep dated agenda-item validation intact.
    const agendaItems={nodes:agenda.nodes.filter(n=>!(n.type==='ForeseenActivity'&&tail(n.had_activity_type)==='MEETING_PART'&&new RegExp('^eli/dl/event/'+sittingId+'-TF-\\d{4}$').test(relative(n.id))&&n.activity_id===tail(n.id)&&(n.activity_date===undefined||n.activity_date===date)&&refs(n.inverse_was_scheduled_in).includes('eli/dl/event/'+sittingId)))};
    const agendaNodes=eligible(agendaItems,'-[A-Z0-9-]{1,100}');
    const merged=new Map(allNodes.map(n=>[relative(n.id),n]));const conflictingDecisionIds=[];
    for(const n of namedNodes){
      const key=relative(n.id),old=merged.get(key),{node,fields}=mergeSourceNodes(old,n);
      merged.set(key,{...node,...(fields.length?old:{})});
    }
    const observations=new Map();
    for(const [stream,collection] of [['census',all],['named',named]])for(const node of [...collection.nodes,...collection.conflicts]){
      const key=relative(node.id);if(!merged.has(key))continue;
      const entries=observations.get(key)||[];
      entries.push({stream,node,evidencePaths:collection.nodeEvidence[sourceNodeKey(node)]||[]});observations.set(key,entries);
    }
    for(const [key,node] of merged){
      const conflict=decisionSourceConflicts(observations.get(key)||[]);
      if(conflict)conflictingDecisionIds.push(key);
      merged.set(key,{...node,_conflictingSourceObservations:conflict});
    }
    const decisions=[...merged.values()],parents=resultNodes.filter(n=>tail(n.had_activity_type)==='PLENARY_VOTE_RESULTS');
    const resultIds=new Set(parents.map(n=>relative(n.id))),decisionIds=new Set(decisions.map(n=>relative(n.id))),namedIds=new Set(namedNodes.map(n=>relative(n.id))),agendaIds=new Set(agendaNodes.map(n=>relative(n.id)));
    const isSittingResult=id=>new RegExp('^eli/dl/event/'+sittingId+'-VOT-ITM-\\d+$').test(id);
    const declaredResults=[...new Set([
      ...refs(node.consists_of).filter(isSittingResult),
      ...parents.flatMap(n=>(Array.isArray(n.inverse_consists_of)?n.inverse_consists_of:[]).filter(p=>relative(p.id)==='eli/dl/event/'+sittingId).flatMap(p=>refs(p.consists_of))).filter(isSittingResult)
    ])];
    const declaredDecisions=[...new Set(parents.flatMap(n=>refs(n.consists_of)))];
    const missingResultIds=[...new Set([...declaredResults.filter(id=>!resultIds.has(id)),...decisions.flatMap(n=>refs(n.inverse_consists_of)).filter(id=>!resultIds.has(id))])];
    const missingDecisionIds=declaredDecisions.filter(id=>!decisionIds.has(id));
    const requiresNamed=n=>tail(n.decision_method)==='VOTE_ELECTRONIC_ROLLCALL'&&!['LAPSED','WITHDRAWN'].includes(tail(n.decision_outcome))&&n.type==='Vote';
    const missingNamedDecisionIds=allNodes.filter(n=>requiresNamed(n)&&!namedIds.has(relative(n.id))).map(n=>relative(n.id));
    const unresolvedAgendaItemIds=[...new Set(parents.flatMap(n=>refs(n.executed)).filter(id=>!agendaIds.has(id)))];
    const undeclaredChildResultIds=parents.filter(n=>!Array.isArray(n.consists_of)||!n.consists_of.length).map(n=>relative(n.id));
    // Some decision responses ignore limit/offset and repeat the entire census.
    // Only an oversized first page establishes that limit was ignored. A
    // limit-sized repeat could be a truncated first page. Also require the
    // exact declared ID set, complete parents and unchanged valid observations.
    const sameIds=(nodes,ids)=>nodes.length===ids.length&&nodes.every(n=>ids.includes(relative(n.id)));
    const resultGraphComplete=results.coverage.state==='complete'&&parents.length>0&&!missingResultIds.length&&!undeclaredChildResultIds.length&&declaredDecisions.every(id=>new RegExp('^eli/dl/event/'+sittingId+'-DEC-\\d+$').test(id));
    const confirmRepeated=(collection,validNodes,ids)=>{
      if(collection.firstPageRows>this.limits.decisionPageSize&&collection.coverage.stopReason==='repeated-page'&&!collection.coverage.error&&!collection.conflicts.length&&collection.nodes.length===validNodes.length&&sameIds(validNodes,ids))Object.assign(collection.coverage,{state:'complete',stopReason:'declared-children'});
    };
    if(resultGraphComplete&&!voteErrors.length){
      confirmRepeated(all,allNodes,declaredDecisions);
      const expectedNamed=allNodes.filter(n=>requiresNamed(n)||tail(n.decision_method)==='VOTE_ELECTRONIC_ROLLCALL'&&namedIds.has(relative(n.id)));
      if(all.coverage.state==='complete')confirmRepeated(named,namedNodes,expectedNamed.map(n=>relative(n.id)));
    }
    // Agenda votes with no decision or result yet, before the sitting's records
    // settle, are unpublished, not absent. Keep the day open for re-reading.
    const scheduledVoteIds=agendaNodes.filter(n=>tail(n.had_activity_type)==='PLENARY_VOTE').map(n=>relative(n.id));
    const voteSlotStarts=agenda.nodes.filter(n=>tail(n.had_activity_type)==='MEETING_PART'&&new RegExp('^eli/dl/event/'+sittingId+'-TF-\\d{4}$').test(relative(n.id))&&refs(n.consists_of).some(id=>scheduledVoteIds.includes(id))).flatMap(n=>[n.activity_start_date].flat()).filter(value=>typeof value==='string'&&Number.isFinite(Date.parse(value)));
    // Only verified empty reads count: a complete end, or today's exact first-page 404.
    const verifiedEmpty=collection=>!collection.coverage.error&&(collection.coverage.state==='complete'||collection.coverage.stopReason==='not-found');
    const votesPending=agenda.coverage.state==='complete'&&[all,named,results].every(verifiedEmpty)&&!voteErrors.length&&scheduledVoteIds.length>0&&!decisions.length&&!parents.length&&brusselsDay(this.clock())<sittingConfirmationDay(sittingId);
    const pendingVotes=votesPending?{scheduledVoteCount:scheduledVoteIds.length,startsAt:voteSlotStarts.sort((a,b)=>Date.parse(a)-Date.parse(b))[0]??null}:null;
    const votingRecordsComplete=!votesPending&&[all,named,results].every(c=>c.coverage.state==='complete')&&![missingResultIds,missingDecisionIds,missingNamedDecisionIds,conflictingDecisionIds,undeclaredChildResultIds,voteErrors].some(a=>a.length);
    const completeness={missingResultIds,missingDecisionIds,missingNamedDecisionIds,unresolvedAgendaItemIds,conflictingDecisionIds,undeclaredChildResultIds,invalidSourceIds:[...new Set(errors)],declaredResultCount:Array.isArray(node.consists_of)?declaredResults.length:declaredResults.length||null,declaredDecisionCount:declaredDecisions.length,votingRecordsComplete,complete:false};
    completeness.complete=!votesPending&&[all,named,results,agenda].every(c=>c.coverage.state==='complete')&&![missingResultIds,missingDecisionIds,missingNamedDecisionIds,unresolvedAgendaItemIds,conflictingDecisionIds,undeclaredChildResultIds,errors].some(a=>a.length);
    const anySource=[all,named,results].some(c=>c.coverage.pages>0);
    const coverage={sittingId,date,state:votingRecordsComplete?'complete':anySource?'partial':'unavailable',decisions:all.coverage,namedDecisions:named.coverage,results:results.coverage,agenda:agenda.coverage,completeness,observedDecisionCount:decisions.length,pendingVotes,chairing:null};
    return {sittingId,date,decisions,chairing:null,results:resultNodes,requests,conflictingResults:results.conflicts,resultEvidence:results.evidence,decisionEvidence:Object.fromEntries([...new Set([...Object.keys(all.evidence),...Object.keys(named.evidence)])].map(key=>[key,[...(all.evidence[key]||[]),...(named.evidence[key]||[])]])),agenda:agendaNodes,sources:{decisions:[...all.coverage.sources,...named.coverage.sources],results:results.coverage.sources,agenda:agenda.coverage.sources},coverage};
  }

  async collect(query){
    const budget={bytes:0},catalogue=await this.catalogue(query,budget),today=brusselsDay(this.clock());
    const latest=catalogue.nodes.map(n=>n.activity_date).sort().at(-1);
    const week=query.sitting?null:query.week==='latest'?(latest?monday(latest):null):query.week;
    if(!query.sitting&&!week){return {period:{kind:'week',week:null,sittingId:null,from:null,to:null},days:[],coverage:{status:'unavailable',collectionComplete:false,termWide:false,expectedSittingIds:[],scannedSittingIds:[],failedSittingIds:[],incompleteSittingIds:[],catalogue:catalogue.coverage,sittings:[],basis:'No latest held week could be established from the retrieved sitting catalogue.'}};}
    const period={kind:query.sitting?'sitting':'week',week,sittingId:query.sitting||null,from:query.sitting?query.sitting.slice(7):week,to:query.sitting?query.sitting.slice(7):dayOffset(week,6)};
    const nodes=catalogue.nodes.filter(n=>n.activity_date>=period.from&&n.activity_date<=period.to&&n.activity_date<=today).sort((a,b)=>a.activity_date.localeCompare(b.activity_date)||a.activity_id.localeCompare(b.activity_id));
    if(nodes.length>this.limits.maxSittings)throw new HttpError(502,'vote_sitting_budget','The selected period contains too many sittings for this bounded view.');
    const days=[];
    // At most four cold source reads enter the shared admission queue at once.
    // Eight simultaneous reads would exceed its ten-second interactive wait.
    for(const node of nodes){
      try{days.push(await this.sitting(node,budget));}
      catch(error){
        if(!(error instanceof SnapshotDecodeBudgetError))throw error;
        // Leave this sitting unscanned. A smaller later sitting can still fit.
      }
    }
    requestSignal()?.throwIfAborted();
    const expectedSittingIds=query.sitting?[query.sitting]:nodes.map(n=>n.activity_id),scannedSittingIds=days.map(d=>d.sittingId);
    const failedSittingIds=[...expectedSittingIds.filter(id=>!scannedSittingIds.includes(id)),...days.filter(d=>d.coverage.state==='unavailable').map(d=>d.sittingId)];
    const incompleteSittingIds=days.filter(d=>d.coverage.state!=='complete').map(d=>d.sittingId);
    const collectionComplete=catalogue.coverage.state==='complete'&&!failedSittingIds.length&&!incompleteSittingIds.length;
    const coverage={status:collectionComplete?'complete':days.some(d=>d.coverage.state!=='unavailable')?'partial':'unavailable',collectionComplete,termWide:false,expectedSittingIds,scannedSittingIds,failedSittingIds,incompleteSittingIds,catalogue:catalogue.coverage,sittings:days.map(d=>d.coverage),basis:'Voting-record coverage for the resolved held period: decision, named-position and result streams plus exact declared-child checks. Agenda context is separate; completeness.complete retains the full graph check. Complete does not establish attendance, eligibility, universal publication or term-wide history. Missing positions are not absence. Source retrieval times and hashes identify this snapshot.'};
    return {period,days,coverage};
  }

  prune(){
    for(const [id,entry] of this.snapshots)if(this.clock()-entry.at>=this.limits.snapshotMs){this.snapshots.delete(id);this.cacheBytes-=entry.bytes;}
    while(this.snapshots.size>this.limits.cacheEntries||this.cacheBytes>this.limits.cacheBytes){const id=this.snapshots.keys().next().value,entry=this.snapshots.get(id);this.snapshots.delete(id);this.cacheBytes-=entry.bytes;}
    for(const [key,entry] of this.periods)if(!this.snapshots.has(entry.id))this.periods.delete(key);
  }

  async snapshot(query){
    this.prune();
    this.snapshotInputs??=new Map();
    if(query.snapshot){
      const matches=value=>query.sitting
        ? value.period.sittingId===query.sitting||value.period.kind==='week'&&value.days.some(day=>day.sittingId===query.sitting)
        : value.period.kind==='week'&&(query.week==='latest'||value.period.week===query.week);
      const old=this.snapshots.get(query.snapshot);
      if(old&&matches(old.value))return {...old.value,id:query.snapshot};
      // Reconstruct both possible originating selections for a decision link.
      // The hash verifies selected-period content and coverage; eviction is not a conflict.
      const remembered=this.snapshotInputs.get(query.snapshot);
      const selections=remembered?[{...query,...remembered,snapshot:null}]:query.sitting
        ? [{...query,snapshot:null},{...query,snapshot:null,sitting:null,week:monday(query.sitting.slice(7))}]
        : [{...query,snapshot:null}];
      let unavailable=false;
      for(const selection of selections){
        const value=await this.snapshot(selection);
        if(value.id===query.snapshot&&matches(value))return value;
        unavailable||=value.coverage.status==='unavailable'||
          value.coverage.catalogue.error?.code==='vote_snapshot_size'||
          value.coverage.expectedSittingIds.length>value.coverage.scannedSittingIds.length||
          value.days.some(day=>Object.values(day.coverage).some(part=>part&&typeof part==='object'&&part.error));
      }
      if(unavailable)throw new HttpError(503,'vote_snapshot_verification_unavailable','Voting records are temporarily unavailable.');
      throw new HttpError(409,'vote_snapshot_unavailable','That period snapshot changed. Start the period again.');
    }
    const key=JSON.stringify([MEMBER_VOTES_VERSION,query.sitting||query.week,query.week==='latest'?brusselsDay(this.clock()):null]);
    const old=this.periods.get(key);if(old&&this.clock()-old.at<this.limits.cacheMs&&this.snapshots.has(old.id))return {...this.snapshots.get(old.id).value,id:old.id};
    if(this.pending.has(key))return waitForRequest(this.pending.get(key));
    const job=sharedRequest(async()=>{
      const value=await this.collect(query);requestSignal()?.throwIfAborted();
      // Only immutable retained days recur by identity. Require the exact
      // same envelope too, including catalogue freshness and coverage.
      const prior=old&&this.snapshots.get(old.id);
      const unchanged=prior&&value.days.length===prior.value.days.length&&
        value.days.every((day,i)=>isReusableVoteDay(day)&&day===prior.value.days[i])&&
        JSON.stringify(value.period)===JSON.stringify(prior.value.period)&&
        JSON.stringify(value.coverage)===JSON.stringify(prior.value.coverage);
      const {id,bytes}=unchanged?{id:old.id,bytes:prior.bytes}:periodIdentity(value);
      if(bytes>this.limits.cacheBytes)throw new HttpError(503,'vote_snapshot_size','The bounded period snapshot is too large to retain. Choose a single sitting.');
      requestSignal()?.throwIfAborted();
      for(const day of value.days)holdMemberSitting(day);
      // The content ID survives a failed refresh and its eventual recovery.
      // Keep freshness current for reads of either the period or the ID.
      const previous=this.snapshots.get(id);
      this.snapshots.set(id,{at:previous?.at??this.clock(),value,bytes});
      this.cacheBytes+=bytes-(previous?.bytes??0);
      if(value.period.from)this.snapshotInputs.set(id,{sitting:value.period.sittingId,week:value.period.week});
      while(this.snapshotInputs.size>512)this.snapshotInputs.delete(this.snapshotInputs.keys().next().value);
      this.periods.set(key,{at:this.clock(),id});this.prune();return {...value,id};
    },this.limits.timeoutMs).finally(()=>this.pending.delete(key));
    this.pending.set(key,job);return waitForRequest(job);
  }

  async query(memberId,query){
    const id=String(memberId);if(!/^[1-9]\d*$/.test(id)||!Number.isSafeInteger(Number(id)))throw new HttpError(400,'invalid_id','Use a positive person identifier.');
    const snapshot=await this.snapshot(query);requestSignal()?.throwIfAborted();
    const {period,coverage}=snapshot;
    if(query.decision&&period.from&&(query.decision.slice(7,17)<period.from||query.decision.slice(7,17)>period.to))throw new HttpError(400,'decision_outside_period','Choose a decision in the resolved period.');
    const freshness=snapshot.days.map(day=>[...Object.values(day.sources||{}).flat(),...(day.chairing?.sources||[])]
      .map(({fetchedAt,stale,refreshInProgress,refreshError})=>[fetchedAt,stale,refreshInProgress,refreshError]));
    const key=[MEMBER_VOTES_VERSION,snapshot.id,freshness,id,query.language,query.view,query.positions,query.alignment,query.offset,query.limit,query.decision];
    const load=async()=>{
    const projected=snapshot.days.map(day=>projectMemberSitting(day,id,query.language));
    const omitted=new Set(projected.flatMap(day=>day.omittedWhileChairing));
    const everyItem=projected.flatMap(day=>day.items).sort((a,b)=>(b.date||'').localeCompare(a.date||'')||a.id.localeCompare(b.id));
    // A lapsed or otherwise unheld decision is a vote the member did not cast: it stays out of every
    // total, row and alignment count. A direct link to one still resolves through everyItem.
    const items=everyItem.filter(item=>item.ballotStatus!=='not-conducted');
    const positions=query.positions||'all',alignment=query.alignment||'all';
    const alignmentCounts=coverage.status==='unavailable'?null:items.reduce((counts,item)=>{counts[memberVoteAlignment(item)]++;return counts;},{with:0,against:0,abstained:0,unclassified:0});
    const filtered=items.filter(item=>(positions!=='recorded'||item.actualPosition.status==='recorded')&&(alignment==='all'||item.alignment===alignment));
    const periodView=query.view==='period',offset=periodView?0:query.offset;
    const page=periodView?filtered:filtered.slice(offset,offset+query.limit),selected=query.decision?everyItem.find(item=>item.id===query.decision)||null:null;
    const counts=new Map();
    for(const [key,rows] of [['observed',items],['filtered',filtered],['page',page]])for(const {subjectId} of rows){
      if(!counts.has(subjectId))counts.set(subjectId,{observed:0,filtered:0,page:0});
      counts.get(subjectId)[key]++;
    }
    const subjects=projected.flatMap(day=>day.subjects).map(subject=>({...subject,wholeTextDecisions:subject.wholeTextDecisions.filter(decision=>decision.ballotStatus!=='not-conducted'),counts:counts.get(subject.id)||{observed:0,filtered:0,page:0}}));
    const requestIds=new Set(selected?.parts.map(part=>part.requestId)||[]);
    const siblings=selected?page.filter(item=>item.id!==selected.id&&item.subjectId===selected.subjectId&&item.parts.some(part=>requestIds.has(part.requestId))):[];
    return {response:{version:MEMBER_VOTES_VERSION,member:{id,uri:'https://data.europarl.europa.eu/person/'+id,mandateStatus:'not-assessed',historicalGroupStatus:'not-collected'},period,snapshotId:snapshot.id,positions,alignment,alignmentCounts,subjects:periodView?subjects.map(subject=>memberVotePeriodSubject(subject,query.language)):subjects.map(subject=>memberVotePageSubject(subject,query.language)),...(periodView?{}:{sittingSources:Object.fromEntries(snapshot.days.map(day=>[day.sittingId,{decisions:day.sources?.decisions||[],results:day.sources?.results||[],agenda:day.sources?.agenda||[]}]))}),pagination:{...(periodView?{mode:'period'}:{}),offset,limit:query.limit,returned:page.length,observedTotal:items.length,...(omitted.size?{omittedWhileChairingTotal:omitted.size}:{}),recordedTotal:coverage.status==='unavailable'?null:items.filter(item=>item.actualPosition.status==='recorded').length,filteredTotal:filtered.length,nextOffset:offset+page.length<filtered.length?offset+page.length:null},items:page.map(item=>periodView?memberVotePeriodRow(item,query.language):memberVotePageRow(item,query.language)),selected:{status:query.decision?(selected?'found':omitted.has(query.decision)?'chairing':coverage.status==='unavailable'?'unavailable':'not-found-in-scanned-data'):'not-requested',item:selected,...(periodView?{siblings}:{})},coverage,attribution:'European Parliament Open Data API v2, CC BY 4.0'}};
    };
    // The verified catalogue freshness is not an immutable projection input.
    // Keep it outside the cache envelope's calendar-refresh policy.
    const {response}=await this.views.get(key,load);
    return {...response,coverage:snapshot.coverage};
  }
}

export const memberVotes=new MemberVotes();
