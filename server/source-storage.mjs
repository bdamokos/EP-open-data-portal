// Retained generations mostly hold the same source bodies. The shared layout
// stores each distinct body once per key and keeps a `sources` view with the
// legacy columns, so reads and writes keep their SQL. INSTEAD OF triggers turn
// view writes into row and body writes; the projection triggers live on
// source_rows. The layout only changes offline (migrate-source-bodies.mjs).
const legacy=Object.freeze({shared:false,table:'sources',body:'body'});
const shared=Object.freeze({shared:true,table:'source_rows',body:'body_id'});
const layouts=new WeakMap();

export function sourceStorage(db) {
  if(!layouts.has(db))layouts.set(db,db.prepare("SELECT type FROM sqlite_schema WHERE name='sources'").get()?.type==='view'?shared:legacy);
  return layouts.get(db);
}

export const LEGACY_SOURCES_SQL='CREATE TABLE IF NOT EXISTS sources (generation INTEGER, key TEXT, kind TEXT, body TEXT, fetched_at TEXT, seen INTEGER DEFAULT 0, PRIMARY KEY(generation,key))';
// Every source index is on source_bodies, without the generation, and is
// evaluated once per distinct body. Key and kind come from the body so that
// partial-index conditions on kind apply; a generation filter then probes
// source_rows by its primary key. source_rows keeps kind for its triggers.
export const SHARED_SOURCES_VIEW=`CREATE VIEW sources AS SELECT r.generation AS generation,b.key AS key,b.kind AS kind,b.body AS body,r.fetched_at AS fetched_at,r.seen AS seen
  FROM source_rows r JOIN source_bodies b ON b.id=r.body_id AND b.key=r.key`;
// Rows share a body only for the same key and kind and byte-identical text.
const match=ref=>`SELECT id FROM source_bodies WHERE key IS ${ref}.key AND kind IS ${ref}.kind AND body IS ${ref}.body COLLATE BINARY ORDER BY id LIMIT 1`;
const storeBody=ref=>`INSERT INTO source_bodies(key,kind,body) SELECT ${ref}.key,${ref}.kind,${ref}.body WHERE NOT EXISTS(${match(ref)})`;
const row=ref=>`generation IS ${ref}.generation AND key IS ${ref}.key`;

export function createSharedSourceTables(db) {
  db.exec(`CREATE TABLE source_bodies(id INTEGER PRIMARY KEY,key TEXT,kind TEXT,body TEXT);
    CREATE TABLE source_rows(generation INTEGER,key TEXT,kind TEXT,body_id INTEGER NOT NULL,fetched_at TEXT,seen INTEGER DEFAULT 0,PRIMARY KEY(generation,key));
    CREATE INDEX source_body_key ON source_bodies(key,kind);`);
}

export function installSharedSources(db) {
  // Row counts by kind (status) read this instead of every body.
  db.exec(`CREATE INDEX IF NOT EXISTS source_row_body ON source_rows(body_id);
    CREATE INDEX IF NOT EXISTS source_row_kind ON source_rows(generation,kind);
    ${SHARED_SOURCES_VIEW};
    CREATE TABLE source_body_gc(body_id INTEGER PRIMARY KEY);
    CREATE TRIGGER source_body_gc_delete AFTER DELETE ON source_rows
      WHEN NOT EXISTS(SELECT 1 FROM source_rows WHERE body_id=OLD.body_id)
      BEGIN INSERT INTO source_body_gc VALUES (OLD.body_id) ON CONFLICT DO NOTHING; END;
    CREATE TRIGGER source_body_gc_update AFTER UPDATE OF body_id ON source_rows
      WHEN OLD.body_id<>NEW.body_id AND NOT EXISTS(SELECT 1 FROM source_rows WHERE body_id=OLD.body_id)
      BEGIN INSERT INTO source_body_gc VALUES (OLD.body_id) ON CONFLICT DO NOTHING; END;
    CREATE TRIGGER source_view_insert INSTEAD OF INSERT ON sources BEGIN
      SELECT RAISE(ABORT,'A source needs a generation and key.') WHERE NEW.generation IS NULL OR NEW.key IS NULL;
      ${storeBody('NEW')};
      INSERT OR IGNORE INTO source_body_gc SELECT body_id FROM source_rows WHERE ${row('NEW')} AND body_id<>(${match('NEW')});
      INSERT INTO source_rows(generation,key,kind,body_id,fetched_at,seen) VALUES (NEW.generation,NEW.key,NEW.kind,(${match('NEW')}),NEW.fetched_at,COALESCE(NEW.seen,0));
      INSERT OR IGNORE INTO source_body_gc SELECT id FROM source_bodies WHERE id=(${match('NEW')}) AND NOT EXISTS(SELECT 1 FROM source_rows WHERE body_id=source_bodies.id);
    END;
    CREATE TRIGGER source_view_update_body INSTEAD OF UPDATE OF kind,body ON sources BEGIN
      ${storeBody('NEW')};
      UPDATE source_rows SET kind=NEW.kind,body_id=(${match('NEW')}) WHERE ${row('OLD')};
    END;
    CREATE TRIGGER source_view_update_fetched INSTEAD OF UPDATE OF fetched_at ON sources BEGIN UPDATE source_rows SET fetched_at=NEW.fetched_at WHERE ${row('OLD')}; END;
    CREATE TRIGGER source_view_update_seen INSTEAD OF UPDATE OF seen ON sources BEGIN UPDATE source_rows SET seen=NEW.seen WHERE ${row('OLD')}; END;
    CREATE TRIGGER source_view_update_key INSTEAD OF UPDATE OF generation,key ON sources
      WHEN NEW.generation IS NOT OLD.generation OR NEW.key IS NOT OLD.key BEGIN SELECT RAISE(ABORT,'Change a source key by deleting and inserting the row.'); END;
    CREATE TRIGGER source_view_delete INSTEAD OF DELETE ON sources BEGIN DELETE FROM source_rows WHERE ${row('OLD')}; END;`);
}

