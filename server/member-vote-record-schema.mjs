// Increment when projection semantics change; held snapshots then rebuild once.
export const MEMBER_VOTE_RECORD_PROJECTION_VERSION=2;

// Projection tables live beside sitting_snapshots in the activity index. Only
// the leased index writer writes them; readers open the same file read-only.
export function prepareMemberVoteRecord(store) {
  store.assertWriter();
  store.db.exec(`CREATE TABLE IF NOT EXISTS member_vote_record_sittings (
    sitting_id TEXT PRIMARY KEY, revision TEXT NOT NULL, date TEXT NOT NULL,
    group_generation TEXT, snapshot_version INTEGER NOT NULL, snapshot_checked_at INTEGER, projection_version INTEGER NOT NULL DEFAULT 0,
    named INTEGER NOT NULL, complete INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'projected', reason TEXT,
    unprojected INTEGER NOT NULL DEFAULT 0, decisions TEXT NOT NULL, subjects TEXT NOT NULL DEFAULT '{}');
    -- Tags stay out of the sitting row: SQLite reads past the large wording column to reach a later one.
    CREATE TABLE IF NOT EXISTS member_vote_record_tags (
    sitting_id TEXT PRIMARY KEY, topics_generation INTEGER, tags TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS member_vote_record_members (
    member_id TEXT NOT NULL, sitting_id TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(member_id,sitting_id));
    CREATE INDEX IF NOT EXISTS member_vote_record_member_sitting ON member_vote_record_members(sitting_id);
    CREATE TABLE IF NOT EXISTS member_vote_record_totals (
    member_id TEXT NOT NULL, snapshot_version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(member_id,snapshot_version));`);
  const columns=new Set(store.db.prepare('PRAGMA table_info(member_vote_record_sittings)').all().map(row=>row.name));
  for(const [name,type] of [['projection_version','INTEGER NOT NULL DEFAULT 0'],['snapshot_checked_at','INTEGER'],['unprojected','INTEGER NOT NULL DEFAULT 0']])if(!columns.has(name))store.db.exec('ALTER TABLE member_vote_record_sittings ADD COLUMN '+name+' '+type);
  if(!store.db.prepare('PRAGMA table_info(member_vote_record_totals)').all().some(row=>row.name==='snapshot_version')) {
    store.db.exec(`ALTER TABLE member_vote_record_totals RENAME TO member_vote_record_old_totals;
      CREATE TABLE member_vote_record_totals(member_id TEXT NOT NULL,snapshot_version INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(member_id,snapshot_version));
      INSERT INTO member_vote_record_totals SELECT m.member_id,s.snapshot_version,json_object(
        'withGroup',SUM(COALESCE(json_extract(m.body,'$.bySitting.withGroup'),0)),
        'comparable',SUM(COALESCE(json_extract(m.body,'$.bySitting.comparable'),0)),
        'finalWithGroup',SUM(COALESCE(json_extract(m.body,'$.bySitting.finalWithGroup'),0)),
        'finalComparable',SUM(COALESCE(json_extract(m.body,'$.bySitting.finalComparable'),0)))
        FROM member_vote_record_members m JOIN member_vote_record_sittings s ON s.sitting_id=m.sitting_id GROUP BY m.member_id,s.snapshot_version;
      DROP TABLE member_vote_record_old_totals;`);
  }
  store.db.exec('CREATE INDEX IF NOT EXISTS member_vote_record_status ON member_vote_record_sittings(snapshot_version,status,sitting_id,date,unprojected)');
}
