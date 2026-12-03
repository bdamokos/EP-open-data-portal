import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {createAmendmentBodyGc,createAmendmentIndexes,createLegacyAmendments,createSharedAmendments,matchingAmendmentBody} from './amendment-storage.mjs';
import {prepareAmendmentContributorTriggers,prepareAmendmentReadTriggers} from './amendments-store.mjs';
import {prepareAmendmentPageTriggers} from './fast-read-projections.mjs';
import {prepareGenerationCopy} from './generation-copy.mjs';
import {guardAmendmentPruneTriggers} from './generation-prune.mjs';

const PROGRESS='amendmentBodyMigration',LAYOUT='amendmentBodyLayout';
const get=(db,key)=>JSON.parse(db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value??'null');
const set=(db,key,value)=>db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,JSON.stringify(value));
const remove=(db,key)=>db.prepare('DELETE FROM meta WHERE key=?').run(key);
const type=(db,name)=>db.prepare('SELECT type FROM sqlite_schema WHERE name=?').get(name)?.type;

function transaction(db,work) {
  db.exec('BEGIN IMMEDIATE');
  try {const result=work();db.exec('COMMIT');return result;}
  catch(error) {if(db.isTransaction)db.exec('ROLLBACK');throw error;}
}

function startMigration(db,reverse) {
  const source=reverse?'amendment_rows':'amendments';
  if(db.prepare(`SELECT 1 FROM ${source} WHERE generation IS NULL LIMIT 1`).get())
    throw new Error('Cannot migrate an amendment with a missing generation.');
  if(reverse)createLegacyAmendments(db,'amendments_legacy');
  else {
    // Cover the ordered key range. A batch seeks from the checkpoint instead
    // of sorting the retained table again or walking the copied prefix.
    db.exec('CREATE INDEX amendment_migration_id ON amendments(id,generation)');
    if(db.prepare('SELECT 1 FROM amendments WHERE id IS NULL LIMIT 1').get())
      throw new Error('Cannot migrate an amendment with a missing ID.');
    createSharedAmendments(db);
  }
  // Both image versions acquire the writer lease by inserting this singleton.
  // The fence persists with the cursor until the final transaction commits.
  db.exec(`CREATE TRIGGER amendment_migration_writer_fence BEFORE INSERT ON lease BEGIN
    SELECT RAISE(ABORT,'Amendment body migration is pending. Finish the offline migration before starting a writer.'); END;`);
  const state={reverse,cursor:null,rows:0};
  set(db,PROGRESS,state);
  return state;
}

function copyBatch(db,{reverse,cursor},limit,bytes) {
  const key=reverse?'r.generation,r.id':'id,generation';
  const after=cursor?`WHERE (${key})>(?,?)`:'';
  const sql=reverse
    ?`SELECT r.rowid,r.generation,r.id,octet_length(b.body) AS bytes
      FROM amendment_rows r JOIN amendment_bodies b ON b.id=r.body_id ${after} ORDER BY ${key} LIMIT ?`
    :`SELECT rowid,generation,id,octet_length(body) AS bytes
      FROM amendments INDEXED BY amendment_migration_id ${after} ORDER BY ${key} LIMIT ?`;
  // Collect just the keys before writing. Keeping the cursor open during
  // writes would also keep its SQLite pages pinned until the batch finishes.
  const rows=[];
  let total=0;
  for(const row of db.prepare(sql).iterate(...(cursor??[]),limit)) {
    if(row.bytes===null)throw new Error(`Cannot migrate amendment ${row.id} with a missing body.`);
    rows.push(row);
    total+=row.bytes;
    if(total>=bytes)break;
  }
  if(!rows.length)return {rows:0};
  if(reverse) {
    const put=db.prepare(`INSERT INTO amendments_legacy
      SELECT r.generation,r.id,r.target,r.date,r.outcome,b.body FROM amendment_rows r JOIN amendment_bodies b ON b.id=r.body_id WHERE r.rowid=?`);
    for(const row of rows)put.run(row.rowid);
  } else {
    const find=db.prepare(matchingAmendmentBody('(SELECT body FROM amendments WHERE rowid=?)'));
    const bodyInsert=db.prepare('INSERT INTO amendment_bodies(body) SELECT body FROM amendments WHERE rowid=?');
    const put=db.prepare('INSERT INTO amendment_rows SELECT generation,id,target,date,outcome,? FROM amendments WHERE rowid=?');
    for(const row of rows) {
      const bodyId=find.get(row.id,row.rowid)?.body_id??bodyInsert.run(row.rowid).lastInsertRowid;
      put.run(bodyId,row.rowid);
    }
  }
  const {generation,id}=rows.at(-1);
  return {rows:rows.length,cursor:reverse?[generation,id]:[id,generation]};
}

