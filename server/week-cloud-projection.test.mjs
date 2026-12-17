import * as weekCloudProjection from './week-cloud-projection.mjs';
import {zstdDecompressSync} from 'node:zlib';
import test from 'node:test';
import assert from 'node:assert/strict';
import {weekCloudFixture} from './test-support/week-cloud-fixture.mjs';
import {fillWeekCloud,weekCloudWorkDue} from './week-cloud-worker.mjs';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {CorpusReader} from './corpus-reader.mjs';
import {CorpusWorker} from './corpus-worker.mjs';
const query=()=>speechCloudQuery(new URLSearchParams('week=2026-10-19&lang=en'));
const params=f=>({week:'2026-10-19',language:'en',dates:f.dates,generation:f.store.indexState().generation,demographicRevision:0,members:weekCloudProjection.weekCloudMemberDigest?.(f.index.db)});
test('worker publishes an exact text-free week, single-response read and invalidation preserve fallback',async t=>{
  const f=weekCloudFixture(201);t.after(()=>f.close());
  let checkpoints=0;const checkpoint=async()=>{checkpoints++;f.store.assertWriter();};
  const cloud=new SpeechCloudInsights(f.index,{clock:f.clock,readWeekCloud:null,request:async()=>{throw Error('no upstream');},readCorpusPage:async p=>f.store.speechPage(p),walkMs:{first:0,next:0}});
  cloud.scope=async()=>({kind:'week',dates:f.dates.map(start=>({start,end:start})),ids:null,phase:'past',title:null,titleLanguage:null});
  let before=await cloud.query(query());while(before.nextPage!==null)before=await cloud.query({...query(),page:before.nextPage});
  assert.equal(await fillWeekCloud(f.store,checkpoint),true);assert(checkpoints>4);
  assert(f.store.get('weekCloudReady'),'the final language publishes the idle ready marker without another writer wake');
  assert.equal(weekCloudWorkDue(f.store),false);
  f.store.db.exec('PRAGMA query_only=ON');
  const after=f.store.weekCloud(params(f));assert(after);
  f.store.db.exec('PRAGMA query_only=OFF');assert.equal(after.nextPage,null);
  for(const key of ['words','speeches','coverage','sources','availability'])assert.deepEqual(after[key],before[key],key);
  const reader=new CorpusReader(f.directory+'/corpus',{timeoutMs:10000});
  assert.deepEqual((await reader.query('speech-cloud',params(f))).words,before.words);
  const projected=new SpeechCloudInsights(f.index,{clock:f.clock,readWeekCloud:async p=>f.store.weekCloud(p),readCorpusPage:async()=>{throw Error('must not walk');}});
  projected.scope=cloud.scope;
  assert.deepEqual((await projected.query(query())).words,before.words);
  const persisted=zstdDecompressSync(f.store.db.prepare('SELECT body FROM week_clouds').get().body).toString();assert(!persisted.includes('provides energy security for citizens'));
  f.add(202,'hu');assert.equal(f.store.weekCloud(params(f)),null,'new speech invalidates ready row');
  await fillWeekCloud(f.store,checkpoint);await fillWeekCloud(f.store,checkpoint);
  assert.equal(f.store.weekCloud(params(f)).coverage.missingLanguage,1);
  assert(f.store.weekCloud({...params(f),language:'hu'}));
  assert.equal(f.store.weekCloud({...params(f),dates:f.dates.slice(0,3)}),null);
});
test('lease loss prevents publication and leaves legacy path available',async t=>{
  const f=weekCloudFixture(10);t.after(()=>f.close());
  await assert.rejects(fillWeekCloud(f.store,async()=>{f.store.release();f.store.assertWriter();}),/lease/i);
  assert.equal(f.store.weekCloud(params(f)),null);
});

