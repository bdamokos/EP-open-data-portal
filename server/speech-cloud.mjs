import {speechSearchPage} from './speech-search-page.mjs';
import {weekCloudMemberDigest} from './week-cloud-projection.mjs';
import {sourceAvailability} from './source-availability.mjs';
import {missingSitting,calendarNeedsRefresh} from './meetings-reader.mjs';
import {languagePreference} from './language-order.mjs';
import {HttpError} from './http-utils.mjs';
import {odp,odpLanguage,transcriptFragments} from './odp.mjs';
import {array,tail} from './activity-index-model.mjs';
import {personId} from './insights-model.mjs';
import {insightQuery,brusselsDay} from './insights-store.mjs';
import {countryCode,memberCountry} from './insights-countries.mjs';
import {speechParagraphText,speechWordTokens,speechWordStopwords,speechWordLanguages} from './insights-speech-words.mjs';
import {speechSpeakers,speechSpeakerDetails,speakerNameIsSpecific} from './speech-speakers.mjs';
import {transcriptLanguage} from './transcript-language.mjs';
import {phraseModelSteps} from './insights-phrases.mjs';
import {finishWork,cooperativeWork} from './cooperative-work.mjs';
import {requestSignal,sharedRequest,waitForRequest} from './request-budget.mjs';
import {retainedWeekCloud,retainedSpeechPage} from './corpus-speeches.mjs';
import {parliamentaryTermOn} from './analysis-period.mjs';

// A finished walk only serves its published result; keep no speech text in memory.
const releaseTexts=state=>{if(!state.cursor)for(const record of state.records.values())record.text=null;};
const publicSpeech=speech=>Object.fromEntries(Object.keys(speech).filter(key=>key!=='text'&&key!=='analysisTitle').map(key=>[key,speech[key]]));
const calendarEvidence=scope=>scope.catalogue?{catalogueComplete:scope.catalogueComplete,catalogue:scope.catalogue}:{};
export {SPEECH_CLOUD_VERSION} from './speech-cloud-version.mjs';
const alternativeLanguages=state=>[...state.missingLanguageAlternatives].sort(([a],[b])=>a.localeCompare(b)).map(([language,count])=>({language,count}));
function recordAlternatives(state,languages,requested) {
  for(const language of new Set(languages))if(language!==requested&&speechWordLanguages.includes(language))
    state.missingLanguageAlternatives.set(language,(state.missingLanguageAlternatives.get(language)||0)+1);
}
// A reference consumes a search offset even when its graph node is missing.
// Track progress separately from usable text so an omitted page can be crossed
// but repeated references cannot keep a walk alive.
function publicCloudPage({data,searchResults},state,scan) {
  const hits=searchResults?.hits;
  if(hits===undefined)return {rows:data,consumed:data.length,newHits:false};
  const nodes=data.filter(node=>typeof node?.id==='string'&&node.id);
  const ids=new Set(),ambiguous=new Set();
  for(const node of nodes) {
    if(ids.has(node.id))ambiguous.add(node.id);
    ids.add(node.id);
  }
  const rows=[],matched=speechSearchPage({data:nodes,searchResults});
  scan.hits??=new Set();
  const before=scan.hits.size;
  if(data.length!==hits.length)state.sourceIssues.add('search-hit-mismatch');
  for(const {hit,node} of matched) {
    if(typeof hit?.id==='string'&&hit.id)scan.hits.add(hit.id);
    if(!node||ambiguous.has(hit.id)||tail(hit.id)!==node.activity_id) {
      state.sourceIssues.add('search-hit-mismatch');
      state.missingHits=(state.missingHits||0)+1;
      continue;
    }
    rows.push(node);
  }
  return {rows,consumed:matched.length,newHits:scan.hits.size>before};
}
function displayTitle(titles,language,fallback=null) {
  const code=languagePreference(Object.keys(titles||{}).filter(code=>typeof titles[code]==='string'&&titles[code].trim()),language)[0];
  return {title:code!==undefined?titles[code]:fallback,titleLanguage:code!==undefined?code||null:fallback?'en':null};
}

