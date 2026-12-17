import {SPEECH_CLOUD_VERSION} from './speech-cloud-version.mjs';
import {createHash} from 'node:crypto';
import {zstdDecompressSync} from 'node:zlib';
export const WEEK_CLOUD_VERSION=4;
// Storage and trigger layout; WEEK_CLOUD_VERSION covers stored results.
export const WEEK_CLOUD_SCHEMA=4;

const weekOf=expr=>`date(${expr},'-' || ((CAST(strftime('%w',${expr}) AS INTEGER)+6)%7) || ' days')`;
const weekSql=ref=>weekOf(ref+'.date');
const bumpWeeks=select=>`INSERT INTO week_cloud_revisions ${select} ON CONFLICT(week) DO UPDATE SET revision=revision+1;`;
// A speech's texts and document row feed only its own sitting week.
const ownWeek=sourceId=>bumpWeeks(`SELECT ${weekSql('c')},1 FROM speech_catalog c WHERE c.source_id=${sourceId} AND c.date IS NOT NULL`);
// Role reuse for day D reads the 513 newest plenary rows dated <= D
// (speechRoleTranslations), so a row dated X reaches only X's week and the
// weeks of the next 513 rows after X. Bump those, including rows which
// supplied no reused label before a correction. The history read's own index
// stops after 513 entries; the window index would scan every later row.
const ROLE_HISTORY_ROWS=513;
// `skip` leaves out an OLD side that names the same date as NEW.
const roleReach=(date,skip='0')=>bumpWeeks(`SELECT DISTINCT ${weekOf('w.date')},1 FROM (SELECT DISTINCT date FROM (SELECT ${date} AS date UNION ALL SELECT date FROM (
  SELECT date FROM speech_catalog INDEXED BY speech_catalog_latest WHERE kind IN ('PLENARY_DEBATE_SPEECH','PLENARY_DEBATE_WRITTEN_STATEMENT') AND date>${date} ORDER BY date LIMIT ${ROLE_HISTORY_ROWS}))) w WHERE NOT (${skip}) AND ${weekOf('w.date')} IS NOT NULL`);
