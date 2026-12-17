import {calendarNeedsRefresh} from './meetings-reader.mjs';
import {createHash} from 'node:crypto';
import {readFile,readdir,stat,unlink} from 'node:fs/promises';
import path from 'node:path';
import {sharedRequest,waitForRequest,requestSignal,isLocalRequestFailure} from './request-budget.mjs';
import {writeCacheFile} from './cache-publication.mjs';
import {admit as admitMemory,touch as touchMemory,release as releaseMemory,memoryBudgetStatus} from './memory-budget.mjs';
import {JsonRepresentation} from './http-utils.mjs';

function freezeJson(value,seen=new WeakSet()){
  if(!value||typeof value!=='object'||seen.has(value))return;
  seen.add(value);
  for(const child of Object.values(value))freezeJson(child,seen);
  Object.freeze(value);
}

// Reproducible assembled responses live separately from raw ODP records and index state.
export class InsightViewCache {
  constructor({directory=process.env.ODP_CACHE_DIR&&path.join(process.env.ODP_CACHE_DIR,'insights-views-v3'),clock=Date.now,freshMs=5*60_000,maxEntries=48,maxBytes=32*1024*1024,maxRecordBytes=4*1024*1024,pruneEvery=1,maxDiskEntries=maxEntries,maxDiskBytes=64*1024*1024,cacheable=()=>true,writable=true,assertWriter=()=>{},retainDisk=false}={}) {Object.assign(this,{directory,clock,freshMs,maxEntries,maxBytes,maxRecordBytes,pruneEvery,maxDiskEntries,maxDiskBytes,cacheable,writable,assertWriter,retainDisk});this.cache=new Map();this.pending=new Map();this.background=new Set();this.foregroundPending=new Map();this.failures=new Map();this.diskReads=new Map();this.bytes=0;this.writes=0;this.budgetRefs=new Map();}
  // Shared memory budget: only views that are also on disk are admitted.
  drop(key){const held=this.cache.get(key);if(held){this.bytes-=held.bytes;this.cache.delete(key);}}
  onDisk(key,record){const held=this.cache.get(key);if(held&&held.at===record.at&&held.value===record.value)admitMemory(this,key,held.bytes);}
  // A visitor's direct memory read refreshes the view's recency.
  held(key){const record=this.cache.get(key);if(record)touchMemory(this,key);return record;}
  key(value){return createHash('sha256').update(JSON.stringify(value)).digest('hex');}
  // A background read leaves a disk record unpinned: memory holds what visitors use.
  async stored(key,{remember=true}={}) {
    if(this.cache.has(key)){const record=this.cache.get(key);if(remember)touchMemory(this,key);return this.cacheable(record.value)?record:null;}
    if(!this.directory)return null;
    const reads=this.diskReads.get(key)||new Set(),read={superseded:false};
    this.diskReads.set(key,reads);reads.add(read);
    try {
      const name=path.join(this.directory,key+'.json'),info=await stat(name);if(info.size>this.maxRecordBytes)return null;
      const body=await readFile(name);requestSignal()?.throwIfAborted();
      // A publication while this read was pending wins even if memory evicted it.
      if(read.superseded)return this.cache.get(key)||read.record||null;
      if(body.byteLength>this.maxRecordBytes)return null;
      const record=JSON.parse(body.toString('utf8'));
      if(record.key!==key||!Number.isFinite(record.at)||!record.value||!this.cacheable(record.value))return null;
      if(remember){this.remember(key,record,body.byteLength);this.onDisk(key,record);}return record;
    }catch{return null;}
    finally {reads.delete(read);if(!reads.size)this.diskReads.delete(key);}
  }
  remember(key,record,bytes=Buffer.byteLength(JSON.stringify(record))) {
    if(bytes>this.maxRecordBytes)return;
    for(const read of this.diskReads.get(key)||[])read.superseded=true;
    const previous=this.cache.get(key);if(previous)this.bytes-=previous.bytes;
    releaseMemory(this,key);this.cache.delete(key);this.cache.set(key,{...record,bytes});this.bytes+=bytes;
    while(this.cache.size>this.maxEntries||this.bytes>this.maxBytes){const oldest=this.cache.keys().next().value;this.bytes-=this.cache.get(oldest).bytes;this.cache.delete(oldest);releaseMemory(this,oldest);}
  }
  async save(key,value,{persist,background=false}={}) {
    requestSignal()?.throwIfAborted();
    const record={key,at:this.clock(),value};
    if(!this.cacheable(value))return record;
    const body=JSON.stringify(record),bytes=Buffer.byteLength(body);
    const toDisk=this.writable&&this.directory&&bytes<=this.maxRecordBytes&&(!persist||await persist());
    // A background refresh that reaches disk replaces only a record visitors already
    // hold. Disk reads already in flight get the new record instead of the old file.
    const skip=background&&toDisk&&!this.cache.has(key);
    if(!skip)this.remember(key,record,bytes);
    else for(const read of this.diskReads.get(key)||[]){read.superseded=true;read.record=record;}
    if(!toDisk)return record;
    this.assertWriter();
    const name=path.join(this.directory,key+'.json');
    try {if(this.retainDisk?await this.saveRetained(key,record,body,bytes):await writeCacheFile(name,body))this.onDisk(key,record);if(!this.retainDisk&&this.writes++%this.pruneEvery===0)await this.prune();}catch{if(skip)this.remember(key,record,bytes);/* Disk cache is reproducible; a write failure must not hide available data. */}
    requestSignal()?.throwIfAborted();
    return record;
  }
  // Retained public sources have one writer. Inventory once, then account only
  // successful atomic replacements; capacity never evicts a referenced page.
  async inventoryDisk() {
    if(!this.diskInventory)this.diskInventory=(async()=>{
      this.diskFiles=new Map();this.diskBytes=0;
      if(!this.directory)return;
      let names;
      try{names=await readdir(this.directory);}catch(error){if(error.code==='ENOENT')return;throw error;}
      for(const name of names)if(/^[a-f0-9]{64}\.json$/.test(name)) {
        const info=await stat(path.join(this.directory,name));
        this.diskFiles.set(name.slice(0,-5),info.size);this.diskBytes+=info.size;
      }
    })();
    await this.diskInventory;
  }
  async capacity() {
    await this.inventoryDisk();
    return {state:this.diskBytes>=this.maxDiskBytes*0.9||this.diskFiles.size>=this.maxDiskEntries*0.9?'capacity':'ready',
      bytes:this.diskBytes,entries:this.diskFiles.size,maxBytes:this.maxDiskBytes,maxEntries:this.maxDiskEntries,highWater:0.9};
  }
  async saveRetained(key,record,body=JSON.stringify(record),bytes=Buffer.byteLength(body)) {
    const operation=(this.diskTail||Promise.resolve()).catch(()=>{}).then(async()=>{
      await this.inventoryDisk();this.assertWriter();
      const previous=this.diskFiles.get(key)||0;
      // An in-flight response may cross the high-water mark. Keep it, then stop
      // subsequent admission. Never discard another warmed page to make room.
      // Retained pages belong to the leased worker, not to a reader's request.
      // Without a request signal the write is awaited to completion, so a
      // cancelled owner cannot leave a renamed file uncounted.
      if(await writeCacheFile(path.join(this.directory,key+'.json'),body,{signal:null})) {
        this.diskBytes+=bytes-previous;this.diskFiles.set(key,bytes);return true;
      }
      return false;
    });
    this.diskTail=operation;return operation;
  }
  async prune() {
    if(!this.writable||this.retainDisk)return;
    this.assertWriter();
    const names=(await readdir(this.directory)).filter(n=>/^[a-f0-9]{64}\.json$/.test(n));
    const files=await Promise.all(names.map(async name=>{const info=await stat(path.join(this.directory,name));return {name,at:info.mtimeMs,bytes:info.size};}));files.sort((a,b)=>b.at-a.at);
    // A pruned file's view leaves the shared budget and stays under this cache's own limits.
    let bytes=0;for(let i=0;i<files.length;i++){bytes+=files[i].bytes;if(i>=this.maxDiskEntries||bytes>this.maxDiskBytes){await unlink(path.join(this.directory,files[i].name)).catch(()=>{});const key=files[i].name.slice(0,-5);this.#clearRepresentation(this.cache.get(key));releaseMemory(this,key);}}
  }
  refresh(key,load,{background=false,persist}={}) {
    if(this.pending.has(key))return this.pending.get(key);
    const promise=sharedRequest(async()=>{await new Promise(resolve=>setImmediate(resolve));const value=await load();requestSignal()?.throwIfAborted();return this.save(key,value,{persist,background});}).then(record=>{this.failures.delete(key);return record;}).catch(error=>{if(!isLocalRequestFailure(error))this.failures.set(key,{at:this.clock(),error:error.message,retryAt:Number.isFinite(error.retryAt)?error.retryAt:null});while(this.failures.size>this.maxEntries)this.failures.delete(this.failures.keys().next().value);throw error;}).finally(()=>{this.pending.delete(key);this.background.delete(key);});
    if(background)this.background.add(key);
    this.pending.set(key,promise);return promise;
  }
  readForeground(key,load) {
    if(this.foregroundPending.has(key))return this.foregroundPending.get(key);
    // A cold visitor uses its own foreground source admission, rather than
    // inheriting a queued warm-up's background budget. Source clients still
    // coalesce where supported. Only the original refresh publishes the cache.
    const promise=sharedRequest(async()=>({value:await load(),at:this.clock()})).finally(()=>this.foregroundPending.delete(key));
    this.foregroundPending.set(key,promise);return promise;
  }
  #clearRepresentation(record){
    if(!record?.wire)return;
    record.wire.representation.compressed.clear();
    this.bytes-=record.wire.bytes;
    record.bytes-=record.wire.bytes;
    record.wire=undefined;
  }
  #result(record,viewCache,prepareJson){
    const value={...record.value,viewCache};
    if(!prepareJson)return value;
    const {key}=record,held=this.cache.get(key);
    if(!held||held.at!==record.at||held.value!==record.value||!this.budgetRefs.has(key))return value;

    // Cache one wire state per held view. Freshness fields are computed by get()
    // and change the bytes even when the underlying view remains the same.
    const state=JSON.stringify(viewCache);
    if(held.wire?.state!==state){
      if(held.wire){
        this.#clearRepresentation(held);
        admitMemory(this,key,held.bytes);
      }
      if(!held.frozen){freezeJson(held.value);held.frozen=true;}
      const wire={state,bytes:0,representation:new JsonRepresentation(bytes=>{
        if(this.cache.get(key)!==held||held.wire!==wire||!this.budgetRefs.has(key))return false;
        const budget=memoryBudgetStatus();
        if(this.bytes+bytes>this.maxBytes||budget.bytes+bytes>budget.limit)return false;
        held.bytes+=bytes;wire.bytes+=bytes;this.bytes+=bytes;
        admitMemory(this,key,held.bytes);
        return true;
      })};
      held.wire=wire;
    }
    Object.freeze(viewCache);
    return held.wire.representation.attach(Object.freeze(value));
  }
  async get(value,load,{freshMs=this.freshMs,validate,includeRetryAt=false,background=false,persist,prepareJson=false}={}) {
    const key=this.key(value);let old=await this.stored(key,{remember:!background});
    requestSignal()?.throwIfAborted();
    // A concurrent disk miss may finish after another reader has saved the view.
    const memory=this.cache.get(key);
    if(!old&&memory&&this.cacheable(memory.value))old=memory;
    // Validate both retained records and replacements. A rejected old record
    // is a cache miss; a rejected refresh leaves the last good record intact.
    if(old&&validate)try{validate(old.value);}catch{old=null;}
    const checkedLoad=async()=>{const result=await load();validate?.(result);return result;};
    const failure=this.failures.get(key);
    if(old) {
      const lifetime=typeof freshMs==='function'?freshMs(old.value):freshMs;
      const stale=this.clock()-old.at>(old.value?.coverage?.catalogue&&calendarNeedsRefresh(old.value.coverage.catalogue)?Math.min(lifetime,60_000):lifetime);
      const retryAt=failure?Math.max(failure.at+60_000,failure.retryAt||0):null;
      if(stale&&(!failure||this.clock()>retryAt))void this.refresh(key,checkedLoad,{background,persist}).catch(()=>{});
      return this.#result(old,{computedAt:new Date(old.at).toISOString(),stale,refreshInProgress:this.pending.has(key),refreshError:failure?.error||null,...(includeRetryAt?{retryAt}: {})},prepareJson);
    }
    const record=await waitForRequest(!background&&this.background.has(key)?this.readForeground(key,checkedLoad):this.refresh(key,checkedLoad,{background,persist}));return this.#result(record,{computedAt:new Date(record.at).toISOString(),stale:false,refreshInProgress:false,refreshError:null,...(includeRetryAt?{retryAt:null}: {})},prepareJson);
  }
}
