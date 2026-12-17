import {fastReadsReady} from './fast-read-projections.mjs';
import {indexAvailability,savedGaps,availabilityGap} from './availability-evidence.mjs';
import {brusselsDay,CURRENT_TERM_START} from './analysis-period.mjs';
import { outsidePerson, outsideCapacity } from './outside-model.mjs';
import {speechAgendaMembership} from './speech-agenda.mjs';
import { HttpError } from './http-utils.mjs';
import {languagePreference} from './language-order.mjs';
import {copyProjectedGenerationRows} from './generation-copy.mjs';
import {execSourceSchema,sourcesInKeyOrder,sourceStorage} from './source-storage.mjs';
import {speechRecheckCadence} from './speech-recheck.mjs';

export const OUTSIDE_COVERAGE_VERSION=3;
// First sitting days of the terms Outside voices covers. The dated roster omits
// newly elected members on these days. Add the next term's day when it is known.
export const TERM_FIRST_DAYS=new Set(['2019-07-02',CURRENT_TERM_START]);
export const mandateRosterBody=date=>({date,basis:'member-mandates',ids:[],checked:[],sources:[]});
// A first-day roster saved by the dated-roster reader is rebuilt from mandates.
export function rebuildFirstDayRoster(store,generation,date) {
  const roster=store.source(generation,'outside:roster:'+date);
  if(!roster||roster.work.basis==='member-mandates')return false;
  // A rebuild that exhausted its retries is an outside gap; gap recovery keeps its cursor and timing.
  if(!store.source(generation,'outside:gap:outside:roster:'+date))store.enqueue(generation,'outside:roster:'+date,'outside-roster',mandateRosterBody(date),102,true);
  return true;
}
const parse = value => JSON.parse(value);
// Parliament can publish a speech whose header names nobody. One exact reading
// settles that, so the gap waits for the next check instead of retrying daily.
export const OUTSIDE_HEADER_UNNAMED='outside_header_unnamed';
const DAY=86_400_000;
export function nextHeaderCheck(date,now) {
  if(now-Date.parse(date)<=7*DAY)return now+DAY;
  return now+(speechRecheckCadence(date,brusselsDay(now))?.metadata||7*DAY);
}
export const unnamedOutside=(store,generation,speech)=>store.db.prepare("SELECT person FROM outside_contributions WHERE generation=? AND speech=? AND json_extract(body,'$.header.name') IS NULL").all(generation,speech).map(row=>row.person);
export const outsideGapHeld=(store,gap)=>Date.parse(gap?.nextCheck)>store.clock();
const headerHeld=(store,generation,speech)=>outsideGapHeld(store,store.source(generation,'outside:gap:outside:english:'+speech)?.work);
export function enqueueEnglishHeader(store,generation,speech) {
  if(!headerHeld(store,generation,speech))store.enqueue(generation,'outside:english:'+speech,'outside-detail',{id:speech,language:'en'},102);
}
const boundedIntervals = rows => rows.length>500?[{reason:'source-gap'}]:rows.map(({body,sourceId})=>{
  const gap=availabilityGap(body,sourceId);
  return gap.start&&gap.end&&gap.start>gap.end?{...gap,start:null,end:null}:gap;
});
// Capacity is derived from retained source text, including records indexed by older code.
const classified = row => ({...speechAgendaMembership(row),header:row.header?{...row.header,capacity:outsideCapacity(row.header.role)}:null});
const agendaUpgradeKey = 'outside:agenda-membership';
const legacyAgendaRows = "FROM outside_contributions INDEXED BY outside_agenda_upgrade WHERE generation=? AND json_array_length(body,'$.parentIds')>1 AND (COALESCE(json_type(body,'$.parentDocumentIds'),'')<>'array' OR COALESCE(json_type(body,'$.parentDocumentsComplete'),'') NOT IN ('true','false'))";
export const outsideAgendaUpgradeDue = (store,generation) => Boolean(generation && store.source(generation,'outside:state') && store.source(generation,agendaUpgradeKey)?.work.generation !== generation && store.db.prepare('SELECT 1 '+legacyAgendaRows+' LIMIT 1').get(generation));
const needsAgendaUpgrade = row => row.parentIds.length > 1 && (!Array.isArray(row.parentDocumentIds) || typeof row.parentDocumentsComplete !== 'boolean');
function enqueueAgendaUpgrade(store,generation,speech) {
  store.enqueue(generation,'outside:agenda-membership:'+speech,'outside-detail',{id:speech},102);
}
export function initializeOutsideAgendaUpgrade(store,generation,fetchedAt) {
  if (!outsideAgendaUpgradeDue(store,generation)) return;
  store.assertWriter();
  const rows=store.db.prepare('SELECT DISTINCT speech '+legacyAgendaRows).all(generation);
  for(const {speech} of rows)enqueueAgendaUpgrade(store,generation,speech);
  store.putSource(generation,agendaUpgradeKey,'outside-state',{version:1,generation},fetchedAt);
}
export function outsideSchema(db) {
  execSourceSchema(db,`CREATE TABLE IF NOT EXISTS outside_contributions (generation INTEGER, speech TEXT, person TEXT, date TEXT, body TEXT, PRIMARY KEY(generation,speech,person));
    CREATE INDEX IF NOT EXISTS outside_person ON outside_contributions(generation,person,date DESC);
    CREATE INDEX IF NOT EXISTS outside_date ON outside_contributions(generation,date);
    CREATE INDEX IF NOT EXISTS outside_source_date ON sources(generation,kind,json_extract(body,'$.outside.date'));`);
}
export function outsideCopy(db, generation, active) {
  db.prepare('DELETE FROM outside_contributions WHERE generation<>?').run(active);
  copyProjectedGenerationRows(db,{table:'outside_contributions',key:'speech',select:'INSERT INTO outside_contributions SELECT ?,speech,person,date,body FROM outside_contributions'},generation,active);
  outsideTasksCopy(db,generation,active);
}
export function outsideTasksCopy(db,generation,active) {
  // Preserve exact progress and backoff when the daily core snapshot advances.
  db.prepare("INSERT OR IGNORE INTO tasks SELECT ?,key,kind,body,priority,done,attempts,retry_at,error FROM tasks WHERE generation=? AND (done IN (-1,0) OR done IS NULL) AND key LIKE 'outside:agenda-membership:%'").run(generation,active);
}
export function outsidePrune(db, generation, old) {
  db.prepare('DELETE FROM outside_contributions WHERE generation NOT IN (?,?)').run(generation,old || generation);
}
// Returns true once the speech is classified against roster evidence covering every participant.
export function recordOutside(store, generation, speech) {
  if (!speech) return false;
  store.assertWriter();
  const roster = store.source(generation, 'outside:roster:' + speech.date);
  if (!roster) {
    store.enqueue(generation, 'outside:roster:' + speech.date, 'outside-roster', {date:speech.date, offset:0, ids:[], sources:[]}, 102);
    return false;
  }
  // A mandate-based roster covers only the speakers it checked; resume it for new ones.
  if (roster.work.basis === 'member-mandates' && speech.participants.some(id => !roster.work.checked.includes(id))) {
    store.enqueue(generation, 'outside:roster:' + speech.date, 'outside-roster', {date:speech.date, basis:'member-mandates', ids:roster.work.ids, checked:roster.work.checked, sources:roster.work.sources}, 102, true);
    return false;
  }
  if (TERM_FIRST_DAYS.has(speech.date) && rebuildFirstDayRoster(store,generation,speech.date)) return false;
  const members = new Set(roster.work.ids);
  // Reclassification removes any row previously accepted against older evidence.
  store.db.prepare('DELETE FROM outside_contributions WHERE generation=? AND speech=?').run(generation,speech.id);
  const put = store.db.prepare('INSERT OR REPLACE INTO outside_contributions VALUES (?,?,?,?,?)');
  const candidates = speech.participants.filter(id => !members.has(id));
  for (const personId of candidates) put.run(generation,speech.id,personId,speech.date,JSON.stringify({...speech,personId,header:speech.headers.find(header => header.personId === personId) || null,rosterSource:{date:speech.date,sources:roster.work.sources}}));
  if (candidates.some(id=>!speech.headers.find(header=>header.personId===id)?.name) && !headerHeld(store,generation,speech.id)) store.enqueue(generation,'outside:detail:' + speech.id,'outside-detail',{id:speech.id},102);
  if (candidates.length && needsAgendaUpgrade(speech)) enqueueAgendaUpgrade(store,generation,speech.id);
  if (candidates.length) for (const id of speech.parentIds) if (!store.source(generation,'outside:agenda:' + id)) store.enqueue(generation,'outside:agenda:' + id,'outside-agenda',{id},101);
  return true;
}

