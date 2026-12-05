import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {LEGACY_SOURCES_SQL,createSharedSourceTables,dropSourcePlannerStatistics,installSharedSources,sourcePlannerStatistics,internalSourceIndex,internalSourceTrigger,
  legacySourceIndexSql,legacySourceTriggerSql,sharedSourceIndexSql,sharedSourceTriggerSql} from './source-storage.mjs';

const PROGRESS='sourceBodyMigration',LAYOUT='sourceBodyLayout';
const get=(db,key)=>JSON.parse(db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value??'null');
const set=(db,key,value)=>db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,JSON.stringify(value));
const remove=(db,key)=>db.prepare('DELETE FROM meta WHERE key=?').run(key);
const type=(db,name)=>db.prepare('SELECT type FROM sqlite_schema WHERE name=?').get(name)?.type;
const schema=(db,kind,tables)=>db.prepare(`SELECT name,sql FROM sqlite_schema WHERE type=? AND tbl_name IN (${tables.map(()=>'?').join(',')}) AND sql IS NOT NULL ORDER BY name`).all(kind,...tables);

function transaction(db,work) {
  db.exec('BEGIN IMMEDIATE');
  try {const result=work();db.exec('COMMIT');return result;}
  catch(error) {if(db.isTransaction)db.exec('ROLLBACK');throw error;}
}

function startMigration(db,reverse) {
  const source=reverse?'source_rows':'sources';
  for(const column of ['generation','key'])if(db.prepare(`SELECT 1 FROM ${source} WHERE ${column} IS NULL LIMIT 1`).get())
    throw new Error(`Cannot migrate a source with a missing ${column}.`);
  // Indexes are rebuilt after the copy, one commit each, under the same names.
  const indexes=schema(db,'index',reverse?['source_rows','source_bodies']:['sources']).filter(({name})=>!internalSourceIndex(name)).map(({name})=>name);
  if(reverse)db.exec(LEGACY_SOURCES_SQL.replace('IF NOT EXISTS sources','sources_legacy'));
  else {
    // Cover the ordered key range. A batch seeks from the checkpoint instead
    // of sorting the retained table again or walking the copied prefix.
    db.exec('CREATE INDEX source_migration_key ON sources(key,generation)');
    createSharedSourceTables(db);
  }
  // Both image versions acquire the writer lease by inserting this singleton.
  // The fence persists with the cursor until the final transaction commits.
  db.exec(`CREATE TRIGGER source_migration_writer_fence BEFORE INSERT ON lease BEGIN
    SELECT RAISE(ABORT,'Source body migration is pending. Finish the offline migration before starting a writer.'); END;`);
  const state={reverse,cursor:null,rows:0,indexes};
  set(db,PROGRESS,state);
  return state;
}

function copyBatch(db,{reverse,cursor},limit,bytes) {
  const key=reverse?'r.generation,r.key':'key,generation';
  const after=cursor?`WHERE (${key})>(?,?)`:'';
  const sql=reverse
    ?`SELECT r.rowid,r.generation,r.key,octet_length(b.body) AS bytes
      FROM source_rows r JOIN source_bodies b ON b.id=r.body_id ${after} ORDER BY ${key} LIMIT ?`
    :`SELECT rowid,generation,key,octet_length(body) AS bytes
      FROM sources INDEXED BY source_migration_key ${after} ORDER BY ${key} LIMIT ?`;
  // Collect just the keys before writing. Keeping the cursor open during
  // writes would also keep its SQLite pages pinned until the batch finishes.
  const rows=[];
  let total=0;
  for(const row of db.prepare(sql).iterate(...(cursor??[]),limit)) {
    rows.push(row);
    total+=row.bytes??0;
    if(total>=bytes)break;
  }
  if(!rows.length)return {rows:0};
  if(reverse) {
    const put=db.prepare(`INSERT INTO sources_legacy
      SELECT r.generation,r.key,r.kind,b.body,r.fetched_at,r.seen FROM source_rows r JOIN source_bodies b ON b.id=r.body_id WHERE r.rowid=?`);
    for(const row of rows)put.run(row.rowid);
  } else {
    // The same matching rule as the view's insert trigger.
    const find=db.prepare(`SELECT b.id FROM sources s JOIN source_bodies b ON b.key IS s.key AND b.kind IS s.kind AND b.body IS s.body COLLATE BINARY
      WHERE s.rowid=? ORDER BY b.id LIMIT 1`);
    const bodyInsert=db.prepare('INSERT INTO source_bodies(key,kind,body) SELECT key,kind,body FROM sources WHERE rowid=?');
    const put=db.prepare('INSERT INTO source_rows SELECT generation,key,kind,?,fetched_at,seen FROM sources WHERE rowid=?');
    for(const row of rows) {
      const bodyId=find.get(row.rowid)?.id??bodyInsert.run(row.rowid).lastInsertRowid;
      put.run(bodyId,row.rowid);
    }
  }
  const {generation,key:last}=rows.at(-1);
  return {rows:rows.length,cursor:reverse?[generation,last]:[last,generation]};
}