export function prepareWeekClouds(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS week_cloud_revisions(week TEXT PRIMARY KEY,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS week_clouds(week TEXT,language TEXT,revision INTEGER,version INTEGER,dates TEXT,generation INTEGER,demographics INTEGER,body BLOB,PRIMARY KEY(week,language));`);
  if(!db.prepare('PRAGMA table_info(week_clouds)').all().some(row=>row.name==='inputs'))db.exec('ALTER TABLE week_clouds ADD COLUMN inputs TEXT');
  // `inputs` follows the body, so reading it from the table walks the body's
  // overflow pages. Readiness checks read this covering index instead.
  db.exec('CREATE INDEX IF NOT EXISTS week_cloud_ready ON week_clouds(week,revision,version,generation,demographics,inputs,dates,language)');
  // Never allocate a meta rowid inside a meta REPLACE's DELETE trigger.
  // The outer statement may already have reserved that same rowid.
  db.exec(`CREATE TABLE IF NOT EXISTS week_cloud_inputs(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO week_cloud_inputs VALUES (1,0);`);
  const touch="UPDATE week_cloud_inputs SET revision=revision+1 WHERE id=1";
  const exists=table=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  // The role-reach triggers below name this index; without it every write fails.
  if(exists('speech_catalog'))db.exec("CREATE INDEX IF NOT EXISTS speech_catalog_latest ON speech_catalog(date DESC) WHERE kind IN ('PLENARY_DEBATE_SPEECH','PLENARY_DEBATE_WRITTEN_STATEMENT')");
  const trigger=(name,table,event,when,body)=>{db.exec(`DROP TRIGGER IF EXISTS ${name}`);if(exists(table))db.exec(`CREATE TRIGGER ${name} AFTER ${event} ON ${table}${when?' WHEN '+when:''} BEGIN ${body} END;`);};
  // Replace deployed v2/v3 trigger bodies as well as preparing fresh databases.
  for(const table of ['speech_catalog','speech_metadata','speech_catalog_dirty','documents','texts','meta'])for(const event of ['INSERT','UPDATE','DELETE']) {
    db.exec(`DROP TRIGGER IF EXISTS week_cloud_inputs_${table}_${event}`);
    db.exec(`DROP TRIGGER IF EXISTS week_cloud_scope_${table}_${event}`);
  }
  for(const event of ['INSERT','UPDATE','DELETE']) {
    const refs=event==='UPDATE'?['OLD','NEW']:[event==='DELETE'?'OLD':'NEW'];
    // Global inputs: catalogue readiness and retention policy. Every speech
    // write advances speechReadRevision; reads stamp the current value instead.
    // Pending repair rows need no counter: reads and every page of a fill check
    // for them in the same snapshot, and each metadata write adds and clears one.
    trigger(`week_cloud_inputs_meta_${event}`,'meta',event,refs.map(ref=>`${ref}.key IN ('resourceIndexes','speechLanguages')`).join(' OR '),touch+';');
    // Unclassified catalogue rows withhold role reuse everywhere.
    trigger(`week_cloud_inputs_speech_catalog_${event}`,'speech_catalog',event,event==='UPDATE'?'(OLD.kind IS NULL)<>(NEW.kind IS NULL)':`${refs[0]}.kind IS NULL`,touch+';');
    trigger(`week_cloud_scope_documents_${event}`,'documents',event,refs.map(ref=>`${ref}.kind='speech'`).join(' OR '),refs.map(ref=>ownWeek(ref+'.source_id')).join(''));
    trigger(`week_cloud_scope_texts_${event}`,'texts',event,null,refs.map(ref=>ownWeek(`(SELECT source_id FROM documents WHERE id=${ref}.document_id AND kind='speech')`)).join(''));
    // speechMetadata() requires the ID's date to equal the activity date.
    trigger(`week_cloud_scope_speech_metadata_${event}`,'speech_metadata',event,null,refs.map(ref=>roleReach(`substr(${ref}.source_id,8,10)`,event==='UPDATE'&&ref==='OLD'?'substr(OLD.source_id,8,10) IS substr(NEW.source_id,8,10)':'0')).join(''));
    // Sitting-week triggers below cover every catalogue change in its own week.
    trigger(`week_cloud_scope_speech_catalog_${event}`,'speech_catalog',event,
      event==='UPDATE'?['date','kind','start','participants','source_id'].map(column=>`OLD.${column} IS NOT NEW.${column}`).join(' OR '):null,refs.map(ref=>roleReach(ref+'.date',event==='UPDATE'&&ref==='OLD'?'OLD.date IS NEW.date':'0')).join(''));
  }
  // No corpus scan at startup. The worker seeds existing weeks incrementally.
  for(const [event,ref] of [['INSERT','NEW'],['DELETE','OLD'],['UPDATE','OLD'],['UPDATE','NEW']])db.exec(`CREATE TRIGGER IF NOT EXISTS week_cloud_${event}_${ref} AFTER ${event} ON speech_catalog WHEN ${ref}.date IS NOT NULL BEGIN
    INSERT INTO week_cloud_revisions VALUES (${weekSql(ref)},1) ON CONFLICT(week) DO UPDATE SET revision=revision+1; END;`);
}
export function weekCloudMemberDigest(db,prefix='') {
  return weekCloudRosterDigest(db.prepare(`SELECT id,body FROM ${prefix}members ORDER BY id`).iterate());
}

// Keep in step with the retained-week path in SpeechCloudInsights.buildCorpus.
// The row ID supplies currentMep and the effective roster name overrides the
// transcript header. Role and group capacity evidence comes from retained
// speeches. Stored weeks have no country filter or topic-supplied people.
export function weekCloudRosterDigest(rows) {
  const digest=createHash('sha256');
  for(const {id,body} of rows) {
    const member=JSON.parse(body);
    const name=member?.name||[member?.firstName,member?.lastName].filter(Boolean).join(' ');
    digest.update(JSON.stringify([id,name]));
  }
  return digest.digest('hex');
}
export const weekCloudInputs=(store,members)=>JSON.stringify([WEEK_CLOUD_VERSION,SPEECH_CLOUD_VERSION,store.db.prepare('SELECT revision FROM week_cloud_inputs WHERE id=1').get().revision,store.get('resourceIndexes'),store.get('speechLanguages'),members]);
export function readWeekCloud(store,{week,language,dates,members}) {
  if(store.get('weekCloudSchema')!==WEEK_CLOUD_SCHEMA||typeof members!=='string')return null;
  if(store.db.prepare('SELECT 1 FROM speech_catalog_dirty LIMIT 1').get())return null;
  // Check readiness on the covering index; a stale row's body is never read.
  const ready=store.db.prepare(`SELECT p.dates FROM week_clouds p INDEXED BY week_cloud_ready JOIN week_cloud_revisions r USING(week)
    WHERE p.week=? AND p.language=? AND p.revision=r.revision AND p.version=? AND p.inputs=?`).get(week,language,WEEK_CLOUD_VERSION,weekCloudInputs(store,members));
  if(!ready||ready.dates!==JSON.stringify(dates))return null;
  const row=store.db.prepare('SELECT body FROM week_clouds WHERE week=? AND language=?').get(week,language);
  if(!row?.body)return null;
  const result=JSON.parse(zstdDecompressSync(row.body));
  // A stored body is proof that no listed speech lacked this language: the
  // revision and inputs matched above cover everything that check reads.
  // Coverage may still change without a text revision (failed checks, recovery
  // or a newer language frontier). Refresh it in this same read snapshot.
  const {availability}=store.speechCoverage({from:dates[0],to:dates.at(-1),language});
  // Role evidence carries the corpus-wide speech revision, which every speech
  // write advances. Week revisions fence the evidence itself; stamp the current
  // value as a fresh read would (roles from retained metadata carry historyComplete).
  const evidenceRevision=store.get('speechReadRevision');
  const stamp=source=>{if(!source||!('historyComplete' in source))return source;const {evidenceRevision:_stored,...rest}=source;return Number.isSafeInteger(evidenceRevision)?{...rest,evidenceRevision}:rest;};
  const speeches=result.speeches?.map(speech=>Array.isArray(speech.people)?{...speech,people:speech.people.map(person=>({...person,roleSource:stamp(person.roleSource)}))}:speech);
  return {...result,speeches,availability:availability.text};
}
