const legacy={table:'amendments',body:'body'};
const shared={table:'amendment_rows',body:'body_id'};
const layouts=new WeakMap();

// Layout only changes offline, with a different SQLite connection.
export function amendmentStorage(db) {
  if(!layouts.has(db))layouts.set(db,db.prepare("SELECT type FROM sqlite_schema WHERE name='amendments'").get()?.type==='view'?shared:legacy);
  return layouts.get(db);
}

export function createLegacyAmendments(db,table='amendments') {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (generation INTEGER, id TEXT, target TEXT, date TEXT, outcome TEXT, body TEXT, PRIMARY KEY(generation,id));`);
}

export function createAmendmentIndexes(db,table) {
  db.exec(`CREATE INDEX IF NOT EXISTS amendment_target ON ${table}(generation,target,date DESC,id);
    CREATE INDEX IF NOT EXISTS amendment_outcome ON ${table}(generation,outcome,date DESC,id);`);
}

export function createSharedAmendments(db) {
  db.exec(`CREATE TABLE amendment_bodies(id INTEGER PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE amendment_rows(generation INTEGER,id TEXT,target TEXT,date TEXT,outcome TEXT,body_id INTEGER NOT NULL,PRIMARY KEY(generation,id));
    CREATE INDEX amendment_row_id ON amendment_rows(id);
    CREATE INDEX amendment_row_body ON amendment_rows(body_id);`);
}

// The same ID can have distinct editions, even when its indexed fields match.
// Compare the stored text without normalizing or parsing JSON.
export const matchingAmendmentBody=(comparison)=>`SELECT r.body_id FROM amendment_rows r JOIN amendment_bodies b ON b.id=r.body_id
  WHERE r.id=? AND b.body COLLATE BINARY=${comparison} LIMIT 1`;

export function amendmentRowWriter(db) {
  if(amendmentStorage(db)===legacy) {
    const put=db.prepare('INSERT OR REPLACE INTO amendments VALUES (?,?,?,?,?,?)');
    return (...args)=>put.run(...args);
  }
  const find=db.prepare(matchingAmendmentBody('?'));
  const bodyInsert=db.prepare('INSERT INTO amendment_bodies(body) VALUES (?)');
  const previous=db.prepare('SELECT body_id FROM amendment_rows WHERE generation=? AND id=?');
  const put=db.prepare('INSERT OR REPLACE INTO amendment_rows VALUES (?,?,?,?,?,?)');
  const enqueue=db.prepare('INSERT OR IGNORE INTO amendment_body_gc SELECT ? WHERE NOT EXISTS(SELECT 1 FROM amendment_rows WHERE body_id=?)');
  return (generation,id,target,date,outcome,body)=>{
    if(!db.isTransaction)throw new Error('Shared amendment writes require a transaction.');
    const oldBody=previous.get(generation,id)?.body_id;
    const bodyId=find.get(id,body)?.body_id??bodyInsert.run(body).lastInsertRowid;
    const result=put.run(generation,id,target,date,outcome,bodyId);
    // REPLACE only fires the DELETE trigger when recursive triggers are on.
    if(oldBody!==undefined&&oldBody!==bodyId)enqueue.run(oldBody,oldBody);
    return result;
  };
}

export function createAmendmentBodyGc(db) {
  db.exec(`CREATE TABLE amendment_body_gc(body_id INTEGER PRIMARY KEY);
    CREATE TRIGGER amendment_body_gc_delete AFTER DELETE ON amendment_rows
      WHEN NOT EXISTS(SELECT 1 FROM amendment_rows WHERE body_id=OLD.body_id)
      BEGIN INSERT INTO amendment_body_gc VALUES (OLD.body_id) ON CONFLICT DO NOTHING; END;
    CREATE TRIGGER amendment_body_gc_update AFTER UPDATE OF body_id ON amendment_rows
      WHEN OLD.body_id<>NEW.body_id AND NOT EXISTS(SELECT 1 FROM amendment_rows WHERE body_id=OLD.body_id)
      BEGIN INSERT INTO amendment_body_gc VALUES (OLD.body_id) ON CONFLICT DO NOTHING; END;`);
}

export const amendmentBodyGcPending=db=>amendmentStorage(db)===shared&&Boolean(db.prepare('SELECT 1 FROM amendment_body_gc LIMIT 1').get());

// The queue changes with the rows in the same commit, so collection can stop
// after any batch. Recheck all references, including unpublished generations.
export function collectAmendmentBodies(db,limit=200) {
  if(amendmentStorage(db)===legacy)return 0;
  if(!db.isTransaction)throw new Error('Amendment body collection requires a transaction.');
  let last,bytes=0;
  for(const candidate of db.prepare(`SELECT gc.body_id,octet_length(b.body) AS size
    FROM amendment_body_gc gc LEFT JOIN amendment_bodies b ON b.id=gc.body_id ORDER BY gc.body_id LIMIT ?`).iterate(limit)) {
    last=candidate.body_id;
    bytes+=candidate.size??0;
    if(bytes>=16*1024*1024)break;
  }
  if(last===undefined)return 0;
  const {changes}=db.prepare(`DELETE FROM amendment_bodies WHERE id IN (SELECT body_id FROM amendment_body_gc WHERE body_id<=?)
    AND NOT EXISTS(SELECT 1 FROM amendment_rows WHERE body_id=amendment_bodies.id)`).run(last);
  db.prepare('DELETE FROM amendment_body_gc WHERE body_id<=?').run(last);
  return Number(changes);
}