// One index per commit: the old definition goes and its counterpart is built
// in the same transaction, so a rerun picks up at the first one left.
function moveIndex(db,{reverse,indexes}) {
  for(const name of indexes) {
    const current=db.prepare("SELECT tbl_name,sql FROM sqlite_schema WHERE type='index' AND name=?").get(name);
    if(!current)throw new Error('Source index disappeared during migration: '+name);
    if(reverse?current.tbl_name==='sources_legacy':current.tbl_name!=='sources')continue;
    const sql=reverse
      ?legacySourceIndexSql(current.sql).replace(/^(CREATE\s+INDEX\s+["\w]+\s+ON\s+)sources\(/i,'$1sources_legacy(')
      :sharedSourceIndexSql(current.sql);
    db.exec('DROP INDEX '+name);
    db.exec(sql);
    return name;
  }
  return null;
}

function finishMigration(db,{reverse,rows}) {
  const [from,to]=reverse?['source_rows','sources_legacy']:['sources','source_rows'];
  const count=table=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  if(count(from)!==rows||count(to)!==rows)throw new Error('Source migration row counts do not match.');
  const triggers=schema(db,'trigger',[from]).filter(({name})=>!internalSourceTrigger(name));
  if(reverse) {
    db.exec(`DROP VIEW sources;
      DROP TABLE source_rows;
      DROP TABLE source_body_gc;
      DROP TABLE source_bodies;
      ALTER TABLE sources_legacy RENAME TO sources;`);
    dropSourcePlannerStatistics(db);
    remove(db,LAYOUT);
  } else {
    db.exec('DROP TABLE sources');
    installSharedSources(db);
    sourcePlannerStatistics(db);
    set(db,LAYOUT,1);
  }
  // Projection rows already describe the same input bytes. Reinstall their
  // triggers, including copy and prune guards, without replaying the corpus.
  for(const {sql} of triggers)db.exec(reverse?legacySourceTriggerSql(sql):sharedSourceTriggerSql(sql));
  // The copied rows, key order and stage positions still match the old plan.
  const begin=get(db,'generationBegin');
  if(begin?.plan) {
    const table=reverse?'sources':'source_rows',old=reverse?'source_rows':'sources';
    set(db,'generationBegin',{...begin,plan:begin.plan.split(',').map(step=>step===old?table:step).join(',')});
  }
  remove(db,PROGRESS);
  db.exec('DROP TRIGGER source_migration_writer_fence');
}

export function migrateSourceBodies({activityDirectory,reverse=false,batch=2000,batchBytes=32*1024*1024,clock=Date.now,log=console.log}) {
  if(!activityDirectory)throw new Error('An activity directory is required.');
  const file=path.join(activityDirectory,'activities-v1.sqlite');
  if(!existsSync(file))throw new Error('Activity database is unavailable: '+file);
  const db=new DatabaseSync(file);
  const started=performance.now(),elapsed=()=>Math.round((performance.now()-started)/1000)+' s';
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-262144;');
    const target=reverse?'table':'view',label=reverse?'legacy':'shared';
    let reported=0;
    for(;;) {
      const result=transaction(db,()=>{
        const lease=db.prepare('SELECT expires FROM lease WHERE id=1').get();
        if(lease?.expires>clock())throw new Error('Writer lease is active. Stop the app and wait for release or expiry.');
        const state=get(db,PROGRESS);
        if(state&&state.reverse!==reverse)throw new Error('Finish the pending source body migration in its original direction first.');
        if(type(db,'sources')===target)return {noop:true};
        if(!state)return {started:true,...startMigration(db,reverse)};
        if(!state.copied) {
          const copied=copyBatch(db,state,batch,batchBytes);
          const next=copied.rows?{...state,cursor:copied.cursor,rows:state.rows+copied.rows}:{...state,copied:true};
          set(db,PROGRESS,next);
          return copied.rows?{rows:next.rows}:{copied:true,rows:next.rows};
        }
        const index=moveIndex(db,state);
        if(index)return {index};
        finishMigration(db,state);
        return {finished:true,rows:state.rows};
      });
      if(result.noop)log('[source-bodies]',`Already in the ${label} layout.`);
      else if(result.started)log('[source-bodies]',`Preparing the ${label} layout.`);
      else if(result.finished)log('[source-bodies]',`Installed the ${label} layout with ${result.rows} rows after ${elapsed()}.`);
      else if(result.index)log('[source-bodies]',`Built index ${result.index} after ${elapsed()}.`);
      else if(result.copied)log('[source-bodies]',`Copied all ${result.rows} rows after ${elapsed()}.`);
      else if(result.rows-reported>=10000||reported===0){reported=result.rows;log('[source-bodies]',`Copied ${result.rows} rows after ${elapsed()}.`);}
      if(result.finished||result.noop) {
        const checkpoint=db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get();
        if(checkpoint.busy)throw new Error('The layout is committed. Stop database readers and rerun to finish the WAL checkpoint.');
        return result;
      }
    }
  } finally {db.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const {values}=parseArgs({options:{'activity-dir':{type:'string'},reverse:{type:'boolean'},help:{type:'boolean'}}});
    if(values.help)console.log('Usage: node server/migrate-source-bodies.mjs --activity-dir DIR [--reverse]');
    else migrateSourceBodies({activityDirectory:values['activity-dir'],reverse:values.reverse});
  } catch(error) {console.error('[source-bodies]',error.message);process.exitCode=1;}
}
