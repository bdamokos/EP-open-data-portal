import {meetingsReader,MeetingsReader,catalogueCoverage} from './meetings-reader.mjs';
import {brusselsDay} from './analysis-period.mjs';
import {currentTermSittings,calendarWeeks,calendarYears,identifiedPlenarySitting,isPlenarySitting} from './plenary-calendar.mjs';
import {HttpError} from './http-utils.mjs';
import {requestSignal} from './request-budget.mjs';
import {sourceError} from './vote-source-reader.mjs';
import {SITTING_CALENDAR_VERSION,SnapshotDecodeBudgetError,retryableSnapshotRefresh,sameSnapshotDeclarations,staleSnapshotSources,validSnapshotSources} from './sitting-snapshot-store.mjs';
export const VOTE_PERIODS_VERSION=4;
const places=new Map([
  ['http://publications.europa.eu/resource/authority/place/FRA_SXB','Strasbourg'],
  ['http://publications.europa.eu/resource/authority/place/BEL_BRU','Brussels'],
]);
export const sittingLocation=node=>places.get(node.hasLocality)||null;
const LAST_GOOD_MS=24*60*60_000;
const staleCalendarCoverage=(coverage,error)=>({...coverage,state:'partial',stopReason:'error',
  error:sourceError(error),sources:staleSnapshotSources(coverage.sources,error)});

export function matchesRetainedCalendar(saved,year,live){
  if(saved?.coverage?.state!=='complete'||saved.coverage.year!==year||!validSnapshotSources(saved.coverage.sources)||!saved.coverage.sources.length||
    !Array.isArray(saved.nodes)||!saved.nodes.every(node=>node&&isPlenarySitting(node)&&identifiedPlenarySitting(node)&&Number(node.activity_date.slice(0,4))===year))return false;
  const byId=new Map(saved.nodes.map(node=>[node.activity_id,node]));
  return byId.size===saved.nodes.length&&(!live||(
    live.coverage.stopReason!=='identity'&&live.coverage.error?.code!=='vote_sitting_identity'&&
    (live.coverage.state!=='complete'||live.nodes.length===byId.size)&&
    live.nodes.every(node=>byId.has(node.activity_id)&&sameSnapshotDeclarations(node,byId.get(node.activity_id)))));
}

export async function calendarYearWithFallback(year,load,{readLastGood,account}){
  let live,partial,error;
  let failed=false;
  try{live=await load(rows=>{partial=rows;});account?.(live);error=live.coverage.error;}
  catch(failure){error=failure;failed=true;}
  requestSignal()?.throwIfAborted();
  if(retryableSnapshotRefresh(error)){
    try{
      const saved=readLastGood();
      if(matchesRetainedCalendar(saved,year,live||partial))return {...saved,retained:true,coverage:staleCalendarCoverage(saved.coverage,error)};
    }catch(budgetError){
      if(failed||!(budgetError instanceof SnapshotDecodeBudgetError))throw budgetError;
    }
  }
  if(failed)throw error;
  return live;
}

export class VotePeriods {
  constructor(options={}){this.reader=options.meetings||(!options.request&&!options.clock&&!options.limits?meetingsReader:new MeetingsReader(options));this.clock=options.clock||Date.now;this.lastGood=null;}
  async catalogue(){
    const snapshots=this.reader.snapshots;
    if(!snapshots)return this.reader.catalogue();
    const nodes=[],years=[];
    for(const year of calendarYears(brusselsDay(this.clock()))){
      const {nodes:rows,coverage}=await calendarYearWithFallback(year,onPartial=>this.reader.year(year,{onPartial}),{readLastGood:()=>{
        snapshots.enqueue('calendar',SITTING_CALENDAR_VERSION,String(year));
        return snapshots.read('calendar',SITTING_CALENDAR_VERSION,String(year),{lastGood:true});
      }});
      nodes.push(...rows);years.push(coverage);
    }
    return {nodes,coverage:catalogueCoverage(years)};
  }
  async collect(){
    try {
      const {nodes,coverage}=await this.catalogue();
      requestSignal()?.throwIfAborted();
      const today=brusselsDay(this.clock());
      const locations=new Map(nodes.map(node=>[node.activity_id,sittingLocation(node)]));
      const located=weeks=>weeks.map(week=>({...week,sittings:week.sittings.map(sitting=>({...sitting,location:locations.get(sitting.sittingId)||null}))}));
      const value={version:VOTE_PERIODS_VERSION,weeks:located(calendarWeeks(currentTermSittings(nodes,today))),
        // Future sitting dates for readers with no vote history to show; vote
        // navigation keeps reading only `weeks`.
        upcoming:located(calendarWeeks(currentTermSittings(nodes.filter(node=>node.activity_date>today),today,{heldOnly:false}))),
        coverage,attribution:'European Parliament Open Data API v2, CC BY 4.0'};
      if(coverage.status==='complete'&&coverage.years.every(year=>year.sources.every(source=>!source.stale&&!source.refreshInProgress&&!source.refreshError)))this.lastGood={at:this.clock(),value:structuredClone(value)};
      return value;
    }catch(error){
      requestSignal()?.throwIfAborted();
      const saved=this.lastGood,age=saved?this.clock()-saved.at:Infinity;
      if(error.code!=='upstream_busy'||age<0||age>=LAST_GOOD_MS)throw error;
      const value=structuredClone(saved.value);
      value.coverage={status:'partial',years:value.coverage.years.map(year=>staleCalendarCoverage(year,error))};
      return value;
    }
  }
  query(search=new URLSearchParams()){
    if([...search.keys()].length)throw new HttpError(400,'invalid_query','The vote-period calendar accepts no parameters.');
    return this.collect();
  }
}
export const votePeriods=new VotePeriods();