// A week scales the total page and retained-text budgets by its number of held sittings (at most five).
export const CLOUD_LIMITS=Object.freeze({pageSize:50,pages:20,textBytes:4*1024*1024,weekSittings:5,queries:6,cacheMs:30*60_000});
// Saved speeches are local reads. The first request reads one page so the
// cloud appears quickly; later ones read pages for this long, then analyse once.
export const CLOUD_WALK_MS=Object.freeze({first:0,next:2000});
export const CLOUD_SORT='sitting-date:asc,video-start-time:asc,numbering:asc';
export function speechCloudQuery(search,{now=Date.now()}={}) {
  const allowed=new Set(['lang','member','sitting','week','topic','days','end','page','country']);
  if([...search.keys()].some(key=>!allowed.has(key)||search.getAll(key).length!==1))throw new HttpError(400,'invalid_query','Unsupported or repeated cloud query.');
  const member=search.get('member'),sitting=search.get('sitting'),week=search.get('week'),topic=search.get('topic'),page=search.get('page')||'0';
  if([member,sitting,week].filter(Boolean).length!==1)throw new HttpError(400,'invalid_scope','Choose a MEP, a plenary sitting or a plenary week.');
  if(week&&(!/^\d{4}-\d{2}-\d{2}$/.test(week)||!Number.isFinite(Date.parse(week))||new Date(week).toISOString().slice(0,10)!==week||new Date(week).getUTCDay()!==1))throw new HttpError(400,'invalid_week','Choose a Monday from the listed plenary weeks.');
  if(member&&!/^[1-9]\d{0,8}$/.test(member)||sitting&&!/^MTG-PL-\d{4}-\d{2}-\d{2}$/.test(sitting)||topic&&(!sitting||!topic.startsWith(sitting+'-')||!/^MTG-PL-\d{4}-\d{2}-\d{2}-(?:OJ-ITM-[DV]-\d+|PVCRE-ITM-\d+(?:-\d+)?)$/.test(topic)))throw new HttpError(400,'invalid_scope','Invalid speech selection.');
  if(!/^(0|[1-9]\d{0,2})$/.test(page)||Number(page)>=CLOUD_LIMITS.pages*(week?CLOUD_LIMITS.weekSittings:1))throw new HttpError(400,'invalid_page','Invalid cloud page.');
  if((sitting||week)&&(search.has('days')||search.has('end')))throw new HttpError(400,'invalid_window','Choose a sitting or a date window.');
  const language=odpLanguage(search.get('lang')||'en');
  if(!speechWordLanguages.includes(language))throw new HttpError(400,'unsupported_analysis_language','Word filtering is not available for this language.');
  const country=search.get('country');if(country&&!countryCode(country))throw new HttpError(400,'invalid_country','Choose a country of representation.');
  const window=member?insightQuery(new URLSearchParams({lang:language,...Object.fromEntries(['days','end'].filter(key=>search.has(key)).map(key=>[key,search.get(key)]))}),{now}):null;
  return {member,sitting,week,topic,language,page:Number(page),country:country?countryCode(country):null,start:window?.start||null,end:window?.end||null,days:window?.days||null};
}
export const meaningfulSpeakerName=speakerNameIsSpecific;
const participants=activity=>[...new Set(array(activity.had_participation).flatMap(p=>array(p.had_participant_person)).map(personId).filter(Boolean))];
const escaped=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

