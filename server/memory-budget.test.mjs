import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {InsightViewCache} from './insights-view-cache.mjs';
import {memoryBudgetStatus,setMemoryBudgetForTest} from './memory-budget.mjs';

async function directory(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'memory-budget-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}
const text='x'.repeat(64*1024);
const age=async(dir,key,seconds)=>{const at=new Date(Date.now()-seconds*1000);await fs.utimes(path.join(dir,key+'.json'),at,at);};

test('views share the budget once on disk; an evicted view is read back from disk',async t=>{
  setMemoryBudgetForTest(100*1024);t.after(()=>setMemoryBudgetForTest(32*1024*1024));
  const dir=await directory(t),views=new InsightViewCache({directory:dir}),other=new InsightViewCache({directory:dir});
  const a=views.key(['a']),b=other.key(['b']);
  await views.save(a,{text,id:'a'});
  assert.equal(memoryBudgetStatus().entries,1);
  await other.save(b,{text,id:'b'});
  assert.equal(views.cache.has(a),false);
  assert.equal(memoryBudgetStatus().entries,1);
  assert.equal((await views.stored(a)).value.id,'a');
  assert.equal(other.cache.has(b),false);
});

test('a view that never reached disk stays outside the budget',async t=>{
  setMemoryBudgetForTest(100*1024);t.after(()=>setMemoryBudgetForTest(32*1024*1024));
  const dir=await directory(t),memoryOnly=new InsightViewCache({directory:dir,writable:false}),views=new InsightViewCache({directory:dir});
  const a=memoryOnly.key(['memory-only']);
  await memoryOnly.save(a,{text,id:'a'});
  for(let i=0;i<3;i++)await views.save(views.key(['filler',i]),{text,id:i});
  assert.equal((await memoryOnly.stored(a)).value.id,'a');
  assert.equal(memoryOnly.budgetRefs.size,0);
});

test('a pruned view leaves the budget and stays in memory under its own limits',async t=>{
  setMemoryBudgetForTest(1024*1024);t.after(()=>setMemoryBudgetForTest(32*1024*1024));
  const dir=await directory(t),views=new InsightViewCache({directory:dir,maxDiskEntries:1}),other=new InsightViewCache({directory:dir});
  const a=views.key(['pruned']),b=views.key(['kept']);
  await views.save(a,{text,id:'a'});await age(dir,a,60);
  await views.save(b,{text,id:'b'});
  await assert.rejects(fs.stat(path.join(dir,a+'.json')));
  assert.deepEqual([...views.budgetRefs.keys()],[b]);
  setMemoryBudgetForTest(100*1024);
  await other.save(other.key(['newer']),{text,id:'c'});
  assert.equal(views.cache.has(b),false);
  assert.equal((await views.stored(a)).value.id,'a');
});
