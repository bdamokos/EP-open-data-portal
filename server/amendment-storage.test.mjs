import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore,ACTIVITY_SCHEMA_GATES} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {amendmentById,amendmentContributors,amendmentsPage,saveAmendmentRows} from './amendments-store.mjs';
import {amendmentBodyGcPending,amendmentRowWriter,collectAmendmentBodies} from './amendment-storage.mjs';
import {discardGenerationBegin} from './generation-begin.mjs';
import {migrateAmendmentBodies} from './migrate-amendment-bodies.mjs';
import {migrateSourceBodies} from './migrate-source-bodies.mjs';
import {prepareIndexes} from './migrate-indexes.mjs';

const clock=()=>Date.parse('2026-11-02T02:00:00Z');
const target='A-10-2026-0001',date='2026-10-13',revision='amendmentMutationRevision';
const id=number=>target+'-AM-'+number;
const record=(number,extra={})=>({id:id(number),number,targetDocumentId:target,date,documentDate:date,proposerDate:date,
  procedureIds:['2026-0001'],authors:[{personId:'42',status:'resolved'}],language:'en',gaps:[],
  variants:[{documentDate:date,authors:[{personId:'43',status:'resolved'}]}],...extra});
const body=number=>JSON.stringify(record(number));
const bodyId=(db,generation,number)=>db.prepare('SELECT body_id FROM amendment_rows WHERE generation=? AND id=?').get(generation,id(number))?.body_id;
const countBodies=db=>db.prepare('SELECT COUNT(*) n FROM amendment_bodies').get().n;
const layout=db=>db.prepare("SELECT type FROM sqlite_schema WHERE name='amendments'").get().type;
const open=directory=>{const store=new ActivityStore(directory,{clock});assert(store.acquire());return store;};
const migrate=(activityDirectory,options)=>migrateAmendmentBodies({activityDirectory,clock,batch:2,log:()=>{},...options});
const projected=['amendment_contributors','amendment_read_flags','amendment_page_reads','amendment_target_reads','amendment_procedure_targets','fast_read_progress'];
const snapshot=store=>({
  rows:store.db.prepare('SELECT * FROM amendments ORDER BY generation,id').all(),
  projections:Object.fromEntries(projected.map(table=>[table,store.db.prepare(`SELECT * FROM ${table}`).all().map(row=>JSON.stringify(row)).sort()])),
  revision:store.get(revision),
  status:store.status().amendments,
  page:amendmentsPage(store,{document:target}),
  filtered:amendmentsPage(store,{document:target,member:'42',procedure:'2026-0001'}),
  amendment:amendmentById(store,{document:target,id:id(1)}),
  contributors:amendmentContributors(store,{procedures:['2026-0001']}),
});
function fixture(t) {
  const directory=mkdtempSync(path.join(tmpdir(),'amendment-storage-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=open(directory),{db}=store;
  try {
    const put=amendmentRowWriter(db);
    for(const generation of [1,2]) {
      assert.equal(store.beginCycle({batched:false}).generation,generation);
      store.transaction(()=>{
        if(generation===2)db.prepare('DELETE FROM amendments WHERE generation=? AND id=?').run(generation,id(4));
        put(generation,id(1),target,date,'unavailable',body(1));
        put(generation,id(2),target,date,'unavailable',body(2)+(generation===2?'\n':''));
        // Identical text under a different ID is outside the sharing rule.
        put(generation,id(3),target,date,'unavailable',body(1));
        if(generation===1)put(generation,id(4),target,date,'unavailable',body(4));
        db.prepare('INSERT OR REPLACE INTO amendment_targets VALUES (?,?,?)').run(generation,target,JSON.stringify({id:target,procedureIds:['2026-0001']}));
      });
      while(store.backfillFastReads(generation)){}
      store.set('questionFileBackfill:'+generation,{version:1});
      store.publish(generation);
    }
    return {directory,expected:snapshot(store)};
  } finally {store.close();}
}

test('the offline command fences writers, resumes both directions and preserves reads and projections',t=>{
  const {directory,expected}=fixture(t),locked=open(directory);
  try {assert.throws(()=>migrate(directory),/Writer lease is active/);}
  finally {locked.close();}
  const stop=Error('interrupted after a committed batch');
  const interrupt={log:(_prefix,message)=>{if(message.startsWith('Copied '))throw stop;}};
  assert.throws(()=>migrate(directory,interrupt),error=>error===stop);
  const interrupted=new ActivityStore(directory,{clock});
  try {
    assert.equal(layout(interrupted.db),'table');
    assert.equal(interrupted.get('amendmentBodyMigration').rows,2);
    assert.deepEqual(interrupted.get('amendmentBodyMigration').cursor,[id(1),2]);
    assert.throws(()=>interrupted.acquire(),/migration is pending/);
    assert.deepEqual(snapshot(interrupted),expected);
  } finally {interrupted.close();}
  assert.throws(()=>migrate(directory,{reverse:true}),/original direction/);
  assert.deepEqual(migrate(directory),{finished:true,rows:7});
  assert.deepEqual(migrate(directory),{noop:true});

  const preparation=()=>prepareIndexes({activityDirectory:directory,clock,log:()=>{}})[0];
  assert.equal(preparation().noop,true);
  const shared=open(directory);
  try {
    const {db}=shared;
    assert.equal(layout(db),'view');
    assert.equal(shared.get('amendmentBodyLayout'),1);
    assert.deepEqual(snapshot(shared),expected);
    assert.equal(countBodies(db),5);
    assert.equal(bodyId(db,1,1),bodyId(db,2,1));
    assert.notEqual(bodyId(db,1,1),bodyId(db,2,3));
    assert.notEqual(bodyId(db,1,2),bodyId(db,2,2));
    assert.throws(()=>db.prepare('DELETE FROM amendments').run(),/view/);
    assert.deepEqual(db.prepare('SELECT body_id FROM amendment_rows WHERE body_id NOT IN (SELECT id FROM amendment_bodies)').all(),[]);
    for(const [where,key] of [
      ['generation=2 AND id=?','sqlite_autoindex_amendment_rows_1'],
      ['generation=2 AND target=? ORDER BY date DESC,id','amendment_target'],
      ['generation=2 AND outcome=? ORDER BY date DESC,id','amendment_outcome'],
    ]) {
      const plan=db.prepare('EXPLAIN QUERY PLAN SELECT body FROM amendments WHERE '+where).all(target).map(row=>row.detail).join('\n');
      assert.match(plan,new RegExp('SEARCH r USING INDEX '+key));
      assert.match(plan,/SEARCH b USING INTEGER PRIMARY KEY/);
      assert.doesNotMatch(plan,/SCAN |TEMP B-TREE/);
    }
    const pagePlan=db.prepare(`EXPLAIN QUERY PLAN SELECT source.body FROM (
      SELECT generation,id,date,target,number FROM amendment_page_reads WHERE generation=2 AND target=? ORDER BY date DESC,target,number,id LIMIT 20
    ) page JOIN amendments source ON source.generation=page.generation AND source.id=page.id`).all(target).map(row=>row.detail).join('\n');
    assert.match(pagePlan,/SEARCH amendment_page_reads USING COVERING INDEX amendment_page_target/);
    assert.match(pagePlan,/SEARCH r USING INDEX sqlite_autoindex_amendment_rows_1/);
    assert.match(pagePlan,/SEARCH b USING INTEGER PRIMARY KEY/);
  } finally {shared.close();}

  assert.throws(()=>migrate(directory,{reverse:true,...interrupt}),error=>error===stop);
  const reversing=new ActivityStore(directory,{clock,readOnly:true});
  try {assert.equal(layout(reversing.db),'view');assert.deepEqual(snapshot(reversing),expected);}
  finally {reversing.close();}
  assert.deepEqual(migrate(directory,{reverse:true}),{finished:true,rows:7});
  assert.deepEqual(migrate(directory,{reverse:true}),{noop:true});
  const restored=open(directory);
  try {
    assert.equal(layout(restored.db),'table');
    assert.equal(restored.get('amendmentBodyLayout'),null);
    assert.deepEqual(snapshot(restored),expected);
    assert.deepEqual(restored.db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'amendment_bod*' OR name GLOB 'amendment_migration*' OR name='amendment_rows'").all(),[]);
    restored.db.prepare('UPDATE amendments SET body=? WHERE generation=2 AND id=?').run(JSON.stringify(record(8)),id(1));
    assert.equal(restored.db.prepare('SELECT number FROM amendment_page_reads WHERE generation=2 AND id=?').get(id(1)).number,8);
  } finally {restored.close();}
});

test('contributor body probes follow distinct page IDs and committee filtering precedes pagination in both layouts',t=>{
  const {directory}=fixture(t),options={procedures:['2026-0001','2026-0002'],limit:1};
  const read=store=>{
    const {db}=store,prepare=db.prepare.bind(db),plans=[],details=[],filters=[];
    db.function('detail_probe',(id,value)=>{details.push(id);return value;});
    db.function('committee_probe',(id,value)=>{filters.push(id);return value;});
    t.mock.method(db,'prepare',sql=>{
      if(sql.includes('FROM amendment_contributors contributor')){
        const committee=sql.includes("'$.committees'");
        plans.push(prepare('EXPLAIN QUERY PLAN '+sql).all(2,JSON.stringify(options.procedures),2,0,...(committee?['IMCO']:[])).map(row=>row.detail).join('\n'));
        sql=sql.replace("json_each(amendment.body,'$.committees')","json_each(committee_probe(amendment.id,amendment.body),'$.committees')");
      }
      if(sql.includes('FROM json_each(?) ids CROSS JOIN amendments')){
        const plan=prepare('EXPLAIN QUERY PLAN '+sql).all('[]',2).map(row=>row.detail).join('\n');
        assert.match(plan,/SEARCH (?:amendment|r) USING INDEX .* \(generation=\? AND id=\?\)/);
        if(layout(db)==='view')assert.match(plan,/SEARCH b USING INTEGER PRIMARY KEY/);
        sql=sql.replace("json_extract(amendment.body,'$.targetDocumentId')","detail_probe(amendment.id,json_extract(amendment.body,'$.targetDocumentId'))");
      }
      return prepare(sql);
    });
    const first=amendmentContributors(store,options);
    assert.deepEqual(details.splice(0),[id(1)],'two contributors including the lookahead share one body');
    const second=amendmentContributors(store,{...options,offset:first.next});
    assert.deepEqual(details.splice(0),[id(1),id(2)]);
    const committee=amendmentContributors(store,{...options,committee:'IMCO'});
    assert.deepEqual(filters.sort(),[id(1),id(2),id(3)]);
    assert.deepEqual(details.splice(0),[id(2)]);
    assert.equal(first.next,1);
    assert.notEqual(first.items[0].personId,second.items[0].personId);
    assert.equal(committee.items[0].id,id(2));assert.equal(committee.next,1);
    const last=amendmentContributors(store,{...options,committee:'IMCO',offset:committee.next});
    assert.equal(last.next,null);assert.equal(last.truncated,false);
    assert.deepEqual([committee,last].map(p=>p.items[0].personId),['42','43']);
    assert.equal(plans.length,4);
    if(layout(db)==='view'){
      assert.match(plans[0],/COVERING INDEX sqlite_autoindex_amendment_rows_1 \(generation=\? AND id=\?\)/);
      assert.doesNotMatch(plans[0],/SEARCH b USING INTEGER PRIMARY KEY/);
      assert.equal([...plans[2].matchAll(/SEARCH b USING INTEGER PRIMARY KEY/g)].length,1);
    }
    return JSON.stringify({first,second,committee,last});
  };
  const legacy=open(directory);
  let expected;
  try {
    legacy.transaction(()=>amendmentRowWriter(legacy.db)(2,id(2),target,date,'unavailable',JSON.stringify(record(2,{committees:[{code:'IMCO'}],procedureIds:options.procedures}))));
    expected=read(legacy);
  }finally{legacy.close();}
  migrate(directory);
  const shared=open(directory);
  try {assert.equal(read(shared),expected);}finally{shared.close();}
});

for(const shared of [false,true])test(`the ${shared?'shared':'legacy'} contributor page reads target metadata and checks revision conflicts per row`,t=>{
  const directory=mkdtempSync(path.join(tmpdir(),'amendment-details-'));
  if(shared) {
    open(directory).close();
    migrate(directory);
    migrateSourceBodies({activityDirectory:directory,clock,log:()=>{}});
  }
  const store=open(directory),{db}=store;
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const {generation}=store.beginCycle(),procedureIds=['2026-0002','2026-0001'],source={url:'https://example.org/list',fetchedAt:date};
  const revisionList='LIBE-AM-123457',revisionId='committee:'+revisionList+':1';
  store.transaction(()=>{
    const put=amendmentRowWriter(db);
    const saveTarget=meta=>db.prepare('INSERT INTO amendment_targets VALUES (?,?,?)').run(generation,meta.id,
      JSON.stringify({proposerComplete:true,procedureIds,gaps:[],...meta}));
    saveTarget({id:target,listProjectionVersion:3});
    for(let i=1;i<=2001;i++)put(generation,id(i),target,date,'unavailable',JSON.stringify(record(i,{
      procedureIds,variants:[],proposerSource:source,tabling:{date:i===1?'2026-10-14':date},
    })));
    for(const listId of ['LIBE-AM-123456',revisionList]) {
      const key='committee:'+listId,countConflict=listId===revisionList;
      const meta={id:key,scope:'committee',committeeProjectionVersion:1,targetDocumentId:'LIBE-PR-123456',listId};
      saveTarget({...meta,gaps:countConflict?['Linked list revisions require distinct-amendment reconciliation.']:[]});
      const row=record(1,{...meta,id:key+':1',variants:[],procedureIds,countConflict,metadataSource:source});
      put(generation,row.id,key,date,'unavailable',JSON.stringify(row));
    }
  });
  const queries=[{},{offset:2000},{asOf:date,offset:2000},{scope:'committee',limit:1}];
  const read=query=>amendmentContributors(store,{procedures:procedureIds,...query});
  assert(!store.fastReadsReady(generation,'amendments'));
  const expected=queries.map(read);
  assert.equal(expected[0].next,2000);
  assert.deepEqual(expected[1].items.map(item=>item.countConflict),[0,0,1]);
  assert.equal(expected[2].items.length,2);
  while(store.backfillFastReads(generation)){}
  const reads=new Set();
  db.function('observe_detail',(id,body)=>{reads.add(id);return body;});
  db.exec('CREATE TEMP VIEW amendments AS SELECT generation,id,target,date,outcome,observe_detail(id,body) AS body FROM main.amendments');
  for(const [i,query] of queries.entries()) {
    reads.clear();
    assert.equal(JSON.stringify(read(query)),JSON.stringify(expected[i]));
    assert.deepEqual(reads,new Set(i===0?[]:[revisionId]),'only the disputed list needs its body, including lookahead');
  }
});

for(const shared of [false,true])test(`the ${shared?'shared':'legacy'} contributor cache is bounded and follows the read snapshot`,t=>{
  const {directory}=fixture(t),procedure='2026-0020',wideProcedure='2026-0021';
  const count=4097,first=10000,later='2026-10-14',options={procedures:[procedure]};
  const seeded=open(directory);
  try {
    const put=amendmentRowWriter(seeded.db);
    const save=(generation,number,extra)=>put(generation,id(number),target,date,'unavailable',JSON.stringify(record(number,{
      procedureIds:[procedure],variants:[],...extra,
    })));
    seeded.transaction(()=>{
      save(1,first,{targetDocumentId:'A-10-2025-0001'});
      for(let index=0;index<count;index++)save(2,first+index,index===0?{countConflict:true,tabling:{date:later}}:{});
      const wideTarget='T'.repeat(600_000);
      for(const personId of ['51','52'])save(2,Number(personId),{
        targetDocumentId:wideTarget,procedureIds:[wideProcedure],authors:[{personId,status:'resolved'}],
      });
    });
  }finally{seeded.close();}
  if(shared) {
    migrate(directory,{batch:500});
    migrateSourceBodies({activityDirectory:directory,clock,log:()=>{}});
  }
  const writer=open(directory),reader=new ActivityStore(directory,{clock,readOnly:true});
  try {
    const prepare=reader.db.prepare.bind(reader.db),probes=[];
    reader.db.function('detail_probe',(id,value)=>{probes.push(id);return value;});
    t.mock.method(reader.db,'prepare',sql=>prepare(sql.replace(
      "json_extract(amendment.body,'$.targetDocumentId')",
      "detail_probe(amendment.id,json_extract(amendment.body,'$.targetDocumentId'))",
    )));
    const read=extra=>amendmentContributors(reader,{...options,...extra});
    const uncached=extra=>amendmentContributors(writer,{...options,...extra});
    const firstPage=read();
    assert.equal(firstPage.next,2000);
    assert.equal(firstPage.truncated,true);
    assert.equal(firstPage.items[0].countConflict,1);
    assert.equal(JSON.stringify(firstPage),JSON.stringify(uncached()));
    assert.equal(probes.splice(0).length,2001);
    firstPage.items[0].procedureIds.push('changed response');
    assert.equal(JSON.stringify(read()),JSON.stringify(uncached()));
    assert.deepEqual(probes.splice(0),[]);
    assert.equal(read({asOf:date,limit:1}).items[0].id,id(first+1));
    assert.deepEqual(probes.splice(0),[]);

    const secondOptions={offset:2000,limit:2095},secondPage=read(secondOptions);
    assert.equal(secondPage.next,4095);
    assert.equal(JSON.stringify(secondPage),JSON.stringify(uncached(secondOptions)));
    assert.equal(probes.splice(0).length,2095);
    read({limit:1}); // Refresh the first two IDs before inserting the 4,097th.
    const last=read({offset:4095,limit:2});
    assert.equal(last.next,null);
    assert.equal(last.truncated,false);
    assert.deepEqual(probes.splice(0),[id(first+4096)]);
    read({limit:1});
    assert.deepEqual(probes.splice(0),[]);
    read({offset:3,limit:1});
    assert.deepEqual(probes.splice(0),[id(first+3)],'the least recently used ID was evicted');

    const wide={procedures:[wideProcedure],member:'51'};
    read(wide);
    read({...wide,member:'52'});
    assert.deepEqual(probes.splice(0),[id(51),id(52)]);
    read(wide);
    assert.deepEqual(probes.splice(0),[id(51)],'the byte cap evicts large metadata below the entry cap');

    const one={limit:1,member:'42'};
    const changed='A-10-2026-0002';
    reader.readSnapshot(()=>{
      assert.equal(read(one).items[0].targetDocumentId,target);
      writer.transaction(()=>amendmentRowWriter(writer.db)(2,id(first),target,date,'unavailable',JSON.stringify(record(first,{
        procedureIds:[procedure],variants:[],targetDocumentId:changed,
      }))));
      assert.equal(read(one).items[0].targetDocumentId,target,'the open read snapshot retains the old revision');
    });
    assert.equal(read(one).items[0].targetDocumentId,changed);
    const mutation=writer.get(revision);
    writer.set('active',1);
    assert.equal(writer.get(revision),mutation);
    assert.equal(read(one).items[0].targetDocumentId,'A-10-2025-0001','a generation switch alone invalidates the cache');
  }finally{reader.close();writer.close();}
});

for(const shared of [false,true])test(`repeated ${shared?'shared':'legacy'} document pages reuse only raw rows from the same revision`,t=>{
  const {directory}=fixture(t);
  if(shared)migrate(directory);
  const writer=open(directory),reader=new ActivityStore(directory,{clock,readOnly:true});
  try {
    const prepare=reader.db.prepare.bind(reader.db);let reads=0;
    t.mock.method(reader.db,'prepare',sql=>{
      if(sql.startsWith('SELECT source.body FROM (SELECT generation,id,date,target,number FROM amendment_page_reads'))reads++;
      return prepare(sql);
    });
    const read=options=>reader.readSnapshot(()=>amendmentsPage(reader,{document:target,...options}));
    const first=read({limit:500});
    first.items[0].authors.length=0;
    const options={document:target,limit:500,language:'fr'};
    assert.equal(JSON.stringify(read(options)),JSON.stringify(amendmentsPage(writer,options)));
    assert.equal(reads,1);
    writer.transaction(()=>amendmentRowWriter(writer.db)(2,id(1),target,date,'unavailable',JSON.stringify(record(1,{authors:[{personId:'99',status:'resolved'}]}))));
    assert.equal(read(options).items[0].authors[0].personId,'99');assert.equal(reads,2);
    assert.equal(read({...options,offset:2}).items[0].id,id(2));assert.equal(reads,3);
  }finally{reader.close();writer.close();}
});

for(const batched of [false,true])test(`shared ${batched?'batched':'atomic'} rotation and later writes store only new bodies`,t=>{
  const {directory}=fixture(t);
  migrate(directory);
  const store=open(directory),{db}=store;
  try {
    const before=store.get(revision),pauses=[];
    const cycle=store.beginCycle({batched,batch:1,pause:ms=>pauses.push(ms)});
    assert.equal(cycle.generation,3);
    if(batched)assert.ok(pauses.length>5);
    assert.ok(store.get(revision)>=before+3);
    assert.ok(store.fastReadsReady(3,'amendments'));
    for(const number of [1,2,3])assert.equal(bodyId(db,2,number),bodyId(db,3,number));
    assert.equal(countBodies(db),3,'prune collects just the two bodies unique to generation 1');
    for(const table of projected) {
      const rows=generation=>db.prepare(`SELECT * FROM ${table} WHERE generation=?`).all(generation).map(({generation,...row})=>JSON.stringify(row)).sort();
      assert.deepEqual(rows(3),rows(2),table);
    }
    // Both formats have the same decoded fields, but only identical bytes share storage.
    const raw=body(2)+'\n';
    store.transaction(()=>amendmentRowWriter(db)(3,id(2),target,date,'adopted',raw));
    assert.equal(countBodies(db),3);
    store.transaction(()=>amendmentRowWriter(db)(3,id(2),target,date,'adopted',body(2)));
    assert.equal(countBodies(db),4);
    const changed=record(2,{number:12,authors:[{personId:'99',status:'resolved'}]});
    saveAmendmentRows(store,3,{id:target,date},[changed],{gaps:[]});
    assert.notEqual(bodyId(db,2,2),bodyId(db,3,2));
    const written=countBodies(db);
    assert.equal(db.prepare('SELECT number FROM amendment_page_reads WHERE generation=3 AND id=?').get(id(2)).number,12);
    assert.ok(db.prepare('SELECT 1 FROM amendment_contributors WHERE generation=3 AND amendment_id=? AND person_id=?').get(id(2),'99'));
    assert.ok(written>=4);
    const same=db.prepare('SELECT body FROM amendments WHERE generation=3 AND id=?').get(id(2)).body;
    store.transaction(()=>amendmentRowWriter(db)(3,id(2),target,date,'adopted',same));
    assert.equal(countBodies(db),written,'changing a scalar alone keeps the body');
    assert.equal(db.prepare('SELECT outcome FROM amendment_page_reads WHERE generation=3 AND id=?').get(id(2)).outcome,'adopted');
  } finally {store.close();}
});

test('collection resumes across commits and protects a reference in a partial working copy',t=>{
  const {directory}=fixture(t);
  migrate(directory);
  let store=open(directory);
  try {
    const stop=Error('partial generation');
    assert.throws(()=>store.beginCycle({batch:1,pause:()=>{
      if(bodyId(store.db,3,1))throw stop;
    }}),error=>error===stop);
    const original=bodyId(store.db,3,1);
    const extra=[];
    store.transaction(()=>{
      const put=amendmentRowWriter(store.db);
      put(2,id(1),target,date,'unavailable',body(5));
      for(const number of [5,6]) {
        put(2,id(number),target,date,'unavailable',body(number));
        extra.push(bodyId(store.db,2,number));
      }
      store.db.prepare('DELETE FROM amendment_rows WHERE generation=2 AND id IN (?,?)').run(id(5),id(6));
      // Reusing a queued candidate before collection must be safe too.
      store.db.prepare('INSERT INTO amendment_body_gc VALUES (?)').run(original);
      assert.equal(collectAmendmentBodies(store.db,1),0);
    });
    store.close();
    store=open(directory);
    const {db}=store,exists=bodyId=>Boolean(db.prepare('SELECT 1 FROM amendment_bodies WHERE id=?').get(bodyId));
    assert.ok(exists(original));
    assert.ok(extra.every(exists));
    assert.equal(amendmentBodyGcPending(db),true);
    assert.equal(store.transaction(()=>collectAmendmentBodies(db,1)),1);
    assert.equal(extra.filter(exists).length,1);
    assert.equal(store.transaction(()=>collectAmendmentBodies(db)),1);
    assert.equal(amendmentBodyGcPending(db),false);
    assert.ok(exists(original));
    store.transaction(()=>discardGenerationBegin(store));
    assert.equal(store.beginCycle({batch:1}).generation,4);
    assert.equal(bodyId(db,3,1),undefined);
    assert.equal(exists(original),false,'discard releases the final reference');
  } finally {store.close();}
});

for(const reverse of [false,true])test(`an in-progress generation resumes across the ${reverse?'reverse':'forward'} swap`,t=>{
  const {directory}=fixture(t);
  if(reverse)migrate(directory);
  let store=open(directory);
  const stop=Error('partial generation');
  try {
    assert.throws(()=>store.beginCycle({batch:1,pause:()=>{
      if(store.db.prepare('SELECT 1 FROM amendments WHERE generation=3').get())throw stop;
    }}),error=>error===stop);
    const partial=store.get('generationBegin');
    const before=store.get(revision);
    store.close();
    migrate(directory,{reverse});
    store=open(directory);
    const state=store.get('generationBegin');
    const logical=plan=>plan.split(',').map(step=>step==='amendment_rows'?'amendments':step).join(',');
    assert.deepEqual({...state,plan:logical(state.plan)},{...partial,plan:logical(partial.plan)});
    assert.equal(store.get(revision),before);
    assert.equal(store.beginCycle({batch:1}).generation,3);
    assert.equal(store.get('generationBegin'),null);
    // Two remaining rows, the copied target, and one invalidation for the old projections.
    assert.equal(store.get(revision),before+4);
    assert.deepEqual(store.db.prepare('SELECT id,body FROM amendments WHERE generation=3 ORDER BY id').all(),
      store.db.prepare('SELECT id,body FROM amendments WHERE generation=2 ORDER BY id').all());
  } finally {store.close();}
});

test('startup can rebuild each schema gate on the shared layout',async t=>{
  const {directory}=fixture(t);
  migrate(directory);
  for(const {key,value} of ACTIVITY_SCHEMA_GATES)await t.test(key,()=>{
    const store=open(directory);
    try {store.db.prepare('DELETE FROM meta WHERE key=?').run(key);}
    finally {store.close();}
    assert.equal(prepareIndexes({activityDirectory:directory,clock,log:()=>{}})[0].noop,false);
    const prepared=open(directory);
    try {assert.equal(prepared.get(key),value);assert.equal(layout(prepared.db),'view');}
    finally {prepared.close();}
  });
});

test('a busy worker collects a large body queue between dispatches, not once per run',async t=>{
  const {directory}=fixture(t);
  migrate(directory);
  const store=open(directory),{db}=store;
  const worker=new ActivityWorker(store,{clock,recoveryMode:'normal',budget:3});
  t.after(()=>{worker.stop();store.close();});
  const {generation}=store.beginCycle();
  const before=countBodies(db),queued=450;
  store.transaction(()=>{
    const insert=db.prepare('INSERT INTO amendment_bodies(body) VALUES (?)'),enqueue=db.prepare('INSERT INTO amendment_body_gc VALUES (?)');
    for(let i=0;i<queued;i++)enqueue.run(insert.run(body(1000+i)).lastInsertRowid);
  });
  for(let i=0;i<3;i++)store.enqueue(generation,'/busy/'+i,'document',{endpoint:'/busy/'+i},120);
  const dispatched=[];
  worker.task=async task=>{dispatched.push(task.key);worker.requests++;store.finishTask(task);};
  store.release();await worker.runIteration();
  assert.equal(dispatched.length,3,'the run stays busy for its whole budget');
  assert.equal(amendmentBodyGcPending(db),false);
  assert.equal(countBodies(db),before);
});