function roleSpeech(f,day,number,labels) {
  const id=`MTG-PL-${day}-OTH-${number}`,activity={activity_id:id,id:'eli/dl/event/'+id,activity_date:day,activity_start_date:day+'T10:00:00Z',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',activity_label:{en:'Public debate'},had_participation:[{had_participant_person:['person/42']}],recorded_in_a_realization_of:[{identifier:`CRE-10-${day}-OTH-${number}`,numbering:number,'api:xmlFragment':Object.fromEntries(Object.entries({en:null,...labels}).map(([lang,role])=>[lang,`<oralStatements><speech xml:lang="${lang}"><from xml:lang="${lang}"><person refersTo="person/42">Fixture Speaker</person>${role?`<role>${role}</role>`:''}</from><p>Public climate text.</p></speech></oralStatements>`]))}]};
  return activity;
}
async function retainRole(f,activity) {
  const {speechTexts}=await import('./corpus-worker.mjs');
  const url='https://data.europarl.europa.eu/api/v2/speeches',at=new Date(f.store.clock()).toISOString(),text=speechTexts(activity,url,at);
  f.store.putDocument(text.document,text.texts);f.store.putSpeechMetadata(activity,url,at);
}

const refillWeeks=['2026-10-19','2026-10-12','2026-10-05','2026-09-28','2026-09-21','2026-09-14','2026-09-07','2026-08-31'];
async function refillFixture(t) {
  const f=weekCloudFixture(0);t.after(()=>f.close());
  for(const [i,week] of refillWeeks.entries())await retainRole(f,roleSpeech(f,week,i+1,{}));
  return f;
}
const filledWeeks=f=>f.store.db.prepare('SELECT week,language,body FROM week_clouds ORDER BY week DESC').all();

test('one tick fills at most six weeks and every stored result matches the retained walk byte for byte',async t=>{
  const f=await refillFixture(t),checkpoint=async()=>f.store.assertWriter();
  await fillWeekCloud(f.store,checkpoint);
  assert.deepEqual(filledWeeks(f).map(row=>row.week),refillWeeks.slice(0,6));
  assert.equal(weekCloudWorkDue(f.store),true);
  await fillWeekCloud(f.store,checkpoint);
  const filled=filledWeeks(f);
  assert.deepEqual(filled.map(row=>row.week),refillWeeks);
  assert(f.store.get('weekCloudReady'));
  assert.equal(weekCloudWorkDue(f.store),false);
  for(const {week,language,body} of filled) {
    const cloud=localCloud(f);
    cloud.scope=async()=>({kind:'week',dates:[{start:week,end:week}],ids:null,phase:'past',title:null,titleLanguage:null});
    const request=speechCloudQuery(new URLSearchParams({week,lang:language}),{now:f.clock()});
    assert.equal(zstdDecompressSync(body).toString(),JSON.stringify(await cloud.query(request)),week);
  }
});

for(const expired of [0,1])test((expired?'a later week that reaches the deadline remains pending':
  'a first week longer than the batch budget can finish without starting another'),async t=>{
  const f=await refillFixture(t);
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const read=f.store.speechPage.bind(f.store),started=[];
  t.mock.method(f.store,'speechPage',p=>{
    started.push(p.from);
    if(p.from===refillWeeks[expired])now=7_000;
    return read(p);
  });
  assert.equal(await fillWeekCloud(f.store,async()=>f.store.assertWriter()),true);
  assert.deepEqual(started,refillWeeks.slice(0,expired+1));
  assert.deepEqual(filledWeeks(f).map(row=>row.week),refillWeeks.slice(0,1));
  assert.equal(weekCloudWorkDue(f.store),true);
});

test('a revision that changes during the second week stops the batch without publishing it',async t=>{
  const f=await refillFixture(t),read=f.store.speechPage.bind(f.store),started=[];
  t.mock.method(f.store,'speechPage',p=>{
    const page=read(p);
    started.push(p.from);
    if(p.from===refillWeeks[1])f.store.db.prepare("UPDATE week_cloud_revisions SET revision=revision+1 WHERE week=?").run(p.from);
    return page;
  });
  assert.equal(await fillWeekCloud(f.store,async()=>f.store.assertWriter()),true);
  assert.deepEqual(started,refillWeeks.slice(0,2));
  assert.deepEqual(filledWeeks(f).map(row=>row.week),refillWeeks.slice(0,1));
  assert.equal(weekCloudWorkDue(f.store),true);
});

for(const interruption of ['shutdown','lease loss','disk limit'])test(interruption+' at the yield between weeks stops the batch',async t=>{
  const f=await refillFixture(t),started=[];
  const worker=new CorpusWorker(f.store,{clock:f.clock,diskLimit:1024,fetchRecord:async()=>assert.fail('Refill uses retained data')});
  worker.discoveryDue=()=>false;
  const read=f.store.speechPage.bind(f.store);
  t.mock.method(f.store,'speechPage',p=>{started.push(p.from);return read(p);});
  t.mock.method(f.store,'diskBytes',async()=>interruption==='disk limit'&&filledWeeks(f).length?1024:0);
  const checkpoint=worker.checkpoint.bind(worker);
  t.mock.method(worker,'checkpoint',async()=>{
    if(filledWeeks(f).length) {
      if(interruption==='shutdown')setImmediate(()=>worker.stop());
      if(interruption==='lease loss')setImmediate(()=>f.store.release());
    }
    await checkpoint();
  });
  if(interruption==='lease loss')await assert.rejects(worker.run(),/lease/i);
  else await worker.run();
  assert.deepEqual(started,refillWeeks.slice(0,1));
  assert.deepEqual(filledWeeks(f).map(row=>row.week),refillWeeks.slice(0,1));
  assert.equal(weekCloudWorkDue(f.store),true);
});

test('earlier role corrections invalidate dependent weeks before rebuilding',async t=>{
  const f=weekCloudFixture(0);t.after(()=>f.close());
  const bg='член на Комисията',old=roleSpeech(f,'2026-10-07',1,{bg,en:'Member of the Commission'}),current=roleSpeech(f,'2026-10-19',2,{bg});
  await retainRole(f,old);await retainRole(f,current);
  const p={...params(f),dates:['2026-10-19']},checkpoint=async()=>f.store.assertWriter();
  await fillWeekCloud(f.store,checkpoint);
  assert.equal(f.store.weekCloud(p).speeches[0].people[0].roleLabels.en.text,'Member of the Commission');
  await retainRole(f,roleSpeech(f,'2026-10-07',1,{bg:'председател на Комисията',en:'President of the Commission'}));
  assert.equal(f.store.speechData({sourceIds:[current.activity_id],language:'en'}).records[0].metadata.speakers[0].roleLabels.en,undefined);
  assert.equal(f.store.weekCloud(p),null,'dependent week must reject obsolete role evidence');
  assert.equal(weekCloudWorkDue(f.store),true);
  await fillWeekCloud(f.store,checkpoint);
  assert.equal(f.store.weekCloud(p).speeches[0].people[0].roleLabels.en,undefined);
});
test('a retained date becoming held schedules and rebuilds the same week without a corpus write',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());
  let now=Date.parse('2026-10-19T12:00:00Z');f.store.clock=()=>now;
  const checkpoint=async()=>f.store.assertWriter();
  await fillWeekCloud(f.store,checkpoint);
  assert.equal(f.store.weekCloud({...params(f),dates:['2026-10-19']}).coverage.transcripts,2);
  const revision=f.store.get('speechReadRevision');now=Date.parse('2026-10-20T12:00:00Z');
  assert.equal(f.store.get('speechReadRevision'),revision);
  assert.equal(f.store.weekCloud({...params(f),dates:['2026-10-19','2026-10-20']}),null);
  assert.equal(weekCloudWorkDue(f.store),true,'held-date rollover must make the saved row pending');
  assert.equal(await fillWeekCloud(f.store,checkpoint),true);
  assert.equal(f.store.weekCloud({...params(f),dates:['2026-10-19','2026-10-20']}).coverage.transcripts,4);
});

