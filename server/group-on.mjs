// Exact-ID group resolver over a frozen group-history snapshot. Kept apart from
// group-attribution so per-request readers avoid the group-history writer stack.
import {CURRENT_TERM_START} from './analysis-period.mjs';

const validDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
const contains=(period,date)=>validDay(period.start)&&period.start<=date&&(period.end===null||validDay(period.end)&&period.end>=date);

// One exact-ID index per frozen snapshot, never a bundle scan for each row.
export function createGroupOn(snapshot) {
  const members=new Map(Object.entries(snapshot?.members||{}));
  const groupOn=function(mep,date) {
    // Term 10 began on 16 July 2024. Do not project its open intervals into
    // a later parliamentary term (the five-year anniversary is an upper bound).
    if(!validDay(date)||date<CURRENT_TERM_START||date>='2029-07-16')return 'unavailable';
    if(snapshot?.publication?.asOf&&date>snapshot.publication.asOf)return 'unavailable';
    const person=members.get(String(mep));
    if(!person||person.coverage==='unavailable')return 'unavailable';
    const mandates=person.mandates||[];
    if(!mandates.some(period=>contains(period,date)))return person.mandateCoverage==='complete'&&mandates.length>0?'not-serving':'unavailable';
    if((person.ambiguous||[]).some(period=>contains(period,date)))return 'ambiguous';
    const groups=(person.groups||[]).filter(period=>contains(period,date));
    if(new Set(groups.map(group=>group.org)).size>1)return 'ambiguous';
    const group=groups[0];
    return group?.code&&group.org&&group.groupId?{code:group.code,orgId:group.org,groupId:group.groupId}:'unavailable';
  };
  groupOn.codes=new Set([...(snapshot?.catalogue?.bodies||[]),...[...members.values()].flatMap(person=>person.groups||[])].map(group=>group.code).filter(Boolean));
  return groupOn;
}

