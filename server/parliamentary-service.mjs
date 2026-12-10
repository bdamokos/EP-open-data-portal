import {serviceMemberships} from './roster-completion.mjs';

export const PARLIAMENTARY_SERVICE_VERSION = 3;
const reference=value=>typeof value==='string'?value:value?.id || '';
const local=value=>reference(value).replace(/^https:\/\/data\.europarl\.europa\.eu\//,'');
const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T12:00:00Z'))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;
const number=value=>Date.parse(value+'T12:00:00Z')/86400_000;

export function parliamentaryService(person,day,currentRosterStatus) {
  const observations=[],periods=[],rejected=[];
  for(const membership of Array.isArray(person.hasMembership)?serviceMemberships(person):[]) {
    if(local(membership?.role)!=='def/ep-roles/MEMBER_PARLIAMENT')continue;
    const parliamentId=local(membership.organization),start=membership.memberDuring?.startDate,end=membership.memberDuring?.endDate ?? null;
    const observation={membershipId:reference(membership.id)||null,parliamentId,start:start??null,end};
    const reason=!/^org\/ep-[1-9]\d*$/.test(parliamentId)?'unknown_parliament':!validDay(start)||end!==null&&!validDay(end)?'invalid_date':end!==null&&end<start?'reversed_period':null;
    if(reason){rejected.push({...observation,reason});continue;}
    observations.push(observation);
  }
  const sorted=observations.sort((a,b)=>a.start.localeCompare(b.start)||(a.end||'9999').localeCompare(b.end||'9999'));
  const overlaps=sorted.some((observation,i)=>sorted.slice(0,i).some(prior=>!prior.end||prior.end>=observation.start));
  for(const observation of sorted) {
    const prior=periods.at(-1);
    if(prior?.end&&number(observation.start)===number(prior.end)+1){prior.end=observation.end;prior.observations.push(observation);}
    else periods.push({start:observation.start,end:observation.end,observations:[observation]});
  }
  const active=periods.filter(period=>period.start<=day&&(!period.end||period.end>=day));
  const ambiguous=active.length>1||overlaps||rejected.length>0||!observations.length||!Array.isArray(person.hasMembership);
  return {version:PARLIAMENTARY_SERVICE_VERSION,day,periods,rejected,overlaps,currentSince:currentRosterStatus!=='matched'||ambiguous||active.length!==1?null:active[0].start,
    complete:!ambiguous,error:ambiguous?'Some parliamentary service dates are unavailable or inconsistent.':null};
}
