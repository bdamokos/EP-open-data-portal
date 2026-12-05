import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore,ACTIVITY_SCHEMA_GATES} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {invalidateAmendmentLinks,nextParserUpgradeListSql} from './amendments-store.mjs';
import {discardGenerationBegin} from './generation-begin.mjs';
import {migrateSourceBodies} from './migrate-source-bodies.mjs';
import {prepareIndexes} from './migrate-indexes.mjs';
import {collectSourceBodies,execSourceSchema,sourceBodyGcPending,sourcesIndexedBy} from './source-storage.mjs';

// Fixtures start in the legacy layout and migrate explicitly.
delete process.env.ACTIVITY_SOURCE_LAYOUT;
const at='2026-11-02T02:00:00Z',clock=()=>Date.parse(at),FILE='activities-v1.sqlite';
const open=directory=>{const store=new ActivityStore(directory,{clock});assert(store.acquire());return store;};
const migrate=(activityDirectory,options)=>migrateSourceBodies({activityDirectory,clock,batch:3,log:()=>{},...options});
const layout=db=>db.prepare("SELECT type FROM sqlite_schema WHERE name='sources'").get().type;
const countBodies=db=>db.prepare('SELECT COUNT(*) n FROM source_bodies').get().n;
const bodyId=(db,generation,key)=>db.prepare('SELECT body_id FROM source_rows WHERE generation=? AND key=?').get(generation,key)?.body_id;
const json=JSON.stringify;
const proc='/procedures/2026-0001',report='/documents/A-10-2026-0001',joint='/documents/RC-B10-0001-2026',draft='/documents/PE-0001';
const outcomes='motion-outcomes:MTG-PL-2026-10-13',question='/parliamentary-questions/E-10-2026-000001';
const bodies=(version='')=>({
  [proc]:['procedure',{id:'eli/dl/proc/2026-0001',identifier:'2026-0001',consists_of:[{id:'eli/dl/event/MTG-PL-2026-10-0'+(version?2:1)+'-DEB',activity_date:'2026-10-0'+(version?2:1),had_activity_type:'def/ep-activities/PLENARY_DEBATE'}]}],
  [report]:['document',{identifier:'A-10-2026-0001'+version,work_type:'def/ep-document-types/REPORT_PLENARY',document_date:'2026-10-01',amendmentLinksVersion:1,
    inverse_created_a_realization_of:['https://data.europarl.europa.eu/eli/dl/proc/2026-000'+(version?2:1)]}],
  [joint]:['document',{identifier:'RC-B10-0001-2026',work_type:'def/ep-document-types/RESOLUTION_MOTION_JOINT',document_date:'2026-10-02',
    is_derivative_of:[{id:'https://data.europarl.europa.eu/eli/dl/doc/B-10-2026-000'+(version?2:1)}]}],
  [draft]:['document',{identifier:'PE-0001',work_type:'def/ep-document-types/REPORT_PARLIAMENTARY_COMMITTEE_DRAFT',document_date:'2026-09-01',
    inverse_created_a_realization_of:[{id:'eli/dl/proc/2026-0001'}]}],
  [outcomes]:['motion-outcomes',{decisionsUrl:'https://example.test/'+version,decisionsFetchedAt:at,
    decisions:[{id:'eli/dl/event/MTG-PL-2026-10-13-DEC-1',decided_on_a_realization_of:['eli/dl/doc/A-10-2026-0001'+version]}]}],
  [question]:['document',{identifier:'E-10-2026-000001',work_type:'def/ep-document-types/QUESTION_WRITTEN',document_date:'2026-10-0'+(version?4:3),title_dcterms:{en:'Energy'+version}}],
  'amendment:continuations':['amendment-continuations',{tasks:[{key:'t'+version,kind:'motion-outcomes',sittingId:'MTG-PL-2026-10-13'}],discovery:[],completed:[]}],
  'amendment:list:L1':['amendment-list',{id:'L1',targetDocumentId:'A-10-2026-0001',scopeKey:'A-10-2026-0001',document_date:'2026-10-05'+version}],
  'outside:MTG-1':['outside-speech',{outside:{date:'2026-10-0'+(version?7:6)}}],
});
const put=(store,generation,key,[kind,work],fetched=at)=>store.transaction(()=>store.putSource(generation,key,kind,work,fetched));

