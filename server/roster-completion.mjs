// Parliament's roster leaves out sitting members whose record has lost its
// MEMBER_PARLIAMENT row. Their record still has a plain membership of the
// parliamentary term, so the term's member list and those records complete it.

// The member states a mandate can represent. The full country authority is
// about 180 kB, too much for every importer of this module.
const ISO2=new Map('AUT:AT BEL:BE BGR:BG CYP:CY CZE:CZ DEU:DE DNK:DK ESP:ES EST:EE FIN:FI FRA:FR GRC:GR HRV:HR HUN:HU IRL:IE ITA:IT LTU:LT LUX:LU LVA:LV MLT:MT NLD:NL POL:PL PRT:PT ROU:RO SVK:SK SVN:SI SWE:SE'.split(' ').map(pair=>pair.split(':')));
const TERM=10,TERM_START='2024-07-16',PARLIAMENT='org/ep-'+TERM;
const MANDATE='def/ep-roles/MEMBER_PARLIAMENT',INSTITUTION='def/ep-entities/EU_INSTITUTION',GROUP='def/ep-entities/EU_POLITICAL_GROUP';
const BATCH=25,EVIDENCE_TTL=6*60*60_000,PAGE=1000;
const DAY=86_400_000;
const array=value=>Array.isArray(value)?value:value===undefined||value===null?[]:[value];
const reference=value=>String((typeof value==='string'?value:value?.id)||'').replace(/^https?:\/\/data\.europarl\.europa\.eu\//,'');
const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value));
const nextDay=value=>new Date(Date.parse(value)+DAY).toISOString().slice(0,10);
const personId=person=>String(person?.identifier||reference(person?.id).split('/').at(-1));
const covers=(period,date)=>period.start<=date&&(!period.end||period.end>=date);
const period=membership=>{
  const start=membership?.memberDuring?.startDate,end=membership?.memberDuring?.endDate??null;
  return validDay(start)&&(end===null||validDay(end)&&end>=start)?{start,end}:null;
};
const isMandate=membership=>reference(membership?.role)===MANDATE&&reference(membership.organization)===PARLIAMENT;
const isInstitution=membership=>reference(membership?.membershipClassification)===INSTITUTION&&reference(membership.organization)===PARLIAMENT&&reference(membership.role)!==MANDATE;

export const inCompletedTerm=date=>date>=TERM_START;

// The record's memberships with each lost current-term mandate replaced by the
// plain term membership for the same time. A mandate the API supplies always
// wins, and other terms are left alone: the defect is only known in this one.
export function serviceMemberships(person) {
  const memberships=array(person?.hasMembership).filter(Boolean);
  const mandates=memberships.filter(isMandate).map(period).filter(Boolean);
  const merged=[];
  // President and vice-president rows split one term into consecutive periods.
  for(const row of memberships.filter(isInstitution).flatMap(membership=>{const dates=period(membership);return dates?[{...dates,membership}]:[];})
    .filter(row=>!mandates.some(mandate=>(!mandate.end||mandate.end>=row.start)&&(!row.end||mandate.start<=row.end))).sort((a,b)=>a.start.localeCompare(b.start))) {
    const prior=merged.at(-1);
    if(prior&&(!prior.end||row.start<=nextDay(prior.end)))prior.end=!prior.end||!row.end?null:prior.end>row.end?prior.end:row.end;
    else merged.push(row);
  }
  return [...memberships,...merged.map(({membership,start,end})=>({
    id:membership.id,identifier:membership.identifier,organization:PARLIAMENT,role:MANDATE,basis:'term-membership',
    memberDuring:{startDate:start,...(end?{endDate:end}:{})},
  }))];
}

// The fields of a roster entry that a full record also has.
export const nameNode=person=>Object.fromEntries(['id','type','identifier','label','familyName','givenName','sortLabel','officialFamilyName','officialGivenName'].filter(key=>person[key]!==undefined).map(key=>[key,person[key]]));
// Only the fields a roster entry needs; full records would hold megabytes.
function compactRecord(person,source) {
  const memberships=array(person.hasMembership).filter(Boolean);
  const represented=memberships.filter(membership=>reference(membership.role)===MANDATE&&membership.represents&&period(membership))
    .sort((a,b)=>period(b).start.localeCompare(period(a).start)).map(membership=>reference(array(membership.represents)[0]).split('/').at(-1));
  return {
    node:nameNode(person),
    service:serviceMemberships(person).filter(isMandate).flatMap(membership=>{const dates=period(membership);return dates?[{...dates,lost:Boolean(membership.basis)}]:[];}),
    termRows:memberships.filter(membership=>reference(membership.organization)===PARLIAMENT).length,
    groups:memberships.filter(membership=>reference(membership.membershipClassification)===GROUP).flatMap(membership=>{const dates=period(membership);return dates?[{...dates,org:reference(membership.organization)}]:[];}),
    country:represented.map(id=>ISO2.get(id)).find(Boolean)||null,source,
  };
}

