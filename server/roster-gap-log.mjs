// How Parliament's roster defect develops: one row per check of a roster, with
// the sitting members it left out. Additive and outside generations, so
// publication and pruning never touch it.
const HISTORY=60;

export function prepareRosterGapLog(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS roster_gap_log(checked_at TEXT NOT NULL,roster_date TEXT NOT NULL,scope TEXT NOT NULL,listed INTEGER NOT NULL,sitting INTEGER NOT NULL,missing TEXT NOT NULL,departed TEXT NOT NULL,PRIMARY KEY(checked_at,roster_date)) WITHOUT ROWID`);
}
// `scope` is 'current' for the daily check and 'dated' for a saved dated roster
// compared with its completed version.
export function recordRosterGap(store,{checkedAt,date,scope,listed,sitting,missing,departed}) {
  const at=new Date(checkedAt).toISOString();
  store.db.prepare('INSERT OR REPLACE INTO roster_gap_log VALUES (?,?,?,?,?,?,?)').run(at,date,scope,listed,sitting,JSON.stringify(missing.map(({id,name,reason})=>({id,name,reason}))),JSON.stringify(departed));
  console.info('[roster-gap]',JSON.stringify({checkedAt:at,date,scope,listed,sitting,missing:missing.length}));
}
// The last check of each Brussels day, compared with the day before it.
export function rosterGapStatus(db) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roster_gap_log'").get())return null;
  const format=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Brussels',year:'numeric',month:'2-digit',day:'2-digit'}),days=new Map();
  // Enough rows for the days shown; a repair can check several rosters in a day.
  for(const row of db.prepare('SELECT * FROM roster_gap_log ORDER BY checked_at DESC,roster_date DESC LIMIT ?').all(HISTORY*4)) {
    const key=format.format(new Date(row.checked_at)),held=days.get(key);
    if(!held||row.scope==='current'&&held.scope!=='current')days.set(key,row);
  }
  const checks=[...days].sort(([a],[b])=>a.localeCompare(b)).slice(-HISTORY).map(([day,row])=>({day,checkedAt:row.checked_at,rosterDate:row.roster_date,listed:row.listed,sitting:row.sitting,people:JSON.parse(row.missing),departed:new Set(JSON.parse(row.departed))}));
  if(!checks.length)return null;
  const history=checks.map((check,i)=>{
    const now=new Set(check.people.map(person=>person.id)),before=new Set((checks[i-1]?.people||[]).map(person=>person.id)),gone=[...before].filter(id=>!now.has(id));
    return {day:check.day,rosterDate:check.rosterDate,listed:check.listed,sitting:check.sitting,missing:now.size,
      newlyMissing:[...now].filter(id=>!before.has(id)).length,backOnRoster:gone.filter(id=>!check.departed.has(id)).length,leftParliament:gone.filter(id=>check.departed.has(id)).length};
  });
  const latest=checks.at(-1);
  return {checkedAt:latest.checkedAt,...history.at(-1),people:latest.people,history};
}
