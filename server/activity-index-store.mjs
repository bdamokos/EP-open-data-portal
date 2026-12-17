import {prepareBallotBindingStore} from './ballot-bindings-store.mjs';
import {prepareVotingLists,VotingListStore} from './voting-list-collector.mjs';
import {prepareHemicycle} from './hemicycle.mjs';
import {prepareBaseBackfill} from './base-source-backfill.mjs';
export const OFFICIAL_CONTEXT_STATUS_VERSION=1;
export const DOCUMENT_BODY_STATUS_VERSION=1;
import {prepareDocumentBodies} from './document-body-collector.mjs';
import {fastReadSchemaVersion,prepareFastReads,registerFastReads,fastReadsReady,backfillFastReads} from './fast-read-projections.mjs';
import {prepareSittingSnapshots,SITTING_SNAPSHOT_SCHEMA} from './sitting-snapshot-store.mjs';
import {generationGroupOn} from './group-attribution.mjs';
import {activityAffiliation} from './group-aggregation.mjs';
import {availabilityHistoryVersion,initializeAvailabilityHistory,observeSource,observeCheck,finishAvailabilityWrite,touchAvailability,historyStatus} from './availability-history.mjs';
import {activityAvailability,activityAvailabilityIndexVersion,prepareActivityAvailability} from './availability-evidence.mjs';
import {groupHistorySchema,freezeGroupHistory} from './group-history.mjs';
import {historyReadiness} from './history-readiness.mjs';
import {membershipSchema,freezeMembership} from './following-membership.mjs';
import {followMarksVersion,prepareFollowMarks,publishFollowMarks,followIndexComplete} from './follow-marks.mjs';
import {sourceMissing, missingSourceDelay, transientSourceDelay, confirmSourceRejection, SOURCE_RECHECK_MS} from './source-retry.mjs';
import {sourceTitle} from './source-titles.mjs';
import {languagePreference} from './language-order.mjs';
import {activityReadVersion,initializeActivityReads,prepareQuestionFiles,projectQuestionFiles,copyQuestionFiles,motionDocuments} from './activity-read-projections.mjs';
import {groupVoicesSchema,groupVoicesCopy,groupVoicesPrune,recordGroupVoice} from './group-voices-store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { CATEGORIES, CATEGORY_GROUPS, CATEGORY_GAPS, localize, titleSubset, documentFiles, documentRows, tail, MOTION_CLASSIFICATION_VERSION } from './activity-index-model.mjs';
import { isMotion, motionOutcome, motionReference, motionSourceKey } from './motion-outcomes.mjs';
import {committeeAmendmentIndexVersion,prepareCommitteeAmendmentIndexes,amendmentParserCursorIndexVersion,prepareAmendmentParserCursorIndex,amendmentContributorIdentityIndexVersion,prepareAmendmentContributorIdentityIndex} from './amendments-store.mjs';
import { amendmentReadVersion, amendmentReadIndexes, amendmentLinkIndexVersion, amendmentLinkIndexes, amendmentParserSourceRevisionKey, amendmentsSchema, amendmentsCopy, amendmentsPrune, amendmentFailureSummary, amendmentGeneration } from './amendments-store.mjs';
import {amendmentStorage} from './amendment-storage.mjs';
import {collectSourceBodies,createInitialSources,execSourceSchema,sourceStorage} from './source-storage.mjs';
import {AMENDMENT_EXTRACTION_VERSION} from './amendment-documents.mjs';
import {outsideSchema,outsideCopy,outsideTasksCopy,outsidePrune} from './outside-store.mjs';
import {observeSqlite,threadReadBytes} from './sqlite-observability.mjs';
import {integerFromEnvironment} from './config.mjs';
import {refreshPolicyTables,refreshPolicySchema,updateDocumentRefresh,updateSittingRefresh,assertRefreshSnapshot,refreshSnapshotMatches,GAP_LIMIT} from './refresh-policy.mjs';
import {generationPruneSchemaVersion,prepareGenerationPrune} from './generation-prune.mjs';
import {copyProjectedGenerationRows,prepareGenerationCopy,generationCopySchemaVersion} from './generation-copy.mjs';
import {speechSourceGapSchema} from './speech-source-gaps.mjs';
import {beginGenerationInBatches,discardGenerationBegin} from './generation-begin.mjs';
import {preparePlacementLog} from './placement-log-store.mjs';
import {prepareRosterGapLog,rosterGapStatus} from './roster-gap-log.mjs';
import {prepareRosterRepair} from './roster-completion.mjs';

// Defaults gate both normal construction and writer acquisition. The explicit
// exceptions preserve preparations historically allowed during normal acquire().
export const ACTIVITY_SCHEMA_GATES=Object.freeze([
  {key:'votingListSchema',value:1,constructorGate:false},
  {key:'ballotBindingSchema',value:1,constructorGate:false},
  {key:'baseBackfillSchema',value:1,constructorGate:false},
  {key:'resourceIndexes',value:1},
  {key:'generationPruneSchemaVersion',value:generationPruneSchemaVersion},
  {key:'generationCopySchemaVersion',value:generationCopySchemaVersion},
  {key:'availabilityHistoryVersion',value:availabilityHistoryVersion,constructorGate:false,writerGate:false},
  {key:'fastReadSchemaVersion',value:fastReadSchemaVersion,constructorGate:false,writerGate:false},
  {key:'recoveryScheduleVersion',value:1},
  {key:'committeeAmendmentIndexVersion',value:committeeAmendmentIndexVersion},
  // An index alone changes no rows, so preparing it keeps a partial generation copy.
  {key:'amendmentParserCursorIndexVersion',value:amendmentParserCursorIndexVersion,copyNeutral:true},
  {key:'amendmentContributorIdentityIndexVersion',value:amendmentContributorIdentityIndexVersion,constructorGate:false},
  {key:'amendmentReadVersion',value:amendmentReadVersion},
  {key:'amendmentLinkIndexVersion',value:amendmentLinkIndexVersion},
  {key:'motionLinksIndexVersion',value:1,writerGate:false},
  {key:'activityReadVersion',value:activityReadVersion},
  {key:'refreshPolicyVersion',value:1},
  {key:'followMarksVersion',value:followMarksVersion},
  {key:'activityAvailabilityIndexVersion',value:activityAvailabilityIndexVersion},
  {key:'sittingSnapshotSchema',value:SITTING_SNAPSHOT_SCHEMA},
  {key:'documentBodySchema',value:1,constructorGate:false},
].map(Object.freeze));

const schemaGateState=store=>JSON.stringify(ACTIVITY_SCHEMA_GATES.filter(gate=>!gate.copyNeutral).map(gate=>store.get(gate.key)));
const parse = value => value == null ? null : JSON.parse(value);
const motionReferenceValue = `CASE WHEN ref.type='object' THEN json_extract(ref.value,'$.id') ELSE ref.value END`;
const originalMotionRef = `CASE
  WHEN instr(${motionReferenceValue},'https://data.europarl.europa.eu/')=1 THEN substr(${motionReferenceValue},length('https://data.europarl.europa.eu/')+1)
  WHEN instr(${motionReferenceValue},'http://data.europarl.europa.eu/')=1 THEN substr(${motionReferenceValue},length('http://data.europarl.europa.eu/')+1)
  ELSE ${motionReferenceValue} END`;
const motionLinkSelect = (source,from='') => `SELECT ${source}.generation,${originalMotionRef},${source}.key
  FROM ${from}json_each(${source}.body,'$.is_derivative_of') AS ref
  WHERE ${source}.kind='document' AND json_extract(${source}.body,'$.work_type') LIKE '%/RESOLUTION_MOTION_JOINT'
  AND ${originalMotionRef} LIKE 'eli/dl/doc/B-10-%'`;
const relatedJointMotionsSql = `SELECT source.key,source.body,source.fetched_at
  FROM motion_links AS link JOIN sources AS source ON source.generation=link.generation AND source.key=link.joint_key
  WHERE link.generation=? AND link.original_ref=?
  ORDER BY json_extract(source.body,'$.document_date') DESC,source.key LIMIT 5`;