const mutations=[
  ['text body correction',f=>f.store.db.prepare("UPDATE texts SET body='Ocean ocean.',chars=12 WHERE id=(SELECT MIN(id) FROM texts)").run()],
  ['text variant language and translation type',f=>f.store.db.prepare("UPDATE texts SET language='hu',translation_type='machine' WHERE id=(SELECT MIN(id) FROM texts)").run()],
  ['retained transcript deletion',f=>f.store.db.prepare('DELETE FROM texts WHERE id=(SELECT MIN(id) FROM texts)').run()],
  ['retained document deletion',f=>f.store.db.prepare('DELETE FROM documents WHERE id=(SELECT MIN(id) FROM documents)').run()],
  ['metadata deletion',f=>f.store.db.prepare('DELETE FROM speech_metadata WHERE source_id=(SELECT MIN(source_id) FROM speech_metadata)').run()],
  ['sitting reassignment',f=>f.store.db.prepare("UPDATE speech_catalog SET date='2026-10-26' WHERE source_id=(SELECT MIN(source_id) FROM speech_catalog)").run()],
  ['speech kind correction',f=>f.store.db.prepare("UPDATE speech_catalog SET kind='PLENARY_DEBATE_WRITTEN_STATEMENT' WHERE source_id=(SELECT MIN(source_id) FROM speech_catalog)").run()],
  ['participant correction',f=>f.store.db.prepare("UPDATE speech_catalog SET participants='[\"43\"]' WHERE source_id=(SELECT MIN(source_id) FROM speech_catalog)").run()],
  ['unclassified historical row',f=>f.store.db.prepare("INSERT INTO speech_catalog(source_id,date) VALUES ('MTG-PL-2026-10-07-OTH-99','2026-10-07')").run()],
  ['pending metadata repair',f=>f.store.db.prepare("INSERT INTO speech_catalog_dirty VALUES ('MTG-PL-2026-10-07-OTH-99')").run()],
  ['language retention policy',f=>f.store.set('speechLanguages','primary')],
  ['catalogue readiness',f=>f.store.set('resourceIndexes',0)],
  ['roster names without a generation change',f=>f.index.setMembers([{id:'42',name:'Corrected Speaker'}])],
];
for(const [name,mutate] of mutations)test('projection invalidation covers '+name,async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());assert(f.store.weekCloud(params(f)));
  mutate(f);assert.equal(f.store.weekCloud(params(f)),null);
});
function localCloud(f,readWeekCloud=null) {
  const service=new SpeechCloudInsights(f.index,{clock:f.store.clock,readWeekCloud,readCorpusPage:async p=>f.store.speechPage(p),walkMs:{first:0,next:0},request:async()=>{throw Error('unexpected upstream');}});
  service.scope=async()=>({kind:'week',dates:f.dates.map(start=>({start,end:start})),ids:null,phase:'past',title:null,titleLanguage:null});return service;
}
test('stale projection falls back to fresh legacy counts, including a previously cached fallback',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());const checkpoint=async()=>f.store.assertWriter();
  await fillWeekCloud(f.store,checkpoint);
  const service=localCloud(f,async p=>f.store.weekCloud(p));assert.equal((await service.query(query())).coverage.transcripts,8);
  const correct=body=>f.store.db.prepare('UPDATE texts SET body=?,chars=? WHERE id=(SELECT MIN(id) FROM texts)').run(body,body.length);
  correct('Ocean ocean.');const first=await service.query(query());
  assert.equal(first.words.find(w=>w.word==='ocean').occurrences,2);
  correct('Biodiversity biodiversity biodiversity.');const second=await service.query(query());
  assert(!second.words.some(w=>w.word==='ocean'));assert.equal(second.words.find(w=>w.word==='biodiversity').occurrences,3);
  await fillWeekCloud(f.store,checkpoint);const after=f.store.weekCloud(params(f));
  assert.deepEqual(after.words,second.words);assert.equal(after.coverage.transcripts,8);
});
test('on-behalf-of group corrections in earlier evidence invalidate reused roles',async t=>{
  const f=weekCloudFixture(0);t.after(()=>f.close());
  const old=roleSpeech(f,'2026-10-07',1,{bg:'Член на Комисията',en:'Member of the Commission'}),current=roleSpeech(f,'2026-10-19',2,{bg:'Член на Комисията'});
  await retainRole(f,old);await retainRole(f,current);await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  const p={...params(f),dates:['2026-10-19']};assert(f.store.weekCloud(p).speeches[0].people[0].roleLabels.en);
  old.had_participation[0].participation_in_name_of=['org/RENEW'];await retainRole(f,old);
  assert.equal(f.store.weekCloud(p),null);await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(f.store.weekCloud(p).speeches[0].people[0].roleLabels.en,undefined);
});
test('directory changes during a fill prevent publication of mixed evidence',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());let calls=0;
  await fillWeekCloud(f.store,async()=>{f.store.assertWriter();if(++calls===2)f.index.setMembers([{id:'42',name:'Corrected Speaker'}]);});
  assert.equal(f.store.weekCloud(params(f)),null);assert.equal(weekCloudWorkDue(f.store),true);
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());assert.equal(f.store.weekCloud(params(f)).speeches[0].people[0].name,'Corrected Speaker');
});
test('a temporary roster change between pages cannot leak into the stored cloud',async t=>{
  const f=weekCloudFixture(101);t.after(()=>f.close());let calls=0;
  const setName=name=>f.index.setMembers([{id:'42',name}]);
  await fillWeekCloud(f.store,async()=>{
    f.store.assertWriter();
    if(++calls===1)setName('Temporary Speaker');
    if(calls===4)setName('Fixture Speaker');
  });
  const projected=f.store.weekCloud(params(f));assert(projected);
  assert.equal(projected.speeches.length,101);
  assert(projected.speeches.every(speech=>speech.people[0].name==='Fixture Speaker'));
});
test('calendar membership changes cannot resurrect cached fallback counts',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());
  const service=localCloud(f,async p=>f.store.weekCloud(p));
  let dates=f.dates;
  service.scope=async()=>({kind:'week',dates:dates.map(start=>({start,end:start})),ids:null,phase:dates.length?'past':'upcoming',title:null,titleLanguage:null});
  assert.equal((await service.query(query())).coverage.transcripts,8);
  dates=['2026-10-19'];assert.equal((await service.query(query())).coverage.transcripts,2);
  dates=[];const upcoming=await service.query(query());assert.equal(upcoming.coverage.transcripts,0);assert.deepEqual(upcoming.words,[]);
});
test('corpus correction during analysis cannot publish a mixed projection',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());let calls=0;
  await fillWeekCloud(f.store,async()=>{f.store.assertWriter();if(++calls===2)f.store.db.prepare("UPDATE texts SET body='Ocean ocean.',chars=12 WHERE id=(SELECT MIN(id) FROM texts)").run();});
  assert.equal(f.store.weekCloud(params(f)),null);assert.equal(weekCloudWorkDue(f.store),true);
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());assert.equal(f.store.weekCloud(params(f)).words.find(w=>w.word==='ocean').occurrences,2);
});
test('old projection schemas fall back until preparation and worker refill',async t=>{
  const {prepareIndexes}=await import('./migrate-indexes.mjs');
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  f.store.db.exec('DROP INDEX week_cloud_ready; ALTER TABLE week_clouds DROP COLUMN inputs');f.store.set('weekCloudSchema',1);f.store.release();
  assert.equal(f.store.weekCloud(params(f)),null);
  prepareIndexes({corpusDirectory:f.directory+'/corpus',clock:f.clock,log:()=>{}});
  assert.equal(f.store.get('weekCloudSchema'),weekCloudProjection.WEEK_CLOUD_SCHEMA);assert(f.store.acquire());assert.equal(f.store.weekCloud(params(f)),null);
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());assert.equal(f.store.weekCloud(params(f)).coverage.transcripts,8);
});
test('concurrent week fallback requests retain one shared build',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());let reads=0,release,started;
  const gate=new Promise(resolve=>{release=resolve;}),entered=new Promise(resolve=>{started=resolve;});
  const service=localCloud(f,async p=>f.store.weekCloud(p));
  service.readCorpusPage=async p=>{reads++;started();await gate;return f.store.speechPage(p);};
  const first=service.query(query());await entered;
  const second=service.query(query());await new Promise(resolve=>setImmediate(resolve));release();
  const [a,b]=await Promise.all([first,second]);assert.equal(reads,1);assert.deepEqual(a,b);
});

