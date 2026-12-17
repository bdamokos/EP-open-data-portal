import {overviewState} from './topics-overview-state.mjs';
import {createOverviewWarmup} from './topics-overview-warmup.mjs';
import {Worker} from 'node:worker_threads';
import {HttpError,JsonRepresentation} from './http-utils.mjs';
// Up to two long-lived read-only workers serve topic reads. Further requests
// wait briefly in a bounded queue before 503. Idle workers exit after minutes.
export const topicReaderSettings={workers:2,waitMs:3000,queue:16,timeoutMs:10000,overviewTimeoutMs:30000,idleMs:300_000};
const idle=[],waiting=[];let size=0,sequence=0;
const busy=()=>new HttpError(503,'topics_busy','Topics unavailable.');
export const topicReaderWorkers=()=>size;
function spawn(){
 const slot={worker:new Worker(new URL('./topics-reader-worker.mjs',import.meta.url)),job:null,failure:null,dead:false,idleTimer:null};size++;
 slot.worker.on('message',m=>{
  const job=slot.job;if(!job||m.id!==job.id||slot.terminating)return;
  slot.job=null;clearTimeout(job.timer);
  if(m.error)job.reject(new HttpError(m.status||503,m.code||'topics_unavailable',m.error));
  else job.resolve(m.unchanged?(job.touch?.(),job.cached.value):(job.remember?.(m.token,m.value),m.value));
  release(slot);
  if(!m.error&&job.request.view==='overview'&&!job.background&&m.token)noticeOverview(job.request.filename,{token:m.token,ready:m.unchanged?job.cached.value.ready:m.value.ready});
 });
 slot.worker.on('error',error=>{slot.failure=error;});
 slot.worker.once('exit',()=>{
  size--;slot.dead=true;clearTimeout(slot.idleTimer);const i=idle.indexOf(slot);if(i>=0)idle.splice(i,1);
  if(slot.job){const job=slot.job;slot.job=null;clearTimeout(job.timer);job.reject(slot.failure||new HttpError(503,'topics_unavailable','Topics unavailable.'));}
  if(waiting.length&&size<topicReaderSettings.workers)start(spawn(),take());
 });
 // Idle readers never keep the process alive; pending jobs hold their timers.
 slot.worker.unref();return slot;
}
function take(){const job=waiting.shift();clearTimeout(job.wait);return job;}
function start(slot,job){
 clearTimeout(slot.idleTimer);slot.job=job;
 job.timer=setTimeout(()=>{slot.failure=new HttpError(503,'topics_timeout','Topics unavailable.');slot.terminating=true;void slot.worker.terminate();},job.request.view==='overview'?topicReaderSettings.overviewTimeoutMs:topicReaderSettings.timeoutMs);
 if(job.background)job.timer.unref();
 slot.worker.postMessage({id:job.id,...job.request});
}
function release(slot){
 if(slot.dead||slot.terminating)return;
 if(waiting.length){start(slot,take());return;}
 idle.push(slot);slot.idleTimer=setTimeout(()=>{const i=idle.indexOf(slot);if(i>=0){idle.splice(i,1);void slot.worker.terminate();}},topicReaderSettings.idleMs);slot.idleTimer.unref();
}
// Recent overview responses (about 300 KB each) are kept until their worker
// reports a changed projection or coverage token, along with bounded encoded wire bytes.
const overviews=new Map(),overviewLimit=8,overviewEncodedLimit=2*1024*1024;
let overviewEncodedBytes=0;
function freezeJson(value,seen=new WeakSet()){
 if(!value||typeof value!=='object'||seen.has(value))return;
 seen.add(value);
 for(const child of Object.values(value))freezeJson(child,seen);
 Object.freeze(value);
}
function dropOverview(key){
 const entry=overviews.get(key);
 if(!entry)return;
 overviews.delete(key);
 entry.evicted=true;
 overviewEncodedBytes-=entry.encodedBytes;
}
function rememberOverview(key,token,value){
 if(!token||!value||typeof value!=='object')return;
 dropOverview(key);
 freezeJson(value);
 const entry={token,value,encodedBytes:0,evicted:false,representation:null};
 const representation=new JsonRepresentation(bytes=>{
  if(entry.evicted||bytes<=0||overviewEncodedBytes+bytes>overviewEncodedLimit)return false;
  overviewEncodedBytes+=bytes;entry.encodedBytes+=bytes;return true;
 });
 representation.attach(value);
 entry.representation=representation;
 overviews.set(key,entry);
 while(overviews.size>overviewLimit)dropOverview(overviews.keys().next().value);
}
const readersBusy=()=>waiting.length>0||size>idle.length;
const noticeOverview=createOverviewWarmup({busy:readersBusy,read:(filename,params)=>readTopics(filename,'overview',params,{background:true})});
export function warmTopicOverviews(store){
 try{noticeOverview(store.filename,store.readSnapshot(()=>overviewState(store)));}
 catch{/* Optional warming must not fail startup or a publication notification. */}
}
function overviewCacheKey(filename,params){
 const normalized=new URLSearchParams(params);
 for(const [key,value] of [['role','topic'],['askers','all'],['lang','en']])if(!normalized.has(key))normalized.set(key,value);
 normalized.sort();return filename+'?'+normalized.toString();
}
// With the caller's store, a cached overview whose token is unchanged is answered here without waking a worker.
function cachedOverviewHit(store,cached){
 try{const state=store.readSnapshot(()=>overviewState(store));return state.token===cached.token?state:null;}
 catch{return null;}
}
export function readTopics(filename,view,params,{pressFilename,background=false,store}={}){
 return new Promise((resolve,reject)=>{
  if(background&&readersBusy()){reject(busy());return;}
  const cacheKey=view==='overview'?overviewCacheKey(filename,params):null,cached=cacheKey?overviews.get(cacheKey):undefined;
  const hit=cached&&store?.filename===filename?cachedOverviewHit(store,cached):null;
  if(hit){overviews.delete(cacheKey);overviews.set(cacheKey,cached);resolve(cached.value);if(!background)noticeOverview(filename,{token:hit.token,ready:cached.value.ready});return;}
  const job={id:++sequence,request:{filename,view,pressFilename,params:[...params],...(cached?{cachedToken:cached.token}:{})},resolve,reject,cached,background,
   touch:cacheKey&&cached?()=>{if(overviews.get(cacheKey)===cached){overviews.delete(cacheKey);overviews.set(cacheKey,cached);}}:null,
   remember:cacheKey?(token,value)=>rememberOverview(cacheKey,token,value):null};
  const slot=idle.pop();if(slot){start(slot,job);return;}
  if(size<topicReaderSettings.workers){start(spawn(),job);return;}
  if(waiting.length>=topicReaderSettings.queue){reject(busy());return;}
  job.wait=setTimeout(()=>{const i=waiting.indexOf(job);if(i>=0){waiting.splice(i,1);reject(busy());}},topicReaderSettings.waitMs);waiting.push(job);
 });
}
