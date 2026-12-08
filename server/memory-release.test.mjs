import {test,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {EventEmitter} from 'node:events';
import v8 from 'node:v8';
import {MEMORY_RELEASE,afterServerQuiet,cancelCollection,collectAfterBurst,releasePages,resetCollectionInterval,scheduleCollection,watchHeapGrowth,watchServerHeap} from './memory-release.mjs';

afterEach(()=>{cancelCollection();resetCollectionInterval();});
const MIB=1024*1024;

test('one collection runs after the last burst, however many were scheduled',async()=>{
  let runs=0;
  const collect=()=>{runs++;};
  scheduleCollection({delayMs:30,collect});await sleep(10);
  scheduleCollection({delayMs:30,collect});scheduleCollection({delayMs:30,collect});
  assert.equal(runs,0);
  await sleep(120);
  assert.equal(runs,1);
});

test('a second burst soon after a collection waits for the minimum interval',async()=>{
  let runs=0;
  const collect=()=>{runs++;};
  scheduleCollection({delayMs:10,minIntervalMs:150,collect});await sleep(40);
  assert.equal(runs,1);
  scheduleCollection({delayMs:10,minIntervalMs:150,collect});await sleep(40);
  assert.equal(runs,1,'deferred, not run again at once');
  await sleep(150);
  assert.equal(runs,2);
});

test('only a burst of heap or resident growth schedules a collection',async()=>{
  let runs=0;
  const options={delayMs:10,minIntervalMs:0,collect:()=>{runs++;}};
  collectAfterBurst({heapGrowth:MEMORY_RELEASE.heapBytes-1,rssGrowth:MEMORY_RELEASE.rssBytes-1},options);
  collectAfterBurst({heapGrowth:-100*MIB,rssGrowth:-100*MIB},options);
  await sleep(60);
  assert.equal(runs,0);
  collectAfterBurst({heapGrowth:MEMORY_RELEASE.heapBytes,rssGrowth:0},options);
  await sleep(60);
  assert.equal(runs,1);
  collectAfterBurst({heapGrowth:0,rssGrowth:MEMORY_RELEASE.rssBytes},options);
  await sleep(60);
  assert.equal(runs,2);
});

test('a collector that throws does not raise',async()=>{
  scheduleCollection({delayMs:5,collect(){throw new Error('no gc');}});
  await sleep(40);
});

test('the default collector frees unreachable memory without a process flag',async()=>{
  let ran=false;
  const probe=new FinalizationRegistry(()=>{ran=true;});
  (()=>{probe.register({},'x');})();
  scheduleCollection({delayMs:5});
  for(let waited=0;!ran&&waited<3000;waited+=25)await sleep(25);
  assert.equal(ran,true);
});

test('the heap watch collects once the heap has grown past the smallest size seen',async()=>{
  let used=100*MIB,runs=0;
  const stop=watchHeapGrowth({intervalMs:10,growthBytes:48*MIB,minIntervalMs:0,heapUsed:()=>used,collect:()=>{runs++;used=110*MIB;}});
  try {
    // V8's own collection lowers the floor; growth counts from there.
    used=60*MIB;await sleep(40);
    used=107*MIB;await sleep(40);
    assert.equal(runs,0,'47 MiB above the floor');
    used=108*MIB;await sleep(40);
    assert.equal(runs,1);
    // The floor is now the size after the collection.
    used=157*MIB;await sleep(40);
    assert.equal(runs,1);
    used=158*MIB;await sleep(40);
    assert.equal(runs,2);
    assert.equal(stop.stats().collections,2);
  } finally {stop();}
});

test('the heap watch keeps its minimum interval and reports each collection',async()=>{
  let used=0,clock=0;const reports=[];
  let total=80;
  const stop=watchHeapGrowth({intervalMs:5,growthBytes:10,minIntervalMs:1000,heapUsed:()=>used,committed:()=>total,now:()=>clock,collect:()=>{clock+=7;used=0;total=20;},onCollect:report=>reports.push(report)});
  try {
    used=50;await sleep(30);
    assert.deepEqual(reports,[{pauseMs:7,beforeBytes:50,afterBytes:0,committedBeforeBytes:80,committedAfterBytes:20}]);
    used=50;await sleep(30);
    assert.equal(reports.length,1,'within the minimum interval');
    clock+=1000;await sleep(30);
    assert.equal(reports.length,2);
  } finally {stop();}
});

test('a stopped heap watch never collects, and a throwing collector does not raise',async()=>{
  let used=0,runs=0;
  const stop=watchHeapGrowth({intervalMs:10,growthBytes:1,minIntervalMs:0,heapUsed:()=>used,collect:()=>{runs++;throw new Error('no gc');}});
  used=10;await sleep(40);
  assert.ok(runs>=1);
  stop();const seen=runs;used=1e9;await sleep(40);
  assert.equal(runs,seen);
});

test('the server heap watch waits for quiet, and an aborted response counts as finished',async()=>{
  const server=new EventEmitter();let used=0,runs=0,clock=0;
  const stop=watchServerHeap(server,{intervalMs:5,growthBytes:10,minIntervalMs:0,quietMs:100,now:()=>clock,heapUsed:()=>used,collect:()=>{runs++;used=0;}});
  try {
    const first=new EventEmitter(),second=new EventEmitter();
    server.emit('request',{},first);server.emit('request',{},second);
    used=50;clock=1000;await sleep(30);
    assert.equal(runs,0,'requests in flight');
    first.emit('close');second.emit('close');
    clock=1050;await sleep(30);
    assert.equal(runs,0,'quiet for less than quietMs');
    clock=1100;await sleep(30);
    assert.equal(runs,1);
  } finally {stop();}
  assert.equal(server.listenerCount('request'),0);
  assert.equal(server.listenerCount('close'),0);
});

test('ignored requests, such as health probes, do not delay the collection',async()=>{
  const server=new EventEmitter();let used=0,runs=0,clock=0;
  const stop=watchServerHeap(server,{intervalMs:5,growthBytes:10,minIntervalMs:0,quietMs:100,now:()=>clock,heapUsed:()=>used,collect:()=>{runs++;used=0;},ignore:request=>request.url==='/healthz'});
  try {
    const visit=new EventEmitter();server.emit('request',{url:'/api/directory'},visit);visit.emit('close');
    used=50;
    for(clock=10;clock<100;clock+=30){const probe=new EventEmitter();server.emit('request',{url:'/healthz'},probe);probe.emit('close');await sleep(15);}
    assert.equal(runs,0,'quiet for less than quietMs since the visit');
    clock=110;await sleep(30);
    assert.equal(runs,1);
  } finally {stop();}
});

test('closing the server stops its heap watch',async()=>{
  const server=new EventEmitter();let runs=0,used=0;
  watchServerHeap(server,{intervalMs:5,growthBytes:1,minIntervalMs:0,quietMs:0,heapUsed:()=>used,collect:()=>{runs++;}});
  server.emit('close');used=100;await sleep(30);
  assert.equal(runs,0);
  assert.equal(server.listenerCount('request'),0);
});

test('releasing pages shrinks the committed heap',async()=>{
  let garbage=Array.from({length:4e5},(_,i)=>({i,text:'x'+i}));
  const committed=()=>v8.getHeapStatistics().total_heap_size;
  garbage=null;
  const before=committed();
  releasePages();
  assert.ok(committed()<before,`${committed()} < ${before}`);
});

test('warm-ups start once the server is quiet, ignoring health probes, and only once',async()=>{
  const server=new EventEmitter();let clock=0,starts=0;
  afterServerQuiet(server,()=>{starts++;},{quietMs:100,maxDelayMs:10_000,checkMs:5,now:()=>clock,ignore:request=>request.url==='/healthz'});
  const visit=new EventEmitter();server.emit('request',{url:'/api/directory'},visit);
  clock=500;await sleep(30);
  assert.equal(starts,0,'a request is in flight');
  visit.emit('close');
  const probe=new EventEmitter();server.emit('request',{url:'/healthz'},probe);
  clock=550;await sleep(30);
  assert.equal(starts,0,'quiet for less than quietMs');
  clock=600;await sleep(30);
  assert.equal(starts,1,'a pending health probe does not hold it back');
  clock=5000;await sleep(30);
  assert.equal(starts,1);
  assert.equal(server.listenerCount('request'),0);assert.equal(server.listenerCount('close'),0);
});

test('steady traffic delays warm-ups by at most maxDelayMs, and a closed server never starts them',async()=>{
  const busy=new EventEmitter();let clock=0,starts=0;
  afterServerQuiet(busy,()=>{starts++;},{quietMs:100,maxDelayMs:1000,checkMs:5,now:()=>clock});
  busy.emit('request',{},new EventEmitter());
  clock=999;await sleep(30);assert.equal(starts,0);
  clock=1000;await sleep(30);assert.equal(starts,1);
  const closing=new EventEmitter();let late=0;
  afterServerQuiet(closing,()=>{late++;},{quietMs:0,checkMs:5,now:()=>clock});
  closing.emit('close');clock=99_999;await sleep(30);
  assert.equal(late,0);assert.equal(closing.listenerCount('request'),0);
});

test('shutdown while a request drains cancels warm-ups that have not started',async()=>{
  const server=new EventEmitter();let clock=0,starts=0;
  const cancel=afterServerQuiet(server,()=>{starts++;},{quietMs:100,maxDelayMs:1000,checkMs:5,now:()=>clock});
  const draining=new EventEmitter();server.emit('request',{},draining);
  clock=990;await sleep(20);
  cancel();
  clock=2000;draining.emit('close');await sleep(30);
  assert.equal(starts,0);assert.equal(server.listenerCount('request'),0);assert.equal(server.listenerCount('close'),0);
});