// Existing pre-projection corpora have speechLanguages but no input counter.
// With recursive triggers, REPLACE deletes the old key and its DELETE trigger
// used to allocate the rowid already reserved by the outer INSERT.
test('worker discovery replaces retained languages before any projection input counter exists',async t=>{
  const {CorpusWorker}=await import('./corpus-worker.mjs');
  const f=weekCloudFixture(0);t.after(()=>f.close());
  // A different stored policy, so discovery really replaces the key.
  f.store.set('speechLanguages','primary');
  f.store.db.exec("DELETE FROM meta WHERE key='weekCloudInputRevision'");
  const worker=new CorpusWorker(f.store,{clock:f.clock,budget:0,diskLimit:0,fetchRecord:async()=>{throw Error('unexpected network');}});
  await worker.discover();
  assert.equal(f.store.get('speechLanguages'),'all');
  assert.equal(f.store.get('discoveryCheckedAt'),f.clock());
});
test('repeated discovery with the same language policy keeps week clouds current',async t=>{
  const {CorpusWorker}=await import('./corpus-worker.mjs');
  const f=weekCloudFixture(3);t.after(()=>f.close());
  const worker=new CorpusWorker(f.store,{clock:f.clock,budget:0,diskLimit:0,fetchRecord:async()=>{throw Error('unexpected network');}});
  await worker.discover();
  const revision=()=>f.store.db.prepare('SELECT revision FROM week_cloud_inputs WHERE id=1').get().revision,before=revision();
  await worker.discover();await worker.discover();
  assert.equal(revision(),before);
  worker.languages=worker.languages==='all'?'primary':'all';
  await worker.discover();
  assert(revision()>before,'a changed policy still invalidates the clouds');
});

