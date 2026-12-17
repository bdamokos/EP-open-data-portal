import {SittingSnapshotHints,sittingSnapshotHints,SITTING_HINT_LIMIT} from './sitting-snapshot-hints.mjs';
import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {absolutePathFromEnvironment,integerFromEnvironment} from './config.mjs';
import {observeSqlite} from './sqlite-observability.mjs';
import {prepareMemberVoteRecord} from './member-vote-record-schema.mjs';

export const SITTING_SNAPSHOT_SCHEMA=4, SITTING_CALENDAR_VERSION=1;
export const SNAPSHOT_MAX_BYTES=32*1024*1024;
export const snapshotDiskLimit=()=>integerFromEnvironment('SITTING_SNAPSHOT_MAX_DISK_MIB',256,16,2048)*1024*1024;
const encode=value=>{
  const json=JSON.stringify(value);
  if(Buffer.byteLength(json)>SNAPSHOT_MAX_BYTES)throw new Error('Sitting snapshot exceeds its bounded size.');
  return gzipSync(json);
};
const decode=body=>JSON.parse(gunzipSync(body,{maxOutputLength:SNAPSHOT_MAX_BYTES}).toString('utf8'));
export class SnapshotDecodeBudgetError extends Error {
  constructor(){super('The retained snapshot exceeds the bounded period size.');}
}

export function retryableSnapshotRefresh(error){
  if(!error||['request_timeout','request_cancelled'].includes(error.code))return false;
  if(['upstream_busy','odp_rate_limited','vote_source_unavailable','vote_period_budget','vote_source_size','odp_size','ECONNRESET','ETIMEDOUT','ENOTFOUND','EAI_AGAIN'].includes(error.code))return true;
  // Page coverage retains only the code and message of an ODP HTTP error.
  const status=error.upstreamStatus??(error.code==='odp_unavailable'
    ?Number(error.message?.match(/\((\d{3})\)/)?.[1]):error.status);
  if(error.code!=='odp_unavailable'&&/^(odp_|vote_)/.test(error.code||''))return false;
  return status===429||status>=500&&status<600||!error.code&&status===undefined;
}

export const staleSnapshotSources=(sources,error)=>sources.map(source=>({...source,stale:true,refreshInProgress:false,refreshError:error.message}));
export const validSnapshotSources=sources=>Array.isArray(sources)&&sources.every(source=>
  typeof source?.url==='string'&&Number.isFinite(Date.parse(source.fetchedAt))&&/^[a-f0-9]{64}$/.test(source.contentHash));

