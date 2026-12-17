import {amendmentStorage,collectAmendmentBodies} from './amendment-storage.mjs';

// Additive preparation: no body reads, projection replay or corpus rewrite.
export const generationPruneSchemaVersion=1;
export const amendmentPruneProjections=['amendment_contributors','amendment_read_flags','amendment_page_reads','amendment_procedure_targets','amendment_target_reads'];
const extensions=['amendment_targets','amendment_jobs','amendment_member_dependencies','amendment_member_pending','amendment_author_targets','amendment_member_current','amendment_dependency_bootstrap'];
export function prepareGenerationPrune(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS amendment_contributor_identity ON amendment_contributors(generation,amendment_id,person_id);
    CREATE INDEX IF NOT EXISTS amendment_procedure_target ON amendment_procedure_targets(generation,target);`);
  guardAmendmentPruneTriggers(db,['amendment_contributor_delete','amendment_read_delete','fast_amendment_page_delete','amendment_procedure_delete','fast_amendment_targets_delete']);
}
export function guardAmendmentPruneTriggers(db,names) {
  // Only source-table DELETE triggers are gated. In particular, never gate or
  // add triggers on REPLACE-written projections, whose recursive mode varies.
  for(const name of names) {
    const {sql}=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
    if(sql.includes('amendmentPruneGeneration'))continue;
    db.exec('DROP TRIGGER '+name);
    db.exec(sql.replace(/\bBEGIN\b/i,"WHEN COALESCE((SELECT value FROM meta WHERE key='amendmentPruneGeneration'),'')<>CAST(OLD.generation AS TEXT) BEGIN"));
  }
}

// Separate seeks avoid scanning both retained generations at the end of a
// batched copy and on publish. Recovery can leave a gap between the two.
export function generationPruneRanges(first,second) {
  const low=Math.min(first,second),high=Math.max(first,second);
  return [['generation<?',[low]],['generation>? AND generation<?',[low,high]],['generation>?',[high]]];
}

// The guard must never survive a commit. Body GC is deliberately unguarded.
export function withAmendmentPruneGuard(db,discard,remove) {
  if(!db.isTransaction)throw new Error('Generation pruning requires a transaction.');
  db.prepare("INSERT INTO meta(key,value) VALUES ('amendmentPruneGeneration',?)").run(String(discard));
  try {return remove();}
  finally {db.exec("DELETE FROM meta WHERE key='amendmentPruneGeneration'");}
}

// One invalidation per changed batch suffices, including orphan projections.
export function invalidateAmendmentPrune(db) {
  db.exec("INSERT INTO meta(key,value) VALUES ('amendmentMutationRevision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT)");
}

export function pruneAmendmentGenerations(db,generation,old) {
  if(!db.isTransaction)throw new Error('Generation pruning requires a transaction.');
  const base=[amendmentStorage(db).table,...extensions];
  // Include orphaned projections from interrupted legacy writers as well.
  const tables=[...amendmentPruneProjections,...base];
  const generations=tables.map(table=>`SELECT generation FROM ${table}`).join(' UNION ALL ')+
    " UNION ALL SELECT generation FROM fast_read_progress WHERE projection IN ('amendments','targets')";
  const removed=generationPruneRanges(generation,old).flatMap(([where,args])=>
    db.prepare(`SELECT DISTINCT generation FROM (${generations}) WHERE ${where}`).all(...args));
  for(const {generation:discard} of removed)withAmendmentPruneGuard(db,discard,()=>{
    db.prepare("DELETE FROM fast_read_progress WHERE generation=? AND projection IN ('amendments','targets')").run(discard);
    let changed=0;
    for(const table of tables)changed+=Number(db.prepare(`DELETE FROM ${table} WHERE generation=?`).run(discard).changes);
    if(changed)invalidateAmendmentPrune(db);
  });
  collectAmendmentBodies(db);
}
