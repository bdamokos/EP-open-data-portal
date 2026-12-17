import {zstdCompressSync} from 'node:zlib';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {WEEK_CLOUD_VERSION,weekCloudMemberDigest,weekCloudInputs,weekCloudRosterDigest} from './week-cloud-projection.mjs';
import {speechWordLanguages} from './insights-speech-words.mjs';
const monday=date=>{const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()-(d.getUTCDay()+6)%7);return d.toISOString().slice(0,10);};
const currentInputs=store=>weekCloudInputs(store,weekCloudMemberDigest(store.db,'idx.'));
const dirtyCatalog=store=>store.db.prepare('SELECT 1 FROM speech_catalog_dirty LIMIT 1').get();
const fillLimit=6,fillMs=7_000;

// The corpus writer holds its lease throughout. Its checkpoint yields to
// the event loop and checks for shutdown and lease loss.
export async function fillWeekCloud(store,checkpoint,{signal,hasCapacity}={}) {
  if(!store.attachIndex()||dirtyCatalog(store))return false;
  signal?.throwIfAborted();
  store.assertWriter();
  const deadline=performance.now()+fillMs;
  const today=new Date(store.clock()).toLocaleDateString('en-CA',{timeZone:'Europe/Brussels'});
  const seed=store.get('weekCloudSeed')||'9999-12-31';
  const rows=store.db.prepare("SELECT DISTINCT date FROM speech_catalog WHERE kind='PLENARY_DEBATE_SPEECH' AND date<? AND date<=? ORDER BY date DESC LIMIT 100").all(seed,today);
  if(rows.length)store.transaction(()=>{store.assertWriter();for(const {date} of rows)store.db.prepare('INSERT OR IGNORE INTO week_cloud_revisions VALUES (?,1)').run(monday(date));store.set('weekCloudSeed',rows.at(-1).date);});
  const budgetReached=new Error('Week cloud fill budget reached.');
  const check=async()=>{
    await checkpoint();
    signal?.throwIfAborted();
  };
  const checkTime=()=>{
    if(performance.now()>=deadline)throw budgetReached;
  };
  const boundedCheckpoint=async()=>{await check();checkTime();};
  let worked=rows.length>0;
  for(let filled=0;filled<fillLimit;filled++) {
    try {
      if(filled) {
        if(performance.now()>=deadline)break;
        await boundedCheckpoint();
        if(hasCapacity&&!(await hasCapacity()))break;
        signal?.throwIfAborted();
        if(performance.now()>=deadline||dirtyCatalog(store))break;
        store.assertWriter();
      }
      // Take a fresh roster and revision after each yield. All pages of one
      // cloud use this roster, even if the directory changes and reverts.
      const roster=store.db.prepare('SELECT id,body FROM idx.members ORDER BY id').all();
      const inputs=weekCloudInputs(store,weekCloudRosterDigest(roster)),pending=pendingWeek(store,today,inputs);
      if(!pending){markReadyIfFinished(store,today);break;}
      if(pending.dates.length>5)break;
      if(filled&&performance.now()>=deadline)break;
      worked=true;
      // Let the first unit finish so a large week can make progress when its
      // walk alone needs more than the time available for extra units.
      const published=await fillLanguageWeek(store,pending,roster,inputs,filled?boundedCheckpoint:check,filled?checkTime:null);
      if(!published||markReadyIfFinished(store,today))break;
    }catch(error) {
      if(error!==budgetReached)throw error;
      break;
    }
  }
  return worked;
}

async function fillLanguageWeek(store,pending,roster,inputs,checkpoint,checkTime) {
  const {dates}=pending,language=pending.languages[0];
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
  // Recheck ownership and the input revision before publishing atomically.
  const publish=body=>{
    checkTime?.();
    return store.transaction(()=>{
      store.assertWriter();
      if(store.db.prepare('SELECT revision FROM week_cloud_revisions WHERE week=?').get(pending.week)?.revision!==pending.revision)return false;
      if(inputs!==currentInputs(store))return false;
      store.db.prepare('INSERT OR REPLACE INTO week_clouds VALUES (?,?,?,?,?,?,?,?,?)').run(pending.week,language,pending.revision,WEEK_CLOUD_VERSION,JSON.stringify(dates),generation,demographics,body,inputs);
      return true;
    });
  };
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
  if(!first||first.missingRetainedLanguage)return publish(null);
  let result;
  try {
    result=await cloud.query(query);
    while(result.nextPage!==null){await checkpoint();result=await cloud.query({...query,page:result.nextPage});}
  }catch(error) {
    if(error!==abandoned)throw error;
    // The week stays pending for the next tick.
    return false;
  }
  await checkpoint();
  const body=store.weekWalkMissingLanguage(walk,language)?null:zstdCompressSync(Buffer.from(JSON.stringify(result)));
  return publish(body);
}

function markReadyIfFinished(store,today) {
  const inputs=currentInputs(store),stamp=readyStamp(store,today,inputs);
  if(store.get('weekCloudReady')!==stamp&&!workDueForInputs(store,today,inputs)) {
    store.assertWriter();store.set('weekCloudReady',stamp);
    return true;
  }
  return false;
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