export function outsideQuery(params) {
  for (const key of params.keys()) if (!['lang','term'].includes(key) || params.getAll(key).length !== 1) throw new HttpError(400,'invalid_query','Unsupported or repeated speaker query.');
  const term = params.get('term') || '10';
  if (!['9','10','all'].includes(term)) throw new HttpError(400,'invalid_term','Choose term 9, 10 or all.');
  return {term,language:params.get('lang') || 'en'};
}
function generationOf(store) {
  const active=store.get('active');
  return active && store.source(active,'outside:state') ? active : store.get('working')?.generation || active || 0;
}
function rowsFor(store, generation, {term='all',person=null}={}) {
  const projected=!person&&fastReadsReady(store,generation,'outside');
  const table=projected?'outside_directory_reads':'outside_contributions',termColumn=!projected?"json_extract(body,'$.term')":'term';
  const rows = store.db.prepare("SELECT body FROM "+table+" WHERE generation=?" + (person?' AND person=?':'') + (term!=='all'?' AND '+termColumn+'=?':'') + ' ORDER BY date DESC,speech LIMIT 50001').all(generation,...(person?[person]:[]),...(term!=='all'?[Number(term)]:[]));
  return {rows:rows.slice(0,50000).map(row => classified(parse(row.body))),truncated:rows.length>50000};
}
// One statement seeks every key through the (generation,key) primary key.
// Absent keys stay absent, so callers keep gaps distinct from empty records.
function sourceWorks(store,generation,prefix,ids) {
  const keys=[...new Set(ids)].map(id=>prefix+id),works=new Map();
  if(!keys.length)return works;
  const rows=store.db.prepare(`SELECT wanted.value AS key,saved.body AS body FROM json_each(?) wanted
    CROSS JOIN ${sourcesInKeyOrder(store.db,'saved')} WHERE saved.generation=? AND saved.key=wanted.value`);
  for(const row of rows.iterate(JSON.stringify(keys),generation))works.set(row.key.slice(prefix.length),parse(row.body));
  return works;
}
function agendasFor(store, generation, ids) {
  const agendas=sourceWorks(store,generation,'outside:agenda:',ids);
  const procedures=sourceWorks(store,generation,'outside:procedure:',[...agendas.values()].flatMap(work=>work.procedureIds));
  return new Map([...ids].map(id => {
    const key = String(id);
    if (!agendas.has(key)) return [id,null];
    const work = agendas.get(key);
    return [id,{...work,procedures:work.procedureIds.map(pid => {
      const pkey = String(pid);
      if (!procedures.has(pkey)) return {id:pid,type:null,source:null};
      const procedure = procedures.get(pkey);
      return {id:pid,type:procedure.type || null,source:procedure.source || null};
    })}];
  }));
}
function localizedTitles(titles,language) {
  const key=languagePreference(Object.keys(titles).filter(code=>typeof titles[code]==='string'&&titles[code].trim()),language)[0];
  return key!==undefined?{[key]:titles[key]}:{};
}
function publicContribution(row,language) {
  return Object.fromEntries(['id','personId','date','term','start','end','parentIds','reportedParentIds','documentId','parentDocumentId','reference','originalLanguages','websiteUrl','websiteLanguage','source','headerSource','rosterSource'].map(key=>[key,row[key]]).concat([['titles',localizedTitles(row.titles,language)],['header',row.header?Object.fromEntries(['personId','name','role','languageTag','original','capacity'].map(key=>[key,row.header[key]])):null]]));
}
export function outsideCoverage(store, generation, truncated=false, query={}) {
  const counts = store.db.prepare("SELECT kind,COUNT(*) AS total,SUM(CASE WHEN done=1 THEN 1 ELSE 0 END) AS completed FROM tasks WHERE generation=? AND (kind LIKE 'outside-%' OR kind='speeches') GROUP BY kind").all(generation);
  const pending = counts.reduce((sum,row) => sum + row.total - row.completed,0);
  const initialized = Boolean(store.source(generation,'outside:state'));
  const unresolved=store.db.prepare("SELECT COUNT(DISTINCT speech) AS n FROM outside_contributions WHERE generation=? AND (json_extract(body,'$.header.name') IS NULL OR json_array_length(body,'$.parentIds')=0)").get(generation).n;
  const gaps=store.db.prepare(`SELECT COUNT(*) AS n FROM ${sourceStorage(store.db).table} WHERE generation=? AND kind='outside-gap'`).get(generation).n;
  const failed=store.db.prepare("SELECT key,body FROM sources WHERE generation=? AND kind='outside-gap' LIMIT 501").all(generation);
  const gapIntervals=boundedIntervals(failed.map(row=>({body:JSON.parse(row.body).taskBody||{},sourceId:row.key})));
  const pendingRows=store.db.prepare("SELECT key,body FROM tasks WHERE generation=? AND (done<>1 OR done IS NULL) AND (kind LIKE 'outside-%' OR kind='speeches') LIMIT 501").all(generation);
  const pendingIntervals=boundedIntervals(pendingRows.map(row=>({body:JSON.parse(row.body),sourceId:row.key})));
  const unresolvedDates=store.db.prepare("SELECT DISTINCT date FROM outside_contributions INDEXED BY outside_unresolved WHERE generation=? AND (json_extract(body,'$.header.name') IS NULL OR json_array_length(body,'$.parentIds')=0) LIMIT 501").all(generation);
  const unresolvedIntervals=boundedIntervals(unresolvedDates.map(row=>({body:{date:row.date}})));
  const window={start:query.term==='9'||query.term==='all'?'2019-07-02':'2024-07-16',end:query.term==='9'?'2024-07-15':brusselsDay(store.clock())};
  const latestObservedDate=store.db.prepare('SELECT MAX(date) date FROM outside_contributions WHERE generation=? AND date<=?'+(query.term&&query.term!=='all'?" AND json_extract(body,'$.term')=?":'')).get(generation,window.end,...(query.term&&query.term!=='all'?[Number(query.term)]:[])).date||null;
  // Dated gaps affect their own periods; only unbounded omissions limit every month.
  const availability=indexAvailability(store,{sourceKey:'outside-speeches',family:'speeches',generation,start:window.start,end:window.end,latestObservedDate,gaps:[...savedGaps(store,generation,'speeches'),...gapIntervals,...pendingIntervals,...unresolvedIntervals],limited:!initialized||truncated});
  return {availability,window,complete:initialized && !pending && !unresolved && !gaps && !truncated, pending, unresolved, gaps, truncated, initialized, generation,
    updatedAt:store.get('lastSuccess') || store.get('working')?.startedAt || null,
    tasks:counts.map(row => ({kind:row.kind,total:row.total,completed:row.completed})),
    source:'European Parliament Open Data API v2'};
}
export function outsideDirectory(store, query) {
  const generation = generationOf(store);
  const {rows,truncated} = rowsFor(store,generation,query);
  const agendas = agendasFor(store,generation,new Set(rows.flatMap(row => row.parentIds)));
  const grouped = new Map();
  for (const row of rows) { if (!grouped.has(row.personId)) grouped.set(row.personId,[]); grouped.get(row.personId).push(row); }
  const people = [...grouped.values()].map(rows => outsidePerson(rows,agendas,query.language)).sort((a,b) => b.appearances - a.appearances || a.name.localeCompare(b.name));
  return {term:query.term,people,coverage:outsideCoverage(store,generation,truncated,query)};
}
export function outsideSpeaker(store, person, query) {
  if (!/^[1-9]\d{0,12}$/.test(person)) throw new HttpError(400,'invalid_person','Invalid speaker identifier.');
  const generation = generationOf(store);
  const {rows,truncated} = rowsFor(store,generation,{person,term:query.term || 'all'});
  if (!rows.length) throw new HttpError(404,'speaker_not_found','This speaker is not indexed yet.');
  const agendas = agendasFor(store,generation,new Set(rows.flatMap(row => row.parentIds)));
  const coSpeeches = new Map();
  for (const date of new Set(rows.map(row => row.date))) for (const item of store.db.prepare('SELECT body FROM outside_contributions WHERE generation=? AND date=?').all(generation,date)) {
    const row = classified(parse(item.body));
    if (row.personId !== person && row.parentIds.some(id => agendas.has(id))) coSpeeches.set(row.id + '|' + row.personId,row);
  }
  return {person:outsidePerson(rows,agendas,query.language),contributions:rows.map(row=>publicContribution(row,query.language)),agendas:[...agendas.values()].filter(Boolean).map(agenda=>({...agenda,titles:localizedTitles(agenda.titles,query.language)})),coSpeakers:[...coSpeeches.values()].map(row=>publicContribution(row,query.language)),coverage:outsideCoverage(store,generation,truncated,query)};
}