test('startup preparation replaces deployed meta-writing triggers without scanning retained data',async t=>{
  const {prepareIndexes}=await import('./migrate-indexes.mjs');
  const {CorpusStore}=await import('./corpus-store.mjs');
  const f=weekCloudFixture(8);t.after(()=>f.close());
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  const documents=f.store.db.prepare('SELECT COUNT(*) n FROM documents').get().n;
  const triggers=f.store.db.prepare("SELECT name,tbl_name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'week_cloud_inputs_%'").all();
  assert.equal(triggers.length,6);
  for(const {name,sql} of triggers) {
    f.store.db.exec(`DROP TRIGGER ${name}`);
    f.store.db.exec(sql.replace('UPDATE week_cloud_inputs SET revision=revision+1 WHERE id=1;',"INSERT INTO meta(key,value) VALUES ('weekCloudInputRevision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;"));
  }
  // v3 fenced every text write through the global counter.
  f.store.db.exec("DROP TRIGGER week_cloud_scope_texts_UPDATE; CREATE TRIGGER week_cloud_inputs_texts_UPDATE AFTER UPDATE ON texts BEGIN UPDATE week_cloud_inputs SET revision=revision+1 WHERE id=1; END;");
  f.store.set('weekCloudSchema',2);f.store.set('speechLanguages','all');
  f.store.db.exec("DELETE FROM meta WHERE key='weekCloudInputRevision'; DROP TABLE week_cloud_inputs");
  f.store.release();
  assert.equal(f.store.weekCloud(params(f)),null);
  assert.equal(prepareIndexes({corpusDirectory:f.directory+'/corpus',clock:f.clock,log:()=>{}})[0].noop,false);
  assert.equal(prepareIndexes({corpusDirectory:f.directory+'/corpus',clock:f.clock,log:()=>{}})[0].noop,true);
  const reopened=new CorpusStore(f.directory+'/corpus',{clock:f.clock});
  try {
    assert(reopened.acquire());reopened.set('speechLanguages','all');
    assert.equal(reopened.get('weekCloudSchema'),weekCloudProjection.WEEK_CLOUD_SCHEMA);
    assert.equal(reopened.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('texts','documents','speech_metadata','speech_catalog_dirty') AND sql LIKE '%week_cloud_inputs%'").get().n,0);
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM documents').get().n,documents);
    assert(reopened.db.prepare('SELECT revision FROM week_cloud_inputs').get().revision>0);
    assert(reopened.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'week_cloud_inputs_%'").all().every(row=>!row.sql.includes('INSERT INTO meta')));
    reopened.release();
  }finally {reopened.close();}
  assert(f.store.acquire());
  assert.equal(f.store.weekCloud(params(f)),null,'v2 projections require refill');
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(f.store.weekCloud(params(f)).coverage.transcripts,8);
});

const fillAll=async f=>{for(let n=0;n<50&&weekCloudWorkDue(f.store);n++)await fillWeekCloud(f.store,async()=>f.store.assertWriter());assert.equal(weekCloudWorkDue(f.store),false);};
const inputRevision=f=>f.store.db.prepare('SELECT revision FROM week_cloud_inputs WHERE id=1').get().revision;
test('a published generation and unrelated roster changes reuse the identical stored cloud',async t=>{
  const f=weekCloudFixture(51);t.after(()=>f.close());
  f.index.publish(1);await fillAll(f);
  const row=()=>f.store.db.prepare('SELECT generation,revision,body FROM week_clouds').get();
  const before=row(),stamp=f.store.get('weekCloudReady'),projected=f.store.weekCloud(params(f));
  assert.equal(before.generation,1);

  const {generation}=f.index.beginCycle();
  f.index.setMembers([{id:'42',firstName:'Unused',lastName:'Name',name:'Fixture Speaker',nameVariants:['F. Speaker'],
    birthDate:'1970-01-01',photoUrl:'https://example.test/portrait',group:'RENEW',historicalGroup:'PPE',country:'HU'}]);
  f.index.set('demographicRevision',1);
  f.index.publish(generation);
  assert.equal(f.store.indexState().generation,2);
  assert.deepEqual(f.store.weekCloud({...params(f),demographicRevision:1}),projected);
  assert.equal(weekCloudWorkDue(f.store),false);
  const page=f.store.speechPage;
  try {
    f.store.speechPage=()=>assert.fail('an unchanged cloud must skip all speech reads');
    assert.equal(await fillWeekCloud(f.store,async()=>assert.fail('an unchanged cloud must skip the walk')),false);
  }finally {f.store.speechPage=page;}
  assert.deepEqual(row(),before);
  assert.equal(f.store.get('weekCloudReady'),stamp);

  // Regenerate as a control with the same clock, corpus and effective roster.
  f.store.db.exec('DELETE FROM week_clouds');
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(row().generation,2);
  assert.equal(row().revision,before.revision);
  assert.deepEqual(zstdDecompressSync(row().body),zstdDecompressSync(before.body));
});
test('roster membership and every effective name source invalidate and rebuild a week',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillAll(f);
  for(const [member,name,currentMep] of [
    [{id:'42',name:'Corrected Speaker'},'Corrected Speaker',true],
    [{id:'42',firstName:'Given',lastName:'Surname'},'Given Surname',true],
    [{id:'42',firstName:'Other',lastName:'Surname'},'Other Surname',true],
    [{id:'42',firstName:'Other',lastName:'Changed'},'Other Changed',true],
    [{id:'17',firstName:'Other',lastName:'Changed'},'Fixture Speaker',false],
    [{id:'42'},'Fixture Speaker',true],
  ]) {
    f.index.setMembers([member]);
    assert.equal(f.store.weekCloud(params(f)),null);
    assert.equal(weekCloudWorkDue(f.store),true);
    await fillAll(f);
    const speaker=f.store.weekCloud(params(f)).speeches[0].people[0];
    assert.equal(speaker.name,name);
    assert.equal(speaker.currentMep,currentMep);
  }
});
test('language policy changes queue and rebuild the cloud with current coverage',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillAll(f);
  f.store.set('speechLanguages','primary');
  assert.equal(f.store.weekCloud(params(f)),null);
  assert.equal(weekCloudWorkDue(f.store),true);
  await fillAll(f);
  assert.equal(f.store.weekCloud(params(f)).availability.retention.policy,'primary');
});
test('routine text rechecks invalidate only their own week',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());
  const other=roleSpeech(f,'2026-10-07',1,{});await retainRole(f,other);await fillAll(f);
  assert(f.store.weekCloud(params(f)));const before=inputRevision(f);
  // The confirmation path of a recheck: same text, newer check time.
  const {speechTexts}=await import('./corpus-worker.mjs');
  const text=speechTexts(other,'https://data.europarl.europa.eu/api/v2/speeches','2026-11-02T10:00:00.000Z');f.store.putDocument(text.document,text.texts);
  assert(f.store.weekCloud(params(f)),'another week\'s recheck keeps this week ready');
  assert.equal(inputRevision(f),before);
  assert.equal(weekCloudWorkDue(f.store),true,'the rechecked week refills');
  await fillAll(f);assert(f.store.weekCloud(params(f)));
  f.store.db.prepare("UPDATE texts SET checked_at='2026-11-02T11:00:00.000Z' WHERE document_id=(SELECT d.id FROM documents d JOIN speech_catalog c USING(source_id) WHERE c.date='2026-10-20' LIMIT 1)").run();
  assert.equal(f.store.weekCloud(params(f)),null,'stored sources carry the check time');
});
test('role evidence changes invalidate only weeks within the role history window',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());
  const old=roleSpeech(f,'2026-10-07',1,{});await retainRole(f,old);
  // 513 later plenary rows fill every role history window of the fixture week.
  const insert=f.store.db.prepare("INSERT INTO speech_catalog(source_id,date,kind) VALUES (?,'2026-10-14','PLENARY_DEBATE_WRITTEN_STATEMENT')");
  for(let n=0;n<513;n++)insert.run('MTG-PL-2026-10-14-OTH-'+(1000+n));
  await fillAll(f);assert(f.store.weekCloud(params(f)));
  old.had_participation[0].participation_in_name_of=['org/RENEW'];await retainRole(f,old);
  assert(f.store.weekCloud(params(f)),'evidence outside every history window cannot change this week');
  await retainRole(f,roleSpeech(f,'2026-10-26',3,{}));
  assert(f.store.weekCloud(params(f)),'a later week cannot change an earlier one');
  f.store.db.prepare("DELETE FROM speech_catalog WHERE source_id='MTG-PL-2026-10-14-OTH-1000'").run();
  assert.equal(f.store.weekCloud(params(f)),null,'one fewer row brings the earlier evidence into reach');
});
test('readiness checks read the covering index, not stored bodies',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillAll(f);
  const plan=f.store.db.prepare('EXPLAIN QUERY PLAN SELECT language FROM week_clouds INDEXED BY week_cloud_ready WHERE week=? AND revision=? AND version=? AND inputs=? AND dates=?').all('2026-10-19',1,weekCloudProjection.WEEK_CLOUD_VERSION,'[]','[]');
  assert.match(plan.map(row=>row.detail).join(' '),/COVERING INDEX week_cloud_ready/);
});
test('a speech write elsewhere keeps the week ready and stamps the current role evidence revision',async t=>{
  const f=weekCloudFixture(0);t.after(()=>f.close());
  const current=roleSpeech(f,'2026-10-19',2,{bg:'член на Комисията'});await retainRole(f,current);await fillAll(f);
  const p={...params(f),dates:['2026-10-19']},stored=f.store.weekCloud(p).speeches[0].people[0].roleSource.evidenceRevision;
  await retainRole(f,roleSpeech(f,'2026-11-02',4,{}));
  const revision=f.store.get('speechReadRevision');assert(revision>stored);
  const projected=f.store.weekCloud(p);assert(projected,'a later write outside the role window keeps the row');
  assert.equal(projected.speeches[0].people[0].roleSource.evidenceRevision,revision);
  const fresh=localCloud(f);fresh.scope=async()=>({kind:'week',dates:[{start:'2026-10-19',end:'2026-10-19'}],ids:null,phase:'past',title:null,titleLanguage:null});
  let legacy=await fresh.query(query());while(legacy.nextPage!==null)legacy=await fresh.query({...query(),page:legacy.nextPage});
  assert.deepEqual(projected.speeches,legacy.speeches);
});
test('acquire restores scoped triggers after the texts table is rebuilt',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillAll(f);
  f.store.db.exec('DROP TRIGGER week_cloud_scope_texts_UPDATE');f.store.release();
  assert(f.store.acquire());
  f.store.db.prepare("UPDATE texts SET checked_at='2026-11-02T11:00:00.000Z' WHERE id=(SELECT MIN(id) FROM texts)").run();
  assert.equal(f.store.weekCloud(params(f)),null);
});

