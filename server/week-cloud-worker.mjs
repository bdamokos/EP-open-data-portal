import {zstdCompressSync} from 'node:zlib';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {WEEK_CLOUD_VERSION,weekCloudMemberDigest,weekCloudInputs,weekCloudRosterDigest} from './week-cloud-projection.mjs';
import {speechWordLanguages} from './insights-speech-words.mjs';
const monday=date=>{const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);return d.toISOString().slice(0,10);};
const currentInputs=store=>weekCloudInputs(store,weekCloudMemberDigest(store.db,'idx.'));
// Called only while the existing corpus writer owns its lease. One language of
// one week per batch; no transaction encloses asynchronous analysis/read snapshots.
export async function fillWeekCloud(store,checkpoint) {
  if(!store.attachIndex()||store.db.prepare('SELECT 1 FROM speech_catalog_dirty LIMIT 1').get())return false;
  store.assertWriter();
  const today=new Date(store.clock()).toLocaleDateString('en-CA',{timeZone:'Europe/Brussels'});
  const seed=store.get('weekCloudSeed')||'9999-12-31';
  const rows=store.db.prepare("SELECT DISTINCT date FROM speech_catalog WHERE kind='PLENARY_DEBATE_SPEECH' AND date<? AND date<=? ORDER BY date DESC LIMIT 100").all(seed,today);
  if(rows.length)store.transaction(()=>{store.assertWriter();for(const {date} of rows)store.db.prepare('INSERT OR IGNORE INTO week_cloud_revisions VALUES (?,1)').run(monday(date));store.set('weekCloudSeed',rows.at(-1).date);});
  // Use one roster snapshot for every page, even if the directory changes
  // and changes back between checkpoints.
  const roster=store.db.prepare('SELECT id,body FROM idx.members ORDER BY id').all();
  const inputs=weekCloudInputs(store,weekCloudRosterDigest(roster)),pending=pendingWeek(store,today,inputs);
  if(!pending){markReadyIfFinished(store,today);return rows.length>0;}
  const {dates}=pending,language=pending.languages[0];
  if(dates.length>5)return false;
  // Preserve the existing storage columns as build metadata.
  const generation=store.indexState().generation;
  const demographics=JSON.parse(store.db.prepare("SELECT value FROM idx.meta WHERE key='demographicRevision'").get()?.value||'null')||0;
  const facade={db:{prepare(sql){
    if(sql!=='SELECT id,body FROM members')throw new Error('Unexpected index query during week cloud fill.');
    return {all:()=>roster};
  }},status:()=>({})};
  const scope={kind:'week',dates:dates.map(start=>({start,end:start})),ids:null,phase:'past',title:null,titleLanguage:null};
  const query=speechCloudQuery(new URLSearchParams({week:pending.week,lang:language}),{now:store.clock()});
  const walk={week:pending.week},abandoned=new Error('The week changed while its cloud was being read.');
  const readPage=params=>store.speechPage({...params,walk,coverage:params.offset===0});
  const readCorpusPage=async params=>{
    await checkpoint();
    // Consume the preflight once. A revision restart must read a fresh first page.
    if(first&&params.offset===0&&params.expectedRevision===undefined) {
      const page=first;first=null;return page;
    }
    const page=readPage(params);
    // The week moved and now lacks this language, so nothing can be published.
    if(page?.missingRetainedLanguage)throw abandoned;
    return page;
  };
  const cloud=new SpeechCloudInsights(facade,{clock:store.clock,readWeekCloud:null,request:async()=>{throw new Error('Projection must use retained data only.');},
    readCorpusPage,deferAnalysis:true,walkMs:{first:0,next:0}});
  cloud.scope=async()=>scope;
  let first=readPage(cloud.corpusSelection(scope,query,0));
  if(!first||first.missingRetainedLanguage) {
    store.transaction(()=>{store.assertWriter();store.db.prepare('INSERT OR REPLACE INTO week_clouds VALUES (?,?,?,?,?,?,?,NULL,?)').run(pending.week,language,pending.revision,WEEK_CLOUD_VERSION,JSON.stringify(dates),generation,demographics,inputs);});
    markReadyIfFinished(store,today);
    return true;
  }
  let result;
  try {
    result=await cloud.query(query);
    while(result.nextPage!==null){await checkpoint();result=await cloud.query({...query,page:result.nextPage});}
  }catch(error) {
    if(error!==abandoned)throw error;
    // The week stays pending; the next fill settles its new revision.
    return true;
  }
  await checkpoint();
  const body=store.weekWalkMissingLanguage(walk,language)?null:zstdCompressSync(Buffer.from(JSON.stringify(result)));
  // Recheck ownership/content before publishing the ready row atomically.
  store.transaction(()=>{store.assertWriter();if(store.db.prepare('SELECT revision FROM week_cloud_revisions WHERE week=?').get(pending.week)?.revision!==pending.revision)return;
    if(inputs!==currentInputs(store))return;
    store.db.prepare('INSERT OR REPLACE INTO week_clouds VALUES (?,?,?,?,?,?,?,?,?)').run(pending.week,language,pending.revision,WEEK_CLOUD_VERSION,JSON.stringify(dates),generation,demographics,body,inputs);});
  markReadyIfFinished(store,today);
  return true;
}

