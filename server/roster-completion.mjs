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
  for(const row of memberships.filter(isInstitution).flatMap(membership=>{const dates=period(membership);return dates?[{...dates,membership}]:[];}).sort((a,b)=>a.start.localeCompare(b.start))) {
    const prior=merged.at(-1);
    if(prior&&(!prior.end||row.start<=nextDay(prior.end)))prior.end=!prior.end||!row.end?null:prior.end>row.end?prior.end:row.end;
    else merged.push(row);
  }
  const lost=merged.filter(row=>!mandates.some(mandate=>(!mandate.end||mandate.end>=row.start)&&(!row.end||mandate.start<=row.end)));
  return [...memberships,...lost.map(({membership,start,end})=>({
    id:membership.id,identifier:membership.identifier,organization:PARLIAMENT,role:MANDATE,basis:'term-membership',
    memberDuring:{startDate:start,...(end?{endDate:end}:{})},
  }))];
}

const nameNode=person=>Object.fromEntries(['id','type','identifier','label','familyName','givenName','sortLabel','officialFamilyName','officialGivenName'].filter(key=>person[key]!==undefined).map(key=>[key,person[key]]));
// Only the fields a roster entry needs; full records would hold megabytes.
function compactRecord(person,source) {
  const memberships=array(person.hasMembership).filter(Boolean);
  const rows=kind=>memberships.filter(kind).map(period).filter(Boolean);
  const represented=memberships.filter(membership=>reference(membership.role)===MANDATE&&membership.represents&&period(membership))
    .sort((a,b)=>period(b).start.localeCompare(period(a).start)).map(membership=>reference(array(membership.represents)[0]).split('/').at(-1));
  return {
    node:nameNode(person),
    mandates:rows(isMandate),institution:rows(isInstitution),
    termRows:memberships.filter(membership=>reference(membership.organization)===PARLIAMENT).length,
    groups:memberships.filter(membership=>reference(membership.membershipClassification)===GROUP).flatMap(membership=>{const dates=period(membership);return dates?[{...dates,org:reference(membership.organization)}]:[];}),
    country:represented.map(id=>ISO2.get(id)).find(Boolean)||null,source,
  };
}

// The term list and the records of people missing from a roster. Kept for a few
// hours, so the dated rosters of one run share the same requests.
export class RosterEvidence {
  constructor({request,clock=Date.now}) {this.request=request;this.clock=clock;this.reset();}
  reset() {this.readAt=null;this.term=new Map();this.termSources=[];this.records=new Map();}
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
      const ids=unread.slice(0,BATCH);
      // Unknown IDs are left out of a batch, but one on its own is a 404.
      const record=await this.request('/meps/'+ids.join(',')).catch(error=>{if(ids.length===1&&error.status===404)return {payload:{data:[]}};throw error;});
      const people=new Map(record.payload.data.map(person=>[personId(person),person])),source={url:record.url,fetchedAt:record.fetchedAt};
      if(ids.length>1&&!people.size)throw new Error('MEP records are unavailable.');
      for(const id of ids)this.records.set(id,people.has(id)?compactRecord(people.get(id),source):null);
    }
    return unread.length>BATCH?null:absent;
  }
}

// Names from the term list, or from the last roster that listed the person.
function unreadable(evidence,id,before) {
  const listed=evidence.term.get(id)||(before?.source?{node:{id:'person/'+id,type:'Person',identifier:id,label:before.name||undefined},source:before.source}:{});
  return {...listed,groups:[],country:null};
}
// `known` holds the last known sitting members. They matter only for someone
// whose record cannot be read or has no row for the term at all: nothing shows
// that they left.
// Null means that more has to be read first.
export async function completeRoster(evidence,{listed,date,known=new Set(),groupCodes=new Map(),prior=()=>null,read=true}) {
  const absent=await evidence.absent(new Set(listed),known,{read});
  if(!absent)return null;
  const added=[],departed=[],sources=new Map(evidence.termSources.map(source=>[source.url,source]));
  for(const id of absent) {
    const record=evidence.records.get(id);
    const reason=record?.mandates.some(row=>covers(row,date))?'mandate-not-listed':
      record?.institution.some(row=>covers(row,date))?'mandate-row-missing':
      !known.has(id)?null:!record?'record-unavailable':!record.termRows?'no-term-rows':null;
    if(!reason) {if(record)departed.push(id);continue;}
    const before=prior(id),{node,source,groups,country:represented}=record||unreadable(evidence,id,before);
    if(!node)continue;
    const org=groups.filter(row=>covers(row,date)).map(row=>row.org);
    const group=(org.length===1?groupCodes.get(org[0]):null)||before?.groupCode||null,country=before?.country||represented;
    added.push({id,reason,source,node:{...node,
      ...(country?{'api:country-of-representation':country}:{}),...(group?{'api:political-group':group}:{})}});
    sources.set(source.url,source);
  }
  return {added,departed,sources:[...sources.values()]};
}

// Saved dated rosters and author records were read once and kept, so the ones
// read since the defect appeared are read again, one time.
const REPAIR_VERSION=1,DEFECT_FIRST_READ='2026-12-01';
export const rosterRepairDue=store=>store.get('rosterRepairVersion')!==REPAIR_VERSION;
// An index without a generation has nothing saved to repair.
export function prepareRosterRepair(store) {
  if(rosterRepairDue(store)&&!store.get('active')&&!store.get('working'))store.set('rosterRepairVersion',REPAIR_VERSION);
}
export function scheduleRosterRepair(store,generation,enqueueAmendment) {
  if(!generation||!rosterRepairDue(store))return false;
  return store.transaction(()=>{
    store.assertWriter();
    // A full queue leaves the repair due; what it already re-read is not repeated.
    let queued=true;
    const enqueue=(...job)=>{queued=enqueueAmendment(store,generation,...job,true,{deferOnCapacity:true})!==false&&queued;};
    const saved=(kind,from,to)=>store.db.prepare('SELECT key,body FROM sources WHERE generation=? AND key>=? AND key<? AND kind=? AND fetched_at>=?').all(generation,from,to,kind,DEFECT_FIRST_READ).map(row=>({key:row.key,work:JSON.parse(row.body)}));
    if(store.get('rosterFetchedAt')&&!store.get('rosterCompletion'))store.enqueue(generation,'roster:completion','roster',{offset:0,nodes:[]},110,true);
    for(const {key,work} of saved('outside-roster','outside:roster:','outside:roster;'))
      if(!work.completion&&work.basis!=='member-mandates'&&inCompletedTerm(work.date))store.enqueue(generation,key,'outside-roster',{date:work.date,offset:0,ids:[],sources:[]},110,true);
    for(const {key,work} of saved('amendment-roster','amendment:roster:','amendment:roster;'))
      if(!work.completion&&inCompletedTerm(work.date))enqueue(key,'amendment-roster',{date:work.date,offset:0,members:[],sources:[]},114);
    for(const {key,work} of saved('amendment-member','amendment:member:','amendment:member;'))
      if(!array(work.hasMembership).some(isMandate))enqueue(key,'amendment-member',{id:work.id},107);
    if(queued)store.set('rosterRepairVersion',REPAIR_VERSION);
    return queued;
  });
}