test('week fill selects preferred fragments and keeps alternatives for missing, blank and oversized text',async t=>{
  const f=weekCloudFixture(4);t.after(()=>f.close());
  const ids=f.store.speechPage({language:'en'}).records.map(r=>r.id);
  const variant=(sourceId,sourceKey,language,translationType,body)=>f.store.putDocument({kind:'speech',sourceId},[{
    sourceKey,language,translationType,body,sourceFormat:'xml-fragment',sourceUrl:'https://data.europarl.europa.eu/api/v2/speeches',fetchedAt:new Date(f.clock()).toISOString()
  }]);
  for(const id of ids)variant(id,'fr','fr','original','Eau potable.');
  variant(ids[0],'other','en','original','Biodiversity biodiversity.');
  variant(ids[1],'aaa','en','unspecified','Wrong choice.');
  variant(ids[2],'en','en','original','  \n ');
  variant(ids[3],'large','en','original',' '.repeat(2*1024*1024+1));
  f.add(4,'hu');
  const ordinary=f.store.speechPage({language:'en'}),fast=f.store.speechPage({language:'en',cloudOnly:true});
  assert.deepEqual(fast.records.map(r=>r.text),ordinary.records.map(r=>r.text));
  assert.deepEqual(fast.records.map(r=>r.text?.sourceFragmentKey),['other',undefined,'en','en',undefined]);
  assert.deepEqual(fast.records[0].availableLanguages,[]);
  assert.deepEqual(f.store.speechData({sourceIds:[ids[0]],language:'en'}).records[0].availableLanguages,ordinary.records[0].availableLanguages);
  const expected=await localCloud(f).query(query());
  assert.equal(expected.coverage.missingLanguage,2);
  assert.equal(expected.coverage.unreadableText,1);
  assert.deepEqual(expected.coverage.missingLanguageAlternatives,[{language:'fr',count:2},{language:'hu',count:1}]);
  await fillAll(f);
  assert.deepEqual(f.store.weekCloud(params(f)),expected);
});

