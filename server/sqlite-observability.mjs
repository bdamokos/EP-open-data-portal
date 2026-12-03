import {isMainThread,threadId} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {integerFromEnvironment} from './config.mjs';

// Bytes this thread has asked the kernel for (`rchar`), cache hits included.
// SQLite reads its pages with pread, so the difference across a statement is
// the pages that missed SQLite's own cache. Reading the counter adds its own
// bytes to `rchar`; those are subtracted, so differences cover only the work
// measured. Linux only; null elsewhere, and null for good after a failed read.
const IO_FILE='/proc/thread-self/io';
let counterAvailable=process.platform==='linux',counterBytes=0;
export function threadReadBytes() {
  if(!counterAvailable)return null;
  try {
    const text=readFileSync(IO_FILE,'latin1'),value=Number(/^rchar:\s*(\d+)/m.exec(text)?.[1]);
    // The value counts every earlier counter read, not this one.
    const adjusted=value-counterBytes;counterBytes+=text.length;
    if(Number.isFinite(value))return adjusted;
  } catch {/* Unavailable below. */}
  counterAvailable=false;return null;
}
const MIB=1024*1024,roundMiB=bytes=>Math.round(bytes/MIB*10)/10;

// Opt-in per-thread statement profile. SQLITE_PROFILE_MINUTES (1–60) sets the
// window; each window logs the statements that read the most bytes and took the
// most time, then starts again. Labels are bounded; later ones share '(other)'.
const PROFILE_LABELS=200,PROFILE_TOP=10;
export class SqliteProfile {
  constructor({intervalMs,log=console.warn,readBytes=threadReadBytes,now=()=>performance.now(),thread=isMainThread?'main':'worker-'+threadId}={}) {
    this.intervalMs=intervalMs;this.log=log;this.readBytes=readBytes;this.now=now;this.thread=thread;
    this.depth=0;this.reset();
    if(intervalMs>0){this.timer=setInterval(()=>this.flush(),intervalMs);this.timer.unref?.();}
  }
  reset(){this.stats=new Map();this.started=this.now();}
  // Nested statements (from SQL functions) are counted in their caller's bytes.
  measure(store,label,fn,rowCount) {
    if(this.depth)return fn();
    this.depth++;
    const before=this.readBytes(),start=this.now();let value,rows=0;
    try {value=fn();rows=rowCount?rowCount(value):0;return value;}
    finally {this.depth--;const after=this.readBytes();this.record(store,label,this.now()-start,before===null||after===null?null:Math.max(0,after-before),rows);}
  }
  record(store,label,ms,bytes,rows=0) {
    let key=store+' '+label;
    if(!this.stats.has(key)&&this.stats.size>=PROFILE_LABELS)key=store+' (other)';
    const entry=this.stats.get(key)||{calls:0,ms:0,bytes:0,sampled:false,rows:0};
    entry.calls++;entry.ms+=ms;entry.rows+=rows;
    if(bytes!==null){entry.bytes+=bytes;entry.sampled=true;}
    this.stats.set(key,entry);
  }
  flush() {
    const entries=[...this.stats];
    if(entries.length) {
      // Without counter samples, reads are unknown rather than zero.
      const view=([statement,entry])=>({statement,calls:entry.calls,ms:Math.round(entry.ms),readMiB:entry.sampled?roundMiB(entry.bytes):null,rows:entry.rows});
      const total=entries.reduce((sum,[,entry])=>({ms:sum.ms+entry.ms,bytes:sum.bytes+entry.bytes,sampled:sum.sampled||entry.sampled,calls:sum.calls+entry.calls}),{ms:0,bytes:0,sampled:false,calls:0});
      this.log('[sqlite-profile]',JSON.stringify({thread:this.thread,windowMs:Math.round(this.now()-this.started),calls:total.calls,ms:Math.round(total.ms),readMiB:total.sampled?roundMiB(total.bytes):null,
        byRead:[...entries].sort((a,b)=>b[1].bytes-a[1].bytes).slice(0,PROFILE_TOP).map(view),
        byTime:[...entries].sort((a,b)=>b[1].ms-a[1].ms).slice(0,PROFILE_TOP).map(view)}));
    }
    this.reset();
  }
  stop(){clearInterval(this.timer);}
}
let threadProfile;
// One profile per thread, shared by every database that thread opens.
export function environmentProfile() {
  if(threadProfile===undefined) {
    const minutes=integerFromEnvironment('SQLITE_PROFILE_MINUTES',0,0,60);
    threadProfile=minutes?new SqliteProfile({intervalMs:minutes*60_000}):null;
  }
  return threadProfile;
}
// A short-lived thread reports its partial window before it exits.
export function flushThreadProfile() {threadProfile?.flush();}