function fixture(t) {
  const directory=mkdtempSync(path.join(tmpdir(),'source-storage-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=open(directory);
  try {
    for(const generation of [1,2]) {
      assert.equal(store.beginCycle({batched:false}).generation,generation);
      for(const [key,entry] of Object.entries(bodies(generation===2&&'')))put(store,generation,key,entry);
      // A changed body in the newer generation, and one dropped from it.
      if(generation===2){put(store,2,report,bodies('b')[report]);store.transaction(()=>store.db.prepare('DELETE FROM sources WHERE generation=2 AND key=?').run('outside:MTG-1'));}
      while(store.backfillFastReads(generation)){}
      store.set('questionFileBackfill:'+generation,{version:1});
      store.publish(generation);
    }
    store.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  } finally {store.close();}
  return directory;
}
function clone(t,directory) {
  const copy=mkdtempSync(path.join(tmpdir(),'source-storage-clone-'));
  t.after(()=>rmSync(copy,{recursive:true,force:true}));
  copyFileSync(path.join(directory,FILE),path.join(copy,FILE));
  return copy;
}
const storage=new Set(['sources','source_rows','source_bodies','source_body_gc','sources_legacy']);
// Every projection and the logical source rows, independent of the layout.
function dump(store) {
  const tables=store.db.prepare("SELECT name FROM pragma_table_list WHERE type='table' AND schema='main' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('meta','lease')").all().map(row=>row.name).filter(name=>!storage.has(name));
  const content=Object.fromEntries(tables.map(table=>[table,store.db.prepare(`SELECT * FROM ${table}`).all().map(row=>json(row)).sort()]));
  const meta=Object.fromEntries(store.db.prepare("SELECT key,value FROM meta WHERE key NOT IN ('generationBegin','amendmentMutationRevision','sourceBodyLayout','sourceBodyMigration')").all().map(row=>[row.key,row.value]));
  return {sources:store.db.prepare('SELECT * FROM sources ORDER BY generation,key').all().map(row=>json(row)),content,meta};
}
const sharedCopy=(t,directory)=>{const copy=clone(t,directory);migrate(copy);return copy;};

// The same writes through each path, on both layouts.
function exercise(store,checkpoint) {
  const {db}=store,{generation}=store.beginCycle({batch:2});
  checkpoint('batched begin');
  put(store,generation,report,bodies('c')[report]);
  put(store,generation,proc,bodies('c')[proc],'2026-11-03T00:00:00Z');
  put(store,generation,joint,bodies()[joint]);
  put(store,generation,'outside:MTG-1',bodies('c')['outside:MTG-1']);
  checkpoint('insert and replace');
  store.transaction(()=>{
    db.prepare('UPDATE sources SET body=? WHERE generation=? AND key=?').run(json(bodies('d')[outcomes][1]),generation,outcomes);
    db.prepare('UPDATE sources SET fetched_at=? WHERE generation=? AND key=?').run('2026-11-04T00:00:00Z',generation,question);
    db.prepare('UPDATE sources SET seen=0 WHERE generation=? AND key=?').run(generation,draft);
    db.prepare('UPDATE sources SET body=?,fetched_at=? WHERE generation=? AND key=?').run(json(bodies('d')['amendment:continuations'][1]),'2026-11-05T00:00:00Z',generation,'amendment:continuations');
    db.prepare("UPDATE sources SET kind='document' WHERE generation=? AND key=?").run(generation,'outside:MTG-1');
    db.exec("UPDATE sources SET body=body WHERE key='amendment:continuations'");
  });
  checkpoint('updates');
  assert.ok(store.transaction(()=>invalidateAmendmentLinks(store,generation)).changes>0,'the count matches the cleared markers in both layouts');
  checkpoint('link invalidation');
  store.transaction(()=>{db.prepare('DELETE FROM sources WHERE generation=? AND key=?').run(generation,draft);db.prepare("DELETE FROM fast_read_progress WHERE projection='sources'").run();});
  while(store.backfillFastReads(generation)){}
  checkpoint('delete and replay');
  store.publish(generation);
  checkpoint('publish and prune');
  store.beginCycle({batched:false});
  checkpoint('atomic begin');
}

test('every write path keeps the same projections on both layouts',t=>{
  const directory=fixture(t),dumps={legacy:[],shared:[]};
  for(const [name,copy] of [['legacy',clone(t,directory)],['shared',sharedCopy(t,directory)]]) {
    const store=open(copy);
    try {
      assert.equal(layout(store.db),name==='legacy'?'table':'view');
      exercise(store,label=>dumps[name].push([label,dump(store)]));
    } finally {store.close();}
  }
  for(const [index,[label,expected]] of dumps.legacy.entries())assert.deepEqual(dumps.shared[index],[label,expected],label);
  // Each fixture write shaped a projection, so equal dumps are not equal by absence.
  for(const table of ['source_reads','question_reads','question_frontiers','procedure_event_reads','motion_links','report_procedures','amendment_sitting_references',
    'motion_sitting_summary','continuation_sittings','dossier_documents','committee_document_procedures','mutable_documents'])assert.ok(dumps.legacy.some(([,{content}])=>content[table].length>0),table);
});

test('the offline command fences writers, resumes both directions and preserves rows and projections',t=>{
  const directory=fixture(t);
  let store=open(directory);
  const expected=dump(store);
  try {assert.throws(()=>migrate(directory),/Writer lease is active/);}
  finally {store.close();}
  const stop=Error('interrupted after a committed batch');
  const interrupt=prefix=>({log:(_tag,message)=>{if(message.startsWith(prefix))throw stop;}});
  assert.throws(()=>migrate(directory,interrupt('Copied ')),error=>error===stop);
  store=new ActivityStore(directory,{clock});
  try {
    assert.equal(layout(store.db),'table');
    assert.equal(store.get('sourceBodyMigration').rows,3);
    assert.throws(()=>store.acquire(),/migration is pending/);
    assert.deepEqual(dump(store),expected);
  } finally {store.close();}
  assert.throws(()=>migrate(directory,{reverse:true}),/original direction/);
  assert.throws(()=>migrate(directory,interrupt('Built index ')),error=>error===stop);
  assert.deepEqual(migrate(directory),{finished:true,rows:expected.sources.length});
  assert.deepEqual(migrate(directory),{noop:true});
  assert.equal(prepareIndexes({activityDirectory:directory,clock,log:()=>{}})[0].noop,true);

  store=open(directory);
  try {
    const {db}=store;
    assert.equal(layout(db),'view');
    assert.equal(store.get('sourceBodyLayout'),1);
    assert.deepEqual(dump(store),expected);
    assert.equal(countBodies(db),db.prepare('SELECT COUNT(*) n FROM (SELECT DISTINCT key,kind,body FROM sources)').get().n);
    // Every byte-identical pair across the generations shares one body.
    const same=db.prepare('SELECT a.key FROM sources a JOIN sources b ON b.generation=2 AND b.key=a.key AND b.kind=a.kind AND b.body=a.body WHERE a.generation=1').all().map(row=>row.key);
    assert.ok(same.includes(proc)&&!same.includes(report));
    for(const key of same)assert.equal(bodyId(db,1,key),bodyId(db,2,key),key);
    assert.equal(bodyId(db,1,proc),bodyId(db,2,proc));
    assert.notEqual(bodyId(db,1,report),bodyId(db,2,report));
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='sources' AND name NOT GLOB 'source_view_*'").all(),[]);
    assert.ok(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='trigger' AND tbl_name='source_rows'").get().n>=25);
  } finally {store.close();}

  assert.throws(()=>migrate(directory,{reverse:true,...interrupt('Copied ')}),error=>error===stop);
  const reversing=new ActivityStore(directory,{clock,readOnly:true});
  try {assert.equal(layout(reversing.db),'view');assert.deepEqual(dump(reversing),expected);}
  finally {reversing.close();}
  assert.deepEqual(migrate(directory,{reverse:true}),{finished:true,rows:expected.sources.length});
  assert.deepEqual(migrate(directory,{reverse:true}),{noop:true});
  store=open(directory);
  try {
    const {db}=store;
    assert.equal(layout(db),'table');
    assert.equal(store.get('sourceBodyLayout'),null);
    assert.deepEqual(dump(store),expected);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'source_bod*' OR name GLOB 'source_migration*' OR name GLOB 'source_view*' OR name='source_rows' OR name GLOB 'sqlite_stat*'").all(),[]);
    assert.ok(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='trigger' AND tbl_name='sources'").get().n>=25);
    assert.ok(db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='index' AND tbl_name='sources'").get().n>=12);
  } finally {store.close();}
});

const types="(json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN_PRIORITY' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_ORAL')";
// Statement shapes behind the source indexes, with the index each must use.
const hotQueries=db=>[
  ['sqlite_autoindex_sources_1',"SELECT body FROM sources WHERE generation=? AND key=?",[2,report]],
  ['source_kind_key',"SELECT key,body FROM sources WHERE generation=? AND kind=? ORDER BY key",[2,'document']],
  ['source_identifier',"SELECT key FROM sources WHERE generation=? AND kind='document' AND json_extract(body,'$.identifier')=?",[2,'PE-0001']],
  ['question_window',`SELECT key,body FROM sources WHERE generation=? AND kind='document' AND ${types} ORDER BY json_extract(body,'$.document_date') DESC,key LIMIT 50`,[2]],
  ['amendment_list_date',nextParserUpgradeListSql(db),[2,'￿','￿','￿']],
  ['committee_preparation',`SELECT key,body,fetched_at FROM ${sourcesIndexedBy(db,'committee_preparation')} WHERE generation=? AND kind IN ('procedure','document') AND key>? AND key<=? ORDER BY key LIMIT 1`,[2,'','￿']],
  ['amendment_link_invalidation',`SELECT key value FROM ${sourcesIndexedBy(db,'amendment_link_invalidation')} WHERE generation=? AND json_type(body,'$.amendmentLinksVersion') IS NOT NULL AND kind='document' AND (json_extract(body,'$.work_type') LIKE '%/REPORT_PLENARY' OR json_extract(body,'$.work_type') LIKE '%/RESOLUTION_MOTION' OR json_extract(body,'$.work_type') LIKE '%/RESOLUTION_MOTION_JOINT') ORDER BY key LIMIT 32`,[2]],
  ['committee_list_scope',"SELECT key FROM sources WHERE generation=? AND kind='amendment-list' AND json_extract(body,'$.scopeKey')=?",[2,'A-10-2026-0001']],
  ['amendment_list_target|base_backfill_list_target',"SELECT key FROM sources WHERE generation=? AND kind='amendment-list' AND json_extract(body,'$.targetDocumentId')=?",[2,'A-10-2026-0001']],
  ['outside_source_date',"SELECT key FROM sources WHERE generation=? AND kind='outside-speech' AND json_extract(body,'$.outside.date')=?",[2,'2026-10-06']],
];
for(const shared of [false,true])test(`hot source reads use their index on the ${shared?'shared':'legacy'} layout`,t=>{
  const directory=fixture(t);
  if(shared)migrate(directory);
  const store=open(directory);
  try {
    for(const [index,sql,args] of hotQueries(store.db)) {
      const plan=store.db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join('\n');
      const physical=index==='sqlite_autoindex_sources_1'&&shared?'sqlite_autoindex_source_rows_1':index;
      assert.match(plan,new RegExp(`USING (COVERING )?INDEX (${physical})\\b`),index+'\n'+plan);
      assert.doesNotMatch(plan,/^SCAN (sources|r|b)\b/m,index+'\n'+plan);
      if(shared)assert.match(plan,/USING (INTEGER PRIMARY KEY|INDEX sqlite_autoindex_source_rows_1|INDEX source_row_body)/,index+'\n'+plan);
      store.db.prepare(sql).all(...args);
    }
  } finally {store.close();}
});

test('shared rows reference bodies, and pruning collects only bodies no row keeps',t=>{
  const directory=fixture(t);
  migrate(directory);
  const store=open(directory),{db}=store;
  try {
    // Generation 1 alone held the old report and the outside speech; the
    // rotation prunes it first and copies only references.
    const kept=db.prepare('SELECT COUNT(DISTINCT body_id) n FROM source_rows WHERE generation=2').get().n;
    const cycle=store.beginCycle({batch:1});
    while(sourceBodyGcPending(db))store.transaction(()=>collectSourceBodies(db,1));
    const before=countBodies(db);
    assert.equal(before,kept);
    for(const key of Object.keys(bodies()).filter(key=>key!=='outside:MTG-1'))assert.equal(bodyId(db,cycle.generation,key),bodyId(db,2,key),key);
    // Identical bytes share a body; the same JSON with other bytes does not.
    put(store,cycle.generation,proc,bodies()[proc]);
    assert.equal(countBodies(db),before);
    store.transaction(()=>db.prepare('UPDATE sources SET body=? WHERE generation=? AND key=?').run(json(bodies()[proc][1],null,1),cycle.generation,proc));
    assert.equal(countBodies(db),before+1);
    // The same bytes under another key or kind are kept apart.
    store.transaction(()=>db.prepare('INSERT INTO sources VALUES (?,?,?,?,?,1)').run(cycle.generation,'/procedures/2026-0009','procedure',json(bodies()[proc][1]),at));
    assert.equal(countBodies(db),before+2);
    assert.equal(sourceBodyGcPending(db),false);
    store.publish(cycle.generation);
    while(sourceBodyGcPending(db))store.transaction(()=>collectSourceBodies(db,1));
    // Generations 2 and 3 remain: the reformatted procedure and the copy under another key.
    assert.equal(countBodies(db),before+2);
    store.transaction(()=>store.db.prepare('DELETE FROM sources WHERE generation=? AND key=?').run(cycle.generation,'/procedures/2026-0009'));
    while(sourceBodyGcPending(db))store.transaction(()=>collectSourceBodies(db,1));
    assert.equal(countBodies(db),before+1);
    assert.deepEqual(db.prepare('SELECT body_id FROM source_rows WHERE body_id NOT IN (SELECT id FROM source_bodies)').all(),[]);
    assert.throws(()=>db.prepare("UPDATE sources SET key='x' WHERE generation=2 AND key=?").run(proc),/deleting and inserting/);
  } finally {store.close();}
});

test('collection resumes across commits and protects a reference in a partial working copy',t=>{
  const directory=fixture(t);
  migrate(directory);
  let store=open(directory);
  try {
    const stop=Error('partial generation');
    assert.throws(()=>store.beginCycle({batch:1,pause:()=>{if(bodyId(store.db,3,proc))throw stop;}}),error=>error===stop);
    const original=bodyId(store.db,3,proc);
    store.transaction(()=>{
      store.db.prepare('UPDATE sources SET body=? WHERE generation=2 AND key=?').run('{}',proc);
      store.db.prepare('INSERT INTO source_body_gc VALUES (?) ON CONFLICT DO NOTHING').run(original);
      assert.equal(collectSourceBodies(store.db,1),0);
    });
    store.close();
    store=open(directory);
    const {db}=store,exists=id=>Boolean(db.prepare('SELECT 1 FROM source_bodies WHERE id=?').get(id));
    assert.ok(exists(original));
    while(sourceBodyGcPending(db))store.transaction(()=>collectSourceBodies(db,1));
    assert.ok(exists(original));
    store.transaction(()=>discardGenerationBegin(store));
    assert.equal(store.beginCycle({batch:1}).generation,4);
    assert.equal(bodyId(db,3,proc),undefined);
    while(sourceBodyGcPending(db))store.transaction(()=>collectSourceBodies(db));
    assert.equal(exists(original),false,'discard releases the final reference');
  } finally {store.close();}
});

for(const reverse of [false,true])test(`an in-progress generation resumes across the ${reverse?'reverse':'forward'} swap`,t=>{
  const directory=fixture(t);
  if(reverse)migrate(directory);
  let store=open(directory);
  const stop=Error('partial generation');
  try {
    assert.throws(()=>store.beginCycle({batch:1,pause:()=>{
      if(store.db.prepare('SELECT 1 FROM sources WHERE generation=3').get())throw stop;
    }}),error=>error===stop);
    const partial=store.get('generationBegin');
    store.close();
    migrate(directory,{reverse});
    store=open(directory);
    const state=store.get('generationBegin');
    const logical=plan=>plan.split(',').map(step=>step==='source_rows'?'sources':step).join(',');
    assert.deepEqual({...state,plan:logical(state.plan)},{...partial,plan:logical(partial.plan)});
    assert.equal(store.beginCycle({batch:1}).generation,3);
    assert.equal(store.get('generationBegin'),null);
    assert.deepEqual(store.db.prepare('SELECT key,kind,body,fetched_at FROM sources WHERE generation=3 ORDER BY key').all(),
      store.db.prepare('SELECT key,kind,body,fetched_at FROM sources WHERE generation=2 ORDER BY key').all());
  } finally {store.close();}
});

test('a source index added on the shared layout gets fixed statistics',t=>{
  const directory=fixture(t);
  migrate(directory);
  const store=open(directory),{db}=store;
  try {
    store.transaction(()=>execSourceSchema(db,"CREATE INDEX IF NOT EXISTS source_test_date ON sources(generation,kind,json_extract(body,'$.test')) WHERE kind='document'"));
    assert.equal(db.prepare("SELECT tbl_name FROM sqlite_schema WHERE name='source_test_date'").get().tbl_name,'source_bodies');
    assert.equal(db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='source_test_date'").get().stat,'5000 5000 1');
  } finally {store.close();}
});

test('startup can rebuild each schema gate on the shared layout',async t=>{
  const directory=fixture(t);
  migrate(directory);
  for(const {key,value} of ACTIVITY_SCHEMA_GATES)await t.test(key,()=>{
    const store=open(directory);
    try {store.db.prepare('DELETE FROM meta WHERE key=?').run(key);}
    finally {store.close();}
    assert.equal(prepareIndexes({activityDirectory:directory,clock,log:()=>{}})[0].noop,false);
    const prepared=open(directory);
    try {
      assert.equal(prepared.get(key),value);
      assert.equal(layout(prepared.db),'view');
      assert.deepEqual(prepared.db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name='sources' AND type<>'view' AND name NOT GLOB 'source_view_*'").all(),[]);
    } finally {prepared.close();}
  });
});

test('a busy worker collects a large body queue between dispatches',async t=>{
  const directory=fixture(t);
  migrate(directory);
  const store=open(directory),{db}=store;
  const worker=new ActivityWorker(store,{clock,recoveryMode:'normal',budget:3});
  t.after(()=>{worker.stop();store.close();});
  store.beginCycle();
  const queued=450;
  store.transaction(()=>{
    const insert=db.prepare("INSERT INTO source_bodies(key,kind,body) VALUES ('orphan','document',?)"),enqueue=db.prepare('INSERT INTO source_body_gc VALUES (?)');
    for(let i=0;i<queued;i++)enqueue.run(insert.run('{"n":'+i+'}').lastInsertRowid);
  });
  const before=countBodies(db);
  worker.collectBodyBatch();
  assert.equal(before-countBodies(db),200,'one batch per dispatch is bounded');
  worker.collectBodyBatch();worker.collectBodyBatch();
  assert.equal(sourceBodyGcPending(db),false);
  assert.equal(before-countBodies(db),queued);
});
