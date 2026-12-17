import {RecordTopics} from './topics-store.mjs';
import {oralAvailability,savedGaps,availabilityGap} from './availability-evidence.mjs';
import {GROUP_VOICE_GROUPS,GROUP_VOICE_SUBJECTS} from '../src/groupVoiceTerms.mjs';
import {GROUP_VOICE_LIMITS,GROUP_VOICE_VERSION,groupVoiceProjection} from './group-voices-model.mjs';
import {nameScript,speakerNameIsSpecific} from '../src/speakerNames.mjs';
import {languagePreference} from './language-order.mjs';

export function groupVoicesSchema(db){
  db.exec(`CREATE TABLE IF NOT EXISTS group_voice_observations(generation INTEGER,speech TEXT,date TEXT,body TEXT,PRIMARY KEY(generation,speech));
    CREATE TABLE IF NOT EXISTS group_voice_state(generation INTEGER PRIMARY KEY,version INTEGER);
    CREATE TABLE IF NOT EXISTS group_voice_jobs(generation INTEGER,key TEXT,kind TEXT,body TEXT,priority INTEGER,done INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,error TEXT,PRIMARY KEY(generation,key));
    CREATE INDEX IF NOT EXISTS group_voice_job_due ON group_voice_jobs(generation,retry_at) WHERE done=0;
    CREATE INDEX IF NOT EXISTS group_voice_observation_date ON group_voice_observations(generation,date);
    CREATE TABLE IF NOT EXISTS group_voice_designations(generation INTEGER,speech TEXT,person TEXT,group_id TEXT,date TEXT,subject TEXT,PRIMARY KEY(generation,speech,person,group_id));
    CREATE INDEX IF NOT EXISTS group_voice_group_date ON group_voice_designations(generation,group_id,date DESC,speech,person,subject);`);
}
// Older images ignore these additive tables. If a rollback advanced the core
// generation, adopt the latest retained projection and its durable cursors.
export const groupVoiceSource=(db,active)=>db.prepare('SELECT generation FROM group_voice_state WHERE generation<=? ORDER BY generation DESC LIMIT 1').get(active)?.generation??null;
export function groupVoicesCopy(db,generation,active,{rowsCopied=false}={}){
  // Adoption is once per target generation. Re-copying after a restart would
  // resurrect source rows corrected or deleted in the working snapshot.
  if(db.prepare('SELECT 1 FROM group_voice_state WHERE generation=?').get(generation))return;
  const saved=groupVoiceSource(db,active);
  if(!saved||saved===generation)return;
  db.prepare('INSERT OR IGNORE INTO group_voice_state SELECT ?,version FROM group_voice_state WHERE generation=?').run(generation,saved);
  if(!rowsCopied){
    db.prepare('INSERT OR IGNORE INTO group_voice_observations SELECT ?,speech,date,body FROM group_voice_observations WHERE generation=?').run(generation,saved);
    db.prepare('INSERT OR IGNORE INTO group_voice_designations SELECT ?,speech,person,group_id,date,subject FROM group_voice_designations WHERE generation=?').run(generation,saved);
  }
  db.prepare('INSERT OR IGNORE INTO group_voice_jobs SELECT ?,key,kind,body,priority,done,attempts,retry_at,error FROM group_voice_jobs WHERE generation=?').run(generation,saved);
}
export function groupVoicesPrune(db,generation,old){
  const previous=db.prepare('SELECT generation FROM group_voice_state WHERE generation<? ORDER BY generation DESC LIMIT 1').get(generation)?.generation||old||generation;
  for(const table of ['group_voice_observations','group_voice_designations','group_voice_jobs','group_voice_state'])db.prepare(`DELETE FROM ${table} WHERE generation NOT IN (?,?)`).run(generation,previous);
}
export function recordGroupVoice(store,generation,projection,outside,id=projection?.id){
  if(!projection){if(id){store.assertWriter();store.db.prepare('DELETE FROM group_voice_designations WHERE generation=? AND speech=?').run(generation,id);store.db.prepare('DELETE FROM group_voice_observations WHERE generation=? AND speech=?').run(generation,id);}return;}
  store.assertWriter();
  // Retain only compact public metadata, independently of legacy speech-source
  // rewrites during rollback. No transcript/XML bodies enter this projection.
  const saved={...projection,titles:outside?.titles||{},websiteUrl:outside?.websiteUrl||null,websiteLanguage:outside?.websiteLanguage||null,
    names:(outside?.headers||[]).filter(p=>p.personId&&speakerNameIsSpecific(p.name)).map(p=>({id:p.personId,name:p.name,language:p.languageTag||null,original:p.original??null,source:outside?.headerSource||outside?.source||null}))};
  store.db.prepare('INSERT OR REPLACE INTO group_voice_observations VALUES (?,?,?,?)').run(generation,projection.id,projection.date,JSON.stringify(saved));
  store.db.prepare('DELETE FROM group_voice_designations WHERE generation=? AND speech=?').run(generation,projection.id);
  const put=store.db.prepare('INSERT OR REPLACE INTO group_voice_designations VALUES (?,?,?,?,?,?)');
  for(const row of projection.designations)put.run(generation,projection.id,row.person,row.group,projection.date,projection.subject);
}
export const groupVoiceJobKey=(kind,suffix)=>'group-voices:'+GROUP_VOICE_VERSION+':'+kind+':'+suffix;
export function enqueueGroupVoice(store,generation,key,body,priority=20){
  store.assertWriter();
  store.db.prepare("INSERT OR IGNORE INTO group_voice_jobs(generation,key,kind,body,priority) VALUES (?,?,'speeches',?,?)").run(generation,key,JSON.stringify(body),priority);
}
export function nextGroupVoiceTask(store,generation,coreTask=null){
  // Probe by deadline before walking priority order, including on idle ticks.
  if(!store.db.prepare('SELECT 1 FROM group_voice_jobs INDEXED BY group_voice_job_due WHERE generation=? AND done=0 AND retry_at<=? LIMIT 1').get(generation,store.clock()))return coreTask;
  const saved=store.get('groupVoiceDispatch');
  const count=saved?.generation===generation?saved.count:0;
  if(coreTask){
    store.assertWriter();
    if(count<8){store.set('groupVoiceDispatch',{generation,count:count+1});return coreTask;}
    store.set('groupVoiceDispatch',{generation,count:0});
  }
  const row=store.db.prepare('SELECT * FROM group_voice_jobs WHERE generation=? AND done=0 AND retry_at<=? ORDER BY priority DESC,key DESC LIMIT 1').get(generation,store.clock());
  return row?{...row,body:JSON.parse(row.body),groupVoiceJob:true}:null;
}
export function groupVoiceWorkDue(store,generation){
  const saved=store.db.prepare('SELECT generation,version FROM group_voice_state WHERE generation<=? ORDER BY generation DESC LIMIT 1').get(generation);
  return !saved||saved.version!==GROUP_VOICE_VERSION||Boolean(store.db.prepare('SELECT 1 FROM group_voice_jobs WHERE generation=? AND done=0 AND retry_at<=? LIMIT 1').get(saved.generation,store.clock()));
}
// The ordinary writer's budgets, lease, backoff and disk limit apply. These
// optional jobs never enter core publication or the amendment continuation log.
export function initializeGroupVoices(worker,generation,windows){
  const store=worker.store;
  if(store.db.prepare('SELECT 1 FROM group_voice_state WHERE generation=? AND version=?').get(generation,GROUP_VOICE_VERSION))return;
  store.transaction(()=>{
    store.assertWriter();
    store.db.prepare('DELETE FROM group_voice_jobs WHERE generation=? AND done<>1 AND key NOT LIKE ?').run(generation,'group-voices:'+GROUP_VOICE_VERSION+':%');
    for(const {start,end} of windows)enqueueGroupVoice(store,generation,groupVoiceJobKey('catalog',start+':'+end),{
      endpoint:'/speeches',params:{'parliamentary-term':10,'activity-type':'PLENARY_DEBATE_SPEECH','sort-by':'sitting-date:desc,numbering:desc','sitting-date':start,'sitting-date-end':end},offset:0,
    });
    store.db.prepare('INSERT OR REPLACE INTO group_voice_state VALUES (?,?)').run(generation,GROUP_VOICE_VERSION);
  });
}
function generationOf(store){
  const active=store.get('active')||0,working=store.get('working')?.generation||0;
  const saved=store.db.prepare('SELECT generation FROM group_voice_state WHERE generation<=? ORDER BY generation DESC LIMIT 1').get(active||working)?.generation;
  return saved||working||active;
}
function coverage(store,generation,query,truncated){
  const observed=store.db.prepare('SELECT COUNT(*) AS n FROM group_voice_observations WHERE generation=? AND date>=? AND date<=?').get(generation,query.from,query.to).n;
  const pending=store.db.prepare('SELECT COUNT(*) AS n FROM group_voice_jobs WHERE generation=? AND done=0').get(generation).n;
  return {generation,observedOralRecords:observed,pending,initialized:Boolean(store.db.prepare('SELECT 1 FROM group_voice_state WHERE generation=?').get(generation)),truncated,authoritativeComplete:false,
    note:observed?'Available recorded designations · partial coverage':'Group designations are being indexed. Available coverage is incomplete.',
    updatedAt:store.get('lastSuccess')||store.get('working')?.startedAt||null};
}
const scopeRows=(store,generation,query)=>{
  const rows=store.db.prepare(`SELECT speech,person,date,subject FROM group_voice_designations
    WHERE generation=? AND group_id=? AND date>=? AND date<=? ORDER BY date DESC,speech,person LIMIT ?`)
    .all(generation,query.group,query.from,query.to,GROUP_VOICE_LIMITS.rows+1);
  return {rows:rows.slice(0,GROUP_VOICE_LIMITS.rows),truncated:rows.length>GROUP_VOICE_LIMITS.rows};
};
function savedSpeech(store,generation,id){const row=store.db.prepare('SELECT body FROM group_voice_observations WHERE generation=? AND speech=?').get(generation,id);return row?JSON.parse(row.body):null;}
function identity(store,generation,id,speech){
  const roster=store.db.prepare('SELECT body FROM members WHERE id=?').get(id);
  const member=roster?JSON.parse(roster.body):null;
  const source=savedSpeech(store,generation,speech),header=source?.names?.find(p=>p.id===id);
  const variants=[...(member?.nameVariants||[]),...(speakerNameIsSpecific(member?.name)?[{value:member.name,script:nameScript(member.name),language:null,source:'ODP current roster name'}]:[]),
    ...(header?[{value:header.name,script:nameScript(header.name),language:header.language,source:'ID-matched transcript header',provenance:header.source,original:header.original}]:[])];
  return {id,name:variants[0]?.value||header?.name||null,nameVariants:variants};
}
function localized(titles,language){
  const available=Object.keys(titles||{}).filter(key=>typeof titles[key]==='string'&&titles[key].trim());
  const code=languagePreference(available,language)[0];
  return {title:code!==undefined?titles[code]:null,titleLanguage:code||null};
}