// Bound SQLite's own memory independently of the size of the retained corpus.
// Negative cache_size is KiB, per connection; attached databases have their own.
// Slow-statement logs cover the main thread; the profile covers any thread.
export function observeSqlite(db,store,{threshold=250,log=console.warn,now=()=>performance.now(),enabled=isMainThread,profile=environmentProfile()}={}) {
  db.exec('PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE; PRAGMA recursive_triggers=ON;');
  if(!enabled&&!profile)return db;
  const timed=(label,fn,rows)=>{
    const run=()=>{
      const start=now();let value;
      try {value=fn();return value;}
      finally {const duration=now()-start;if(enabled&&duration>=threshold)log('[sqlite-slow]',JSON.stringify({store,statement:label,durationMs:Math.round(duration),...(rows&&value!==undefined?{rows:rows(value)}:{})}));}
    };
    return profile?profile.measure(store,label,run,rows):run();
  };
  const prepare=db.prepare.bind(db),exec=db.exec.bind(db);
  db.prepare=sql=>{
    const label=sql.trim().replace(/\s+/g,' ').slice(0,100)+' #'+createHash('sha256').update(sql).digest('hex').slice(0,10);
    const statement=timed('prepare '+label,()=>prepare(sql));
    for(const method of ['get','all','run']) {
      const execute=statement[method].bind(statement);
      statement[method]=(...args)=>timed(label,()=>execute(...args),method==='all'?r=>r.length:method==='get'?()=>1:r=>Number(r.changes));
    }
    const iterate=statement.iterate.bind(statement);
    statement.iterate=function*(...args){
      const iterator=iterate(...args);let duration=0,rows=0,bytes=0;
      const outer=profile&&!profile.depth,counter=()=>outer?profile.readBytes():null;
      try {
        for(;;){
          const start=now(),before=counter();let next;
          if(outer)profile.depth++;
          try{next=iterator.next();}
          finally{if(outer)profile.depth--;duration+=now()-start;const after=counter();bytes=before===null||after===null||bytes===null?null:bytes+Math.max(0,after-before);}
          if(next.done)break;rows++;yield next.value;
        }
      }
      finally {
        iterator.return?.();
        if(enabled&&duration>=threshold)log('[sqlite-slow]',JSON.stringify({store,statement:label,durationMs:Math.round(duration),rows}));
        if(outer)profile.record(store,label,duration,bytes,rows);
      }
    };
    return statement;
  };
  db.exec=sql=>timed(sql.trim().replace(/\s+/g,' ').slice(0,100)+' #'+createHash('sha256').update(sql).digest('hex').slice(0,10),()=>exec(sql));
  return db;
}

// Thread read bytes cover everything this thread did meanwhile: a loop that
// awaits can include another writer's work on the same thread.
export function loopTimer(loop,{threshold=250,now=()=>performance.now(),log=console.warn,readBytes=threadReadBytes}={}) {
  const start=now(),before=readBytes();
  return details=>{
    const duration=now()-start;
    if(duration<threshold)return;
    const after=before===null?null:readBytes();
    log('[background-slow]',JSON.stringify({loop,durationMs:Math.round(duration),...(after===null?{}:{threadReadMiB:roundMiB(Math.max(0,after-before))}),...details}));
  };
}
