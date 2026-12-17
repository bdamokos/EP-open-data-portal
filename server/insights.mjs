import {sittingSnapshots} from './sitting-snapshot-store.mjs';
import path from 'node:path';
import {amendmentGeneration} from './amendments-store.mjs';
import {topicAmendmentsCacheable} from './topic-involvement.mjs';
import {SpeechWordInsights,speechWordsQuery} from './insights-speech-words.mjs';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {OfficialContextSources,getSharedOfficialContextSources} from './official-context.mjs';
import {EurovocCatalog} from './eurovoc.mjs';
import {ProcedureContext,procedureContextQuery} from './procedure-context.mjs';
import {ProcedureProgress,procedureProgressQuery} from './procedure-progress.mjs';
import {TopicTrends,topicTrendsQuery} from './topic-trends.mjs';
import { QuestionInsights,insightQuery,savedMetadata,brusselsDay } from './insights-store.mjs';
import { LegislationInsights,LEGISLATION_VIEW_VERSION } from './insights-legislation.mjs';
import { HttpError } from './http-utils.mjs';
import {InsightViewCache} from './insights-view-cache.mjs';
import {DossierActivity,dossierActivityQuery,dossierReferencesQuery} from './dossier-activity.mjs';
import {DossierStatus,dossierStatusQuery,DOSSIER_STATUS_VERSION,heldVotes} from './dossier-status.mjs';
import {dossierStatuses,dossierStatusesQuery,DOSSIER_STATUSES_VERSION} from './dossier-statuses.mjs';
import {weekItem,weekItemQuery,WEEK_ITEM_VERSION} from './week-item.mjs';
import {generationGroupOn} from './group-attribution.mjs';
import {INSIGHTS_VERSION} from './insights-model.mjs';
import {savedQuery,savedStates} from './insights-saved.mjs';
import {participationQuery,participation} from './insights-participation.mjs';
import {historyCacheKey} from './history-readiness.mjs';
import {ParliamentSearch,parliamentSearchQuery} from './parliament-search.mjs';
import {odp,agendaCacheRevision,agendaCacheRevisionIsDurable} from './odp.mjs';
import {MeetingsReader} from './meetings-reader.mjs';
import {recentPlenaryWeeks} from './plenary-warmup.mjs';
import {requestSignal,waitForRequest,isLocalRequestFailure} from './request-budget.mjs';
import {WEEK_STORY_VERSION,weekStoryQuery,weekStory} from './week-story.mjs';
import {projectStoryLanguage,TRANSIENT_STORY_READ} from './week-story-model.mjs';
import {WEEK_RESULTS_VERSION,weekResultsQuery,weekResults} from './week-results.mjs';
import {agendaViewFreshMs,nextPlenaryWarmup,PLENARY_REFRESH_MS} from './plenary-cache-policy.mjs';

// A paused, limited or failing source answers later items the same way. Missing
// or unreadable records are findings about one item and never match here.
export function sourcePaused(error) {
  const upstream=error?.upstreamStatus??error?.sourceStatus;
  return isLocalRequestFailure(error)||[429,503,504].includes(error?.status)||upstream===429||upstream>=500||error?.code==='official_source_unavailable'
    ||Number.isFinite(error?.retryAfter)||Number.isFinite(error?.retryAt)||['AbortError','TimeoutError'].includes(error?.name)||error?.name==='TypeError'&&Boolean(error.cause);
}
// A procedure timeline keeps its verified part when a source pauses, and names
// the pause beside it instead of rejecting.
function pausedSections(value) {
  const seen=new Set();
  return [value?.fallback,...(value?.sources||[]),value?.source,value?.topicSource]
    .filter(source=>source&&!seen.has(source)&&seen.add(source)&&Number.isFinite(source.retryAt))
    .map(source=>Object.assign(new Error(source.error||source.refreshError||'The source is paused.'),{retryAt:source.retryAt}));
}
const WARMUP_PAUSE_MS=60_000,WARMUP_PAUSES_PER_ITEM=3;
const observeMethod=(target,method,onError)=>new Proxy(target,{get(obj,prop,receiver){
  const value=Reflect.get(obj,prop,receiver);
  if(typeof value!=='function')return value;
  if(prop!==method)return value.bind(obj);
  return async(...args)=>{try{return await value.apply(obj,args);}catch(error){onError(error);throw error;}};
}});

