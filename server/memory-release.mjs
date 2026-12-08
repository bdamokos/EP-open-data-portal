import v8 from 'node:v8';
import vm from 'node:vm';

// A heavy request leaves tens of megabytes of garbage on the main heap. V8
// collects it when allocation pressure returns, and an idle process has none,
// so the memory would stay resident until the next heavy request. One full
// collection shortly after such a burst returns it. The collector is reached
// without a process flag: --expose-gc is set at run time and read when a context
// is created, so the context made here gets a gc() that collects the whole
// isolate. The flag stays set, so contexts and worker threads created later in
// the process also see a global gc. A full collection pauses the HTTP thread,
// so at most one runs per `minIntervalMs`.
export const MEMORY_RELEASE=Object.freeze({heapBytes:48*1024*1024,rssBytes:128*1024*1024,delayMs:2000,minIntervalMs:60_000});
// A thread that allocates steadily, such as the source writer, has no burst to
// react to. V8 lets a busy thread's old generation fill with garbage before it
// collects, and its memory reducer only shrinks an idle one. Collecting once the
// heap has grown `growthBytes` since the last collection keeps it near its live
// size, at most once per `minIntervalMs`. The HTTP thread also waits until no
// request has been served for `quietMs`, so a visitor never waits on it.
export const HEAP_WATCH=Object.freeze({intervalMs:30_000,growthBytes:48*1024*1024,minIntervalMs:120_000,quietMs:30_000});

function exposedCollector() {
  if(typeof globalThis.gc==='function')return globalThis.gc;
  try {
    v8.setFlagsFromString('--expose-gc');
    return vm.runInNewContext('gc');
  } catch {return null;}
}
let timer=null,collector,lastRun=-Infinity;
const defaultCollector=()=>collector===undefined?(collector=exposedCollector()):collector;
// A plain gc() frees the objects, but V8 keeps most of their pages committed, so
// the resident size hardly changes. The last-resort flavour collects until
// nothing more is freed and returns the empty pages. It runs several full
// collections, so it is kept off the HTTP thread while requests are being served.
export const releasePages=()=>defaultCollector()?.({type:'major',execution:'sync',flavor:'last-resort'});
// Collect once, `delayMs` after the last call and no sooner than `minIntervalMs`
// after the previous collection. The timer never keeps the process alive.
export function scheduleCollection({delayMs=MEMORY_RELEASE.delayMs,minIntervalMs=MEMORY_RELEASE.minIntervalMs,collect,now=()=>performance.now()}={}) {
  clearTimeout(timer);
  const arm=wait=>{
    timer=setTimeout(()=>{
      const early=lastRun+minIntervalMs-now();
      if(early>0){arm(early);return;}
      timer=null;lastRun=now();
      const run=collect??defaultCollector();
      try {run?.();} catch {/* A failed collection only leaves the memory for V8 to reclaim later. */}
    },wait);
    timer.unref();
  };
  arm(delayMs);
}
export function cancelCollection() {clearTimeout(timer);timer=null;}
// For tests: forget when the last collection ran.
export function resetCollectionInterval() {lastRun=-Infinity;}
// Whether a collection is waiting to run, for tests and diagnostics.
export const collectionPending=()=>timer!==null;

// Called with what a request or job grew the process by, in bytes.
export function collectAfterBurst({heapGrowth,rssGrowth},options) {
  if(heapGrowth>=MEMORY_RELEASE.heapBytes||rssGrowth>=MEMORY_RELEASE.rssBytes)scheduleCollection(options);
}

// Checks every `intervalMs` and, when `idle()` allows, collects once the heap has
// grown `growthBytes` past the smallest size seen since the last collection.
// `onCollect` receives the pause and the used and committed heap around it. Returns a stop
// function whose `stats()` sums the collections so far.
export function watchHeapGrowth({intervalMs=HEAP_WATCH.intervalMs,growthBytes=HEAP_WATCH.growthBytes,minIntervalMs=HEAP_WATCH.minIntervalMs,idle=()=>true,collect=releasePages,onCollect=()=>{},
  heapUsed=()=>v8.getHeapStatistics().used_heap_size,committed=()=>v8.getHeapStatistics().total_heap_size,now=()=>performance.now()}={}) {
  let floor=heapUsed(),last=-Infinity;
  const totals={collections:0,pauseMs:0,maxPauseMs:0};
  const check=setInterval(()=>{
    const used=heapUsed();
    floor=Math.min(floor,used);
    if(used-floor<growthBytes||now()-last<minIntervalMs||!idle())return;
    const committedBefore=committed(),started=now();
    try {collect();} catch {/* V8 collects on its own schedule instead. */}
    last=now();floor=heapUsed();
    const pauseMs=last-started;
    totals.collections++;totals.pauseMs+=pauseMs;totals.maxPauseMs=Math.max(totals.maxPauseMs,pauseMs);
    try {onCollect({pauseMs,beforeBytes:used,afterBytes:floor,committedBeforeBytes:committedBefore,committedAfterBytes:committed()});} catch {/* Reporting cannot stop the watch. */}
  },intervalMs);
  check.unref();
  return Object.assign(()=>clearInterval(check),{stats:()=>({...totals})});
}

// The HTTP thread's watch: it counts requests from arrival until their response
// closes (finished or aborted) and collects only after `quietMs` without one.
// Requests that `ignore` matches, such as health probes, do not count.
export function watchServerHeap(server,{quietMs=HEAP_WATCH.quietMs,now=()=>performance.now(),ignore=()=>false,...options}={}) {
  let active=0,lastEnd=-Infinity;
  const track=(request,response)=>{if(ignore(request))return;active++;response.once('close',()=>{active--;lastEnd=now();});};
  server.on('request',track);
  const stop=watchHeapGrowth({...options,now,idle:()=>active===0&&now()-lastEnd>=quietMs});
  const close=()=>{stop();server.off('request',track);};
  server.once('close',close);
  return Object.assign(()=>{server.off('close',close);close();},{stats:stop.stats});
}

// Runs `start` once no request has been in flight for `quietMs`, counted from
// the call, or after `maxDelayMs` at the latest. An on-demand API process starts
// with a burst of visitor requests; background warm-ups run after it rather than
// adding their memory to the burst's peak.
export function afterServerQuiet(server,start,{quietMs=10_000,maxDelayMs=120_000,checkMs=1000,ignore=()=>false,now=()=>performance.now()}={}) {
  let active=0,lastEnd=now(),done=false;
  const began=lastEnd;
  const track=(request,response)=>{if(ignore(request))return;active++;response.once('close',()=>{active--;lastEnd=now();});};
  const stop=()=>{done=true;clearInterval(check);server.off('request',track);server.off('close',stop);};
  const check=setInterval(()=>{
    if(done||(active>0||now()-lastEnd<quietMs)&&now()-began<maxDelayMs)return;
    stop();start();
  },checkMs);
  check.unref();
  server.on('request',track);server.once('close',stop);
  return stop;
}