export const analyzeSpeechCloud=(records,language)=>finishWork(analyzeSpeechCloudSteps(records,language));
// HTTP callers yield between speeches so a large week does not block other requests.
export function* analyzeSpeechCloudSteps(records,language) {
  const stopwords=speechWordStopwords(language),byId=new Map(records.map(s=>[s.id,s]));
  const phrases=language==='en'?yield* phraseModelSteps(records.map(s=>({id:s.id,titles:{en:s.analysisTitle??s.title}})),{bodies:{get:id=>({paragraphs:[byId.get(id).text]})},stopwords,minCount:2,maxShare:.8}):null;
  const words=new Map();
  for(const speech of records) {
    const text=speech.text,extracted=phrases?.extract(text),counts=new Map();
    for(const word of speechWordTokens(extracted?.text||text,language)){const old=counts.get(word)||{word,label:null,occurrences:0};old.occurrences++;counts.set(word,old);}
    for(const p of extracted?.phrases||[])if(!/^(?:mr|mrs|ms|madam|mister)\b/i.test(p.label)&&!p.label.toLowerCase().split(/[^\p{L}]+/u).filter(Boolean).every(word=>stopwords.has(word)))counts.set(p.key,{word:p.key,label:p.label,occurrences:[...text.matchAll(new RegExp('(?<![\\p{L}])'+escaped(p.label)+'(?![\\p{L}])','giu'))].length||1});
    for(const term of counts.values()) {
      const word=words.get(term.word)||{word:term.word,label:term.label,speechCount:0,occurrences:0,speechIds:[]};word.speechCount++;word.occurrences+=term.occurrences;if(word.speechIds.length<8)word.speechIds.push(speech.id);words.set(term.word,word);
    }
    yield;
  }
  return [...words.values()].sort((a,b)=>b.speechCount-a.speechCount||b.occurrences-a.occurrences||a.word.localeCompare(b.word,language)).slice(0,60);
}

// Every page of a walk reads these two fields; a full status counts the whole archive.
const servingStatus=store=>store.servingGeneration&&store.get&&store.readSnapshot?store.readSnapshot(()=>({servingGeneration:store.servingGeneration(),availabilityRevision:store.get('availabilityRevision')||0})):store.status();