// The term list and the records of people missing from a roster. Kept for a few
// hours, so the dated rosters of one run share the same requests.
export class RosterEvidence {
  constructor({request,clock=Date.now}) {this.request=request;this.clock=clock;this.reset();}
  reset() {this.readAt=null;this.term=new Map();this.termSources=[];this.records=new Map();this.omitted=new Set();}
  // Everyone missing from the roster once each of them has been read, else null.
  // Spends at most one request a call, like every step of a writer task.
  async absent(listed,known,{read=true}={}) {
    if(this.readAt!==null&&this.clock()-this.readAt>=EVIDENCE_TTL)this.reset();
    if(this.readAt===null) {
      if(!read)return null;
      const record=await this.request('/meps',{'parliamentary-term':TERM,limit:PAGE,offset:this.termSources.length*PAGE}),people=record.payload.data,source={url:record.url,fetchedAt:record.fetchedAt};
      if(people.some(person=>!/^[1-9]\d*$/.test(personId(person))))throw new Error('Term MEP list contains an invalid identity.');
      for(const person of people)this.term.set(personId(person),{node:nameNode(person),source});
      if(!this.term.size)throw new Error('Term MEP list is unavailable.');
      this.termSources.push(source);
      if(people.length===PAGE)return null;
      this.readAt=this.clock();read=false;
    }
    // Known members stay candidates if the term list ever loses people as well.
    const absent=[...new Set([...this.term.keys(),...known])].filter(id=>!listed.has(id)).sort((a,b)=>Number(a)-Number(b));
    const unread=absent.filter(id=>!this.records.has(id));
    if(unread.length&&!read)return null;
    if(unread.length) {
      // A batch silently leaves out records it cannot supply, so each of those
      // is asked for on its own, where an unknown ID is a 404.
      const batch=unread.filter(id=>!this.omitted.has(id)).slice(0,BATCH),ids=batch.length?batch:unread.slice(0,1);
      const record=await this.request('/meps/'+ids.join(',')).catch(error=>{if(ids.length===1&&(error.status===404||error.code==='missing_person'))return {payload:{data:[]}};throw error;});
      const people=new Map(record.payload.data.map(person=>[personId(person),person])),source={url:record.url,fetchedAt:record.fetchedAt};
      for(const id of ids) {
        if(people.has(id))this.records.set(id,compactRecord(people.get(id),source));
        else if(ids.length>1)this.omitted.add(id);
        else this.records.set(id,null);
      }
    }
    return absent.every(id=>this.records.has(id))?absent:null;
  }
}

// Names from the term list, or from the last roster that listed the person.
function unreadable(evidence,id,before) {
  const listed=evidence.term.get(id)||(before?.source?{node:{id:'person/'+id,type:'Person',identifier:id,label:before.name||undefined},source:before.source}:{});
  return {...listed,groups:[],country:null};
}
// `known` holds the last known sitting members, who are candidates even when the
// term list loses them. `served` says whether other evidence places someone in
// Parliament on the date. It matters only when their record cannot be read or
// has no row for the term at all; without it they are left out as unresolved.
// Null means that more has to be read first.
export async function completeRoster(evidence,{listed,date,known=new Set(),served=id=>known.has(id),groupCodes=new Map(),prior=()=>null,read=true}) {
  const absent=await evidence.absent(new Set(listed),known,{read});
  if(!absent)return null;
  const added=[],departed=[],unresolved=[],sources=new Map(evidence.termSources.map(source=>[source.url,source]));
  for(const id of absent) {
    const record=evidence.records.get(id);
    const service=record?.service.filter(row=>covers(row,date))||[];
    const reason=service.length?service.some(row=>!row.lost)?'mandate-not-listed':'mandate-row-missing':
      record?.termRows||!served(id)?null:record?'no-term-rows':'record-unavailable';
    if(!reason) {(record?.termRows?departed:unresolved).push(id);continue;}
    const before=prior(id),{node,source,groups,country:represented}=record||unreadable(evidence,id,before);
    if(!node)continue;
    const org=groups.filter(row=>covers(row,date)).map(row=>row.org);
    const activeGroup=org.length===1?groupCodes.get(org[0]):null;
    const group=activeGroup||before?.groupCode||null,country=before?.country||represented;
    const previous=field=>before?.repairFields
      ? before.repairFields[field]??{basis:'prior-observation',source:null}
      : {basis:'prior-observation',source:before?.source||null};
    const fields={
      country:before?.country?previous('country'):represented?{basis:'mandate',source}:null,
      group:activeGroup?{basis:'group-membership',organization:org[0],source}:group?previous('group'):null,
    };
    added.push({id,reason,source,fields,node:{...node,
      ...(country?{'api:country-of-representation':country}:{}),...(group?{'api:political-group':group}:{})}});
    sources.set(source.url,source);
  }
  return {added,departed,unresolved,sources:[...sources.values()]};
}

