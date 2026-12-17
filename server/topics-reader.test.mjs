import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {projectRecordTopics} from './record-topics.mjs';
import {writeTopicProjection} from './topics-store.mjs';
import {readTopics,topicReaderSettings,topicReaderWorkers} from './topics-reader.mjs';
test('topic reads share two long-lived workers and queue briefly before 503',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topics-reader-')),store=new ActivityStore(dir,{initializeIndexes:true}),defaults={...topicReaderSettings};
 t.after(async()=>{Object.assign(topicReaderSettings,defaults);store.close();await rm(dir,{recursive:true,force:true});});
 store.acquire();store.set('active',1);const id='E-10-2026-000001';writeTopicProjection(store,projectRecordTopics([{id,kind:'question',date:'2026-10-07',titles:{en:'Greece'},members:['42']}]));store.release();
 const read=()=>readTopics(store.filename,'records',new URLSearchParams('ids='+id));
 const results=await Promise.all(Array.from({length:8},read));assert(results.every(r=>r.ready&&r.records[0].id===id),'queued reads succeed instead of failing fast');assert.equal(topicReaderWorkers(),2);
 await read();assert.equal(topicReaderWorkers(),2,'idle workers are reused');
 Object.assign(topicReaderSettings,{queue:1});const full=await Promise.allSettled(Array.from({length:4},read));assert.equal(full.filter(r=>r.status==='fulfilled').length,3);
 assert(full.filter(r=>r.status==='rejected').every(r=>r.reason.status===503&&r.reason.code==='topics_busy'),'only a full queue fails fast');
 await assert.rejects(readTopics(store.filename,'overview',new URLSearchParams('role=bad')),e=>e.status===400);assert.equal((await read()).ready,true,'a rejected query leaves the worker usable');
});
test('overview reads reuse the last response until the projection or coverage changes',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topics-reader-')),store=new ActivityStore(dir,{initializeIndexes:true});
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 const publish=title=>{store.acquire();store.set('active',1);writeTopicProjection(store,projectRecordTopics([{id:'E-10-2026-000001',kind:'question',date:'2026-10-07',titles:{en:title},members:['42']}]));store.release();};
 publish('Greece');
 const read=(role='place')=>readTopics(store.filename,'overview',new URLSearchParams({role,lang:'en'}));
 const first=await read(),again=await read();
 assert.deepEqual(first.items.map(i=>i.id),['GRC']);assert.equal(again,first,'an unchanged token returns the cached response');
 assert.notEqual(await read('topic'),first,'each query has its own entry');
 publish('Portugal');
 const next=await read();assert.notEqual(next,first);assert.deepEqual(next.items.map(i=>i.id),['PRT'],'a new projection replaces the cached response');
 store.acquire();store.set('recordTopicCoverage',{generation:1,referenced:1,read:1,unavailable:0,withSubjects:1});store.release();
 const covered=await read();assert.notEqual(covered,next);assert.equal(covered.coverage.referenced,1,'a coverage change replaces the cached response');
});
test('cached overviews follow projection readiness and the Brussels date',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topics-reader-')),store=new ActivityStore(dir,{initializeIndexes:true});
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 store.acquire();store.set('active',1);writeTopicProjection(store,projectRecordTopics([{id:'E-10-2026-000001',kind:'question',date:'2026-10-07',titles:{en:'Greece'},members:['42']}]));store.release();
 const read=()=>readTopics(store.filename,'overview',new URLSearchParams({role:'place',lang:'en'}));
 assert.equal((await read()).ready,true);
 store.acquire();store.set('active',3);store.set('previous',2);store.release();
 assert.deepEqual(await read(),{ready:false},'an unreadable projection is not served from the cache');
});

test('a live worker switches search results when a projection is republished',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topics-reader-')),store=new ActivityStore(dir,{initializeIndexes:true});
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 const publish=title=>{
  store.acquire();store.set('active',1);
  writeTopicProjection(store,projectRecordTopics([{id:'E-10-2026-000001',kind:'question',date:'2026-10-07',titles:{en:title},members:['42']}]));
  store.release();
 };
 const read=q=>readTopics(store.filename,'search',new URLSearchParams({q}));
 publish('Greece');
 assert.equal((await read('Greece')).results[0].id,'GRC');
 assert.equal((await read('Grée')).results[0].id,'GRC');
 publish('Portugal');
 assert.deepEqual((await read('Greece')).results,[]);
 assert.equal((await read('Portugal')).results[0].id,'PRT');
 await assert.rejects(read('x'.repeat(121)),error=>error.status===400&&error.code==='invalid_query');
});

test('a live worker invalidates warm detail on a new publication of the same source generation',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topics-reader-')),store=new ActivityStore(dir,{initializeIndexes:true});
 t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
 const {rebuildTopicProjection}=await import('./topic-publication.mjs');
 assert(store.acquire());store.set('active',1);
 const id='E-10-2026-000001';
 const insert=store.db.prepare("INSERT INTO items VALUES (1,?,?,'42','written-questions','2026-10-07',?)");
 const put=title=>insert.run('/parliamentary-questions/'+id,id,JSON.stringify({titles:{en:title}}));
 put('Greece');
 await rebuildTopicProjection(store,{cache:null});
 const read=()=>readTopics(store.filename,'detail',new URLSearchParams({key:'place:GRC'}));
 const first=await read(),state=store.get('recordTopicProjection');
 assert.equal(first.total,1);
 assert.deepEqual(await read(),first);
 store.db.prepare('DELETE FROM items').run();
 put('Portugal');
 await rebuildTopicProjection(store,{cache:null});
 const next=store.get('recordTopicProjection');
 assert.equal(next.generation,state.generation);
 assert.notEqual(next.dataGeneration,state.dataGeneration);
 store.set('recordTopicProjection',{...next,builtAt:state.builtAt});
 const updated=await read();
 assert.equal(updated.total,0);
 assert.equal(updated.chart.total,0);
 assert.deepEqual(updated.facets.places,[]);
});