const SOURCE_CACHE_CHARS=8*1024*1024;
const speechRecoveryWhere="generation=? AND done=0 AND kind='speeches' AND json_extract(body,'$.recoveryId') IS NOT NULL";
export const writerCacheMiB=()=>integerFromEnvironment('ACTIVITY_INDEX_WRITER_CACHE_MIB',32,2,512);
const deepFreeze=value=>{if(value&&typeof value==='object'&&!Object.isFrozen(value)){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;};
export class ActivityStore {
  #generationLeaseOwner;
  #statusCache;
  constructor(directory, { clock = Date.now, initializeIndexes=false, prepareLog=()=>{}, preparedOnly=false, readOnly=false, observation=undefined } = {}) {
    if(readOnly)preparedOnly=true;
    this.readOnly=readOnly;
    const writerCache=readOnly?null:writerCacheMiB();
    if(!preparedOnly)mkdirSync(directory, { recursive: true });
    this.prepareLog=prepareLog;this.clock = clock; this.owner = randomUUID();
    this.filename = path.join(directory, 'activities-v1.sqlite');
    if(preparedOnly&&!existsSync(this.filename))throw new Error('Prepared activity database is unavailable.');
    this.initializeIndexes=!preparedOnly&&(initializeIndexes||!existsSync(this.filename));
    this.db = observeSqlite(new DatabaseSync(this.filename,{readOnly}),'activity',observation);registerFastReads(this.db);
    if(!this.initializeIndexes) {
      try {
        if(ACTIVITY_SCHEMA_GATES.some(gate=>gate.constructorGate!==false&&this.get(gate.key)!==gate.value))throw new Error('Unprepared activity indexes.');
      } catch {this.db.close();throw new Error('Activity indexes need preparation. Stop the app and run node server/migrate-indexes.mjs before starting it.');}
    }
    if(this.initializeIndexes)createInitialSources(this.db);
    if(this.initializeIndexes)execSourceSchema(this.db,`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (generation INTEGER, key TEXT, kind TEXT, body TEXT, fetched_at TEXT, seen INTEGER DEFAULT 0, PRIMARY KEY(generation,key));
      CREATE TABLE IF NOT EXISTS motion_links (generation INTEGER, original_ref TEXT, joint_key TEXT, PRIMARY KEY(generation,original_ref,joint_key));
      CREATE INDEX IF NOT EXISTS motion_link_source ON motion_links(generation,joint_key);
      CREATE TRIGGER IF NOT EXISTS motion_links_insert AFTER INSERT ON sources BEGIN
        DELETE FROM motion_links WHERE generation=NEW.generation AND joint_key=NEW.key;
        INSERT OR IGNORE INTO motion_links ${motionLinkSelect('NEW')};
      END;
      CREATE TRIGGER IF NOT EXISTS motion_links_update AFTER UPDATE OF body,kind ON sources BEGIN
        DELETE FROM motion_links WHERE generation=OLD.generation AND joint_key=OLD.key;
        INSERT OR IGNORE INTO motion_links ${motionLinkSelect('NEW')};
      END;
      CREATE TRIGGER IF NOT EXISTS motion_links_delete AFTER DELETE ON sources BEGIN
        DELETE FROM motion_links WHERE generation=OLD.generation AND joint_key=OLD.key;
      END;
      CREATE TABLE IF NOT EXISTS items (generation INTEGER, source_key TEXT, source_id TEXT, mep TEXT, category TEXT, date TEXT, body TEXT, PRIMARY KEY(generation,source_id,mep,category));
      CREATE INDEX IF NOT EXISTS item_lookup ON items(generation,mep,date DESC,source_id);
      CREATE INDEX IF NOT EXISTS item_source ON items(generation,source_key);
      CREATE TABLE IF NOT EXISTS tasks (generation INTEGER, key TEXT, kind TEXT, body TEXT, priority INTEGER, done INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0, error TEXT, PRIMARY KEY(generation,key));
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, body TEXT);
      INSERT OR IGNORE INTO meta VALUES ('schema','1');`);
    if(readOnly)this.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250;');
    else if(!this.initializeIndexes) {
      if(preparedOnly&&this.db.prepare('PRAGMA journal_mode').get().journal_mode!=='wal'){this.db.close();throw new Error('Prepared activity database requires WAL mode.');}
      // The limit returns the file to the system once a checkpoint resets a large WAL.
      this.db.exec(`${preparedOnly?'':'PRAGMA journal_mode=WAL;'} PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=67108864;`);
    }
    // Writers revisit the same index pages within seconds; a larger cache
    // keeps them in-process instead of re-reading them through the kernel.
    // Readers keep the bounded default. JSON bodies bypass this cache (direct
    // overflow reads), so it holds only B-tree pages and grows on demand.
    if(writerCache)this.db.exec(`PRAGMA cache_size=-${writerCache*1024}`);
    if (this.get('schema') !== 1) throw new Error('Unsupported activity-index schema.');
    try {assertRefreshSnapshot(this);}catch(error){this.db.close();throw error;}
    if(!preparedOnly){membershipSchema(this.db);groupHistorySchema(this.db);}
    if(this.initializeIndexes){outsideSchema(this.db);amendmentsSchema(this.db);groupVoicesSchema(this.db);refreshPolicyTables(this.db);}
  }
  votingListsForSitting(sittingId) { return new VotingListStore(this,{clock:this.clock}).votingListsForSitting(sittingId); }
  upcomingVotingList(documentId,fromDay) { return new VotingListStore(this,{clock:this.clock}).upcomingVotingList(documentId,fromDay); }
  readSnapshot(fn) {
    if(this.db.isTransaction)return fn();
    this.db.exec('BEGIN');try {const value=fn();this.db.exec('COMMIT');return value;}catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  get(key) { return parse(this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value); }
  servingGeneration() {return this.readSnapshot(()=>this.get('active')||this.get('working')?.generation||0);}
  hasRoster() {return Boolean(this.db.prepare('SELECT 1 FROM members LIMIT 1').get());}
  set(key,value) { this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key,JSON.stringify(value)); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out=fn(); this.db.exec('COMMIT'); this.onCommit?.();return out; }
    catch(e) { this.db.exec('ROLLBACK'); throw e; }
  }
  acquire(ttl=90_000) {
    this.invalidateMemberProfiles();
    let initialized=false;
    const acquired=this.transaction(()=> {
      const old=this.db.prepare('SELECT * FROM lease WHERE id=1').get();
      if (old && old.owner!==this.owner && old.expires>this.clock()) return false;
      // Preparation can replay projections into a partly built generation.
      const gatesBefore=this.get('generationBegin')?schemaGateState(this):null;
      assertRefreshSnapshot(this);
      const initialize=this.get('resourceIndexes')!==1,initializeProofs=this.get('amendmentReadVersion')!==amendmentReadVersion,initializeLinks=this.get('amendmentLinkIndexVersion')!==amendmentLinkIndexVersion;
      if(!this.initializeIndexes&&ACTIVITY_SCHEMA_GATES.some(gate=>gate.writerGate!==false&&this.get(gate.key)!==gate.value))throw new Error('Run node server/migrate-indexes.mjs before starting the app.');
      this.db.prepare('INSERT OR REPLACE INTO lease VALUES (1,?,?)').run(this.owner,this.clock()+ttl);
      // BEGIN IMMEDIATE prevents takeover throughout synchronous initialization.
      // Refresh against the current clock before commit; elapsed build time must
      // never roll back a completed build solely because its old TTL expired.
      const refresh=()=>{if(this.db.prepare('UPDATE lease SET expires=? WHERE id=1 AND owner=?').run(this.clock()+ttl,this.owner).changes!==1)throw new Error('Activity-index writer lease was lost.');};
      initializeAvailabilityHistory(this);speechSourceGapSchema(this.db);
      if(this.get('ballotBindingSchema')!==1){prepareBallotBindingStore(this);initialized=true;}
      if(this.get('votingListSchema')!==1){prepareVotingLists(this);initialized=true;}
      if(this.get('hemicycleSchema')!==1){prepareHemicycle(this);initialized=true;}
      if(this.get('baseBackfillSchema')!==1){prepareBaseBackfill(this);initialized=true;}
      if(this.get('documentBodySchema')!==1){prepareDocumentBodies(this);initialized=true;}
      if(this.get('sittingSnapshotSchema')!==SITTING_SNAPSHOT_SCHEMA){prepareSittingSnapshots(this);initialized=true;refresh();}

      if(initialize){this.initializeResourceIndexes();initialized=true;refresh();}
      if(initializeProofs){amendmentReadIndexes(this.db);this.set('amendmentReadVersion',amendmentReadVersion);initialized=true;refresh();}
      if(this.get('committeeAmendmentIndexVersion')!==committeeAmendmentIndexVersion){prepareCommitteeAmendmentIndexes(this.db);this.set('committeeAmendmentIndexVersion',committeeAmendmentIndexVersion);initialized=true;refresh();}
      if(this.get('amendmentParserCursorIndexVersion')!==amendmentParserCursorIndexVersion){prepareAmendmentParserCursorIndex(this.db);this.set('amendmentParserCursorIndexVersion',amendmentParserCursorIndexVersion);refresh();}
      if(this.get('amendmentContributorIdentityIndexVersion')!==amendmentContributorIdentityIndexVersion){prepareAmendmentContributorIdentityIndex(this.db);this.set('amendmentContributorIdentityIndexVersion',amendmentContributorIdentityIndexVersion);initialized=true;refresh();}
      if(initializeLinks){amendmentLinkIndexes(this.db);this.set('amendmentLinkIndexVersion',amendmentLinkIndexVersion);initialized=true;refresh();}
      if(this.get('motionLinksIndexVersion')!==1) {
        this.assertWriter();
        this.db.exec('INSERT OR IGNORE INTO motion_links '+motionLinkSelect('source','sources AS source, '));
        refresh();this.assertWriter();
        this.set('motionLinksIndexVersion',1);
      }
      if(this.get('activityReadVersion')!==activityReadVersion) {
        initializeActivityReads(this.db);prepareQuestionFiles(this.db,this.prepareLog);
        this.set('activityReadVersion',activityReadVersion);initialized=true;refresh();
      }
      if(this.get('fastReadSchemaVersion')!==fastReadSchemaVersion){prepareFastReads(this.db);this.set('fastReadSchemaVersion',fastReadSchemaVersion);}
      if(this.get('refreshPolicyVersion')!==1) {
        refreshPolicySchema(this);initialized=true;refresh();
      }
      if(this.get('followMarksVersion')!==followMarksVersion) {
        prepareFollowMarks(this);initialized=true;refresh();
      }
      if(this.get('activityAvailabilityIndexVersion')!==activityAvailabilityIndexVersion) {
        prepareActivityAvailability(this.db);
        this.set('activityAvailabilityIndexVersion',activityAvailabilityIndexVersion);initialized=true;refresh();
      }
      if(this.get('recoveryScheduleVersion')!==1) {
        // Adopt already queued legacy mutable refreshes without resetting cursors.
        this.db.exec(`INSERT OR IGNORE INTO mutable_refresh_admissions
          SELECT task.generation,task.key FROM tasks task JOIN mutable_documents mutable
          ON mutable.generation=task.generation AND mutable.key=task.key
          WHERE task.kind='document' AND (task.done IN (-1,0) OR task.done IS NULL)
          AND NOT EXISTS(SELECT 1 FROM refresh_gap_admissions gap WHERE gap.generation=task.generation AND gap.key=task.key)`);
        this.set('slowGapAdmissions',null);
        this.set('recoveryScheduleVersion',1);
      }
      if(initialized||this.get('generationPruneSchemaVersion')!==generationPruneSchemaVersion){prepareGenerationPrune(this.db);this.set('generationPruneSchemaVersion',generationPruneSchemaVersion);}
      if(initialized||this.get('generationCopySchemaVersion')!==generationCopySchemaVersion){prepareGenerationCopy(this.db);this.set('generationCopySchemaVersion',generationCopySchemaVersion);}
      if(gatesBefore&&(initialized||gatesBefore!==schemaGateState(this)))discardGenerationBegin(this);
      preparePlacementLog(this);
      prepareRosterGapLog(this);
      prepareRosterRepair(this);
      refresh();
      return true;
    });
    if(acquired&&initialized)this.db.exec('PRAGMA main.wal_checkpoint(TRUNCATE)');
    return acquired;
  }
  // Increment resourceIndexes and rebuild these projections if relationship SQL changes.
  initializeResourceIndexes() {
    this.assertWriter();
    for(const sql of [
      'CREATE INDEX IF NOT EXISTS task_pending_order ON tasks(generation,priority DESC,key DESC,retry_at) WHERE done IN (-1,0) OR done IS NULL',
      'CREATE INDEX IF NOT EXISTS task_pending_due ON tasks(generation,retry_at) WHERE done IN (-1,0) OR done IS NULL',
      'CREATE INDEX IF NOT EXISTS task_counts ON tasks(generation,done,error,kind)',
      "CREATE INDEX IF NOT EXISTS task_sitting ON tasks(generation,kind,json_extract(body,'$.sittingId'),done)",
      "CREATE INDEX IF NOT EXISTS amendment_job_sitting ON amendment_jobs(generation,kind,json_extract(body,'$.sittingId'),done)",
      "CREATE INDEX IF NOT EXISTS task_recoveries ON tasks(generation,key) WHERE done=0 AND kind='speeches' AND json_extract(body,'$.recoveryId') IS NOT NULL",
      'CREATE INDEX IF NOT EXISTS task_last_error ON tasks(generation,retry_at DESC,error) WHERE (done IN (-1,0) OR done IS NULL) AND error IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS source_kind_key ON sources(generation,kind,key)',
      "CREATE INDEX IF NOT EXISTS source_identifier ON sources(generation,kind,json_extract(body,'$.identifier'))",
      "CREATE INDEX IF NOT EXISTS question_window ON sources(generation,json_extract(body,'$.document_date') DESC,key) WHERE kind='document' AND (json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_WRITTEN_PRIORITY' OR json_extract(body,'$.work_type') LIKE '%/QUESTION_ORAL')",
      "CREATE INDEX IF NOT EXISTS amendment_preparation ON sources(generation,kind,key) WHERE json_extract(body,'$.work_type') LIKE '%/REPORT_PLENARY' OR json_extract(body,'$.work_type') LIKE '%/RESOLUTION_MOTION' OR json_extract(body,'$.work_type') LIKE '%/RESOLUTION_MOTION_JOINT'",
      'CREATE INDEX IF NOT EXISTS amendment_job_pending ON amendment_jobs(generation,priority DESC,key DESC,retry_at) WHERE done=0',
      'CREATE INDEX IF NOT EXISTS group_voice_job_pending ON group_voice_jobs(generation,priority DESC,key DESC,retry_at) WHERE done=0',
      "CREATE INDEX IF NOT EXISTS outside_agenda_upgrade ON outside_contributions(generation,speech) WHERE json_array_length(body,'$.parentIds')>1 AND (COALESCE(json_type(body,'$.parentDocumentIds'),'')<>'array' OR COALESCE(json_type(body,'$.parentDocumentsComplete'),'') NOT IN ('true','false'))",
      "CREATE INDEX IF NOT EXISTS outside_term_date ON outside_contributions(generation,json_extract(body,'$.term'),date DESC,speech)",
      'CREATE INDEX IF NOT EXISTS outside_directory_date ON outside_contributions(generation,date DESC,speech)',
      "CREATE INDEX IF NOT EXISTS outside_unresolved ON outside_contributions(generation,speech) WHERE json_extract(body,'$.header.name') IS NULL OR json_array_length(body,'$.parentIds')=0",
      "CREATE INDEX IF NOT EXISTS amendment_failure_status ON amendment_split_failures(json_extract(body,'$.status'))",
    ])execSourceSchema(this.db,sql);
    // Invert the exact multi-valued report relationship once, instead of
    // parsing every report body again for every procedure-detail task.
    this.db.exec('CREATE TABLE IF NOT EXISTS report_procedures(generation INTEGER,procedure_ref TEXT,source_key TEXT,PRIMARY KEY(generation,procedure_ref,source_key))');
    this.db.exec('CREATE INDEX IF NOT EXISTS report_procedure_source ON report_procedures(generation,source_key)');
    const links=source=>`SELECT ${source}.generation,${originalMotionRef},${source}.key FROM json_each(${source}.body,'$.inverse_created_a_realization_of') ref WHERE ${source}.kind='document' AND json_extract(${source}.body,'$.work_type') LIKE '%/REPORT_PLENARY'`;
    for(const [event,reference] of [['INSERT','NEW'],['UPDATE OF body,kind','NEW'],['DELETE',null]])execSourceSchema(this.db,`CREATE TRIGGER IF NOT EXISTS report_procedures_${event.split(' ')[0].toLowerCase()} AFTER ${event} ON sources BEGIN
      DELETE FROM report_procedures WHERE generation=${reference||'OLD'}.generation AND source_key=${reference||'OLD'}.key;
      ${reference?'INSERT OR IGNORE INTO report_procedures '+links(reference)+';':''} END`);
    this.db.exec(`INSERT OR IGNORE INTO report_procedures SELECT source.generation,${originalMotionRef},source.key FROM sources source,json_each(source.body,'$.inverse_created_a_realization_of') ref WHERE source.kind='document' AND json_extract(source.body,'$.work_type') LIKE '%/REPORT_PLENARY'`);
    this.db.exec('CREATE TABLE IF NOT EXISTS amendment_sitting_references(generation INTEGER,version INTEGER,reference TEXT COLLATE NOCASE,source_key TEXT,PRIMARY KEY(generation,version,reference,source_key))');
    this.db.exec('CREATE INDEX IF NOT EXISTS amendment_sitting_source ON amendment_sitting_references(generation,source_key)');
    const references=(source,from='')=>`SELECT ${source}.generation,COALESCE(json_extract(${source}.body,'$.amendmentEvidence.amendmentVersion'),json_extract(${source}.body,'$.amendmentVersion')),${originalMotionRef},${source}.key
      FROM ${from}json_each(COALESCE(json_extract(${source}.body,'$.amendmentEvidence.decisions'),json_extract(${source}.body,'$.decisions'))) decision,
      json_each(decision.value,'$.decided_on_a_realization_of') ref WHERE ${source}.kind='motion-outcomes' AND ref.type='text'`;
    for(const [event,ref] of [['INSERT','NEW'],['UPDATE OF body,kind','NEW'],['DELETE',null]])execSourceSchema(this.db,`CREATE TRIGGER IF NOT EXISTS amendment_sitting_${event.split(' ')[0].toLowerCase()} AFTER ${event} ON sources BEGIN
      DELETE FROM amendment_sitting_references WHERE generation=${ref||'OLD'}.generation AND source_key=${ref||'OLD'}.key;
      ${ref?'INSERT OR IGNORE INTO amendment_sitting_references '+references(ref)+';':''} END`);
    this.db.exec('INSERT OR IGNORE INTO amendment_sitting_references '+references('source','sources source,'));
    this.set('resourceIndexes',1);
  }
  renew(ttl=90_000) { return this.db.prepare('UPDATE lease SET expires=? WHERE id=1 AND owner=? AND expires>?').run(this.clock()+ttl,this.owner,this.clock()).changes===1; }
  assertWriter() {
    const lease=this.db.prepare('SELECT owner,expires FROM lease WHERE id=1').get();
    const qualified=this.db.isTransaction&&this.#generationLeaseOwner===this.owner;
    if (lease?.owner!==this.owner || !qualified&&lease.expires<=this.clock()) throw new Error('Activity-index writer lease was lost.');
  }
  // A run keeps its warmed writer cache; an idle writer gives it back.
  release() { this.invalidateMemberProfiles();this.db.prepare('DELETE FROM lease WHERE id=1 AND owner=?').run(this.owner);this.db.exec('PRAGMA shrink_memory'); }
  generationTransaction(fn) {
    return this.transaction(()=>{
      // The lease must be live after acquiring the write lock. That unbroken
      // BEGIN IMMEDIATE excludes takeover while a long rotation runs, even if
      // its wall-clock TTL elapses. Renew the same owner before committing;
      // this qualification never applies outside that locked transaction.
      this.assertWriter();
      const owner=this.owner;this.#generationLeaseOwner=owner;
      try {
        const result=fn();
        if(this.owner!==owner||this.db.prepare('UPDATE lease SET expires=? WHERE id=1 AND owner=?').run(this.clock()+90_000,owner).changes!==1)throw new Error('Activity-index writer lease was lost.');
        return result;
      } finally {this.#generationLeaseOwner=undefined;}
    });
  }
  // Metadata is small and stays with the final commit, in both begin paths.
  copyGenerationMetadata(generation,active) {
    this.db.prepare('INSERT INTO refresh_gaps SELECT ?,key,kind,body,priority,error,attempts,failed_at,retry_at,sitting_id FROM refresh_gaps WHERE generation=?').run(generation,active);
    this.db.prepare('INSERT INTO mutable_refresh_admissions SELECT ?,key FROM mutable_refresh_admissions WHERE generation=?').run(generation,active);
    this.db.prepare('INSERT INTO refresh_gap_admissions SELECT ?,key FROM refresh_gap_admissions WHERE generation=?').run(generation,active);
    this.db.prepare('INSERT INTO sitting_refresh SELECT ?,sitting_id,next_check FROM sitting_refresh WHERE generation=?').run(generation,active);
    this.db.prepare('INSERT INTO feed_catalog_recovery SELECT ?,endpoint,start,end FROM feed_catalog_recovery WHERE generation=?').run(generation,active);
    // Preserve bounded selection progress across generations.
    this.db.prepare('INSERT INTO mutable_documents SELECT ?,key,next_check FROM mutable_documents WHERE generation=?').run(generation,active);
    for(const table of ['mutable_refresh_admissions','refresh_gaps','refresh_gap_admissions','mutable_documents','continuation_sittings','sitting_refresh','feed_catalog_recovery'])this.db.prepare(`DELETE FROM ${table} WHERE generation NOT IN (?,?)`).run(active,generation);
  }
  openCycle(generation,active,startedAt) {
    // The copied active rows are unchanged; only later writes are touched.
    this.db.exec('DELETE FROM follow_touched');
    const cycle={ generation, initial:!active, startedAt, phase:'discovering', error:null, requests:0 };
    this.set('working',cycle);return cycle;
  }
  beginCycle({pause,batch,batchBytes,memoryTemp,batched:useBatches=true}={}) {
    this.invalidateMemberProfiles();
    assertRefreshSnapshot(this);
    try {
      const batched=useBatches&&beginGenerationInBatches(this,{pause,batch,batchBytes,memoryTemp,finish:({generation,active,startedAt})=>{
        assertRefreshSnapshot(this);
        this.set('lastBeginAt',startedAt);
        this.db.prepare('INSERT OR REPLACE INTO meta SELECT ?,value FROM meta WHERE key=?').run('questionFileBackfill:'+generation,'questionFileBackfill:'+active);
        this.copyGenerationMetadata(generation,active);
        outsideTasksCopy(this.db,generation,active);
        groupVoicesCopy(this.db,generation,active,{rowsCopied:true});
        amendmentsCopy(this.db,generation,active,{source:active,amendmentsCopied:true});
        return this.openCycle(generation,active,startedAt);
      }});
      if(batched)return batched;
    } catch(error) {
      if(error.restartBegin){console.warn('[generation-begin]',error.message);this.generationTransaction(()=>discardGenerationBegin(this));}
      throw error;
    }
    return this.generationTransaction(()=> {
      assertRefreshSnapshot(this);
      const working=this.get('working');
      if (working) { groupVoicesCopy(this.db,working.generation,this.get('active') || 0); amendmentsCopy(this.db,working.generation,this.get('active') || 0); return working; }
      const active=this.get('active') || 0, generation=(this.get('sequence') || 0)+1;
      this.set('sequence',generation);
      // Commit the begin time with the rotation; capture it before the long copy.
      this.set('lastBeginAt',new Date(this.clock()).toISOString());
      // Per-step timings locate the cost of a rotation; total minus steps is commit.
      // Read bytes per step, where the platform reports them (see threadReadBytes).
      const steps={},reads={},timed=(name,fn)=>{const t=performance.now(),before=threadReadBytes();try{return fn();}finally{steps[name]=Math.round(performance.now()-t);const after=threadReadBytes();if(before!==null&&after!==null)reads[name]=Math.round(Math.max(0,after-before)/104857.6)/10;}};
      if (active) {
        timed('prune',()=>this.pruneGenerations(active));
        this.set('previous',null);
        const {table:sources,body}=sourceStorage(this.db);
        timed('sources',()=>copyProjectedGenerationRows(this.db,{table:sources,key:'key',select:`INSERT INTO ${sources} SELECT ?,key,kind,${body},fetched_at,0 FROM ${sources}`},generation,active));
        timed('items',()=>this.db.prepare('INSERT INTO items SELECT ?,source_key,source_id,mep,category,date,body FROM items WHERE generation=?').run(generation,active));
        timed('questionFiles',()=>copyQuestionFiles(this.db,generation,active));
        this.copyGenerationMetadata(generation,active);
        timed('outside',()=>outsideCopy(this.db,generation,active));
        timed('groupVoices',()=>groupVoicesCopy(this.db,generation,active));
        timed('amendments',()=>amendmentsCopy(this.db,generation,active));
        console.log('[generation-begin]',JSON.stringify({generation,active,steps,...(Object.keys(reads).length?{readMiB:reads}:{})}));
      }
      return this.openCycle(generation,active,new Date(this.clock()).toISOString());
    });
  }
  updateCycle(values) { this.assertWriter();this.set('working',{...this.get('working'),...values}); }
  enqueue(generation,key,kind,body,priority=50,refreshCompleted=false,{retryGap=false,sourceFingerprint=null}={}) {
    const enqueue=()=>{
      this.assertWriter();
      let gap=this.db.prepare('SELECT kind,body,priority,retry_at,attempts FROM refresh_gaps WHERE generation=? AND key=?').get(generation,key);
      if(gap&&sourceFingerprint) {
        const rejection=parse(gap.body).ruleRejection;
        if(rejection&&rejection.fingerprint!==sourceFingerprint) {
          const saved=parse(gap.body);kind=saved.sourceTaskKind;body={...saved};delete body.ruleRejection;delete body.sourceTaskKind;
          this.db.prepare('DELETE FROM refresh_gaps WHERE generation=? AND key=?').run(generation,key);gap=null;refreshCompleted=true;
        }
      }
      if(gap) {
        if(!retryGap || gap.retry_at>this.clock() || this.db.prepare('SELECT 1 FROM refresh_gap_admissions WHERE generation=? AND key=?').get(generation,key) || this.db.prepare('SELECT COUNT(*) n FROM refresh_gap_admissions WHERE generation=?').get(generation).n>=GAP_LIMIT)return false;
        // Admission and its marker commit together. Checkpoints retain any
        // subsequently progressed cursor until completion or another failure.
        kind=gap.kind;body=parse(gap.body);priority=gap.priority;
      }
      const outside=kind.startsWith('outside-') || body.outsideOnly || key.startsWith('outside:upgrade:');
      const pending=outside?-1:kind==='motion-outcomes'?null:0;
      this.db.prepare('INSERT OR IGNORE INTO tasks(generation,key,kind,body,priority,done) VALUES (?,?,?,?,?,?)').run(generation,key,kind,JSON.stringify(body),priority,pending);
      if(refreshCompleted)this.db.prepare('UPDATE tasks SET done=?,attempts=0,error=NULL,retry_at=0,body=?,priority=? WHERE generation=? AND key=? AND done=1').run(pending,JSON.stringify(body),priority,generation,key);
      if(gap) {
        this.db.prepare('UPDATE tasks SET attempts=? WHERE generation=? AND key=?').run(gap.attempts,generation,key);
        this.db.prepare('INSERT OR IGNORE INTO refresh_gap_admissions VALUES (?,?)').run(generation,key);
      }
      return true;
    };
    return (retryGap||sourceFingerprint)&&!this.db.isTransaction?this.transaction(enqueue):enqueue();
  }
  hasDueTask(generation) {return Boolean(this.db.prepare('SELECT 1 FROM tasks INDEXED BY task_pending_due WHERE generation=? AND (done IN (-1,0) OR done IS NULL) AND retry_at<=? LIMIT 1').get(generation,this.clock()));}
  nextTask(generation) { if(!this.hasDueTask(generation))return;const r=this.db.prepare('SELECT * FROM tasks INDEXED BY task_pending_order WHERE generation=? AND (done IN (-1,0) OR done IS NULL) AND retry_at<=? ORDER BY priority DESC,key DESC LIMIT 1').get(generation,this.clock()); return r && {...r,body:parse(r.body)}; }
  taskProgress(task,body) { this.assertWriter();this.db.prepare(`UPDATE ${task.groupVoiceJob?'group_voice_jobs':task.amendmentJob?'amendment_jobs':'tasks'} SET body=?,attempts=0,error=NULL,retry_at=0 WHERE generation=? AND key=?`).run(JSON.stringify(body),task.generation,task.key); }
  saveTaskBody(task,body) { this.assertWriter();this.db.prepare(`UPDATE ${task.groupVoiceJob?'group_voice_jobs':task.amendmentJob?'amendment_jobs':'tasks'} SET body=? WHERE generation=? AND key=?`).run(JSON.stringify(body),task.generation,task.key); }
  finishTask(task) {
    const finish=()=>{
      this.assertWriter();this.db.prepare(`UPDATE ${task.groupVoiceJob?'group_voice_jobs':task.amendmentJob?'amendment_jobs':'tasks'} SET done=1,error=NULL WHERE generation=? AND key=?`).run(task.generation,task.key);
      observeCheck(this,task.body?.availabilityCheck);
      if(!task.groupVoiceJob) {
        const removedGap=this.db.prepare('DELETE FROM refresh_gaps WHERE generation=? AND key=?').run(task.generation,task.key).changes;
        if(removedGap)touchAvailability(this);
        this.db.prepare('DELETE FROM refresh_gap_admissions WHERE generation=? AND key=?').run(task.generation,task.key);
        this.db.prepare('DELETE FROM mutable_refresh_admissions WHERE generation=? AND key=?').run(task.generation,task.key);
      }
    };
    return this.db.isTransaction?finish():this.transaction(finish);
  }
  failTask(task,error) {
    this.assertWriter();
    const table=task.groupVoiceJob?'group_voice_jobs':task.amendmentJob?'amendment_jobs':'tasks';
    const body=parse(this.db.prepare(`SELECT body FROM ${table} WHERE generation=? AND key=?`).get(task.generation,task.key)?.body)||{};
    const {rejection,confirmed}=confirmSourceRejection(body.rejectedSource,error,{descriptor:JSON.stringify({...body,rejectedSource:undefined,amendmentRejectedSource:undefined}),parserVersion:task.amendmentJob?AMENDMENT_EXTRACTION_VERSION:1,now:this.clock()});
    if(rejection)body.rejectedSource=rejection;else delete body.rejectedSource;
    this.db.prepare(`UPDATE ${table} SET body=? WHERE generation=? AND key=?`).run(JSON.stringify(body),task.generation,task.key);
    const delay=Math.max(Number(error.retryAfter || 0)*1000,confirmed?SOURCE_RECHECK_MS:sourceMissing(error)?missingSourceDelay(task.attempts):transientSourceDelay(task.attempts,{base:30_000,cap:30*60_000}));
    this.db.prepare(`UPDATE ${task.groupVoiceJob?'group_voice_jobs':task.amendmentJob?'amendment_jobs':'tasks'} SET attempts=attempts+1,retry_at=?,error=? WHERE generation=? AND key=?`).run(this.clock()+delay,String(error.message).slice(0,350),task.generation,task.key);
    if(!task.groupVoiceJob&&this.get('working')?.generation===task.generation)this.updateCycle({phase:'retrying',error:String(error.message).slice(0,350)});
  }
  taskCounts(generation) { return this.db.prepare('SELECT COUNT(*) AS total,COALESCE(SUM(CASE WHEN done=1 THEN 1 ELSE 0 END),0) AS completed,COALESCE(SUM(CASE WHEN (done IN (-1,0) OR done IS NULL) AND error IS NOT NULL THEN 1 ELSE 0 END),0) AS retrying FROM tasks WHERE generation=?').get(generation); }
  source(generation,key) { const s=this.db.prepare('SELECT body,fetched_at FROM sources WHERE generation=? AND key=?').get(generation,key);return s && {work:parse(s.body),fetchedAt:s.fetched_at}; }
  fastReadsReady(generation,projection='sources') {return fastReadsReady(this,generation,projection);}
  backfillFastReads(generation,limit=32) {return backfillFastReads(this,generation,limit);}
  sourceMetadata(generation,key) { const s=this.db.prepare("SELECT "+(fastReadsReady(this,generation)?'body':"compact_source_read(body,'metadata') body")+" ,fetched_at FROM "+(fastReadsReady(this,generation)?'source_reads':'sources')+' WHERE generation=? AND key=?').get(generation,key);return s && {work:parse(s.body),fetchedAt:s.fetched_at}; }
  // Amendment rebuilds read every member profile per target. Reuse one frozen
  // parse per generation until the next profile write.
  // The cache lives within one continuous lease: another writer, or a
  // generation copy/prune on a separate connection, can change profiles.
  invalidateMemberProfiles() {this.memberProfileRevision=(this.memberProfileRevision||0)+1;this.memberProfileCache=null;this.sourceCache=null;this.sourceCacheChars=0;}
  // Amendment rebuilds reread the same large sitting and alias sources for each
  // target. Keep a small parse cache with the profile cache's lifetime, bounded
  // by retained body length.
  cachedSource(generation,key) {
    const id=generation+'\u0000'+key,hit=this.sourceCache?.get(id);
    if(hit){this.sourceCache.delete(id);this.sourceCache.set(id,hit);return hit.value;}
    const row=this.db.prepare('SELECT body,fetched_at FROM sources WHERE generation=? AND key=?').get(generation,key);
    const value=row?deepFreeze({work:parse(row.body),fetchedAt:row.fetched_at}):null,chars=row?.body.length||0;
    if(this.db.isTransaction||chars>SOURCE_CACHE_CHARS)return value;
    this.sourceCache??=new Map();this.sourceCache.set(id,{value,chars});this.sourceCacheChars=(this.sourceCacheChars||0)+chars;
    for(const [oldest,entry] of this.sourceCache){if(this.sourceCacheChars<=SOURCE_CACHE_CHARS)break;this.sourceCache.delete(oldest);this.sourceCacheChars-=entry.chars;}
    return value;
  }
  memberProfiles(generation) {
    const cached=this.memberProfileCache;
    if(cached?.generation===generation&&cached.revision===this.memberProfileRevision)return cached.value;
    const value=deepFreeze(this.sources(generation,'amendment-member'));
    if(!this.db.isTransaction)this.memberProfileCache={generation,revision:this.memberProfileRevision,value};
    return value;
  }
  sources(generation,kind,workType=null) {
    const rows=this.db.prepare('SELECT key,body,fetched_at FROM sources WHERE generation=? AND kind=?'+(workType?" AND json_extract(body,'$.work_type') LIKE ?":'')).all(generation,kind,...(workType?['%/'+workType]:[]));
    return rows.map(s=>({key:s.key,work:parse(s.body),fetchedAt:s.fetched_at}));
  }
  *iterateSources(generation,kind) {
    for(const source of this.db.prepare('SELECT key,body,fetched_at FROM sources WHERE generation=? AND kind=?').iterate(generation,kind))
      yield {key:source.key,work:parse(source.body),fetchedAt:source.fetched_at};
  }
  // The writer asks on every tick. Scanning sources parses every document body in
  // the generation (hundreds of MB), while the projection holds only motion rows.
  // This process only writes the current version, so a clean generation stays clean.
  motionClassificationPending(generation) {
    if(this.motionsClassified===generation)return false;
    const table=fastReadsReady(this,generation)?'source_reads INDEXED BY read_motion_documents':'sources';
    const pending=Boolean(this.db.prepare(`SELECT 1 FROM ${table} WHERE generation=? AND ${motionDocuments} AND COALESCE(json_extract(body,'$.motionClassificationVersion'),0)<>? LIMIT 1`).get(generation,MOTION_CLASSIFICATION_VERSION));
    if(!pending)this.motionsClassified=generation;
    return pending;
  }
  reclassifyMotions(generation,limit=100) {
    this.transaction(()=>{
      this.assertWriter();
      // Work only on the unpublished generation. Retain metadata and retrieval times.
      if(this.get('working')?.generation!==generation)throw new Error('Motion classification requires a working generation.');
      if(!this.motionClassificationPending(generation))return;
      const rows=this.db.prepare("SELECT key,body,fetched_at FROM sources WHERE generation=? AND "+motionDocuments+" AND COALESCE(json_extract(body,'$.motionClassificationVersion'),0)<>? ORDER BY key LIMIT ?").all(generation,MOTION_CLASSIFICATION_VERSION,limit);
      const update=this.db.prepare('UPDATE sources SET body=? WHERE generation=? AND key=?');
      for(const row of rows) {
        const work=parse(row.body);
        this.replaceRows(generation,row.key,documentRows(work,row.key,row.fetched_at).rows);
        work.motionClassificationVersion=MOTION_CLASSIFICATION_VERSION;
        update.run(JSON.stringify(work),generation,row.key);
      }
    });
    return this.motionClassificationPending(generation);
  }
  *motionDocuments(generation) {
    for(const source of this.db.prepare('SELECT key,body,fetched_at FROM '+(fastReadsReady(this,generation)?'source_reads INDEXED BY read_motion_documents':'sources')+' WHERE generation=? AND '+motionDocuments).iterate(generation))
      yield {key:source.key,work:parse(source.body),fetchedAt:source.fetched_at};
  }
  *reportsForProcedure(generation,id) {
    const relative='eli/dl/proc/'+id;
    const sql=`SELECT source.key,source.body,source.fetched_at FROM report_procedures link
      JOIN sources source ON source.generation=link.generation AND source.key=link.source_key
      WHERE link.generation=? AND link.procedure_ref=?`;
    for(const source of this.db.prepare(sql).iterate(generation,relative))
      yield {key:source.key,work:parse(source.body),fetchedAt:source.fetched_at};
  }
  *committeeDocumentsForProcedure(generation,id) {
    for(const source of this.db.prepare(`SELECT source.key,source.body,source.fetched_at FROM committee_document_procedures link
      JOIN sources source ON source.generation=link.generation AND source.key=link.source_key WHERE link.generation=? AND link.procedure_id=? ORDER BY link.source_key`).iterate(generation,'eli/dl/proc/'+id))
      yield {key:source.key,work:parse(source.body),fetchedAt:source.fetched_at};
  }
  relatedJointMotions(generation,id) {
    return this.db.prepare(relatedJointMotionsSql).all(generation,'eli/dl/doc/'+id)
      .map(source=>({key:source.key,work:parse(source.body),fetchedAt:source.fetched_at}));
  }
  markSeen(generation,key) { this.assertWriter();this.db.prepare('UPDATE sources SET seen=1 WHERE generation=? AND key=?').run(generation,key); }
  putSource(generation,key,kind,work,fetchedAt,rows=[],{acquisition='unknown',sourceUrl=null}={}) {
    if(kind==='amendment-member')this.invalidateMemberProfiles();
    {const id=generation+'\u0000'+key,entry=this.sourceCache?.get(id);if(entry){this.sourceCache.delete(id);this.sourceCacheChars-=entry.chars;}}
    const write=()=> {
      this.assertWriter();
      const existed=Boolean(this.db.prepare('SELECT 1 FROM sources WHERE generation=? AND key=?').get(generation,key));
      this.db.prepare('INSERT OR REPLACE INTO sources VALUES (?,?,?,?,?,1)').run(generation,key,kind,JSON.stringify(work),fetchedAt);
      // A revision also catches incompatible sources saved behind an active or
      // checkpointed scan cursor. Compatible writes cannot introduce upgrade work.
      if(kind==='amendment-list'&&work.extraction&&work.extraction.parserVersion!==AMENDMENT_EXTRACTION_VERSION)this.set(amendmentParserSourceRevisionKey,(this.get(amendmentParserSourceRevisionKey) || 0)+1);
      projectQuestionFiles(this.db,generation,key,kind,work);
      if(kind==='document')updateDocumentRefresh(this,generation,key,work,fetchedAt);
      if(kind==='motion-outcomes')updateSittingRefresh(this,generation,key,work,fetchedAt);
      this.replaceRows(generation,key,rows);
      if(Object.hasOwn(work,'groupVoices'))recordGroupVoice(this,generation,work.groupVoices,work.outside,work.id);
      const url=sourceUrl||work.groupVoices?.source?.url||work.outside?.source?.url||null;
      const add=(record,family,subtype,stage='metadata',language=null,variant=null)=>observeSource(this,{sourceId:record.identifier||record.id,family,subtype,stage,language,variant,date:record.document_date||record.date,fetchedAt,url,acquisition,existed});
      if(kind==='document'||kind==='amendment-list') {
        add(work,/QUESTION/.test(work.work_type||'')?'questions':'documents',String(work.work_type||'').split('/').at(-1));
        for(const answer of work.inverse_answers_to||[])if(answer&&typeof answer==='object')add(answer,'answers','QUESTION_WRITTEN_ANSWER');
      }
      if(kind==='speech'||kind==='outside-speech') {
        const speech=work.outside||work.groupVoices||work;
        add(speech,'speeches',work.kind||(work.groupVoices?'PLENARY_DEBATE_SPEECH':null));
      }
      if(kind==='motion-outcomes')for(const decision of work.decisions||[])observeSource(this,{sourceId:decision.activity_id||decision.id,family:'votes',subtype:'decision',date:decision.activity_date,fetchedAt,url,acquisition,existed});
      finishAvailabilityWrite(this);
    };
    return this.db.isTransaction?write():this.transaction(write);
  }
  replaceRows(generation,key,rows) {
    this.assertWriter();
    const touch=this.db.prepare('INSERT OR IGNORE INTO follow_touched VALUES (?,?)');
    touch.run(generation,key);
    this.db.prepare('DELETE FROM items WHERE generation=? AND source_key=?').run(generation,key);
    const put=this.db.prepare('INSERT OR REPLACE INTO items VALUES (?,?,?,?,?,?,?)');
    const displaced=this.db.prepare('SELECT source_key FROM items WHERE generation=? AND source_id=? AND mep=? AND category=?');
    for (const row of rows) {
      // REPLACE can delete another source's row through the identity/category PK.
      const old=displaced.get(generation,row.sourceId,String(row.mepId),row.category);
      if(old&&old.source_key!==key)touch.run(generation,old.source_key);
      put.run(generation,key,row.sourceId,String(row.mepId),row.category,row.date,JSON.stringify(row));
    }
  }
  setMembers(nodes) {
    this.transaction(()=>{ this.assertWriter();this.db.exec('DELETE FROM members');const q=this.db.prepare('INSERT OR REPLACE INTO members VALUES (?,?)');
      for (const n of nodes) q.run(String(n.id),JSON.stringify(n));this.set('rosterFetchedAt',new Date(this.clock()).toISOString()); });
  }
  publish(generation,unresolved=[]) {
    this.generationTransaction(()=> {
      assertRefreshSnapshot(this);const progress=this.taskCounts(generation);
      if (progress.total!==progress.completed) throw new Error('Cannot publish an incomplete generation.');
      const gaps=typeof unresolved==='function'?unresolved():unresolved;
      const old=this.get('active');this.set('lastRefreshRequests',this.get('working')?.requests || 0);this.set('previous',old);this.set('active',generation);this.set('working',null);
      this.set('refreshPolicyGeneration',generation);
      const publishedAt=new Date(this.clock()).toISOString();
      publishFollowMarks(this,generation,publishedAt,followIndexComplete(this,generation),old);
      freezeMembership(this,generation,old);freezeGroupHistory(this,generation,old);
      this.set('lastSuccess',publishedAt);this.set('unresolved',gaps);
      // Retain the immediately previous generation for recovery; cache is reproducible public data.
      this.pruneGenerations(generation,old || generation);
      outsidePrune(this.db,generation,old);
      amendmentsPrune(this.db,generation,old);
      groupVoicesPrune(this.db,generation,old);
    });
  }
  finalize(generation) {
    this.invalidateMemberProfiles();
    this.publish(generation,()=>{
      const procedures=new Map(this.sources(generation,'procedure').map(source=>[tail(source.key),source]));
      const unresolved=[];
      for(const source of this.iterateSources(generation,'document'))unresolved.push(...documentRows(source.work,source.key,source.fetchedAt,procedures).unresolved);
      return unresolved;
    });
  }
  pruneGenerations(first,second=first) {
    this.invalidateMemberProfiles();
    for(const table of [sourceStorage(this.db).table,'items','tasks','follow_summary','dossier_events','follow_generations','follow_touched','membership_snapshots','group_history_snapshots'])this.pruneGenerationTable(table,first,second);
    // Unreferenced bodies wait in their queue when no transaction is open.
    if(this.db.isTransaction)collectSourceBodies(this.db);
  }
  pruneGenerationTable(table,first,second=first) {
    const low=Math.min(first,second),high=Math.max(first,second);
    // NOT IN / <> scans all retained item bodies even when nothing is deleted.
    // Separate indexed ranges also handle a nonadjacent recovery generation.
    this.db.prepare(`DELETE FROM ${table} WHERE generation<?`).run(low);
    this.db.prepare(`DELETE FROM ${table} WHERE generation>?`).run(high);
    if(low!==high)this.db.prepare(`DELETE FROM ${table} WHERE generation>? AND generation<?`).run(low,high);
  }
  status() {
    // data_version only tracks other connections. A caller-owned snapshot
    // must also stay independent of the cache, even on a read-only store.
    const db=this.db;
    if(this.readOnly!==true||db.isTransaction)return this.readSnapshot(()=>this.statusSnapshot());
    return this.readSnapshot(()=>{
      // Read the version inside BEGIN so it pins the same snapshot as the counts.
      const dataVersion=db.prepare('PRAGMA data_version').get().data_version;
      if(this.#statusCache?.db!==db||this.#statusCache.dataVersion!==dataVersion) {
        this.#statusCache={db,dataVersion,facts:this.#statusFacts()};
      }
      return this.#formatStatus(structuredClone(this.#statusCache.facts));
    });
  }
  sourceCounts(generation) {
    // Both layouts keep the source kind in the physical row.
    const counts=this.db.prepare(`SELECT kind,COUNT(*) AS count FROM ${sourceStorage(this.db).table} WHERE generation=? GROUP BY kind`).all(generation);
    return Object.fromEntries(counts.map(c=>[c.kind,c.count]));
  }
  questionCoverage({includeInputs=true}={}) {
    return this.readSnapshot(()=>{
      const active=this.get('active'),cycle=this.get('working'),generation=active||cycle?.generation||0;
      const complete=Boolean(active)&&refreshSnapshotMatches(this)&&!this.db.prepare('SELECT 1 FROM refresh_gaps WHERE generation=? LIMIT 1').get(generation);
      const count=this.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE '+speechRecoveryWhere).get(cycle?.generation||generation).n;
      const coverage={servingGeneration:generation,complete,pendingSpeechRecoveries:{count}};
      if(!includeInputs)return coverage;
      return {...coverage,published:Boolean(active),rosterReady:this.hasRoster(),sourceCounts:this.sourceCounts(generation),
        availabilityRevision:this.get('availabilityRevision')||0,progress:active||!cycle?null:this.taskCounts(cycle.generation),
        rosterFetchedAt:this.get('rosterFetchedAt'),lastSuccessfulRefresh:this.get('lastSuccess')};
    });
  }
  statusSnapshot() {
    return this.#formatStatus(this.#statusFacts());
  }
  #formatStatus({status,lease}) {
    // Fill the clock-dependent fields on the caller's copy, in the original
    // property positions. A recovery without a scheduled retry is due now.
    for(const example of status.pendingSpeechRecoveries.examples) {
      example.nextRetryAt=new Date(example.nextRetryAt||this.clock()).toISOString();
    }
    status.stale=!status.lastSuccessfulRefresh||this.clock()-Date.parse(status.lastSuccessfulRefresh)>26*60*60_000;
    status.exclusiveWriterActive=Boolean(lease&&lease.expires>this.clock());
    return status;
  }
  #statusFacts() {
    const cycle=this.get('working'), active=this.get('active'), generation=active || cycle?.generation || 0;
    const lease=this.db.prepare('SELECT expires FROM lease WHERE id=1').get();
    const recoveryGeneration=cycle?.generation || generation;
    const recoveryCount=this.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE '+speechRecoveryWhere).get(recoveryGeneration).n;
    const recoveryExamples=this.db.prepare('SELECT body,attempts,retry_at,error FROM tasks WHERE '+speechRecoveryWhere+' ORDER BY key LIMIT 20').all(recoveryGeneration).map(task=>{const body=parse(task.body);return {sourceId:body.recoveryId,detectedAt:body.detectedAt,searchWindow:body.searchWindow,attempts:task.attempts,nextRetryAt:task.retry_at,lastError:task.error};});
    const gapCount=this.db.prepare('SELECT COUNT(*) AS n FROM refresh_gaps WHERE generation=?').get(generation).n;
    const gapExamples=this.db.prepare("SELECT key,kind,error,attempts,failed_at AS failedAt,CASE WHEN kind='coverage' THEN NULL ELSE retry_at END AS retryAt,sitting_id AS sittingId,json_extract(body,'$.endpoint') AS endpoint,json_extract(body,'$.recoveryId') AS sourceId,json_extract(body,'$.start') AS start,json_extract(body,'$.end') AS end FROM refresh_gaps WHERE generation=? ORDER BY key LIMIT 20").all(generation).map(gap=>({...gap,retryAt:gap.retryAt===null?null:new Date(gap.retryAt).toISOString()}));
    const refreshSnapshotReady=refreshSnapshotMatches(this),amendmentsGeneration=amendmentGeneration(this);
    const status={ schemaVersion:2, enabled:true, term:10, complete:Boolean(active)&&gapCount===0&&refreshSnapshotReady, servingGeneration:generation,
      history:historyReadiness(this,generation),
      refreshSnapshotReady,officialContext:this.get('officialContextCapacity')?{version:OFFICIAL_CONTEXT_STATUS_VERSION,...this.get('officialContextCapacity')}:null,documentBodies:this.get('documentBodyCapacity')||null,
      availabilityRevision:this.get('availabilityRevision')||0,availabilityHistory:historyStatus(this),
      coverageGaps:{count:gapCount,examples:gapExamples},
      phase:cycle?.phase || (active?'ready':'waiting'), lastSuccessfulRefresh:this.get('lastSuccess'), refreshStartedAt:cycle?.startedAt || null,
      stale:null,
      refreshInProgress:Boolean(cycle), progress:cycle?this.taskCounts(cycle.generation):null, backgroundRequests:cycle?.requests || 0, lastRefreshRequests:this.get('lastRefreshRequests') || 0,
      amendments:{indexed:this.db.prepare(`SELECT COUNT(*) AS n FROM ${amendmentStorage(this.db).table} WHERE generation=?`).get(amendmentsGeneration).n,servingGeneration:amendmentsGeneration,failures:amendmentFailureSummary(this)},
      pendingSpeechRecoveries:{count:recoveryCount,examples:recoveryExamples},
      sourceCounts:this.sourceCounts(generation), currentMeps:this.db.prepare('SELECT COUNT(*) AS n FROM members').get().n,
      rosterFetchedAt:this.get('rosterFetchedAt'), rosterGap:rosterGapStatus(this.db), lastError:cycle?.phase==='paused' ? cycle.error : cycle ? this.db.prepare('SELECT error FROM tasks WHERE generation=? AND (done IN (-1,0) OR done IS NULL) AND error IS NOT NULL ORDER BY retry_at DESC LIMIT 1').get(cycle.generation)?.error || null : null, exclusiveWriterActive:null,
      unresolvedJoinCount:(this.get('unresolved') || []).length, unresolvedJoins:(this.get('unresolved') || []).slice(0,100), unresolvedCategories:[...new Set((this.get('unresolved') || []).map(join=>join.category || 'reports-shadow'))], unsupportedCategories:Object.entries(CATEGORY_GAPS).map(([category,reason])=>({category,label:CATEGORIES[category],reason})),
      dataSource:'European Parliament Open Data API v2', attribution:'European Parliament, CC BY 4.0', schedule:'Daily after 03:00 Europe/Brussels; interrupted initial loads resume automatically.' };
    return {status,lease};
  }
  page(mep,options={}) {return this.readSnapshot(()=>this.activityPage(mep,options));}
  activityPage(mep,{language='en',category=null,limit=10,offset=0,sourceId=null}={}) {
    const member=this.db.prepare('SELECT body FROM members WHERE id=?').get(String(mep));
    if (!member) return null;
    const active=this.get('active'),cycle=this.get('working'),generation=active||cycle?.generation||0;
    const lastSuccessfulRefresh=this.get('lastSuccess'),refreshSnapshotReady=refreshSnapshotMatches(this);
    // Profile reads need serving state, not the archive-wide diagnostic census.
    // Indexed existence probes preserve global cache health without counting it.
    const status={complete:Boolean(active)&&refreshSnapshotReady&&!this.db.prepare('SELECT 1 FROM refresh_gaps WHERE generation=? LIMIT 1').get(generation),
      servingGeneration:generation,refreshSnapshotReady,lastSuccessfulRefresh,
      stale:!lastSuccessfulRefresh||this.clock()-Date.parse(lastSuccessfulRefresh)>26*60*60_000,
      phase:cycle?.phase||(active?'ready':'waiting'),
      lastError:cycle?.phase==='paused'?cycle.error:cycle?this.db.prepare('SELECT error FROM tasks WHERE generation=? AND (done IN (-1,0) OR done IS NULL) AND error IS NOT NULL ORDER BY retry_at DESC LIMIT 1').get(cycle.generation)?.error||null:null};
    const unresolvedCategories=new Set((this.get('unresolved')||[]).map(join=>join.category||'reports-shadow'));
    // The worker's documentRows/speechRows projections are the source-to-role
    // mapping and attribution evidence. Do not guess roles from endpoint names.
    // Unknown authors/speakers and collection windows remain archive diagnostics,
    // matching the identified-person coverage rule used by speech/people views.
    // Gap-first seeks avoid loading every activity body for prolific members.
    // Queue keys can differ from document endpoints; speech recovery details
    // are stored by saveSpeech under /speeches/<recoveryId>.
    const gapCategories=new Set(this.db.prepare(`SELECT DISTINCT item.category
      FROM refresh_gaps AS gap CROSS JOIN items AS item INDEXED BY item_source
      WHERE gap.generation=? AND gap.kind IN ('document','speeches')
      AND item.generation=gap.generation AND item.mep=?
      AND item.source_key IN (gap.key,json_extract(gap.body,'$.endpoint'),
        CASE WHEN gap.kind='speeches' THEN '/speeches/'||json_extract(gap.body,'$.recoveryId') END,
        CASE WHEN substr(gap.key,1,9)='recovery:' THEN substr(gap.key,10) END)
    `).all(generation,String(mep)).map(row=>row.category));
    const activityOnly=" AND COALESCE(json_extract(body,'$.recordKind'),'document')<>'answer'";
    // The global date frontier can supply the default sort but scans other
    // members. Seek this member first and keep the same explicit tie order.
    const memberItems='items INDEXED BY activity_member_roles';
    const where='generation=? AND mep=?'+activityOnly+(category?' AND category=?':" AND category<>'plenary-contributions'");
    const params=[generation,String(mep),...(category?[category]:[])];
    const total=this.db.prepare('SELECT COUNT(*) AS n FROM '+memberItems+' WHERE '+where).get(...params).n;
    const sittingSources=new Map(), outcomes=new Map();
    const outcome=source=>{
      const id=source.work.identifier || source.work.id;
      if(!outcomes.has(id))outcomes.set(id,motionOutcome(source.work,source.fetchedAt,sittingId=>{
        if(!sittingSources.has(sittingId))sittingSources.set(sittingId,this.sourceMetadata(generation,motionSourceKey(sittingId)));
        return sittingSources.get(sittingId);
      }));
      return outcomes.get(id);
    };
    const groupOn=generationGroupOn(this,generation),memberData=parse(member.body);
    const present=body=>{
      const row=parse(body);
      const question=row.recordKind==='answer'&&row.relatedQuestionId?this.sourceMetadata(generation,'/parliamentary-questions/'+row.relatedQuestionId)?.work:null;
      Object.assign(row,activityAffiliation(row,question,groupOn,memberData?.groupCode));
      if(row.recordKind==='document' && row.motionType) {
        const source=this.sourceMetadata(generation,'/plenary-documents/'+row.sourceId);
        if(source && isMotion(source.work)) {
          const relatedJointMotions=this.relatedJointMotions(generation,row.sourceId).map(joint=>{
            const id=joint.work.identifier, files=documentFiles(joint.work).filter(file=>['PDF','DOCX'].includes(file.format));
            const preferred=code=>files.find(file=>file.language===code && file.format==='PDF') || files.find(file=>file.language===code);
            const fileLanguage=languagePreference(files.map(file=>file.language).filter(Boolean),language)[0];
            const file=preferred(fileLanguage) || files[0];
            const titles=joint.work.title_dcterms || {};
            const authors=documentRows(joint.work,joint.key,joint.fetchedAt).rows;
            return {sourceId:id,reference:motionReference(id),title:titles[languagePreference(Object.keys(titles).filter(code=>titles[code]?.trim()),language)[0]]||id,outcome:outcome(joint),
              memberAuthorship:authors.some(author=>author.mepId===String(mep))?'recorded':'not-recorded',
              url:file?.url || null,documentFormat:file?.format || null,documentLanguage:file?.language || null};
          });
          return {...localize(row,language),reference:motionReference(row.sourceId),resolutionOutcome:outcome(source),relatedJointMotions};
        }
      }
      if(row.recordKind==='answer'&&row.relatedQuestionId) {
        const titles=Object.assign({},...(question?.is_realized_by||[]).map(expression=>expression.title||{}),question?.title_dcterms||{});
        if(Object.keys(titles).length){const questionLanguage=languagePreference(Object.keys(titles).filter(code=>titles[code]?.trim()),language)[0];return {...localize({...row,titles},language),relatedQuestionTitles:titleSubset(titles,language,questionLanguage),relatedQuestionTitle:sourceTitle(titles[questionLanguage])};}
      }
      return localize(row,language);
    };
    const items=this.db.prepare('SELECT body FROM '+memberItems+' WHERE '+where+' ORDER BY date DESC,source_id DESC,category LIMIT ? OFFSET ?').all(...params,limit,offset).map(r=>present(r.body));
    const selectedItems=sourceId?this.db.prepare('SELECT body FROM items WHERE generation=? AND mep=? AND source_id=? ORDER BY category').all(generation,String(mep),sourceId).map(r=>present(r.body)):[];
    const counts=Object.fromEntries(this.db.prepare('SELECT category,COUNT(*) AS count FROM '+memberItems+' WHERE generation=? AND mep=?'+activityOnly+' GROUP BY category').all(generation,String(mep)).map(r=>[r.category,r.count]));
    const categoryCoverage=Object.fromEntries(Object.keys(CATEGORIES).map(id=> {
      const reason=CATEGORY_GAPS[id] || (!status.refreshSnapshotReady?'Refresh state requires offline reconciliation.':null) || (gapCategories.has(id)?'Source records unavailable.':null) || (unresolvedCategories.has(id)?id==='reports-shadow'?'Some report-stage joins are unresolved.':'Some source relationships or dates are incomplete.':null) || (['motions','individual-motions'].includes(id) && counts['unclassified-motions']?'Some motions lack a verified EP-rule classification.':null);
      const state=CATEGORY_GAPS[id]?'source-not-verified':gapCategories.has(id)||!status.refreshSnapshotReady?'incomplete-joins':!active?'backfilling':reason?'incomplete-joins':'available';
      return [id,{status:state,indexedCount:counts[id] || 0,total:state==='available'?counts[id] || 0:null,reason}];
    }));
    const exactTotal=category?categoryCoverage[category]?.status==='available':Boolean(active)&&refreshSnapshotReady&&![...gapCategories].some(id=>id!=='plenary-contributions');
    const availability=activityAvailability(this,generation,{category,limited:!exactTotal}).filter(source=>category||source.sourceKey!=='plenary-contributions');
    return { mepId:Number(mep), member:memberData, term:10, requestedLanguage:language, category, total:exactTotal?total:null, indexedTotal:total, offset, limit, nextOffset:offset+items.length<total?offset+items.length:null,
      order:'MEP activity/question date descending; answers remain attached to their question; source ID and category break ties', availability,cache:status, categories:CATEGORIES, categoryGroups:CATEGORY_GROUPS, categoryCoverage, unclassifiedMotionCount:counts['unclassified-motions'] || 0, selectedItems, items };
  }
  close() { this.#statusCache=undefined;if(!this.readOnly)this.release();this.db.close(); }
}