// Root integration supplies its already-owned store; this module never starts a worker.
export function createInsights(store,options={}) {
  const clock=options.clock||Date.now,readMetadata=options.loadMetadata||savedMetadata;
  let metadata=null,pendingMetadata=null;
  const loadMetadata=async args=>{
    const key=JSON.stringify([store.get('demographicRevision')||0,[...args.members.keys()]]);
    if(metadata?.key===key&&clock()-metadata.at<5*60_000)return metadata.value;
    if(pendingMetadata?.key===key)return pendingMetadata.promise;
    const promise=readMetadata(args).then(value=>{metadata={key,at:clock(),value};return value;});
    pendingMetadata={key,promise};try{return await promise;}finally{if(pendingMetadata?.promise===promise)pendingMetadata=null;}
  };
  // One held reader for the foreground and warmed agenda, whichever request each wraps.
  const shared={...options,loadMetadata,heldVotes:options.heldVotes===undefined?heldVotes:options.heldVotes};
  const speechWords=new SpeechWordInsights(store,shared);
  const questions=new QuestionInsights(store,shared),legislation=new LegislationInsights(store,shared);
  const speechCloud=new SpeechCloudInsights(store,{...shared,legislation});
  const dossierActivity=new DossierActivity(store,{...shared,reader:legislation});
  const dossierStatus=new DossierStatus({activity:dossierActivity,clock});
  const officialSources=options.officialSources||(options.officialContext||options.clock?new OfficialContextSources({clock,...options.officialContext}):getSharedOfficialContextSources());
  const catalog=options.eurovocCatalog||new EurovocCatalog(officialSources,{clock,...options.eurovoc});
  const procedureContext=new ProcedureContext(officialSources,catalog),topicTrends=new TopicTrends(store,catalog,{clock});
  const procedureProgress=new ProcedureProgress(officialSources);
  const views=new InsightViewCache({clock,...options.viewCache,cacheable:topicAmendmentsCacheable});
  // Keep the latest week's item responses from displacing its navigation lists.
  const details=new InsightViewCache({clock,directory:views.directory&&path.join(views.directory,'plenary-details-v1'),maxEntries:512,...options.detailCache,cacheable:topicAmendmentsCacheable});
  // Lasting gaps get a short memory-only reuse window. Transient read failures
  // retry on the next visit; only complete views reach the disk cache.
  const storyCache={clock,...options.viewCache,freshMs:value=>value.status==='partial'?60_000:24*60*60_000,cacheable:value=>['complete','partial'].includes(value.status)&&!value[TRANSIENT_STORY_READ]};
  const stories=new InsightViewCache({...storyCache,directory:views.directory&&path.join(views.directory,'week-stories-v1')});
  const storyFacts=new InsightViewCache({...storyCache,directory:views.directory&&path.join(views.directory,'week-story-facts-v1')});
  const search=new ParliamentSearch(store,{clock});
  const isLatest=query=>query.week==='latest'||!query.week&&!query.sitting;
  const viewKey=async(view,query,catalogue)=>{
    const version=view==='legislation'?INSIGHTS_VERSION+':'+LEGISLATION_VIEW_VERSION:INSIGHTS_VERSION;
    const generation=store.servingGeneration();
    // Calendar content selects "latest". Retrieval times alone do not change it.
    const selection=view==='legislation'&&isLatest(query)?catalogue.coverage.years.map(year=>[year.year,year.state,year.stopReason,year.error,year.sources.map(source=>[source.url,source.contentHash,source.stale,source.refreshInProgress,source.refreshError])]):null;
    return [version,view,generation,historyCacheKey(store,generation),store.get('availabilityRevision')||0,store.get('demographicRevision')||0,view==='legislation'?brusselsDay(clock()):null,query,...(view==='legislation'&&query.topic?[amendmentGeneration(store),store.get('amendmentMutationRevision')||0]:[]),...(selection?[selection]:[]),...(view==='legislation'?[await agendaCacheRevision()]:[])];
  };
  const cached=async(query,catalogue,reader,background=false,checkPauses=null)=>{
    const cache=query.topic?details:views,key=await viewKey('legislation',query,catalogue);
    const value=await cache.get(key,async()=>{const loaded=await reader.query(query,catalogue);checkPauses?.();return loaded;},{background,prepareJson:!background,persist:()=>agendaCacheRevisionIsDurable(key.at(-1)),...(!query.topic?{freshMs:value=>agendaViewFreshMs(value,clock())}:{})});
    return {cache,key,value};
  };
  const pauseWait=error=>Math.min(PLENARY_REFRESH_MS,Math.max(WARMUP_PAUSE_MS,Number.isFinite(error?.retryAfter)?error.retryAfter*1000:0,Number.isFinite(error?.retryAt)?error.retryAt-clock():0));
  const longestPause=errors=>errors.reduce((best,error)=>!best||pauseWait(error)>pauseWait(best)?error:best,null);
  let warmPauses=null,pausedUntil=0;
  const recordWarmPause=error=>{if(warmPauses&&sourcePaused(error))warmPauses.push(error);};
  const warmOfficialSources=observeMethod(officialSources,'get',recordWarmPause);
  const warmCatalog=observeMethod(catalog,'load',recordWarmPause);
  const warmProcedureContext=new ProcedureContext(warmOfficialSources,warmCatalog);
  const warmProcedureProgress=new ProcedureProgress(warmOfficialSources);
  const checkWarmPauses=()=>{if(warmPauses?.length)throw longestPause(warmPauses);};
  const warmView=async(query,catalogue)=>{
    const {cache,key,value}=await cached(query,catalogue,warmReader,true,checkWarmPauses);
    // Stale views return immediately to visitors; warming awaits their refresh.
    const pending=cache.pending.get(cache.key(key));
    return pending?(await waitForRequest(pending)).value:value;
  };
  let warmReader,warmSelection,cursor=0,pauses=0;
  const warmedProcedures=new Set(),warmedSpeechDates=new Set();
  return {async warmPlenary() {
    const remainingPause=pausedUntil-clock();
    if(remainingPause>0)return Math.min(PLENARY_REFRESH_MS,remainingPause);
    if(!store.readSnapshot(()=>store.hasRoster()&&store.servingGeneration()))return 60_000;
    if(!warmReader){
      const request=async(endpoint,params,settings)=>{
        if(warmPauses?.length)throw longestPause(warmPauses);
        try{return await (options.request||odp)(endpoint,params,{...settings,priority:'background',cacheGroup:'plenary',signal:requestSignal()});}
        catch(error){recordWarmPause(error);throw error;}
      };
      warmReader=new LegislationInsights(store,{...shared,request,readSpeechMetadata:legislation.readSpeechMetadata,snapshots:sittingSnapshots,meetings:new MeetingsReader({request,clock,snapshots:sittingSnapshots})});
    }
    const warn=error=>(options.log||console.warn)('[plenary-warmup]',error.message);
    const applyPause=errors=>{
      const chosen=longestPause(errors),wait=pauseWait(chosen);
      warn(chosen);
      pausedUntil=Math.max(pausedUntil,clock()+wait);
      return wait;
    };
    // Visitors never query this private cloud: its walk only fills the disk
    // caches. Speech pages it reads stay on disk; its states live per date.
    const cloudRequest=(endpoint,params,settings)=>warmReader.request(endpoint,params,{...settings,memory:false});
    try {
      warmPauses=[];
      const catalogue=await warmReader.catalogue(),weeks=recentPlenaryWeeks(catalogue,clock()),values=[];
      checkWarmPauses();
      // The UI defaults to English/latest. Raw source records contain all languages.
      for(const week of weeks.length?['latest',...weeks]:[]) {
        warmPauses=[];
        const query=insightQuery(new URLSearchParams({week,lang:'en'}),{kind:'legislation',now:clock()});
        values.push(await warmView(query,catalogue));
        checkWarmPauses();
      }
      const latest=values[0];
      if(!latest)return PLENARY_REFRESH_MS;
      // Index refreshes change view keys, but must not keep restarting at item 1.
      const selection=JSON.stringify([latest.week,latest.topics.map(topic=>[topic.sittingId,topic.id])]);
      if(selection!==warmSelection){warmSelection=selection;cursor=0;pauses=0;warmedProcedures.clear();warmedSpeechDates.clear();}
      // Small serial batches yield to visitors and keep one slow item from
      // preventing later items from being prepared. Existing source bounds apply.
      const end=Math.min(cursor+8,latest.topics.length);
      for(;cursor<end;cursor++,pauses=0) {
        const topic=latest.topics[cursor];
        warmPauses=[];
        try {
          const query=insightQuery(new URLSearchParams({sitting:topic.sittingId,topic:topic.id,lang:'en'}),{kind:'legislation',now:clock()});
          const value=await warmView(query,catalogue);
          checkWarmPauses();
          for(const procedure of value.detail?.procedures||[]) {
            if(!procedure.reference||warmedProcedures.has(procedure.reference))continue;
            warmPauses=[];
            const query={reference:procedure.reference,language:'en'};
            // Independent sections can recover independently after a source error.
            const results=await Promise.allSettled([warmProcedureContext.query(query,{priority:'background'}),warmProcedureProgress.query({...query,detail:'events'},{priority:'background'})]);
            const failures=results.flatMap(result=>result.status==='rejected'?[result.reason]:pausedSections(result.value));
            const paused=[...failures.filter(sourcePaused),...warmPauses];
            for(const error of failures)if(!sourcePaused(error))warn(error);
            if(paused.length)throw longestPause(paused);
            warmedProcedures.add(procedure.reference);
          }
          for(const source of value.detail?.coverage.speechAssociations.sources||[]) {
            if(warmedSpeechDates.has(source.eventDate))continue;
            warmPauses=[];
            const params=new URLSearchParams({sitting:'MTG-PL-'+source.eventDate,lang:'en'});
            const warmCloud=new SpeechCloudInsights(store,{...shared,request:cloudRequest,legislation:warmReader,readCorpusPage:speechCloud.readCorpusPage});
            let page=0;
            do {
              params.set('page',String(page));
              const cloud=await warmCloud.query(speechCloudQuery(params,{now:clock()}));
              checkWarmPauses();
              page=cloud.nextPage;
            }while(page!==null);
            warmedSpeechDates.add(source.eventDate);
          }
        }catch(error){
          const paused=[...(sourcePaused(error)?[error]:[]),...warmPauses];
          if(paused.length) {
            // Resume at this item once the pause ends. An item whose own source
            // keeps failing gives way after a few attempts until the next pass.
            if(++pauses>=WARMUP_PAUSES_PER_ITEM){cursor++;pauses=0;}
            return applyPause(paused);
          }
          warn(error);
        }
      }
      if(cursor<latest.topics.length)return 1000;
      cursor=0;warmedProcedures.clear();warmedSpeechDates.clear();
      // Details and linked publications can arrive after a sitting week ends.
      // Keep checking the latest selection during recesses and across years.
      return nextPlenaryWarmup(catalogue,values,clock());
    }catch(error){
      const paused=[...(sourcePaused(error)?[error]:[]),...(warmPauses||[])];
      if(paused.length)return applyPause(paused);
      throw error;
    }finally{warmPauses=null;}
  },async query(view,searchParams) {
    if(view==='search')return search.query(parliamentSearchQuery(searchParams));
    if(view==='dossier-activity')return dossierActivity.query(dossierActivityQuery(searchParams));
    if(view==='dossier-references')return dossierActivity.references(dossierReferencesQuery(searchParams));
    if(view==='dossier-status'){const query=dossierStatusQuery(searchParams);return views.get([DOSSIER_STATUS_VERSION,view,store.servingGeneration(),brusselsDay(clock()),query],()=>dossierStatus.query(query));}
    if(view==='dossier-statuses'){const query=dossierStatusesQuery(searchParams);return views.get([DOSSIER_STATUSES_VERSION,view,store.servingGeneration(),brusselsDay(clock()),query],()=>dossierStatuses(dossierActivity,query,{clock}));}
    if(view==='week-item'){const query=weekItemQuery(searchParams),generation=store.servingGeneration();return views.get([WEEK_ITEM_VERSION,view,generation,store.get('amendmentMutationRevision')||0,brusselsDay(clock()),query],()=>weekItem(query,{store,activity:dossierActivity,status:dossierStatus,groupOn:generationGroupOn(store,generation),clock,pressStore:options.pressStore||null}));}
    if(view==='speech-words')return speechWords.query(speechWordsQuery(searchParams,{now:clock()}));
    if(view==='speech-cloud')return speechCloud.query(speechCloudQuery(searchParams,{now:clock()}));
    if(view==='procedure-context')return procedureContext.query(procedureContextQuery(searchParams));
    if(view==='procedure-progress')return procedureProgress.query(procedureProgressQuery(searchParams));
    if(view==='topic-trends')return topicTrends.query(topicTrendsQuery(searchParams,{now:clock()}));
    if(view==='saved')return savedStates(store,savedQuery(searchParams));
    if(view==='participation'){const query=participationQuery(searchParams),generation=store.servingGeneration(),key=[INSIGHTS_VERSION,LEGISLATION_VIEW_VERSION,view,generation,historyCacheKey(store,generation),store.get('availabilityRevision')||0,store.get('demographicRevision')||0,brusselsDay(clock()),query,await agendaCacheRevision()];return views.get(key,()=>participation(legislation,store,query,{clock,readEvent:options.readEvent}),{persist:()=>agendaCacheRevisionIsDurable(key.at(-1))});}
    if(view==='week-story') {
      const query=weekStoryQuery(searchParams),generation=store.servingGeneration(),today=brusselsDay(clock());
      const factsKey=[WEEK_STORY_VERSION,view,query.week,generation,today];
      let raw,localized;
      return stories.get([WEEK_STORY_VERSION,view,query.week,query.language,generation,today],async()=>{
        let loaded;
        raw=await storyFacts.get(factsKey,async()=>{loaded=await weekStory({...query,language:null},{store,clock,...options.weekStory});return loaded;},{persist:()=>loaded?.status==='complete'});
        localized=projectStoryLanguage(raw,query.language);return localized;
      },{persist:()=>localized?.status==='complete'});
    }
    if(view==='week-results'){const query=weekResultsQuery(searchParams);return views.get([WEEK_RESULTS_VERSION,view,query.week,brusselsDay(clock())],()=>weekResults(query,{clock,votes:options.memberVotes,periods:options.votePeriods}));}
    if(!['questions','legislation'].includes(view))throw new HttpError(404,'insight_not_found','Unknown insight view.');
    const query=insightQuery(searchParams,{kind:view,now:options.clock?.()??Date.now()});
    const catalogue=view==='legislation'&&isLatest(query)?await legislation.catalogue():null;
    if(view==='legislation')return (await cached(query,catalogue,legislation)).value;
    return views.get(await viewKey(view,query,catalogue),()=>questions.query(query),{prepareJson:true});
  }};
}
