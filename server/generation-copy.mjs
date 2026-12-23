// node:sqlite keeps the values of every JS SQL function call alive until the
// statement finishes. Fast-read triggers parse each copied body in JS, so one
// INSERT ... SELECT over a whole generation holds every parsed body at once and
// can exhaust the worker heap. Copy such tables in key ranges instead; callers
// stay inside their transaction, so the copy remains atomic.
export const GENERATION_COPY_BATCH=500;
// An update replays every trigger, and each hands the whole body to JS. Smaller
// ranges keep fewer of those bodies in memory at once.
const GENERATION_UPDATE_BATCH=100;

export function copyGenerationRows(db,{table,key,select},generation,source,batch=GENERATION_COPY_BATCH) {
  const boundary=db.prepare(`SELECT ${key} AS value FROM ${table} WHERE generation=? AND ${key}>? ORDER BY ${key} LIMIT ${batch}`);
  const first=db.prepare(`SELECT ${key} AS value FROM ${table} WHERE generation=? ORDER BY ${key} LIMIT ${batch}`);
  const range=db.prepare(`${select} WHERE generation=? AND ${key}>? AND ${key}<=?`);
  const head=db.prepare(`${select} WHERE generation=? AND ${key}<=?`);
  const rest=db.prepare(`${select} WHERE generation=? AND ${key}>?`);
  let after=first.all(source).at(-1)?.value;
  if(after===undefined){db.prepare(`${select} WHERE generation=?`).run(generation,source);return;}
  head.run(generation,source,after);
  for(let next=boundary.all(source,after).at(-1)?.value;next!==undefined;next=boundary.all(source,after).at(-1)?.value){range.run(generation,source,after,next);after=next;}
  rest.run(generation,source,after);
}

// Read only keys into JS. Finish the boundary SELECT before running a statement
// that invokes JS functions; never retain a body-bearing iterator across writes.
// A view cannot name an index: `from` then selects through the physical
// tables, and the update finds each key range by its primary key.
export function updateGenerationRows(db,{table,key,where='1',indexedBy='',from=`${table}${indexedBy?' INDEXED BY '+indexedBy:''}`,set},generation,batch=GENERATION_UPDATE_BATCH) {
  const target=from.startsWith('(')?table:from;
  const head=db.prepare(`SELECT ${key} value FROM ${from} WHERE generation=? AND ${where} ORDER BY ${key} LIMIT ?`);
  const next=db.prepare(`SELECT ${key} value FROM ${from} WHERE generation=? AND ${where} AND ${key}>? ORDER BY ${key} LIMIT ?`);
  const update=db.prepare(`UPDATE ${target} SET ${set} WHERE generation=? AND ${where} AND ${key}>=? AND ${key}<=?`);
  let keys=head.all(generation,batch),changes=0,lastInsertRowid=0;
  while(keys.length) {
    const end=keys.at(-1).value,result=update.run(generation,keys[0].value,end);
    // An UPDATE through a view's INSTEAD OF trigger reports no changes; the
    // range matches exactly the keys just selected.
    changes+=keys.length;lastInsertRowid=result.lastInsertRowid;
    keys=next.all(generation,end,batch);
  }
  return {changes,lastInsertRowid};
}

const projections={
  sources:['sources',['source_reads','question_reads','question_frontiers','procedure_event_reads','motion_links','report_procedures','amendment_sitting_references','motion_sitting_summary','continuation_sittings','dossier_documents','committee_document_procedures']],
  amendments:['amendments',['amendment_contributors','amendment_read_flags','amendment_page_reads']],
  outside_contributions:['outside',['outside_directory_reads']],
  amendment_targets:['targets',['amendment_target_reads']],
};
export const projectionTables=projection=>Object.values(projections).find(([name])=>name===projection)[1];
export function copyFastReadProgress(db,projection,generation,source) {
  db.prepare('INSERT OR REPLACE INTO fast_read_progress(projection,generation,cursor,ready) SELECT projection,?,cursor,ready FROM fast_read_progress WHERE projection=? AND generation=?').run(generation,projection,source);
}
export function copyProjectedGenerationRows(db,spec,generation,source,{replay=false}={}) {
  const [projection,tables]=projections[{amendment_rows:'amendments',source_rows:'sources'}[spec.table]??spec.table];
  // Existing destination rows (extension replay) and incomplete backfills must
  // retain ordinary trigger semantics. The caller owns the single transaction.
  if(!db.isTransaction)throw new Error('Generation copy requires a transaction.');
  if(replay || !db.prepare('SELECT ready FROM fast_read_progress WHERE projection=? AND generation=?').get(projection,source)?.ready ||
      db.prepare(`SELECT 1 FROM ${spec.table} WHERE generation=? LIMIT 1`).get(generation)) {
    return copyGenerationRows(db,spec,generation,source);
  }
  db.prepare("INSERT INTO meta(key,value) VALUES ('fastReadCopyGeneration',?)").run(String(generation));
  try {
    const result=db.prepare(`${spec.select} WHERE generation=?`).run(generation,source);
    // The contributor insert trigger also invalidates mutation-sensitive cursors.
    if(projection==='amendments' && Number(result.changes))db.prepare("INSERT INTO meta(key,value) VALUES ('amendmentMutationRevision',?) ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+CAST(excluded.value AS INTEGER) AS TEXT)").run(String(result.changes));
    for(const table of tables) {
      const columns=db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name).filter(name=>name!=='generation');
      db.prepare(`INSERT INTO ${table}(generation,${columns.join(',')}) SELECT ?,${columns.join(',')} FROM ${table} WHERE generation=?`).run(generation,source);
    }
    copyFastReadProgress(db,projection,generation,source);
  } finally {
    db.prepare("DELETE FROM meta WHERE key='fastReadCopyGeneration'").run();
  }
}

// A separate shared schema gate installs only trigger definitions. Keep existing
// SQL (including mutation revisions) intact and never replay the retained corpus.
export const generationCopySchemaVersion=1;
export function prepareGenerationCopy(db,names=['amendment_contributor_insert','amendment_read_insert','fast_amendment_page_insert',
    'motion_links_insert','report_procedures_insert','amendment_sitting_insert','motion_sitting_insert',
    'refresh_policy_insert','dossier_documents_insert','committee_document_insert']) {
  for(const name of names) {
    const {sql}=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
    if(sql.includes('fastReadCopyGeneration'))continue;
    db.exec('DROP TRIGGER '+name);
    db.exec(sql.replace(/\bBEGIN\b/i,"WHEN COALESCE((SELECT value FROM meta WHERE key='fastReadCopyGeneration'),'')<>CAST(NEW.generation AS TEXT) BEGIN"));
  }
}
