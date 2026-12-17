import {OfficialContextSources,officialSourceUrl,parseProcedurePage,procedureReference} from './official-context.mjs';
import {EurovocCatalog} from './eurovoc.mjs';
import {ProcedureContext} from './procedure-context.mjs';
import {ProcedureProgress} from './procedure-progress.mjs';
import {findReferences} from './legal-reference-text.mjs';
import {integerFromEnvironment} from './config.mjs';
import {drainOfficialHints} from './official-context-hints.mjs';
import {procedurePageHints} from './topic-refresh.mjs';
import {execSourceSchema} from './source-storage.mjs';
const sourceDate="COALESCE(json_extract(body,'$.document_date'),json_extract(body,'$.activity_date'),'')";
const DAY=86400_000;
export const CONTEXT_LANGUAGES='bg es cs da de et el en fr ga hr it lv lt hu mt nl pl pt ro sk sl fi sv'.split(' ');
// Background warming prepares the default UI language; other languages load on demand.
export const WARM_LANGUAGES=Object.freeze(['en']);
export const MAPPING_BATCH_SIZE=50;
export const REFERENCE_BATCH_SIZE=40;
export const WARM_INTERVALS=Object.freeze({active:7*DAY,quiet:30*DAY,stale:90*DAY,settled:180*DAY});

const settledPattern=/^(?:Procedure (?:completed|lapsed|withdrawn|lapsed or withdrawn|rejected)|Proc[ée]dure (?:termin[ée]e|caduque|retir[ée]e|caduque ou retir[ée]e|rejet[ée]e))$/i;
export function isSettledProcedureStatus(label) {
  return typeof label==='string'&&settledPattern.test(label.trim());
}
function isoDateMs(value) {
  return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))?Date.parse(value):null;
}
export function nextWarmInterval({kind,date='',status=null,lastActivity=null,publishedInOj=false,mapped=false,found=false,now=Date.now()}={}) {
  const activityMs=isoDateMs(lastActivity)??isoDateMs(date);
  const age=activityMs===null?null:now-activityMs;
  if(kind==='context'||kind==='events'||kind==='documents') {
    if(isSettledProcedureStatus(status)||publishedInOj)return age!==null&&age<90*DAY?WARM_INTERVALS.quiet:WARM_INTERVALS.settled;
    if(age===null||age<120*DAY)return WARM_INTERVALS.active;
    if(age<365*DAY)return WARM_INTERVALS.quiet;
    return WARM_INTERVALS.stale;
  }
  if(kind==='mapping') {
    if(age!==null&&age>=365*DAY)return WARM_INTERVALS.stale;
    return mapped?WARM_INTERVALS.quiet:WARM_INTERVALS.active;
  }
  if(kind==='reference') {
    if(age!==null&&age>=365*DAY)return WARM_INTERVALS.stale;
    return found?WARM_INTERVALS.quiet:WARM_INTERVALS.active;
  }
  if(kind==='url') {
    if(isSettledProcedureStatus(status))return age!==null&&age<90*DAY?WARM_INTERVALS.quiet:WARM_INTERVALS.settled;
    return age!==null&&age>=90*DAY?WARM_INTERVALS.settled:WARM_INTERVALS.quiet;
  }
  return WARM_INTERVALS.active;
}