// Summary uses only indexed scalar designation rows. Source bodies are read at
// most once per person for a name, and only for the bounded contribution page.
// Nothing here reads raw XML, refreshes a source or infers group membership.
export function groupVoicesPage(store,query){
  const nested=store.db.isTransaction;
  return store.readSnapshot(()=>groupVoicesSnapshot(store,query,nested));
}
// Topic keys come from indexed memberships and resolution from the record
// status index; full records are never read per contribution. CROSS JOIN keeps
// the bounded designation range as the outer loop over membership probes.
const scopeSql=`SELECT speech,person FROM group_voice_designations WHERE generation=? AND group_id=? AND date>=? AND date<=? ORDER BY date DESC,speech,person LIMIT ${GROUP_VOICE_LIMITS.rows}`;
const unresolvedSql="(r.id IS NULL OR COALESCE(json_extract(r.body,'$.status'),'') IN ('unavailable','not-observed','parent-not-retained','ambiguous','pending','not-linked'))";
function topicSql(store){
  const statusIndex=store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='topic_record_status'").get()?' INDEXED BY topic_record_status':'';
  return {
    keys:store.db.prepare(`SELECT DISTINCT d.speech,m.key FROM (${scopeSql}) d CROSS JOIN record_topic_memberships m ON m.generation=? AND m.record_id=d.speech JOIN record_topic_concepts c ON c.generation=m.generation AND c.key=m.key AND c.role='topic'`),
    unresolved:store.db.prepare(`SELECT DISTINCT d.speech FROM (${scopeSql}) d LEFT JOIN record_topic_records r${statusIndex} ON r.generation=? AND r.id=d.speech WHERE ${unresolvedSql}`),
    aggregates:()=>({
      counts:store.db.prepare(`SELECT m.key,COUNT(DISTINCT d.speech) n FROM (${scopeSql}) d CROSS JOIN record_topic_memberships m ON m.generation=? AND m.record_id=d.speech JOIN record_topic_concepts c ON c.generation=m.generation AND c.key=m.key AND c.role='topic' GROUP BY m.key`),
      totals:store.db.prepare(`SELECT COUNT(DISTINCT d.speech) contributions,COUNT(DISTINCT d.person) speakers,COUNT(DISTINCT CASE WHEN ${unresolvedSql} THEN d.speech END) unresolved FROM (${scopeSql}) d LEFT JOIN record_topic_records r${statusIndex} ON r.generation=? AND r.id=d.speech`),
    }),
  };
}
// Seek backwards to the last observed date strictly before each YYYY-MM
// prefix. Missing months cost no probes and the term starts mid-July.
function observedMonths(db,generation){
  return db.prepare(`WITH RECURSIVE months(month) AS (
    SELECT substr(MAX(date),1,7) FROM group_voice_observations WHERE generation=?1 AND date>='2024-07-16'
    UNION ALL
    SELECT (SELECT substr(MAX(date),1,7) FROM group_voice_observations
      WHERE generation=?1 AND date>='2024-07-16' AND date<months.month)
    FROM months WHERE month IS NOT NULL LIMIT 100
  ) SELECT month FROM months WHERE month IS NOT NULL ORDER BY month DESC`).all(generation).map(r=>r.month);
}

