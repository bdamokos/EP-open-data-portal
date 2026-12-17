import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {InsightViewCache} from './insights-view-cache.mjs';
import {sendJson} from './http-utils.mjs';
import {SUPPORTED_ENCODINGS} from './http-compression.mjs';
import {apiCachePolicy} from './response-cache.mjs';
import {memoryBudgetStatus,release,setMemoryBudgetForTest} from './memory-budget.mjs';

const url=new URL('http://localhost/api/insights/questions');
const noLoad=()=>assert.fail('expected a cached view');
const view={coverage:{complete:true},items:[{title:'Énergie et électricité '.repeat(400)}]};
const plain=value=>JSON.parse(JSON.stringify(value));

async function fixture(t,options={}){
  const directory=await mkdtemp(path.join(tmpdir(),'insight-view-cache-'));
  const cache=new InsightViewCache({directory,...options});
  t.after(async()=>{
    for(const key of cache.cache.keys()){release(cache,key);cache.drop(key);}
    await rm(directory,{recursive:true,force:true});
  });
  return cache;
}

async function reply(payload,{encoding,ifNoneMatch,method='GET',responseLimitBytes,authorize}={}){
  const request={method,headers:{'accept-encoding':encoding,'if-none-match':ifNoneMatch,authorization:authorize}};
  const headers={};
  let body;
  const response={
    setHeader:(key,value)=>{headers[key]=value;},
    removeHeader:key=>{delete headers[key];},
    end:value=>{body=value;},
    destroy:()=>assert.fail('unexpected response failure'),
  };
  await sendJson(request,response,200,payload,{...apiCachePolicy(request,url,payload),responseLimitBytes});
  return {status:response.statusCode,headers,body};
}

test('disk reads account for exact UTF-8 bytes without serializing the parsed record',async t=>{
  const cache=await fixture(t),key=cache.key('disk');
  const body=JSON.stringify({key,at:1,value:view},null,2)+'\n';
  await writeFile(path.join(cache.directory,key+'.json'),body);
  const stringify=t.mock.method(JSON,'stringify');
  assert.deepEqual((await cache.stored(key)).value,view);
  assert.equal(stringify.mock.calls.length,0);
  assert.equal(cache.bytes,Buffer.byteLength(body));
  assert.equal(cache.budgetRefs.get(key).bytes,Buffer.byteLength(body));
  stringify.mock.restore();
  const memoryKey=cache.key('memory'),memoryRecord={key:memoryKey,at:1,value:view};
  cache.remember(memoryKey,memoryRecord);
  assert.equal(cache.bytes,Buffer.byteLength(body)+Buffer.byteLength(JSON.stringify(memoryRecord)));
});

test('wire hits reuse immutable JSON in all encodings with identical bytes, ETags and headers',async t=>{
  const cache=await fixture(t),query=['questions'],key=cache.key(query),get=()=>cache.get(query,noLoad,{prepareJson:true});
  await cache.save(key,plain(view));
  const value=await get(),expected=plain(value),originalBytes=cache.bytes;
  assert.throws(()=>{value.items[0].title='changed';},TypeError);
  assert.throws(()=>{value.viewCache.stale=true;},TypeError);
  assert.throws(()=>{value.items=[];},TypeError);

  // The byte charges include compressed variants once each, including when
  // several readers request a representation while its compression is pending.
  let wireBytes=0;
  for(const encoding of SUPPORTED_ENCODINGS){
    const baseline=await reply(expected,{encoding});
    const first=await Promise.all([reply(value,{encoding}),reply(await get(),{encoding})]);
    assert.deepEqual(first,[baseline,baseline]);
    wireBytes+=baseline.body.byteLength;
  }
  assert.equal(cache.bytes,originalBytes+wireBytes);
  assert.equal(cache.budgetRefs.get(key).bytes,cache.bytes);

  const references=new Map();
  for(const encoding of [undefined,...SUPPORTED_ENCODINGS]){
    const full=await reply(expected,{encoding});
    for(const method of ['GET','HEAD']){
      for(const conditional of [false,true]){
        const settings={method,encoding,ifNoneMatch:conditional?'W/'+full.headers.ETag:undefined};
        references.set(settings,await reply(expected,settings));
      }
    }
  }
  const realStringify=JSON.stringify;
  t.mock.method(JSON,'stringify',(input,...args)=>{
    assert(!input?.items,'a warm wire hit must not serialize the view again');
    return realStringify(input,...args);
  });
  for(const [settings,baseline] of references)assert.deepEqual(await reply(await get(),settings),baseline);
  assert.equal((await reply(await get(),{encoding:'gzip',authorize:'Bearer test'})).headers['Cache-Control'],'no-store');
  await assert.rejects(reply(await get(),{responseLimitBytes:100}),{code:'response_too_large'});
});