function finishMigration(db,{reverse,rows}) {
  const [from,to]=reverse?['amendment_rows','amendments_legacy']:['amendments','amendment_rows'];
  const count=table=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  if(count(from)!==rows||count(to)!==rows)throw new Error('Amendment migration row counts do not match.');
  if(reverse) {
    db.exec(`DROP VIEW amendments;
      DROP TABLE amendment_rows;
      DROP TABLE amendment_body_gc;
      DROP TABLE amendment_bodies;
      ALTER TABLE amendments_legacy RENAME TO amendments;`);
    remove(db,LAYOUT);
  } else {
    db.exec(`DROP TABLE amendments;
      CREATE VIEW amendments AS SELECT r.generation,r.id,r.target,r.date,r.outcome,b.body
      FROM amendment_rows r JOIN amendment_bodies b ON b.id=r.body_id;`);
    createAmendmentBodyGc(db);
    set(db,LAYOUT,1);
  }
  createAmendmentIndexes(db,reverse?'amendments':'amendment_rows');
  // Projection rows and their readiness already describe the same input bytes.
  // Reinstall their triggers without replaying the corpus or advancing revisions.
  for(const [table,prepare,trigger] of [
    ['amendment_contributors',prepareAmendmentContributorTriggers,'amendment_contributor'],
    ['amendment_read_flags',prepareAmendmentReadTriggers,'amendment_read'],
    ['amendment_page_reads',prepareAmendmentPageTriggers,'fast_amendment_page'],
  ]) {
    if(type(db,table)!=='table')continue;
    prepare(db);
    prepareGenerationCopy(db,[trigger+'_insert']);
    guardAmendmentPruneTriggers(db,[trigger+'_delete']);
  }
  // The copied rows, key order and stage positions still match the old plan.
  const begin=get(db,'generationBegin');
  if(begin?.plan) {
    const table=reverse?'amendments':'amendment_rows';
    set(db,'generationBegin',{...begin,plan:begin.plan.split(',').map(step=>step===from?table:step).join(',')});
  }
  remove(db,PROGRESS);
  db.exec('DROP TRIGGER amendment_migration_writer_fence');
}

export function migrateAmendmentBodies({activityDirectory,reverse=false,batch=500,batchBytes=16*1024*1024,clock=Date.now,log=console.log}) {
  if(!activityDirectory)throw new Error('An activity directory is required.');
  const file=path.join(activityDirectory,'activities-v1.sqlite');
  if(!existsSync(file))throw new Error('Activity database is unavailable: '+file);
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const target=reverse?'table':'view',label=reverse?'legacy':'shared';
    for(;;) {
      const result=transaction(db,()=>{
        const lease=db.prepare('SELECT expires FROM lease WHERE id=1').get();
        if(lease?.expires>clock())throw new Error('Writer lease is active. Stop the app and wait for release or expiry.');
        const state=get(db,PROGRESS);
        if(state&&state.reverse!==reverse)throw new Error('Finish the pending amendment body migration in its original direction first.');
        if(type(db,'amendments')===target)return {noop:true};
        if(!state)return {started:true,...startMigration(db,reverse)};
        const copied=copyBatch(db,state,batch,batchBytes);
        if(!copied.rows) {
          finishMigration(db,state);
          return {finished:true,rows:state.rows};
        }
        const next={...state,cursor:copied.cursor,rows:state.rows+copied.rows};
        set(db,PROGRESS,next);
        return {rows:next.rows};
      });
      if(result.noop)log('[amendment-bodies]',`Already in the ${label} layout.`);
      else if(result.started)log('[amendment-bodies]',`Preparing the ${label} layout.`);
      else if(result.finished)log('[amendment-bodies]',`Installed the ${label} layout with ${result.rows} rows.`);
      else log('[amendment-bodies]',`Copied ${result.rows} rows.`);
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
    if(values.help)console.log('Usage: node server/migrate-amendment-bodies.mjs --activity-dir DIR [--reverse]');
    else migrateAmendmentBodies({activityDirectory:values['activity-dir'],reverse:values.reverse});
  } catch(error) {console.error('[amendment-bodies]',error.message);process.exitCode=1;}
}