// Workers reuse a connection across snapshots but create a new store wrapper
// each time. data_version tracks external commits, total_changes local writes.
// Never cache a caller's uncommitted changes, which may subsequently roll back.
const aggregateCaches=new WeakMap();
function groupAggregates(db,nested,generation,topicGeneration,query,sql){
  const changes=db.prepare('SELECT total_changes() n').get().n;
  let cache,key;
  // A nested snapshot is safe on the workers' read-only connections, where
  // total_changes stays zero. Bypass it on a connection that has written.
  if(!nested||changes===0){
    const revision=db.prepare('PRAGMA data_version').get().data_version;
    cache=aggregateCaches.get(db);
    if(!cache||cache.revision!==revision||cache.changes!==changes){
      cache={revision,changes,windows:new Map()};
      aggregateCaches.set(db,cache);
    }
    key=JSON.stringify([generation,topicGeneration,query.from,query.to]);
    const hit=cache.windows.get(key);
    if(hit){cache.windows.delete(key);cache.windows.set(key,hit);return hit;}
  }
  const aggregate=sql?.aggregates();
  const overflow=db.prepare('SELECT 1 FROM group_voice_designations WHERE generation=? AND group_id=? AND date>=? AND date<=? ORDER BY date DESC,speech,person LIMIT 1 OFFSET ?');
  const fallback=sql?null:db.prepare(`SELECT COUNT(DISTINCT speech) contributions,COUNT(DISTINCT person) speakers FROM (${scopeSql})`);
  const groups=Object.keys(GROUP_VOICE_GROUPS).map(id=>{
    const args=[generation,id,query.from,query.to];
    const counts=aggregate?aggregate.counts.all(...args,topicGeneration):[];
    const totals=aggregate?aggregate.totals.get(...args,topicGeneration):fallback.get(...args);
    return {id,counts,totals,truncated:Boolean(overflow.get(...args,GROUP_VOICE_LIMITS.rows))};
  });
  if(cache){
    cache.windows.set(key,groups);
    if(cache.windows.size>8)cache.windows.delete(cache.windows.keys().next().value);
  }
  return groups;
}
function groupVoicesSnapshot(store,query,nested){
  const generation=generationOf(store),range=scopeRows(store,generation,query),truncated=range.truncated;
  const topics=new RecordTopics(store),topicGeneration=topics.state?.generation,sql=topicGeneration?topicSql(store):null,topicLabels={};
  const label=key=>{if(!(key in topicLabels)){const c=topics.concept(key,query.language);topicLabels[key]={label:c?.label||key,labelLanguage:c?.labelLanguage||null,...(c?.labelSource?{labelSource:c.labelSource}:{})};}return key;};
  const scope=[generation,query.group,query.from,query.to,topicGeneration];
  const keys=new Map(),unresolved=new Set(sql?sql.unresolved.all(...scope).map(r=>r.speech):range.rows.map(r=>r.speech));
  if(sql)for(const r of sql.keys.all(...scope)){if(!keys.has(r.speech))keys.set(r.speech,[]);keys.get(r.speech).push(label(r.key));}
  for(const list of keys.values())list.sort((a,b)=>a.localeCompare(b));
  const rows=range.rows.map(r=>({...r,topicKnown:!unresolved.has(r.speech),topicKeys:keys.get(r.speech)||[]})),unknownTopics=new Set(rows.filter(r=>!r.topicKnown).map(r=>r.speech)).size;
  const topicAvailability={state:!topics.state?'unavailable':unknownTopics?'partial':'available',unresolvedContributions:unknownTopics};
  const state=coverage(store,generation,query,truncated);
  const failed=store.db.prepare('SELECT key,body FROM group_voice_jobs WHERE generation=? AND done=0 AND error IS NOT NULL LIMIT 501').all(generation);
  const jobGaps=failed.length>500?[{reason:'source-gap'}]:failed.map(row=>availabilityGap(JSON.parse(row.body),row.key));
  const shared={ready:Boolean(topics.state),topicAvailability,retiredSubject:Boolean(query.subject&&query.subject!=='unclassified'&&Object.hasOwn(GROUP_VOICE_SUBJECTS,query.subject)),group:query.group,period:query.period,window:{from:query.from,to:query.to},coverage:state,availability:oralAvailability(store,{generation,start:query.from,end:query.to,limited:truncated||state.pending>0||!state.initialized,gaps:[...savedGaps(store,generation,'speeches'),...jobGaps]})};
  const selected=rows.filter(row=>(!query.person||row.person===query.person)&&(!query.subject||row.topicKeys.includes(query.subject)));
  const page={...shared,contributionTotal:new Set(selected.map(r=>r.speech)).size,speakerTotal:new Set(selected.map(r=>r.person)).size,total:query.subject&&!Object.hasOwn(GROUP_VOICE_SUBJECTS,query.subject)&&topicAvailability.state!=='available'?null:query.subject==='unclassified'&&topicAvailability.state!=='available'?null:selected.length,knownTotal:selected.length,offset:query.offset,limit:query.limit,nextOffset:query.offset+query.limit<selected.length?query.offset+query.limit:null,
    contributions:selected.slice(query.offset,query.offset+query.limit).map(row=>{
      const source=savedSpeech(store,generation,row.speech);
      return {id:row.speech,personId:row.person,date:row.date,subject:row.topicKeys[0],topics:row.topicKeys,...localized(source?.titles,query.language),
        websiteUrl:source?.websiteUrl||null,websiteLanguage:source?.websiteLanguage||null,source:source?.source||null,
        designation:source?.designations.find(p=>p.person===row.person&&p.group===query.group)||null};
    })};
  if(query.part==='summary'){
    const grouped=new Map();
    for(const row of rows){let person=grouped.get(row.person);if(!person){person={...identity(store,generation,row.person,row.speech),total:0,subjects:{},days:{}};grouped.set(row.person,person)}person.total++;person.days[row.date]=(person.days[row.date]||0)+1;for(const key of row.topicKeys)person.subjects[key]=(person.subjects[key]||0)+1;}
    // Replay topic keys in SQL order after the selected group's keys. Labels
    // and all response objects are local to the request, including cache hits.
    const groupSubjects=groupAggregates(store.db,nested,generation,topicGeneration,query,sql).map(({id,counts,totals,truncated})=>{
      const subjects={};
      for(const r of counts)subjects[label(r.key)]=r.n;
      return {id,total:totals.contributions,speakerTotal:totals.speakers,subjects,unresolvedContributions:totals.unresolved??totals.contributions,truncated};
    });
    return {...page,ready:Boolean(topics.state),groupSubjects,groups:Object.entries(GROUP_VOICE_GROUPS).map(([id,label])=>({id,label})),subjects:Object.entries(topicLabels).map(([id,metadata])=>({id,...metadata})),
      people:[...grouped.values()].sort((a,b)=>b.total-a.total||(a.name||a.id).localeCompare(b.name||b.id)),
      months:observedMonths(store.db,generation),
      subjectMethod:'Official document classifications and exact debate or procedure context. Topic counts can overlap; totals count distinct speaking designations.'};
  }
  return page;
}

export {groupVoiceProjection};
