export const CURRENT_TERM_START='2024-07-16';
// First sitting day of each parliamentary term, newest first.
const TERM_STARTS=[[CURRENT_TERM_START,10],['2019-07-02',9],['2014-07-01',8],['2009-07-14',7]];
export const parliamentaryTermOn=day=>TERM_STARTS.find(([start])=>day>=start)?.[1]??null;
const brusselsDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Brussels',year:'numeric',month:'2-digit',day:'2-digit'});
export const brusselsDay=(now=Date.now())=>brusselsDate.format(new Date(now));

export function periodEndMinimum(period) {
  return period==='term'?CURRENT_TERM_START:new Date(Date.parse(CURRENT_TERM_START+'T12:00:00Z')+(period-1)*86400_000).toISOString().slice(0,10);
}