test('cloud pages preserve the exact serialized cutoff including omitted languages',t=>{
  const f=weekCloudFixture(4);t.after(()=>f.close());
  const selection={language:'en',limit:2};
  const page=f.store.speechPage(selection);
  const remaining=4*1024*1024-page.records.reduce((n,r)=>n+Buffer.byteLength(JSON.stringify(r)),0);
  const pad=f.store.db.prepare("UPDATE texts SET body=?,chars=? WHERE document_id=(SELECT id FROM documents WHERE source_id=?)");
  const bodies=page.records.map((r,i)=>r.text.body+' '.repeat(i?Math.ceil(remaining/2):Math.floor(remaining/2)));
  for(const extra of [0,1]) {
    bodies.forEach((body,i)=>{
      const value=body+' '.repeat(i*extra);
      pad.run(value,value.length,page.records[i].id);
    });
    const ordinary=f.store.speechPage(selection);
    assert.equal(ordinary.truncated,Boolean(extra));
    assert.equal(ordinary.records.length,2-extra);
    assert.equal(ordinary.nextOffset,2);
    assert.deepEqual(f.store.speechPage({...selection,cloudOnly:true}),ordinary);
  }
});

test('a week fill consumes preflight once and refreshes it on a revision restart',async t=>{
  const f=weekCloudFixture(51);t.after(()=>f.close());
  const read=f.store.speechPage.bind(f.store),calls=[];
  f.store.speechPage=p=>{
    const page=read(p);
    calls.push({offset:p.offset,expected:p.expectedRevision,revision:page.revision});
    if(calls.length===2)return {changed:true};
    return page;
  };
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.deepEqual(calls.map(c=>c.offset),[0,50,0,50]);
  assert(calls[0].revision);
  assert.equal(calls[1].expected,calls[0].revision);
  assert.equal(calls[3].expected,calls[2].revision);
  assert.equal(f.store.weekCloud(params(f)).coverage.transcripts,51);
});

test('cloud pages replay exactly when a middle record crosses the cutoff',t=>{
  const f=weekCloudFixture(5);t.after(()=>f.close());
  const selection={language:'en',limit:3},page=f.store.speechPage(selection);
  const pad=f.store.db.prepare('UPDATE texts SET body=?,chars=? WHERE document_id=(SELECT id FROM documents WHERE source_id=?)');
  const remaining=4*1024*1024-page.records.reduce((n,r)=>n+Buffer.byteLength(JSON.stringify(r)),0);
  // Two padded bodies fill the page; the third record fits or crosses by one byte.
  const bodies=page.records.slice(0,2).map((r,i)=>r.text.body+' '.repeat(i?Math.ceil(remaining/2):Math.floor(remaining/2)));
  const replays=[];const read=f.store.speechDataSnapshot.bind(f.store);
  f.store.speechDataSnapshot=(params,cloudOnly)=>{replays.push(Boolean(cloudOnly));return read(params,cloudOnly);};
  for(const extra of [0,1]) {
    bodies.forEach((body,i)=>{const value=body+' '.repeat(i*extra);pad.run(value,value.length,page.records[i].id);});
    const ordinary=f.store.speechPage(selection);
    assert.equal(ordinary.truncated,Boolean(extra));
    assert.equal(ordinary.records.length,3-extra);
    replays.length=0;
    assert.deepEqual(f.store.speechPage({...selection,cloudOnly:true}),ordinary);
    assert.deepEqual(replays,[true,false],'the ordinary selection decides the cutoff');
    const week={...selection,dates:f.dates,from:f.dates[0],to:f.dates.at(-1)};
    assert.deepEqual(f.store.speechPage({...week,walk:{week:'2026-10-19'}}),f.store.speechPage(week),'a week-wide language bound keeps the same cutoff');
  }
});

// Statements prepared while `run` executes, with the rows they returned.
async function observed(store,run) {
  const statements=[],prepare=store.db.prepare;
  store.db.prepare=sql=>{
    const statement=prepare.call(store.db,sql);
    for(const method of ['get','all']) {
      const execute=statement[method].bind(statement);
      statement[method]=(...args)=>{const rows=execute(...args);statements.push({sql,rows:method==='all'?rows:rows?[rows]:[]});return rows;};
    }
    return statement;
  };
  try {return {result:await run(),statements};}finally {store.db.prepare=prepare;}
}
const exactMissing=/NOT EXISTS[\s\S]*xml-fragment/,selectionAggregate=/COUNT\(\*\) n,COALESCE\(SUM\(revision\)/;

test('walk pages match public pages, with coverage only on the first',t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());f.add(121,'hu');
  const walk={week:'2026-10-19'},selection={dates:f.dates,from:f.dates[0],to:f.dates.at(-1),language:'en',limit:50};
  let expectedRevision;
  for(const offset of [0,50,100]) {
    const params={...selection,offset,expectedRevision,coverage:offset===0};
    const page=f.store.speechPage({...params,walk}),ordinary=f.store.speechPage({...params,cloudOnly:true});
    assert.deepEqual(page,ordinary);
    assert.equal(page.coverage===null,offset>0,'continuation pages carry no coverage');
    if(!offset)assert.equal(page.coverage.availability.text.language,'en');
    expectedRevision=page.revision;
  }
  assert.equal(walk.unproven.size,0);
});