// Walk only explicit identifiers and exact reference numbers, including cited
// acts in saved question text. Titles never establish a procedure relationship.
export function contextReferences(work) {
  const ids=new Set(),keys=new Set();
  const visit=value=>{
    if(typeof value==='string') {
      const id=value.match(/^(?:https?:\/\/data\.europarl\.europa\.eu\/)?eli\/dl\/proc\/(\d{4}-\d{4}[A-Z]?)$/)?.[1];
      if(id)ids.add(id);
      for(const ref of findReferences(value))keys.add(ref.key);
    }else if(Array.isArray(value))value.forEach(visit);
    else if(value&&typeof value==='object')Object.values(value).forEach(visit);
  };
  visit(work);return {ids:[...ids],keys:[...keys]};
}
export class OfficialContextWarmer {
  constructor(store,{clock=Date.now,sources=new OfficialContextSources({writable:true}),catalog,context,progress,references,dailyOriginLimit=integerFromEnvironment('OFFICIAL_CONTEXT_DAILY_ORIGIN_LIMIT',2000,1,100000)}={}) {
    Object.assign(this,{store,clock,sources});this.catalog=catalog||new EurovocCatalog(sources);
    this.context=context||new ProcedureContext(sources,this.catalog);this.progress=progress||new ProcedureProgress(sources);
    this.references=references;this.nextAt=0;this.dailyOriginLimit=dailyOriginLimit;
    // Topic collection opts out of the daily origin count; it keeps the
    // origin pacing, the capacity check and the writer's run budget.
    this.sources.beforeFetch=async(origin,{dailyLimit=true}={})=>{
      if(!await this.admitCapacity())throw Object.assign(new Error('Official context cache capacity reached.'),{retryAfter:60});
      if(dailyLimit)this.admitOrigin(origin);
    };
    this.sources.cache.assertWriter=()=>this.store.assertWriter();
    if(this.catalog.cache)this.catalog.cache.assertWriter=()=>this.store.assertWriter();
  }
  async admitCapacity() {
    const capacity=await this.sources.cache.capacity();
    this.store.assertWriter();this.store.set('officialContextCapacity',capacity);
    return capacity.state==='ready';
  }
  admitOrigin(origin) {
    this.store.assertWriter();
    const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Brussels'}).format(new Date(this.clock()));
    const key='officialContextOrigin:'+origin,old=this.store.get(key);
    const usage=old?.day===day?old:{day,count:0};
    if(usage.count>=this.dailyOriginLimit)throw Object.assign(new Error('Official context daily origin budget exhausted.'),{retryAfter:86400});
    this.store.set(key,{day,count:usage.count+1});
  }
  due(){return this.clock()>=this.nextAt;}
  initialize() {
    if(this.initialized)return;
    this.store.assertWriter();
    execSourceSchema(this.store.db,`CREATE TABLE IF NOT EXISTS official_context_jobs(kind TEXT,value TEXT,language TEXT,date TEXT,next_check INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,PRIMARY KEY(kind,value,language));
      CREATE INDEX IF NOT EXISTS official_context_due ON official_context_jobs(next_check,date DESC);
      CREATE INDEX IF NOT EXISTS official_context_dispatch ON official_context_jobs((next_check=0) DESC,date DESC,next_check,kind,value,language);
      CREATE INDEX IF NOT EXISTS official_context_source_date ON sources(generation,${sourceDate} DESC,key DESC)`);
    // Drop legacy non-default language backlog left by earlier 24-language fan-out.
    this.store.db.prepare(`DELETE FROM official_context_jobs WHERE kind IN ('context','events','documents','reference') AND language NOT IN (${WARM_LANGUAGES.map(()=>'?').join(',')})`).run(...WARM_LANGUAGES);
    this.initialized=true;
  }
  enqueue(kind,value,language,date='') {
    this.store.assertWriter();
    this.store.db.prepare('INSERT INTO official_context_jobs(kind,value,language,date) VALUES (?,?,?,?) ON CONFLICT(kind,value,language) DO UPDATE SET date=MAX(date,excluded.date)').run(kind,value,language,date);
  }
  procedure(reference,date) {
    // discover() already runs inside one transaction; never nest BEGIN.
    const enqueueAll=()=>{for(const language of WARM_LANGUAGES)for(const kind of ['context','events','documents'])this.enqueue(kind,reference,language,date);};
    if(this.store.db.isTransaction)enqueueAll();else this.store.transaction(enqueueAll);
  }
  discover() {
    const generation=this.store.get('active');if(!generation)return;
    let cursor=this.store.get('officialContextCursor');
    if(!cursor||cursor.generation!==generation)cursor={generation,date:'9999',key:'\uffff'};
    if(cursor.complete&&this.clock()-cursor.complete<7*DAY)return;
    if(cursor.complete)cursor={generation,date:'9999',key:'\uffff'};
    // The scalar bound lets SQLite seek the date index. The tuple skips
    // already visited keys when a page ends partway through a date.
    const rows=this.store.db.prepare(`SELECT key,body,${sourceDate} date FROM sources
      WHERE generation=? AND ${sourceDate}<=? AND (${sourceDate},key)<(?,?)
      ORDER BY ${sourceDate} DESC,key DESC LIMIT 50`).all(generation,cursor.date,cursor.date,cursor.key);
    for(const row of rows) {
      const {ids,keys}=contextReferences(JSON.parse(row.body));
      for(const id of ids)this.enqueue('mapping',id,'en',row.date);
      for(const key of keys) {
        if(key.startsWith('procedure:'))this.procedure(key.slice(10),row.date);
        else for(const language of WARM_LANGUAGES)this.enqueue('reference',key,language,row.date);
      }
    }
    const last=rows.at(-1);this.store.set('officialContextCursor',last?{generation,date:last.date,key:last.key}:{...cursor,complete:this.clock()});
  }
  dueBatch(first,limit) {
    const rows=this.store.db.prepare('SELECT * FROM official_context_jobs WHERE kind=? AND language=? AND next_check<=? ORDER BY (next_check=0) DESC,date DESC,next_check,value LIMIT ?').all(first.kind,first.language,this.clock(),limit);
    const seen=new Set([first.value]),batch=[first];
    for(const row of rows)if(!seen.has(row.value)&&batch.length<limit){seen.add(row.value);batch.push(row);}
    return batch;
  }
  async step(worker) {
    if(!await this.admitCapacity()){this.nextAt=this.clock()+60_000;return false;}
    this.initialize();this.store.transaction(()=>this.discover());
    for(const url of drainOfficialHints())try{officialSourceUrl(url);this.enqueue('url',url,'','9999');}catch{/* Reject unsupported hints. */}
    // The dispatch index orders jobs by priority, so it scans the entire queue when idle.
    const at=this.clock();
    const due=this.store.db.prepare('SELECT 1 FROM official_context_jobs INDEXED BY official_context_due WHERE next_check<=? LIMIT 1').get(at);
    const job=due&&this.store.db.prepare('SELECT * FROM official_context_jobs INDEXED BY official_context_dispatch WHERE next_check<=? ORDER BY (next_check=0) DESC,date DESC,next_check,kind,value,language LIMIT 1').get(at);
    if(!job){this.nextAt=this.clock()+60_000;return false;}
    const {kind,value,language,date}=job,options={priority:'background'};
    if(kind==='mapping') {
      const batch=this.dueBatch(job,MAPPING_BATCH_SIZE);
      try {
        worker.controller.signal.throwIfAborted();
        const values=batch.map(entry=>entry.value);
        const known=await this.catalog.known(values,language);
        const missing=values.filter(id=>{const item=known.get(id);return !item||item.stale;});
        const loaded=missing.length?await this.catalog.load(missing,language,options):new Map();
        this.store.assertWriter();worker.controller.signal.throwIfAborted();
        const now=this.clock();
        this.store.transaction(()=>{
          const update=this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=0 WHERE kind=? AND value=? AND language=?');
          for(const entry of batch) {
            const item=loaded.get(entry.value)||known.get(entry.value);
            if(item?.reference)this.procedure(item.reference,entry.date);
            const interval=nextWarmInterval({kind:'mapping',date:entry.date,mapped:Boolean(item?.reference||item?.state==='mapped'),now});
            update.run(now+interval,'mapping',entry.value,language);
          }
        });
      }catch(error) {
        worker.controller.signal.throwIfAborted();this.store.assertWriter();
        const now=this.clock();
        this.store.transaction(()=>{
          const update=this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=attempts+1 WHERE kind=? AND value=? AND language=?');
          for(const entry of batch) {
            const delay=Math.max(60_000*2**Math.min(entry.attempts,10),Number(error.retryAfter||0)*1000);
            update.run(now+delay,'mapping',entry.value,language);
          }
        });
      }
      await this.admitCapacity();
      this.nextAt=0;return true;
    }
    if(kind==='reference') {
      const batch=this.dueBatch(job,REFERENCE_BATCH_SIZE);
      try {
        worker.controller.signal.throwIfAborted();
        const keys=batch.map(entry=>entry.value);
        const result=await this.references.query({keys,language});
        this.store.assertWriter();worker.controller.signal.throwIfAborted();
        const byKey=new Map((result?.references||[]).map((item,index)=>[item?.key??keys[index],item]));
        const now=this.clock();
        this.store.transaction(()=>{
          const ok=this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=0 WHERE kind=? AND value=? AND language=?');
          const fail=this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=attempts+1 WHERE kind=? AND value=? AND language=?');
          for(const entry of batch) {
            const item=byKey.get(entry.value);
            if(!item||item.status==='unavailable') {
              const delay=60_000*2**Math.min(entry.attempts,10);
              fail.run(now+delay,'reference',entry.value,language);
              continue;
            }
            if(item.procedure)this.procedure(item.procedure,entry.date);
            const interval=nextWarmInterval({kind:'reference',date:item.date||entry.date,found:item.status==='found',now});
            ok.run(now+interval,'reference',entry.value,language);
          }
        });
      }catch(error) {
        worker.controller.signal.throwIfAborted();this.store.assertWriter();
        const now=this.clock();
        this.store.transaction(()=>{
          const fail=this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=attempts+1 WHERE kind=? AND value=? AND language=?');
          for(const entry of batch) {
            const delay=Math.max(60_000*2**Math.min(entry.attempts,10),Number(error.retryAfter||0)*1000);
            fail.run(now+delay,'reference',entry.value,language);
          }
        });
      }
      await this.admitCapacity();
      this.nextAt=0;return true;
    }
    try {
      worker.controller.signal.throwIfAborted();
      let interval=WARM_INTERVALS.active;
      if(kind==='context') {
        const result=await this.context.query({reference:value,language},options);
        if(result.topicError)throw new Error('Procedure topics unavailable.');
        const sourceLanguage=language==='fr'?'fr':'en';
        const url='https://oeil.europarl.europa.eu/oeil/'+sourceLanguage+'/procedure-file?'+new URLSearchParams({reference:value});
        const page=await this.sources.get(url,options);
        for(const summary of parseProcedurePage(page.html,value,sourceLanguage).summaries)this.enqueue('url',summary.url,'',date);
        const now=this.clock(),hints=procedurePageHints(page.html,value,now);
        interval=nextWarmInterval({kind:'context',date,status:hints.status?.label,lastActivity:hints.lastActivity,now});
      } else if(kind==='events') {
        const result=await this.progress.query({reference:value,language,detail:'events'},options);
        if(result.fallback?.status==='unavailable')throw new Error('Procedure timeline unavailable.');
        const now=this.clock();
        const publishedInOj=(result.events||[]).some(e=>e.types?.some(t=>t.code==='PUB_OJ'));
        const lastActivity=(result.events||[]).map(e=>e.date).filter(d=>d&&Date.parse(d)<=now).sort().at(-1)||null;
        interval=nextWarmInterval({kind:'events',date,status:result.status?.label,lastActivity,publishedInOj,now});
      } else if(kind==='documents') {
        const result=await this.progress.query({reference:value,language,detail:'documents'},options);
        if(result.fallback?.status==='unavailable')throw new Error('Procedure timeline unavailable.');
        const now=this.clock(),sourceLanguage=language==='fr'?'fr':'en';
        const pageUrl='https://oeil.europarl.europa.eu/oeil/'+sourceLanguage+'/procedure-file?'+new URLSearchParams({reference:value});
        const cachedPage=this.sources.cache?.stored?await this.sources.cache.stored(this.sources.cache.key(['official-context-v1',pageUrl])):null;
        const hints=cachedPage?.value?.html?procedurePageHints(cachedPage.value.html,value,now):{};
        interval=nextWarmInterval({kind:'documents',date,status:hints.status?.label,lastActivity:hints.lastActivity,now});
      } else if(kind==='url') {
        const page=await this.sources.get(value,options);
        const url=officialSourceUrl(value);
        let hints={};
        if(url.pathname.endsWith('/procedure-file')) {
          const reference=url.searchParams.get('reference');
          try {
            procedureReference(reference);
            this.procedure(reference,date);
            if(page?.html)hints=procedurePageHints(page.html,reference,this.clock());
          }catch(error){if(error?.code!=='invalid_reference')throw error;}
        }
        interval=nextWarmInterval({kind:'url',date,status:hints.status?.label,lastActivity:hints.lastActivity,now:this.clock()});
      }
      this.store.assertWriter();worker.controller.signal.throwIfAborted();
      this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=0 WHERE kind=? AND value=? AND language=?').run(this.clock()+interval,kind,value,language);
    }catch(error) {
      worker.controller.signal.throwIfAborted();this.store.assertWriter();
      const delay=Math.max(60_000*2**Math.min(job.attempts,10),Number(error.retryAfter||0)*1000);
      this.store.db.prepare('UPDATE official_context_jobs SET next_check=?,attempts=attempts+1 WHERE kind=? AND value=? AND language=?').run(this.clock()+delay,kind,value,language);
    }
    await this.admitCapacity();
    this.nextAt=0;return true;
  }
}
