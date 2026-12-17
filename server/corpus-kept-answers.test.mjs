import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,readdirSync,readlinkSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {CorpusStore,speechReadState} from './corpus-store.mjs';
import {CorpusReader} from './corpus-reader.mjs';
import {KeptAnswers,closeSpeechReadProbe,retainedSpeechData,retainedSpeechMetadata,retainedWeekSpeechFacts} from './corpus-speeches.mjs';
import {allowSlowCorpusReaders} from './test-support/corpus-reader.mjs';

const at='2026-10-30T10:00:00Z',api='https://data.europarl.europa.eu/api/v2/speeches',website='https://www.europarl.europa.eu/doceo/document/CRE-10-2026-10-20-OTH-9_EN.xml';
function activity(number,{date='2026-10-20',member='42',parent='MTG-PL-'+date+'-PVCRE-ITM-1',role=''}={}) {
  const id=`MTG-PL-${date}-OTH-${number}`;
  return {id:'eli/dl/event/'+id,activity_id:id,activity_date:date,activity_start_date:date+'T10:00:00Z',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',
    inverse_consists_of:['eli/dl/event/'+parent],had_participation:[{had_participant_person:['person/'+member]}],
    recorded_in_a_realization_of:[{id:'eli/dl/doc/CRE-10-'+date+'-OTH-'+number,numbering:number,'api:xmlFragment':{en:`<oralStatements><speech xml:lang="en"><from><person refersTo="person/${member}">Exact Speaker</person>${role}</from><p>Text.</p></speech></oralStatements>`}}]};
}
// Counts worker reads and compares every answer with a fresh read of the store.
function fixture(t) {
  allowSlowCorpusReaders(t);
  const directory=mkdtempSync(path.join(tmpdir(),'kept-answers-')),corpus=path.join(directory,'corpus'),store=new CorpusStore(corpus);store.acquire();
  const old={CORPUS_DIR:process.env.CORPUS_DIR,CORPUS_ENABLED:process.env.CORPUS_ENABLED};
  process.env.CORPUS_DIR=corpus;process.env.CORPUS_ENABLED='on';
  let closed=false;const close=()=>{if(!closed){closed=true;store.close();}};
  t.after(()=>{closeSpeechReadProbe();close();for(const [key,value] of Object.entries(old))value===undefined?delete process.env[key]:process.env[key]=value;rmSync(directory,{recursive:true,force:true});});
  const query=CorpusReader.prototype.query;let reads=0;
  t.mock.method(CorpusReader.prototype,'query',function(...args){reads++;return query.apply(this,args);});
  const check=async(read,fresh,expected)=>{const before=reads,value=await read();assert.equal(JSON.stringify(value),JSON.stringify(fresh()));assert.equal(reads-before,expected);return value;};
  const add=(value,url=api)=>{store.putSpeechMetadata(value,url,at);return value.activity_id;};
  return {directory,corpus,store,close,add,check,
    data:(params,expected)=>check(()=>retainedSpeechData(params),()=>store.speechData(params),expected),
    week:(params,expected)=>check(()=>retainedWeekSpeechFacts(params),()=>store.weekSpeechFacts(params),expected)};
}
test('exact children are read once until a change can reach them, and callers own their copy',async t=>{
  const f=fixture(t),role='<role>Vice-President of the Commission</role>',a=f.add(activity(1)),b=f.add(activity(2,{role}));
  const params={sourceIds:[a,b,'MTG-PL-2026-10-20-OTH-9'],metadataOnly:true,websiteSitting:'2026-10-20'};
  const first=await f.data(params,1);assert.equal(first.records[2].metadata,null,'a missing row stays missing');
  first.records[0].metadata.summary.intervention.speaker.name='Changed by a caller';first.records.length=1;
  const kept=await f.data(params,0);assert(kept.records[1].metadata.speakers[0].roleSource);
  // A speech in an unrelated earlier week advances only the quoted corpus revision.
  f.add(activity(1,{date:'2027-01-19'}));await f.data(params,0);
  // A missing child arrives, and then an import its debate does not list.
  f.add(activity(9),website);assert((await f.data(params,1)).records[2].metadata);await f.data(params,0);
  f.add(activity(10),website);assert.equal((await f.data(params,1)).records.length,4);
  // An earlier speech can supply role evidence for this one.
  f.add(activity(7,{date:'2026-10-06',role}));await f.data(params,1);await f.data(params,0);
  f.store.db.prepare('DELETE FROM speech_metadata WHERE source_id=?').run(a);await f.data(params,1);
  // A projection waiting for repair withholds role evidence everywhere.
  f.store.db.prepare("UPDATE speech_catalog SET fetched_at='2026-01-01' WHERE source_id=?").run(b);
  assert.equal((await f.data(params,1)).records[1].metadata.speakers[0].roleSource.historyComplete,false);
});
test('damaged rows and transcript reads are never kept',async t=>{
  const f=fixture(t),id=f.add(activity(1));
  await f.data({sourceIds:[id],language:'en'},1);await f.data({sourceIds:[id],language:'en'},1);
  assert.equal((await retainedSpeechMetadata(id)).summary.id,id);
  f.store.db.prepare("UPDATE speech_metadata SET body=X'00'").run();
  assert.equal(await retainedSpeechMetadata(id),null);
  await f.data({sourceIds:[id],metadataOnly:true},1);await f.data({sourceIds:[id],metadataOnly:true},1);
});
test('weekly facts are shared until their own week changes, including a sitting without rows',async t=>{
  const f=fixture(t),params={dates:['2026-10-19','2026-10-20']};f.add(activity(1));
  assert.deepEqual((await f.week(params,1)).records.map(row=>row.date),['2026-10-20'],'an incomplete week');
  (await f.week(params,0)).records.length=0;await f.week(params,0);
  f.add(activity(1,{date:'2027-01-19'}));await f.week(params,0);
  f.add(activity(1,{date:'2026-10-19'}));assert.equal((await f.week(params,1)).rows,2);await f.week(params,0);
  f.add(activity(1,{parent:'MTG-PL-2026-10-20-PVCRE-ITM-2'}));assert.deepEqual((await f.week(params,1)).records[1].parentIds,['MTG-PL-2026-10-20-PVCRE-ITM-2']);
});
test('a write between the check and the worker snapshot is filed under the state it was read in',async t=>{
  const f=fixture(t),params={dates:['2026-10-20']};f.add(activity(1));
  const query=CorpusReader.prototype.query;let late=()=>f.add(activity(3));
  t.mock.method(CorpusReader.prototype,'query',async function(...args){late?.();late=null;const result=await query.apply(this,args);f.add(activity(4));return result;},{times:1});
  assert.equal((await retainedWeekSpeechFacts(params)).rows,2);
  assert.equal((await retainedWeekSpeechFacts(params)).rows,3);
});
test('a replaced corpus file is read afresh',async t=>{
  const f=fixture(t),params={dates:['2026-10-20']};f.add(activity(1));
  const copy=path.join(f.directory,'copy');f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');cpSync(f.corpus,copy,{recursive:true});
  await f.week(params,1);
  const other=new CorpusStore(copy);other.db.prepare('DELETE FROM lease').run();other.acquire();
  // Same week revision, different rows: only the file tells them apart.
  other.db.exec('DROP TRIGGER week_cloud_scope_speech_metadata_DELETE');other.db.prepare('DELETE FROM speech_metadata').run();other.close();
  renameSync(f.corpus,f.corpus+'-old');renameSync(copy,f.corpus);
  assert.equal((await retainedWeekSpeechFacts(params)).rows,0);
});
test('state is unknown without the revision triggers or for an impossible date',t=>{
  const f=fixture(t);
  assert(speechReadState(f.store.db,{dates:['2026-10-20']}));
  assert.equal(speechReadState(f.store.db,{dates:['2026-02-31']}),null);assert.equal(speechReadState(f.store.db,{}),null);
  f.store.db.exec('DROP TRIGGER week_cloud_scope_speech_metadata_DELETE');
  assert.equal(speechReadState(f.store.db,{dates:['2026-10-20']}),null,'missing required trigger disables caching');
  f.store.set('weekCloudSchema',1);assert.equal(speechReadState(f.store.db,{dates:['2026-10-20']}),null);
});
test('in-flight corpus replacement cannot cache or coalesce stale rows under the replacement identity',async t=>{
  const f=fixture(t),params={dates:['2026-10-20']};f.add(activity(1));
  const copy=path.join(f.directory,'copy');f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');cpSync(f.corpus,copy,{recursive:true});
  const other=new CorpusStore(copy);other.db.prepare('DELETE FROM lease').run();other.acquire();
  other.putSpeechMetadata(activity(2),api,at);other.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');other.close();
  const origQuery=CorpusReader.prototype.query;let release,entered,gated=false;
  const started=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  t.mock.method(CorpusReader.prototype,'query',async function(...args){
    const result=await origQuery.apply(this,args);
    if(!gated){gated=true;entered();await gate;}
    return result;
  });
  const first=retainedWeekSpeechFacts(params);
  await started;
  f.close();
  renameSync(f.corpus,f.corpus+'-old');renameSync(copy,f.corpus);
  const second=retainedWeekSpeechFacts(params);
  release();
  assert.equal((await first).rows,1,'in-flight read keeps the 1-row result it read from the original corpus');
  assert.equal((await second).rows,2,'replacement file read does not coalesce with or receive stale pre-replacement rows');
  assert.equal((await retainedWeekSpeechFacts(params)).rows,2,'subsequent read stays on the replacement rows');
});
test('in-flight corpus replacement does not coalesce uncacheable corpora either',async t=>{
  const f=fixture(t),params={dates:['2026-10-20']};f.add(activity(1));
  f.store.db.exec('DROP TRIGGER week_cloud_scope_speech_metadata_DELETE');
  const copy=path.join(f.directory,'copy');f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');cpSync(f.corpus,copy,{recursive:true});
  const other=new CorpusStore(copy);other.db.prepare('DELETE FROM lease').run();other.acquire();
  other.putSpeechMetadata(activity(2),api,at);other.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');other.close();
  const origQuery=CorpusReader.prototype.query;let release,entered,gated=false;
  const started=new Promise(resolve=>{entered=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  t.mock.method(CorpusReader.prototype,'query',async function(...args){
    const result=await origQuery.apply(this,args);
    if(!gated){gated=true;entered();await gate;}
    return result;
  });
  const first=retainedWeekSpeechFacts(params);
  await started;
  f.close();
  renameSync(f.corpus,f.corpus+'-old');renameSync(copy,f.corpus);
  const second=retainedWeekSpeechFacts(params);
  release();
  assert.equal((await first).rows,1);
  assert.equal((await second).rows,2,'uncacheable replacement file still gets a distinct in-flight key');
});
test('crossing an evidence revision digit width invalidates kept speech data',async t=>{
  const f=fixture(t),role='<role>Vice-President of the Commission</role>',a=f.add(activity(1,{role}));
  f.store.set('speechReadRevision',9);
  const params={sourceIds:[a],metadataOnly:true};
  await f.data(params,1);
  assert.equal((await f.data(params,0)).records[0].metadata.speakers[0].roleSource.evidenceRevision,9);
  // Same width (8 -> 9) reuses; width change (9 -> 10) invalidates so page sizing matches a fresh read.
  f.store.set('speechReadRevision',10);
  const next=await f.data(params,1);
  assert.equal(next.records[0].metadata.speakers[0].roleSource.evidenceRevision,10);
});
test('disabling or deleting the corpus closes the idle read probe',async t=>{
  const f=fixture(t);f.add(activity(1));
  await f.week({dates:['2026-10-20']},1);
  f.close();
  rmSync(f.corpus,{recursive:true,force:true});
  assert.deepEqual(await retainedWeekSpeechFacts({dates:['2026-10-20']}),{records:[]});
  if(process.platform==='linux') {
    const open=readdirSync('/proc/self/fd').map(fd=>{try{return readlinkSync('/proc/self/fd/'+fd);}catch{return '';}});
    assert.equal(open.some(target=>target.includes(f.corpus)),false,'no file descriptor remains open to the deleted corpus');
  }
});
test('kept answers stay within their entry and byte limits, dropping the least recently used',()=>{
  const kept=new KeptAnswers({maxEntries:2,maxBytes:100});
  kept.set('a','1','x');kept.set('b','1','x');assert.equal(kept.get('a','1'),'x');kept.set('c','1','x');
  assert.equal(kept.get('b','1'),null);assert.equal(kept.get('a','1'),'x');
  kept.set('d','1','x'.repeat(40));assert.deepEqual([...kept.entries.keys()],['a','d']);
  kept.set('e','1','x'.repeat(60));assert.equal(kept.get('e','1'),null);
  assert.equal(kept.get('a','2'),null);assert.equal(kept.entries.size,1);assert.equal(kept.bytes,84);
});