// New databases use the legacy table. ACTIVITY_SOURCE_LAYOUT=shared starts
// them in the shared layout instead, so the test suite can run on both.
export function createInitialSources(db) {
  if(process.env.ACTIVITY_SOURCE_LAYOUT!=='shared'||db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sources'").get())return;
  createSharedSourceTables(db);
  installSharedSources(db);
  sourcePlannerStatistics(db);
}

// Triggers that belong to the layout itself, not to a projection.
export const internalSourceTrigger=name=>/^source_(body_gc|view)_/.test(name);
export const internalSourceIndex=name=>/^(sqlite_autoindex_|source_(row|body)_|source_migration_)/.test(name);

// Statements in a script: triggers end at the first `; END`, others at `;`.
function statements(sql) {
  const parts=[];
  for(let rest=sql;rest.trim();) {
    const start=rest.search(/\S/),head=rest.slice(start);
    const end=/^CREATE\s+TRIGGER\b/i.test(head)?head.search(/;\s*END\b/i):-1;
    let length;
    if(end>=0)length=end+head.slice(end).match(/;\s*END\b\s*;?/i)[0].length;
    else {const semicolon=head.indexOf(';');length=semicolon<0?head.length:semicolon+1;}
    parts.push(head.slice(0,length));
    rest=head.slice(length);
  }
  return parts;
}
function closingParen(sql,open) {
  let depth=0,quote=null;
  for(let i=open;i<sql.length;i++) {
    const c=sql[i];
    if(quote){if(c===quote)quote=null;continue;}
    if(c==="'"||c==='"')quote=c;
    else if(c==='(')depth++;
    else if(c===')'&&--depth===0)return i;
  }
  throw new Error('Unbalanced source index definition.');
}
const sourceIndexHead=/^(CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["\w]+\s+ON\s+)"?sources"?\s*\(/i;
const sourceTriggerHead=/^(CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?["\w]+\s+(?:AFTER|BEFORE)\s+(?:INSERT|DELETE|UPDATE(?:\s+OF\s+([\w\s,]+?))?)\s+ON\s+)"?sources"?(?=\s)/i;
const bodyRead=ref=>`(SELECT body FROM source_bodies WHERE id=${ref}.body_id)`;

// A top-level `kind=...` or `kind IN (...)` term of a partial index condition.
function fixesKind(condition) {
  let top=condition.replace(/'[^']*'/g,"''");
  for(let previous;previous!==top;)previous=top,top=top.replace(/\([^()]*\)/g,'');
  return !/\bOR\b/i.test(top)&&/(^|\bAND)\s*kind\s*(=\s*''|IN\b)/i.test(top);
}
// Legacy index columns start with the generation. The shared index keeps the
// rest of the definition on source_bodies. Where a partial index fixes the
// kind, the kind takes the generation's place: SQLite seeks such an index by
// the query's kind, but will not choose a full scan of it for an ordered read.
// The collation marks the added column, so the reverse is exact.
const ADDED_KIND='kind COLLATE BINARY';
export function sharedSourceIndexSql(sql) {
  const head=sql.match(sourceIndexHead);
  if(!head)return sql;
  const open=head[0].length-1,close=closingParen(sql,open);
  const columns=sql.slice(open+1,close).trim(),rest=sql.slice(close+1);
  if(!/^generation\s*,/i.test(columns))throw new Error('A source index must start with its generation: '+sql);
  const kept=columns.replace(/^generation\s*,\s*/i,''),condition=rest.match(/^\s*WHERE\b([\s\S]*)$/i)?.[1];
  const added=condition&&fixesKind(condition)&&!/^kind\b/i.test(kept)?ADDED_KIND+',':'';
  return head[1]+'source_bodies('+added+kept+')'+rest;
}
export function legacySourceIndexSql(sql) {
  const head=sql.match(/^(CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["\w]+\s+ON\s+)"?source_bodies"?\s*\(/i);
  if(!head)return sql;
  const rest=sql.slice(head[0].length);
  return head[1]+'sources(generation,'+(rest.startsWith(ADDED_KIND+',')?rest.slice(ADDED_KIND.length+1):rest);
}
export function sharedSourceTriggerSql(sql) {
  const head=sql.match(sourceTriggerHead);
  if(!head)return sql;
  if(sql.includes('source_bodies'))throw new Error('A legacy source trigger cannot read source_bodies.');
  const columns=head[2]&&[...new Set(head[2].split(',').map(column=>column.trim()).map(column=>column==='body'?'body_id':column))].join(',');
  const start=columns?head[1].replace(head[2],columns):head[1];
  return start+'source_rows'+sql.slice(head[0].length).replace(/\b(NEW|OLD)\.body\b/g,(_,ref)=>bodyRead(ref));
}
export function legacySourceTriggerSql(sql) {
  const head=sql.match(/^(CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?["\w]+\s+(?:AFTER|BEFORE)\s+(?:INSERT|DELETE|UPDATE(?:\s+OF\s+([\w\s,]+?))?)\s+ON\s+)"?source_rows"?(?=\s)/i);
  if(!head)return sql;
  const start=head[2]?head[1].replace(head[2],head[2].split(',').map(column=>column.trim()==='body_id'?'body':column.trim()).join(',')):head[1];
  let body=sql.slice(head[0].length);
  for(const ref of ['NEW','OLD'])body=body.split(bodyRead(ref)).join(ref+'.body');
  if(/\bbody_id\b|source_bodies/.test(body))throw new Error('A shared source trigger reads storage the legacy layout lacks.');
  return start+'sources'+body;
}

// Index and trigger definitions in schema scripts name the legacy table.
// Applied to the shared layout, each script installs the same definitions on
// the physical tables; other statements pass through unchanged.
export function sourceSchemaSql(db,sql) {
  if(!sourceStorage(db).shared)return sql;
  return statements(sql).map(statement=>sharedSourceTriggerSql(sharedSourceIndexSql(statement))).join('\n');
}
export function execSourceSchema(db,sql) {
  const created=sourceStorage(db).shared&&db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='index' AND tbl_name='source_bodies'").get().n;
  db.exec(sourceSchemaSql(db,sql));
  // A source index added after the migration gets the same fixed statistics.
  if(created!==false&&db.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='index' AND tbl_name='source_bodies'").get().n!==created)sourcePlannerStatistics(db);
}

// A read that must use a named source index. On the shared layout the index
// sits on one of the physical tables, so the join names it there instead.
export function sourcesIndexedBy(db,index,alias='sources') {
  if(!sourceStorage(db).shared)return `sources ${alias==='sources'?'':alias+' '}INDEXED BY ${index}`;
  return `(SELECT r.generation AS generation,b.key AS key,b.kind AS kind,b.body AS body,r.fetched_at AS fetched_at,r.seen AS seen
    FROM source_bodies b INDEXED BY ${index} CROSS JOIN source_rows r WHERE r.key=b.key AND r.body_id=b.id) ${alias}`;
}

// Without statistics SQLite assumes a generation selects a few rows and walks
// it, reading every body. These fixed figures describe the retained shape
// instead: a generation holds half of the rows, a kind a tenth of the
// bodies, keys and body expressions few, and partial indexes a small share.
// They depend on the definitions only, so every database plans alike.
const STATS_ROWS=150000,STATS_BODIES=80000,STATS_PARTIAL=5000;
export function sourcePlannerStatistics(db) {
  // Only ANALYZE creates the statistics table; the queue table is small.
  if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_stat1'").get())db.exec('ANALYZE source_body_gc');
  db.exec("DELETE FROM sqlite_stat1 WHERE tbl IN ('source_rows','source_bodies','source_body_gc')");
  const put=db.prepare('INSERT INTO sqlite_stat1 VALUES (?,?,?)');
  put.run('source_rows','sqlite_autoindex_source_rows_1',`${STATS_ROWS} ${STATS_ROWS/2} 1`);
  put.run('source_rows','source_row_body',`${STATS_ROWS} 2`);
  put.run('source_rows','source_row_kind',`${STATS_ROWS} ${STATS_ROWS/2} ${STATS_ROWS/20}`);
  for(const {name,sql} of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name='source_bodies' AND sql IS NOT NULL").all()) {
    const columns=db.prepare('SELECT name FROM pragma_index_xinfo(?) WHERE key=1 ORDER BY seqno').all(name).map(column=>column.name);
    const size=/\bWHERE\b/i.test(sql.slice(closingParen(sql,sql.indexOf('('))))?STATS_PARTIAL:STATS_BODIES;
    put.run('source_bodies',name,[size,...columns.map((column,i)=>i===0&&column==='kind'?(size===STATS_PARTIAL?size:size/10):i===columns.length-1?1:2)].join(' '));
  }
  // Load the figures into this connection's schema; others read them on open.
  db.exec('ANALYZE sqlite_schema');
}
// ANALYZE may also create the sample table; remove what the forward run added.
export function dropSourcePlannerStatistics(db) {
  for(const table of ['sqlite_stat1','sqlite_stat4']) {
    if(!db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table))continue;
    db.exec(`DELETE FROM ${table} WHERE tbl IN ('source_rows','source_bodies','source_body_gc')`);
    if(!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())db.exec('DROP TABLE '+table);
  }
}

// A whole-generation read in key order, streamed from the row primary key as
// the legacy table did, instead of sorting bodies found through a kind index.
export function sourcesInKeyOrder(db,alias='sources') {
  if(!sourceStorage(db).shared)return alias==='sources'?'sources':'sources '+alias;
  return `(SELECT r.generation AS generation,r.key AS key,r.kind AS kind,b.body AS body,r.fetched_at AS fetched_at,r.seen AS seen
    FROM source_rows r CROSS JOIN source_bodies b WHERE b.id=r.body_id) ${alias}`;
}

// SQLite cannot flatten a join view into the right side of a LEFT JOIN and
// would materialize every body. The shared form joins the row, then its body:
// `alias` names the body (key, kind, body) and `row` the row (generation,
// fetched_at, seen). `condition` receives the alias that holds the row.
export function leftJoinSources(db,alias,condition) {
  if(!sourceStorage(db).shared)return {join:`LEFT JOIN sources ${alias} ON ${condition(alias)}`,row:alias};
  const row=alias+'_row';
  return {join:`LEFT JOIN source_rows ${row} ON ${condition(row)} LEFT JOIN source_bodies ${alias} ON ${alias}.id=${row}.body_id`,row};
}

export const sourceBodyGcPending=db=>sourceStorage(db).shared&&Boolean(db.prepare('SELECT 1 FROM source_body_gc LIMIT 1').get());

// The queue changes with the rows in the same commit, so collection can stop
// after any batch. Recheck all references, including unpublished generations.
export function collectSourceBodies(db,limit=200) {
  if(!sourceStorage(db).shared)return 0;
  if(!db.isTransaction)throw new Error('Source body collection requires a transaction.');
  let last,bytes=0;
  for(const candidate of db.prepare(`SELECT gc.body_id,octet_length(b.body) AS size
    FROM source_body_gc gc LEFT JOIN source_bodies b ON b.id=gc.body_id ORDER BY gc.body_id LIMIT ?`).iterate(limit)) {
    last=candidate.body_id;
    bytes+=candidate.size??0;
    if(bytes>=16*1024*1024)break;
  }
  if(last===undefined)return 0;
  const {changes}=db.prepare(`DELETE FROM source_bodies WHERE id IN (SELECT body_id FROM source_body_gc WHERE body_id<=?)
    AND NOT EXISTS(SELECT 1 FROM source_rows WHERE body_id=source_bodies.id)`).run(last);
  db.prepare('DELETE FROM source_body_gc WHERE body_id<=?').run(last);
  return Number(changes);
}