// Selected-view retrieval only: normal ODP cache/queue, no index or worker writes.
export class SpeechCloudInsights {
  constructor(store,{request=odp,legislation,clock=Date.now,loadMetadata=async()=>new Map(),readCorpusPage=request===odp?retainedSpeechPage:null,walkMs=CLOUD_WALK_MS,readWeekCloud=request===odp?retainedWeekCloud:null,deferAnalysis=false}={}) {Object.assign(this,{store,request,legislation,clock,loadMetadata,readCorpusPage,walkMs,readWeekCloud,deferAnalysis});this.states=new Map();}
  async scope(query) {
    if(query.member) {
      if(!this.store.db.prepare('SELECT id FROM members WHERE id=?').get(query.member))throw new HttpError(404,'member_not_found','This MEP is not in the current roster.');
      return {kind:'member',dates:[{start:query.start,end:query.end}],ids:null,phase:'past',title:null,titleLanguage:null};
    }
    const catalogue=await this.legislation.catalogue(),today=brusselsDay(this.clock()),calendar={catalogueComplete:catalogue.complete,catalogue:catalogue.coverage};
    if(query.week) {
      const end=new Date(Date.parse(query.week+'T12:00:00Z')+6*86400_000).toISOString().slice(0,10),sittings=catalogue.sittings.filter(s=>s.activity_date>=query.week&&s.activity_date<=end).sort((a,b)=>a.activity_date.localeCompare(b.activity_date));
      if(!sittings.length)missingSitting(catalogue);
      if(sittings.length>CLOUD_LIMITS.weekSittings)throw new HttpError(502,'sitting_calendar_invalid','Too many sitting days in this week.');
      const held=sittings.filter(s=>s.activity_date<=today);
      return {...calendar,kind:'week',dates:held.map(s=>({start:s.activity_date,end:s.activity_date})),ids:null,phase:held.length?'past':'upcoming',title:null,titleLanguage:null};
    }
    const sitting=catalogue.sittings.find(s=>s.activity_id===query.sitting);
    if(!sitting)missingSitting(catalogue);
    const upcoming=sitting.activity_date>today;
    if(!query.topic)return {...calendar,kind:'sitting',dates:upcoming?[]:[{start:sitting.activity_date,end:sitting.activity_date}],ids:null,phase:upcoming?'upcoming':'past',...displayTitle(sitting.activity_label,query.language)};
    const response=await this.legislation.query({language:query.language,sitting:query.sitting,topic:query.topic,vote:null},catalogue);
    const sources=response.detail.coverage.speechAssociations.sources;
    return {...calendar,kind:'topic',dates:[...new Set(sources.map(s=>s.eventDate))].sort().map(date=>({start:date,end:date})),ids:new Set(sources.flatMap(s=>s.contributionIds)),people:new Map(response.detail.people.map(person=>[person.id,person])),phase:upcoming?'upcoming':'past',title:response.detail.title,titleLanguage:response.detail.titleLanguage??null};
  }
  async query(query,restarts=0) {
    requestSignal()?.throwIfAborted();
    let projectionMiss=false;
    if(query.week&&!query.country&&this.readWeekCloud) {
      projectionMiss=true;
      const scope=await this.scope(query);
      if(scope.dates.length) {
        const projected=await this.readWeekCloud({week:query.week,language:query.language,dates:scope.dates.map(d=>d.start),generation:this.store.servingGeneration?.()??this.store.status().servingGeneration,demographicRevision:this.store.get?.('demographicRevision')||0,members:weekCloudMemberDigest(this.store.db)});
        projectionMiss=!projected;
        if(projected)return {...projected,scope:{...projected.scope,phase:scope.phase},coverage:{...projected.coverage,...calendarEvidence(scope)}};
      }
    }
    const status=servingStatus(this.store),{page,...selection}=query,key=JSON.stringify([status.servingGeneration,this.store.get?.('demographicRevision')||0,selection]);let state=this.states.get(key);
    if(projectionMiss&&page===0&&!state?.pending){this.states.delete(key);state=null;}
    // A fresh visit refreshes coverage, while an ongoing walk keeps its cursor.
    if(state&&page===0&&state.availabilityRevision!==status.availabilityRevision){this.states.delete(key);state=null;}
    if(state?.scope?.catalogue&&calendarNeedsRefresh(state.scope.catalogue)&&this.clock()-state.at>=60_000){this.states.delete(key);return {...await this.query({...query,page:0},restarts),restarted:true};}
    if(state&&this.clock()-state.at>CLOUD_LIMITS.cacheMs){this.states.delete(key);state=null;}
    if(!state) {state={at:this.clock(),availabilityRevision:status.availabilityRevision,scope:null,cursor:{date:0,offset:0},page:-1,records:new Map(),seen:new Set(),scans:new Map(),sourceIssues:new Set(),duplicates:0,sources:[],rawRecords:0,missingLanguage:0,missingLanguageAlternatives:new Map(),invalidText:0,xmlBytes:0,textBytes:0,truncated:false,pending:null,result:null};this.states.set(key,state);while(this.states.size>CLOUD_LIMITS.queries)this.states.delete(this.states.keys().next().value);}
    try {
      // Recheck after every wait: another waiter may have started the next build.
      // Builds yield during analysis, so two at once could release shared texts.
      while(state.pending)await waitForRequest(state.pending);
      // A cancelled build advanced past its published result: start again.
      if(state.dirty){if(this.states.get(key)===state)this.states.delete(key);return await this.query(query,restarts);}
      if(state.result&&(state.page>=page||state.cursor===null))return state.result;
      const job=sharedRequest(()=>this.build(state,query,page)).finally(()=>{if(state.pending===job)state.pending=null;});state.pending=job;
      return await waitForRequest(job);
    }catch(error) {
      if(error.code!=='corpus_changed'||restarts>=2)throw error;
      if(this.states.get(key)===state)this.states.delete(key);
      return {...await this.query({...query,page:0},restarts+1),restarted:true};
    }
  }
  async build(state,query,page) {
    if(!state.scope){const scope=await this.scope(query);requestSignal()?.throwIfAborted();state.scope=scope;}
    const days=['sitting','week'].includes(state.scope.kind)?Math.max(1,state.scope.dates.length):1,limits={pages:CLOUD_LIMITS.pages*days,textBytes:CLOUD_LIMITS.textBytes*days};
    if(state.corpusMode===undefined&&state.scope.dates.length&&this.readCorpusPage) {
      state.corpusFirst=await this.readCorpusPage(this.corpusSelection(state.scope,query,0));
      requestSignal()?.throwIfAborted();state.corpusMode=Boolean(state.corpusFirst?.total>0&&!state.corpusFirst.missingRetainedLanguage);
    }
    if(state.corpusMode)return this.buildCorpus(state,query,page,limits);
    const members=new Map(this.store.db.prepare('SELECT id,body FROM members').all().map(row=>[row.id,JSON.parse(row.body)]));
    const metadata=query.country?await this.loadMetadata({members,store:this.store}):new Map();
    requestSignal()?.throwIfAborted();
    if(!state.scope.dates.length)state.cursor=null;
    while(state.cursor&&state.page<page) {
      const {date,offset}=state.cursor,window=state.scope.dates[date];
      // A topic's debate can precede the current term. Parliament filters by
      // term and answers 204 for a date outside it, so name the window's term.
      const term=parliamentaryTermOn(window.start);
      const params={...(query.member?{'person-id':query.member}:{}),...(term&&term===parliamentaryTermOn(window.end)?{'parliamentary-term':term}:{}),'activity-type':'PLENARY_DEBATE_SPEECH','sitting-date':window.start,'sitting-date-end':window.end,'include-output':'xml_fragment',language:query.language,'sort-by':CLOUD_SORT,limit:CLOUD_LIMITS.pageSize,offset};
      const record=await this.request('/speeches',params,{priority:'interactive',staleWhileRevalidate:true});
      requestSignal()?.throwIfAborted();
      if(!Array.isArray(record.payload?.data))throw new HttpError(502,'speech_source_shape','Parliament returned unreadable speech text.');
      if(Buffer.byteLength(JSON.stringify(record.payload))>12*1024*1024)throw new HttpError(502,'speech_source_size','Parliament’s speech response is too large.');
      const hits=record.payload.searchResults?.hits;
      if(hits!==undefined&&!Array.isArray(hits))throw new HttpError(502,'speech_source_shape','Parliament returned unreadable speech references.');
      state.sources.push({url:record.url,fetchedAt:new Date(record.fetchedAt).toISOString(),stale:Boolean(record.stale)});
      let scan=state.scans.get(date);
      if(!scan){scan={ids:new Set(),totals:new Set(),ended:false};state.scans.set(date,scan);}
      const declaredTotal=record.payload.meta?.total;
      const knownTotal=Number.isSafeInteger(declaredTotal)&&declaredTotal>=0;
      if(knownTotal){scan.totals.add(declaredTotal);if(scan.totals.size>1)state.sourceIssues.add('total-changed');}
      else state.sourceIssues.add('total-unavailable');
      const activities=[],before=scan.ids.size;
      const {rows,consumed,newHits}=publicCloudPage(record.payload,state,scan);
      for(const activity of rows) {
        if(!activity||typeof activity!=='object'){state.sourceIssues.add('invalid-source-row');continue;}
        const id=activity.activity_id,people=participants(activity);
        if(!/^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]+$/.test(id||'')||tail(activity.had_activity_type)!=='PLENARY_DEBATE_SPEECH'||!/^\d{4}-\d{2}-\d{2}$/.test(activity.activity_date||'')||!id.startsWith('MTG-PL-'+activity.activity_date+'-')||activity.activity_date<window.start||activity.activity_date>window.end||query.member&&!people.includes(query.member)) {state.sourceIssues.add('invalid-source-row');continue;}
        if(scan.ids.has(id)){state.duplicates++;state.sourceIssues.add('overlapping-pages');continue;}
        scan.ids.add(id);activities.push(activity);
      }
      const shortPage=knownTotal&&offset+consumed<declaredTotal&&consumed<CLOUD_LIMITS.pageSize;
      const noProgress=consumed>0&&scan.ids.size===before&&!newHits;
      if(shortPage)state.sourceIssues.add('short-page');
      if(noProgress)state.sourceIssues.add('no-progress');
      for(const activity of activities) {
        const id=activity.activity_id,people=participants(activity);
        if(state.scope.ids&&!state.scope.ids.has(id)||state.seen.has(id))continue;
        state.seen.add(id);state.rawRecords++;
        if(query.country&&!people.some(person=>memberCountry(person,members,metadata)===query.country))continue;
        const docs=array(activity.recorded_in_a_realization_of),normalized=docs.map(doc=>transcriptFragments([doc],{readableOnly:true}));
        const parts=normalized.filter(part=>part.fragments[query.language]).map(part=>({xml:part.fragments[query.language],text:part.paragraphs[query.language]}));
        const unreadable=docs.some((doc,index)=>Boolean(transcriptFragments([doc]).fragments[query.language])&&!normalized[index].fragments[query.language]);
        if(unreadable)state.invalidText++;
        if(!parts.length){
          if(!unreadable)state.missingLanguage++;
          recordAlternatives(state,normalized.flatMap(part=>Object.keys(part.fragments)),query.language);continue;
        }
        const bytes=parts.reduce((sum,part)=>sum+Buffer.byteLength(part.xml),0),text=parts.map(part=>part.text).join(' '),textBytes=Buffer.byteLength(text);
        if(state.textBytes+textBytes>limits.textBytes){state.sourceIssues.add('text-byte-limit');state.cursor=null;break;}
        state.xmlBytes+=bytes;state.textBytes+=textBytes;
        const headers=parts.flatMap(part=>speechSpeakers(activity,part.xml)),details=speechSpeakerDetails(activity);
        state.records.set(id,{id,date:activity.activity_date,...displayTitle(activity.activity_label,query.language,'Speech'),analysisTitle:activity.activity_label?.[query.language]||activity.activity_label?.en||'Speech',text,machineTranslation:parts.some(part=>transcriptLanguage(part.xml).machine),people:people.map(id=>{const known=members.get(id)||state.scope.people?.get(id),header=headers.find(p=>p.id===id);return {id,name:known?.name||[known?.firstName,known?.lastName].filter(Boolean).join(' ')||(meaningfulSpeakerName(header?.name)?header.name:null),currentMep:members.has(id),roleLabels:details.find(p=>p.id===id)?.roleLabels||{},roleLanguage:header?.roleLanguage||null,roleSource:{speechId:activity.activity_id,date:activity.activity_date,url:record.url,fetchedAt:new Date(record.fetchedAt).toISOString()},role:header?.role||(header&&!meaningfulSpeakerName(header.name)?(/president|chair/i.test(header.name)?'Chairing the sitting':null):null)};})});
      }
      state.page++;state.dirty=true;
      if(shortPage||noProgress)state.cursor=null;
      if(state.cursor) {
        const more=consumed>=CLOUD_LIMITS.pageSize&&(!knownTotal||offset+consumed<declaredTotal);
        if(!more)scan.ended=true;
        state.cursor=more?{date,offset:offset+consumed}:date+1<state.scope.dates.length?{date:date+1,offset:0}:null;
      }
      if((scan.ended||shortPage||noProgress)&&knownTotal&&scan.ids.size!==declaredTotal)state.sourceIssues.add('source-total-mismatch');
      if(state.page>=limits.pages-1&&state.cursor){state.sourceIssues.add('page-limit');state.cursor=null;}
    }
    const records=[...state.records.values()],words=await cooperativeWork(analyzeSpeechCloudSteps(records,query.language),{signal:requestSignal()});
    const scans=[...state.scans.values()],sourceRecords={...(state.missingHits?{missingHits:state.missingHits}:{}),unique:scans.reduce((sum,scan)=>sum+scan.ids.size,0),declared:scans.every(scan=>scan.totals.size===1)?scans.reduce((sum,scan)=>sum+[...scan.totals][0],0):null,duplicates:state.duplicates,issues:[...state.sourceIssues]};
    state.truncated=state.sourceIssues.size>0;
    state.result={view:'speech-cloud',availability:state.availability||sourceAvailability({sourceKey:'speech-text',family:'speeches',stage:'text',language:query.language,start:state.scope.dates[0]?.start,end:state.scope.dates.at(-1)?.end,limited:true,route:'public-api',observedRecords:records.length,checkedAt:state.sources.map(source=>source.fetchedAt).filter(Boolean).sort().at(-1),retention:state.corpusFirst?.missingRetainedLanguage?{reason:'language-not-retained',policy:state.corpusFirst.coverage?.availability?.text?.retention||null}:null}),scope:{kind:state.scope.kind,member:query.member,sitting:query.sitting,week:query.week,topic:query.topic,title:state.scope.title,titleLanguage:state.scope.titleLanguage,phase:state.scope.phase},language:query.language,availableAnalysisLanguages:speechWordLanguages,window:{start:state.scope.dates[0]?.start||null,end:state.scope.dates.at(-1)?.end||null,days:query.days},country:query.country,words,speeches:records.map(publicSpeech),coverage:{...calendarEvidence(state.scope),transcripts:records.length,matchedSpeechRecords:state.rawRecords,missingLanguage:state.missingLanguage,missingLanguageAlternatives:alternativeLanguages(state),unreadableText:state.invalidText,complete:state.cursor===null&&!state.truncated&&state.scope.catalogueComplete!==false,truncated:state.truncated,sourceRecords,associationUnavailable:state.scope.kind==='topic'&&!state.scope.dates.length,xmlBytes:state.xmlBytes,textBytes:state.textBytes},nextPage:state.cursor?state.page+1:null,sources:state.sources,computedAt:new Date(this.clock()).toISOString()};
    state.dirty=false;releaseTexts(state);
    return state.result;
  }
  corpusSelection(scope,query,offset,expectedRevision,coverage=true) {
    return {member:query.member,from:scope.dates[0].start,to:scope.dates.at(-1).end,
      dates:query.member?null:scope.dates.map(window=>window.start),sourceIds:scope.ids?[...scope.ids]:null,
      language:query.language,offset,limit:CLOUD_LIMITS.pageSize,expectedRevision,
      // Each response refreshes availability once; later reads in its batch skip the scans.
      ...(coverage?{}:{coverage:false})};
  }
  async buildCorpus(state,query,page,limits) {
    const members=new Map(this.store.db.prepare('SELECT id,body FROM members').all().map(row=>[row.id,JSON.parse(row.body)]));
    const metadata=query.country?await this.loadMetadata({members,store:this.store}):new Map();
    requestSignal()?.throwIfAborted();
    // Read past the requested page while the budget lasts. Re-analysing every
    // 50 speeches made a full plenary week quadratic. Give later reads at least
    // twice the last analysis time so analysis stays a minority of the walk.
    const started=performance.now(),budget=state.page<0?this.walkMs.first:this.walkMs.next&&Math.max(this.walkMs.next,2*(state.analysisMs||0));
    let read=0;
    while(state.cursor&&(state.page<page||performance.now()-started<budget)) {
      // Once this request has advanced, a busy reader or closed request ends
      // the batch: the result below must still describe every page read.
      let result;
      try {
        result=state.corpusFirst||await this.readCorpusPage(this.corpusSelection(state.scope,query,state.cursor.offset,state.corpusRevision,read===0));
        requestSignal()?.throwIfAborted();
      }catch(error){if(read&&!requestSignal()?.aborted)break;throw error;}
      if(!result){if(read)break;throw new HttpError(503,'corpus_unavailable','Saved speeches are temporarily unavailable. Please retry.');}
      if(result.changed)throw new HttpError(409,'corpus_changed','Saved speeches changed during loading. Please retry.');
      state.corpusRevision=result.revision;state.availability=result.coverage?.availability?.text||state.availability||null;state.corpusFirst=null;state.storedTotal=result.total;
      for(const record of result.records) {
        if(state.seen.has(record.id)){state.duplicates++;state.sourceIssues.add('overlapping-pages');continue;}
        state.seen.add(record.id);state.rawRecords++;
        const saved=record.metadata;if(!saved){state.invalidText++;continue;}
        const people=participants(saved.activity);
        if(query.country&&!people.some(id=>memberCountry(id,members,metadata)===query.country))continue;
        for(const source of [{url:saved.sourceUrl,fetchedAt:saved.fetchedAt},...(saved.headerSources||[]),...(record.text?[{url:record.text.sourceUrl,fetchedAt:record.text.fetchedAt,checkedAt:record.text.checkedAt}]:[])])
          state.sources.push({...source,retained:true});
        if(!record.text){state.missingLanguage++;recordAlternatives(state,record.availableLanguages||[],query.language);continue;}
        const size=Buffer.byteLength(record.text.body);
        if(state.textBytes+size>limits.textBytes){state.sourceIssues.add('text-byte-limit');state.cursor=null;break;}
        state.xmlBytes+=size;state.textBytes+=size;
        if(!record.text.body.trim()){state.invalidText++;recordAlternatives(state,record.availableLanguages||[],query.language);continue;}
        const titles=saved.summary.titles||{};
        state.records.set(record.id,{id:record.id,date:saved.summary.date,...displayTitle(titles,query.language,'Speech'),analysisTitle:titles[query.language]||titles.en||'Speech',
          text:record.text.body,machineTranslation:record.text.translationType==='machine',people:people.map(id=>{
            const known=members.get(id)||state.scope.people?.get(id),header=saved.speakers.find(person=>person.id===id);
            return {id,name:known?.name||[known?.firstName,known?.lastName].filter(Boolean).join(' ')||(meaningfulSpeakerName(header?.name)?header.name:null),currentMep:members.has(id),role:header?.role||null,roleLanguage:header?.roleLanguage||null,roleLabels:header?.roleLabels||{},roleSource:header?.roleSource||{speechId:record.id,date:saved.summary.date,url:saved.sourceUrl,fetchedAt:saved.fetchedAt}};
          })});
      }
      state.page++;read++;state.dirty=true;
      if(result.truncated){state.sourceIssues.add('text-byte-limit');state.cursor=null;}
      if(state.cursor)state.cursor=result.nextOffset===null?null:{date:0,offset:result.nextOffset};
      if(state.page>=limits.pages-1&&state.cursor){state.sourceIssues.add('page-limit');state.cursor=null;}
    }
    const records=[...state.records.values()];state.truncated=state.sourceIssues.size>0;
    const analysed=performance.now(),words=this.deferAnalysis&&state.cursor?[]:await cooperativeWork(analyzeSpeechCloudSteps(records,query.language),{signal:requestSignal()});state.analysisMs=performance.now()-analysed;
    state.result={view:'speech-cloud',availability:state.availability||sourceAvailability({sourceKey:'speech-text',family:'speeches',stage:'text',language:query.language,start:state.scope.dates[0]?.start,end:state.scope.dates.at(-1)?.end,limited:true,route:'public-api',observedRecords:records.length,checkedAt:state.sources.map(source=>source.fetchedAt).filter(Boolean).sort().at(-1),retention:state.corpusFirst?.missingRetainedLanguage?{reason:'language-not-retained',policy:state.corpusFirst.coverage?.availability?.text?.retention||null}:null}),scope:{kind:state.scope.kind,member:query.member,sitting:query.sitting,week:query.week,topic:query.topic,title:state.scope.title,titleLanguage:state.scope.titleLanguage,phase:state.scope.phase},
      language:query.language,availableAnalysisLanguages:speechWordLanguages,window:{start:state.scope.dates[0].start,end:state.scope.dates.at(-1).end,days:query.days},country:query.country,
      words,speeches:records.map(publicSpeech),
      coverage:{...calendarEvidence(state.scope),basis:'retained-corpus',transcripts:records.length,matchedSpeechRecords:state.rawRecords,missingLanguage:state.missingLanguage,missingLanguageAlternatives:alternativeLanguages(state),unreadableText:state.invalidText,complete:false,truncated:state.truncated,
        sourceRecords:{unique:state.rawRecords,declared:null,retained:state.storedTotal,duplicates:state.duplicates,issues:[...state.sourceIssues]},associationUnavailable:false,xmlBytes:state.xmlBytes,textBytes:state.textBytes},
      nextPage:state.cursor?state.page+1:null,sources:[...new Map(state.sources.map(source=>[JSON.stringify(source),source])).values()],computedAt:new Date(this.clock()).toISOString()};
    state.dirty=false;releaseTexts(state);
    return state.result;
  }
}