function markReadyIfFinished(store,today) {
  const inputs=currentInputs(store),stamp=readyStamp(store,today,inputs);
  if(store.get('weekCloudReady')!==stamp&&!workDueForInputs(store,today,inputs)) {
    store.assertWriter();store.set('weekCloudReady',stamp);
  }
}

// The newest week with a language lacking a ready row for the current stamp.
// One pass per week, not per speech and language: the old single query
// re-read every ready row (and its body's overflow pages) for each speech.
function pendingWeek(store,today,inputs) {
  const datesOf=store.db.prepare("SELECT DISTINCT date FROM speech_catalog WHERE kind='PLENARY_DEBATE_SPEECH' AND date BETWEEN ? AND date(?,'+6 days') AND date<=? ORDER BY date");
  const ready=store.db.prepare('SELECT language FROM week_clouds INDEXED BY week_cloud_ready WHERE week=? AND revision=? AND version=? AND inputs=? AND dates=?');
  const languagesOf=store.db.prepare("SELECT DISTINCT l.value language FROM speech_catalog c,json_each(c.available_languages) l WHERE c.kind='PLENARY_DEBATE_SPEECH' AND c.date BETWEEN ? AND date(?,'+6 days') AND c.date<=?");
  for(const {week,revision} of store.db.prepare('SELECT week,revision FROM week_cloud_revisions ORDER BY week DESC').all()) {
    const dates=datesOf.all(week,week,today).map(row=>row.date);
    if(!dates.length)continue;
    const done=new Set(ready.all(week,revision,WEEK_CLOUD_VERSION,inputs,JSON.stringify(dates)).map(row=>row.language));
    if(speechWordLanguages.every(language=>done.has(language)))continue;
    const languages=languagesOf.all(week,week,today).map(row=>row.language).filter(language=>speechWordLanguages.includes(language)&&!done.has(language));
    if(languages.length)return {week,revision,dates,languages};
  }
  return null;
}
export function weekCloudWorkDue(store) {
  if(!store.attachIndex()||!store.db.prepare("SELECT 1 FROM speech_catalog WHERE kind='PLENARY_DEBATE_SPEECH' LIMIT 1").get())return false;
  const today=new Date(store.clock()).toLocaleDateString('en-CA',{timeZone:'Europe/Brussels'});
  const inputs=currentInputs(store);
  if(store.get('weekCloudReady')===readyStamp(store,today,inputs))return false;
  return workDueForInputs(store,today,inputs);
}
function workDueForInputs(store,today,inputs) {
  if(store.db.prepare("SELECT 1 FROM speech_catalog WHERE kind='PLENARY_DEBATE_SPEECH' AND date<? AND date<=? LIMIT 1").get(store.get('weekCloudSeed')||'9999-12-31',today))return true;
  return Boolean(pendingWeek(store,today,inputs));
}

// Week revisions move without the global inputs; any bump changes their total.
const readyStamp=(store,today,inputs)=>JSON.stringify([today,inputs,store.db.prepare('SELECT COUNT(*) n,TOTAL(revision) revisions FROM week_cloud_revisions').get()]);