test('a full fill reads each body once and needs neither a selection aggregate nor a separate language scan',async t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());
  const {statements}=await observed(f.store,()=>fillWeekCloud(f.store,async()=>f.store.assertWriter()));
  const bodies=statements.filter(s=>/SELECT t\.id,t\.body/.test(s.sql)).flatMap(s=>s.rows.map(row=>row.id));
  assert.equal(bodies.length,120);assert.equal(new Set(bodies).size,120);
  assert(!statements.some(s=>selectionAggregate.test(s.sql)));
  assert(!statements.some(s=>exactMissing.test(s.sql)));
  assert.equal(f.store.weekCloud(params(f)).coverage.transcripts,120);
});

test('week changes that leave the catalogue alone restart the walk and withhold publication',async t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());
  const read=f.store.speechPage.bind(f.store),pages=[];
  f.store.speechPage=p=>{const page=read(p);pages.push([p.offset,Boolean(page.changed)]);return page;};
  let calls=0;
  await fillWeekCloud(f.store,async()=>{f.store.assertWriter();
    // After the second page: neither the count nor the summed revision moves.
    if(++calls===5)f.store.db.prepare("UPDATE texts SET body='Ocean ocean.',chars=12 WHERE id=(SELECT MIN(id) FROM texts)").run();});
  assert.deepEqual(pages,[[0,false],[50,false],[100,true],[0,false],[50,false],[100,false]]);
  assert.equal(f.store.weekCloud(params(f)),null);assert.equal(weekCloudWorkDue(f.store),true);
  f.store.speechPage=read;
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(f.store.weekCloud(params(f)).words.find(w=>w.word==='ocean').occurrences,2);
});

test('a text deleted during the walk leaves the week pending without failing the writer',async t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());let calls=0;
  assert.equal(await fillWeekCloud(f.store,async()=>{f.store.assertWriter();
    if(++calls===3)f.store.db.prepare('DELETE FROM texts WHERE id=(SELECT MAX(id) FROM texts)').run();}),true);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM week_clouds').get().n,0);assert.equal(weekCloudWorkDue(f.store),true);
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(storedBody(f).body,null);assert.equal(weekCloudWorkDue(f.store),false);
});

const storedBody=f=>f.store.db.prepare("SELECT body FROM week_clouds WHERE language='en'").get();
test('a listed language without retained text publishes no cloud and reads no body',async t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());
  f.store.db.prepare('DELETE FROM texts WHERE id=(SELECT MAX(id) FROM texts)').run();
  const {statements}=await observed(f.store,()=>fillWeekCloud(f.store,async()=>f.store.assertWriter()));
  assert.equal(storedBody(f).body,null);
  assert(!statements.some(s=>/t\.body/.test(s.sql)));
});
test('the walk checks the source format that the language index cannot show',async t=>{
  const f=weekCloudFixture(120);t.after(()=>f.close());
  f.store.db.prepare("UPDATE texts SET source_format='docx' WHERE id=(SELECT MAX(id) FROM texts)").run();
  await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  assert.equal(storedBody(f).body,null);
  assert.equal(f.store.speechPage({language:'en'}).missingRetainedLanguage,1);
});
test('a truncated walk falls back to the exact language check for the speeches it never reached',async t=>{
  for(const missing of [false,true]) {
    const f=weekCloudFixture(120);t.after(()=>f.close());
    const ids=f.store.speechPage({language:'en',limit:100}).records.map(r=>r.id),large='Water energy. '.repeat(100_000);
    for(const id of ids.slice(0,4))f.store.db.prepare('UPDATE texts SET body=?,chars=? WHERE document_id=(SELECT id FROM documents WHERE source_id=?)').run(large,large.length,id);
    if(missing)f.store.db.prepare("UPDATE texts SET source_format='docx' WHERE document_id=(SELECT id FROM documents WHERE source_id=?)").run(ids[99]);
    const {statements}=await observed(f.store,()=>fillWeekCloud(f.store,async()=>f.store.assertWriter()));
    assert.equal(statements.filter(s=>exactMissing.test(s.sql)).length,1);
    if(missing){assert.equal(storedBody(f).body,null);continue;}
    const expected=await localCloud(f).query(query());
    assert.equal(expected.coverage.truncated,true);assert.equal(expected.nextPage,null);
    assert.deepEqual(f.store.weekCloud(params(f)),expected);
  }
});
test('a published cloud refreshes availability without reading speeches again',async t=>{
  const f=weekCloudFixture(8);t.after(()=>f.close());await fillWeekCloud(f.store,async()=>f.store.assertWriter());
  const before=f.store.weekCloud(params(f)).availability;
  f.store.enqueue('speeches:2026-10','speeches',{start:'2026-10-01',end:'2026-10-31',offset:0,limit:100},1);
  const fresh=f.store.speechPage({dates:f.dates,from:f.dates[0],to:f.dates.at(-1),language:'en',limit:1}).coverage.availability.text;
  assert.notDeepEqual(fresh,before);
  const {result,statements}=await observed(f.store,()=>f.store.weekCloud(params(f)));
  assert.deepEqual(result.availability,fresh);
  assert(!statements.some(s=>exactMissing.test(s.sql)||selectionAggregate.test(s.sql)||/speech_metadata/.test(s.sql)));
});