test('prepared bytes follow stale, refreshing, failed and republished views',async t=>{
  let time=1000,fail,finish,loads=0;
  const cache=await fixture(t,{clock:()=>time,freshMs:10}),query=['questions'];
  const load=()=>{loads++;return new Promise((resolve,reject)=>{finish=resolve;fail=reject;});};
  const get=()=>cache.get(query,load,{prepareJson:true,includeRetryAt:true});
  const key=cache.key(query),encoded=value=>reply(value,{encoding:'gzip'});
  await cache.save(key,plain(view));
  const fresh=await get(),first=await encoded(fresh),freshBytes=cache.bytes;
  time+=11;
  const stale=await get(),refresh=cache.pending.get(key);
  assert.equal(stale.viewCache.stale,true);
  assert.equal(stale.viewCache.refreshInProgress,true);
  assert(cache.bytes<freshBytes,'stale metadata releases the previous representation');
  const during=await encoded(stale);
  assert.deepEqual(during,await encoded(plain(stale)));
  assert.notEqual(during.headers.ETag,first.headers.ETag);
  assert.equal(during.headers['Cache-Control'],'no-store');
  await new Promise(resolve=>setImmediate(resolve));
  fail(new Error('offline'));
  await assert.rejects(refresh,/offline/);
  const failed=await get();
  assert.equal(failed.viewCache.refreshError,'offline');
  assert.equal(failed.viewCache.refreshInProgress,false);
  assert.equal(loads,1);
  assert.deepEqual(await encoded(failed),await encoded(plain(failed)));

  time+=60_001;
  await get();
  const replacement=cache.pending.get(key);
  await new Promise(resolve=>setImmediate(resolve));
  finish({items:[{title:'Nouveau '.repeat(400)}]});
  await replacement;
  const next=await get();
  assert.equal(next.viewCache.stale,false);
  assert.equal(next.viewCache.refreshError,null);
  assert.notEqual((await encoded(next)).headers.ETag,first.headers.ETag);
  assert.deepEqual(await encoded(next),await encoded(plain(next)));
});

test('wire buffers respect both byte budgets and are released when the shared budget evicts a view',async t=>{
  const original=memoryBudgetStatus().limit;
  t.after(()=>setMemoryBudgetForTest(original));
  const cache=await fixture(t),query=['questions'],key=cache.key(query);
  await cache.save(key,plain(view));
  const get=()=>cache.get(query,noLoad,{prepareJson:true}),baseBytes=cache.bytes;
  const value=await get();
  setMemoryBudgetForTest(memoryBudgetStatus().bytes);
  const expected=await reply(plain(value),{encoding:'br'});
  assert.deepEqual(await reply(value,{encoding:'br'}),expected);
  assert.equal(cache.bytes,baseBytes,'shared byte cap prevents retention');
  setMemoryBudgetForTest(original);
  cache.maxBytes=baseBytes;
  assert.deepEqual(await reply(value,{encoding:'br'}),expected);
  assert.equal(cache.bytes,baseBytes,'per-cache byte cap prevents retention');

  cache.maxBytes=baseBytes*2;
  await reply(value,{encoding:'br'});
  assert.equal(cache.bytes,baseBytes+expected.body.byteLength);
  setMemoryBudgetForTest(cache.bytes);
  const other=await fixture(t),otherKey=other.key('another');
  await other.save(otherKey,plain(view));
  assert.equal(cache.bytes,0);
  assert(!cache.cache.has(key));
  assert.equal(other.budgetRefs.get(otherKey).bytes,other.bytes);
  setMemoryBudgetForTest(original);
  assert.deepEqual(await reply(await get(),{encoding:'br'}),expected,'the disk copy survives eviction');
});