// Absent declarations differ from an explicitly empty result or child set.
const declarations=node=>JSON.stringify(node?.consists_of==null?null:[...new Set(
  (Array.isArray(node.consists_of)?node.consists_of:[node.consists_of]).map(ref=>String(ref?.id||ref||'').replace(/^https?:\/\/data\.europarl\.europa\.eu\//,''))
)].sort());
export const sameSnapshotDeclarations=(left,right)=>declarations(left)===declarations(right);

// Additive, generation-independent observations, prepared before HTTP startup.
export function prepareSittingSnapshots(store) {
  store.assertWriter();
  store.db.exec(`CREATE TABLE IF NOT EXISTS sitting_snapshots (
    kind TEXT, version INTEGER, id TEXT, complete INTEGER NOT NULL DEFAULT 0,
    checked_at INTEGER, next_check INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 0, error TEXT, body BLOB,
    PRIMARY KEY(kind,version,id));
    CREATE INDEX IF NOT EXISTS sitting_snapshot_due ON sitting_snapshots(next_check,priority DESC);
    CREATE TABLE IF NOT EXISTS sitting_snapshot_staging (
    kind TEXT, version INTEGER, id TEXT, key TEXT, saved_at INTEGER, body BLOB,
    PRIMARY KEY(kind,version,id,key));`);
  prepareMemberVoteRecord(store);
  store.set('sittingSnapshotSchema',SITTING_SNAPSHOT_SCHEMA);
}

export {SittingSnapshotHints,sittingSnapshotHints,SITTING_HINT_LIMIT};

// Only days decoded here for immutable use can shortcut period hashing.
// An alternate reader may return the same mutable object after a correction.
const reusableDays=new WeakSet();
export const isReusableVoteDay=day=>reusableDays.has(day);

export class SittingSnapshotReader {
  // Opt-in immutable bodies only. The reader owns this LRU, including when
  // several services share it. A new connection starts with an empty cache.
  #decoded=new Map();
  #decodedSize=0;
  constructor({db=null,directory=()=>absolutePathFromEnvironment('ACTIVITY_INDEX_DIR'),clock=Date.now,hints=sittingSnapshotHints}={}){this.db=db;this.directory=directory;this.clock=clock;this.hints=hints;this.owned=false;}
  connection(){
    if(this.db)return this.db;
    const directory=typeof this.directory==='function'?this.directory():this.directory;
    if(!directory)return null;
    const filename=path.join(directory,'activities-v1.sqlite');
    if(!existsSync(filename))return null;
    let db;
    try {
      db=observeSqlite(new DatabaseSync(filename,{readOnly:true}),'sitting-snapshots');
      db.exec('PRAGMA busy_timeout=250;');
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sitting_snapshots'").get()){db.close();return null;}
      this.db=db;this.owned=true;return db;
    }catch{db?.close();return null;}
  }
  // retained: ignore the re-check time. lastGood: also keep a complete body whose
  // latest refresh failed, for readers of final records such as past votes.
  // partial: with lastGood, also a body that never became complete (its voting records may be).
  // decodedBudget: share the remaining uncompressed JSON bytes across reads.
  // reuse: the caller treats this record and all nested fields as immutable.
  read(kind,version,id,{retained=false,lastGood=false,partial=false,decodedBudget,onStamp,reuse=false}={}){
    const maxOutputLength=Math.min(SNAPSHOT_MAX_BYTES,decodedBudget?.remainingBytes??SNAPSHOT_MAX_BYTES);
    try {
      // Always recheck eligibility and read the stamp atomically with the
      // payload. Even a failed refresh can change eligibility without a new body.
      const db=this.connection();
      if(!db)return null;
      const row=db.prepare(`SELECT body${onStamp||reuse?",checked_at||':'||length(body)||':'||hex(substr(body,-8)) AS stamp":''} FROM sitting_snapshots WHERE kind=? AND version=? AND id=?${lastGood&&partial?'':' AND complete=1'}${lastGood?'':' AND error IS NULL AND next_check>?'}`).get(...[kind,version,id,...lastGood?[]:[retained?0:this.clock()]]);
      if(!row?.body)return null;
      if(!reuse&&!decodedBudget){const value=decode(row.body);onStamp?.(row.stamp);return value;}
      if(maxOutputLength===0)throw new SnapshotDecodeBudgetError();
      const key=reuse&&row.stamp?JSON.stringify([kind,version,id]):null;
      let entry=key&&this.#decoded.get(key);
      // The gzip footer is a useful stamp, not a proof of equality. Reject
      // corruption or a collision even when the time and length also match.
      if(entry&&entry.db===db&&entry.stamp===row.stamp&&Buffer.compare(entry.body,row.body)===0){
        if(entry.decodedBytes>maxOutputLength)throw new SnapshotDecodeBudgetError();
        this.#decoded.delete(key);
        this.#decoded.set(key,entry);
      }else{
        const json=gunzipSync(row.body,{maxOutputLength});
        const value=JSON.parse(json.toString('utf8'));
        const size=json.length+row.body.length;
        if(entry){this.#decoded.delete(key);this.#decodedSize-=entry.size;}
        entry={db,stamp:row.stamp,body:row.body,value,decodedBytes:json.length,size};
        if(key&&size<=SNAPSHOT_MAX_BYTES){
          if(kind==='votes'&&value?.day&&typeof value.day==='object')reusableDays.add(value.day);
          this.#decoded.set(key,entry);
          this.#decodedSize+=size;
          while(this.#decoded.size>8||this.#decodedSize>SNAPSHOT_MAX_BYTES){
            const oldest=this.#decoded.keys().next().value;
            this.#decodedSize-=this.#decoded.get(oldest).size;
            this.#decoded.delete(oldest);
          }
        }
      }
      if(decodedBudget)decodedBudget.remainingBytes-=entry.decodedBytes;
      onStamp?.(row.stamp);
      return entry.value;
    }catch(error){
      if(error instanceof SnapshotDecodeBudgetError)throw error;
      if(decodedBudget&&error.code==='ERR_BUFFER_TOO_LARGE')throw new SnapshotDecodeBudgetError();
      // Unavailable/corrupt local evidence falls back to the public reader.
    }
    return null;
  }
  enqueue(kind,version,id,options){this.hints.enqueue(kind,version,id,options);}
  close(){if(this.owned)this.db.close();this.db=null;this.#decoded.clear();this.#decodedSize=0;}
}
export const sittingSnapshots=new SittingSnapshotReader();

export class SittingSnapshotWriter {
  constructor(store,{diskLimit=snapshotDiskLimit()}={}){this.store=store;this.db=store.db;this.diskLimit=diskLimit;}
  enqueue(kind,version,id,priority=0,{changedDeclarations=false}={}){
    this.store.assertWriter();
    // Changed declarations reopen successful observations, preserving failure backoff.
    this.db.prepare('INSERT INTO sitting_snapshots(kind,version,id,priority) VALUES (?,?,?,?) ON CONFLICT(kind,version,id) DO UPDATE SET priority=MAX(priority,excluded.priority),next_check=CASE WHEN ? AND complete=1 AND error IS NULL THEN 0 ELSE next_check END').run(kind,version,id,priority,Number(changedDeclarations));
  }
  due(now){return this.db.prepare('SELECT kind,version,id,attempts FROM sitting_snapshots WHERE next_check<=? ORDER BY priority DESC,next_check,id DESC LIMIT 1').get(now);}
  hasDue(now){return Boolean(this.db.prepare('SELECT 1 FROM sitting_snapshots WHERE next_check<=? LIMIT 1').get(now));}
  usage(){return this.db.prepare('SELECT COALESCE(SUM(length(body)),0) AS n FROM sitting_snapshots').get().n+this.db.prepare('SELECT COALESCE(SUM(length(body)),0) AS n FROM sitting_snapshot_staging').get().n;}
  retain(job,value,{complete,now,next,preserveStage=false}){
    this.store.assertWriter();
    const body=encode(value);
    this.store.transaction(()=>{
      this.store.assertWriter();
      const old=this.db.prepare('SELECT length(body) AS n FROM sitting_snapshots WHERE kind=? AND version=? AND id=?').get(job.kind,job.version,job.id)?.n||0;
      const staged=this.db.prepare('SELECT COALESCE(SUM(length(body)),0) AS n FROM sitting_snapshot_staging WHERE kind=? AND version=? AND id=?').get(job.kind,job.version,job.id).n;
      if(this.usage()-old-(preserveStage?0:staged)+body.length>this.diskLimit)throw new Error('Sitting snapshots reached their configured disk limit.');
      this.db.prepare('UPDATE sitting_snapshots SET body=?,complete=?,checked_at=?,next_check=?,attempts=?,priority=0,error=NULL WHERE kind=? AND version=? AND id=?').run(body,Number(complete),now,next,complete?0:job.attempts+1,job.kind,job.version,job.id);
      if(!preserveStage)this.clearStage(job);
    });
  }

  fail(job,error,next){
    this.store.assertWriter();
    this.db.prepare('UPDATE sitting_snapshots SET attempts=attempts+1,next_check=?,priority=0,error=? WHERE kind=? AND version=? AND id=?').run(next,error.message,job.kind,job.version,job.id);
    if(!['calendar','agenda','debate'].includes(job.kind))this.clearStage(job);
  }
  stage(job,key,record,now){
    this.store.assertWriter();const body=encode(record);
    if(this.usage()+body.length>this.diskLimit)throw new Error('Sitting snapshots reached their configured disk limit.');
    this.db.prepare('INSERT OR REPLACE INTO sitting_snapshot_staging VALUES (?,?,?,?,?,?)').run(job.kind,job.version,job.id,key,now,body);
  }
  staged(job,key,now){
    const row=this.db.prepare('SELECT body FROM sitting_snapshot_staging WHERE kind=? AND version=? AND id=? AND key=? AND saved_at>?').get(job.kind,job.version,job.id,key,now-60*60_000);
    return row?decode(row.body):null;
  }
  unstage(job,key){this.store.assertWriter();this.db.prepare('DELETE FROM sitting_snapshot_staging WHERE kind=? AND version=? AND id=? AND key=?').run(job.kind,job.version,job.id,key);}
  clearStage(job){this.db.prepare('DELETE FROM sitting_snapshot_staging WHERE kind=? AND version=? AND id=?').run(job.kind,job.version,job.id);}
}