// Saved dated rosters and author records were read once and kept, so the ones
// read since the defect appeared are read again, one time. Jobs already under
// way may finish on what they had read before, and a full queue may refuse some:
// the repair repeats until nothing is left, or until it has had a day. A roster
// with someone unresolved is read again too, as more evidence may have arrived.
const REPAIR_VERSION=1,DEFECT_FIRST_READ='2026-12-01',REPAIR_INTERVAL=30*60_000,REPAIR_PASSES=48;
const unrepaired=work=>!work.completion||work.completion.unresolved?.length>0;
const repairOpen=store=>store.get('rosterRepairVersion')!==REPAIR_VERSION;
export const rosterRepairDue=store=>repairOpen(store)&&(store.get('rosterRepair')?.nextAt||0)<=store.clock();
// An index without a generation has nothing saved to repair.
export function prepareRosterRepair(store) {
  if(repairOpen(store)&&!store.get('active')&&!store.get('working'))store.set('rosterRepairVersion',REPAIR_VERSION);
}
export function scheduleRosterRepair(store,generation,enqueueAmendment) {
  if(!generation||!rosterRepairDue(store))return false;
  return store.transaction(()=>{
    store.assertWriter();
    const jobs=[],saved=(kind,from,to)=>store.db.prepare('SELECT key,body FROM sources WHERE generation=? AND key>=? AND key<? AND kind=? AND fetched_at>=?').all(generation,from,to,kind,DEFECT_FIRST_READ).map(row=>({key:row.key,work:JSON.parse(row.body)}));
    if(store.get('rosterFetchedAt')&&!store.get('rosterCompletion'))jobs.push(()=>store.enqueue(generation,'roster:completion','roster',{offset:0,nodes:[]},110,true));
    for(const {key,work} of saved('outside-roster','outside:roster:','outside:roster;'))
      if(unrepaired(work)&&work.basis!=='member-mandates'&&inCompletedTerm(work.date))jobs.push(()=>store.enqueue(generation,key,'outside-roster',{date:work.date,offset:0,ids:[],sources:[]},110,true));
    for(const {key,work} of saved('amendment-roster','amendment:roster:','amendment:roster;'))
      if(unrepaired(work)&&inCompletedTerm(work.date))jobs.push(()=>enqueueAmendment(store,generation,key,'amendment-roster',{date:work.date,offset:0,members:[],sources:[]},114,true,{deferOnCapacity:true}));
    for(const {key,work} of saved('amendment-member','amendment:member:','amendment:member;'))
      if(!work.serviceChecked&&!array(work.hasMembership).some(isMandate))jobs.push(()=>enqueueAmendment(store,generation,key,'amendment-member',{id:work.id},107,true,{deferOnCapacity:true}));
    const passes=(store.get('rosterRepair')?.passes||0)+1;
    if(!jobs.length||passes>REPAIR_PASSES) {
      if(jobs.length)console.warn('[roster-repair]',jobs.length+' saved records could not be read again.');
      store.set('rosterRepairVersion',REPAIR_VERSION);
      return false;
    }
    for(const job of jobs)job();
    store.set('rosterRepair',{passes,nextAt:store.clock()+REPAIR_INTERVAL});
    return true;
  });
}
