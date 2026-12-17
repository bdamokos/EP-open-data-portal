import {votingListsResponse} from './voting-list-collector.mjs';
import {upcomingVotes,upcomingVotesQuery,ballotComparisons} from './upcoming-votes.mjs';
import {readTopics,warmTopicOverviews} from './topics-reader.mjs';
import {errorLog,clientErrorEvent,serverErrorEvent} from './error-log.mjs';
import {documentImage} from './document-image-store.mjs';
import {PORTRAIT_VERSION,LEGACY_PORTRAIT_VERSIONS} from './portrait-version.mjs';
import {portraitRenditions,PORTRAIT_SIZES,PORTRAIT_FORMATS} from './portrait-renditions.mjs';
import {followingDossiers} from './follow-dossiers.mjs';
import {followingResponse} from './insights-following.mjs';
import {savedPostQuery,savedStates} from './insights-saved.mjs';
import {groupVoicesQuery} from './group-voices-model.mjs';
import {groupVoicesPage} from './group-voices-store.mjs';
import http from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {measureEventLoopDelay} from './event-loop-delay.mjs';
import {prepareStartupIndexes} from './migrate-indexes.mjs';
let eventLoopDelay;
import {pathToFileURL} from 'node:url';
import {apiPrefixes,config,booleanFromEnvironment} from './config.mjs';
import {allowCrossOriginRead,assertSameOrigin,HttpError,sendError,sendJson,setCommonSecurityHeaders} from './http-utils.mjs';
import {serveStatic} from './static-files.mjs';
import {parseRequestTarget,apiPrefixOf,requestBudgetMs} from './request-target.mjs';
import {apiCachePolicy,documentImageCachePolicy,portraitCachePolicy} from './response-cache.mjs';
import {API_VERSION} from './api-version.mjs';
import {plenaryLive,plenaryLiveCachePolicy} from './plenary-live.mjs';
import {hemicycleCachePolicy,hemicycleResponse} from './hemicycle.mjs';
import {odpDirectory,odpProfileWithMemberships,odpSpeeches,odpSpeech,odpLanguage,odpPortrait,startCorporateBodyWarmup,upstreamStatus,odpHeaderStatus,startOdpMonitoring} from './odp.mjs';
import {questionStatuses} from './question-status.mjs';
import {recentActivities,activityDocument} from './activities.mjs';
import {motionComparison} from './motion-comparison.mjs';
import {motionAmendmentsQuery,motionAmendmentsPage} from './motion-amendments.mjs';
import {votePeriods} from './vote-periods.mjs';
import {memberVotes,memberVotesQuery,MEMBER_VOTES_PERIOD_RESPONSE_BYTES} from './member-votes.mjs';
import {decisionVotes,decisionVotesQuery} from './decision-votes.mjs';
import {memberAttendance,memberAttendanceQuery} from './member-attendance.mjs';
import {memberVoteExplanations,memberVoteExplanationsQuery} from './member-vote-explanations.mjs';
import {memberVoteRecordQuery,memberVoteRecordLanguage} from './member-vote-record.mjs';
import {memberVoteRecordService} from './member-vote-record-reader.mjs';
import {documentPages} from './document-pages.mjs';
import {documentContext,documentContextQuery} from './document-context.mjs';
import {documentPassageQuery,documentPassageReply,documentProvisionQuery,documentProvisionReply,wantsDocumentPassage,wantsDocumentProvision} from './document-context-passage.mjs';
import {amendmentNeighbours,amendmentNeighboursQuery} from './amendment-neighbours.mjs';
import {provisionalAgreement,provisionalAgreementQuery} from './provisional-agreement.mjs';
import amendmentFinalText from './amendment-final-text.mjs';
import {commissionFollowups,commissionFollowupsQuery} from './commission-followups.mjs';
import {sourceRecord} from './source-record.mjs';
import {activityIndex,activityIndexStatus,latestActivities,useActivityIndexReader} from './activity-index-worker.mjs';
import {createInsights} from './insights.mjs';
import {startSourceWriters} from './source-writers.mjs';
import {ipcPort} from './ipc-port.mjs';
import {setUpstreamBridge,setRosterCompletion} from './odp.mjs';
import {UpstreamRpcClient} from './upstream-rpc.mjs';
import {retentionClient,setRetentionForwarder} from './base-source-rpc.mjs';
import {forwardOfficialHints} from './official-context-hints.mjs';
import {forwardDocumentBodyHints} from './document-body-hints-rpc.mjs';
import {forwardSittingSnapshotHints} from './sitting-snapshot-hints-rpc.mjs';
import {startPlenaryWarmup} from './plenary-warmup.mjs';
import { amendmentQuery } from './amendments.mjs';
import { readAmendmentsPage, amendmentFailures } from './amendments-store.mjs';
import {CATEGORIES} from './activity-index-model.mjs';
import {speechMedia} from './mmc.mjs';
import {outsideDirectory,outsideSpeaker,outsideQuery} from './outside-store.mjs';
import {corpusFollowups,corpusSearch,corpusStatus,corpusText,corpusSearchOptions,useCorpusReader} from './corpus-worker.mjs';
import {speechTranscript} from './speech-transcript.mjs';
import {CORPUS_LIMITS,corpusQuery} from './corpus-store.mjs';
import {createRequestBudget,runWithRequestSignal,waitForRequest,cancelledRequest,requestSignal} from './request-budget.mjs';

import {SpeechInterventions,INTERVENTION_LIMITS} from './speech-intervention-service.mjs';
import {getSharedOfficialContextSources} from './official-context.mjs';
import {EurovocCatalog} from './eurovoc.mjs';
import {ProcedureContext,procedureContextQuery,REFERENCE_SUMMARY_ORDER} from './procedure-context.mjs';
import {LegalReferences,referencesQuery} from './legal-references.mjs';
import {ProcedureProgress,procedureProgressQuery} from './procedure-progress.mjs';
import {PressMentions,pressMentionsQuery} from './press-releases.mjs';
import {afterServerQuiet,collectAfterBurst,watchServerHeap} from './memory-release.mjs';
const interventions=new SpeechInterventions();
let stopWriters=()=>Promise.resolve();let stopQuietWarmups=()=>{};let stopBodyWarmup=()=>{};let stopMonitoring=()=>{};let stopPlenaryWarmup=()=>{};let insightService,pressMentions;
// One owner per official-source cache directory, shared by insights and reading-time references.
// An index without a roster check yet still has one coming.
setRosterCompletion(()=>activityIndex().store.get('rosterCompletion')||{},()=>activityIndex().store.get('rosterSitting')||[]);
let officialContext;
function official() {
  if(!officialContext){const sources=getSharedOfficialContextSources(),catalog=new EurovocCatalog(sources);officialContext={sources,catalog,procedures:new ProcedureContext(sources,catalog),progress:new ProcedureProgress(sources),references:new LegalReferences(sources)};}
  return officialContext;
}
function indexedRead(read) {
  const store=activityIndex().store;
  return store.readSnapshot(()=>read(store));
}
function positiveId(value) {
  const raw = String(value || "");
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new HttpError(400, "invalid_id", "id must be a positive integer");
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) {
    throw new HttpError(400, "invalid_id", "id must be a positive integer");
  }
  return id;
}

function routeSegments(pathname, apiPrefix) {
  const relative = pathname.slice(apiPrefix.length);
  try {
    return relative
      .split("/")
      .filter(Boolean)
      .map((segment) => decodeURIComponent(segment));
  } catch {
    throw new HttpError(400, "invalid_path", "The request path is invalid");
  }
}

function requireMethod(request, allowed) {
  if (!allowed.includes(request.method)) {
    throw new HttpError(405, "method_not_allowed", `Use ${allowed.join(" or ")} for this endpoint`);
  }
}

function requireQuery(searchParams,allowed) {
  if([...searchParams.keys()].some(key=>!allowed.includes(key)||searchParams.getAll(key).length!==1))
    throw new HttpError(400,'invalid_query','Unsupported or repeated query parameter.');
}

async function jsonRequestBody(request,{limit=CORPUS_LIMITS.requestBytes,subject='search',size='128 KiB'}={}) {
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(String(request.headers['content-type']||'')))throw new HttpError(415,'invalid_content_type','Use application/json for this request.');
  const length=request.headers['content-length'];
  if(length!==undefined && (!/^\d+$/.test(length)||Number(length)>limit))throw new HttpError(413,'request_too_large',`The ${subject} request exceeds ${size}.`);
  const signal=requestSignal();signal?.throwIfAborted();
  let cleanup;
  const body=new Promise((resolve,reject)=>{
    const chunks=[];let bytes=0;
    const onData=chunk=>{
      bytes+=chunk.length;
      if(bytes>limit){reject(new HttpError(413,'request_too_large',`The ${subject} request exceeds ${size}.`));return;}
      chunks.push(chunk);
    };
    const onEnd=()=>{
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
      catch{reject(new HttpError(400,'invalid_json',`The ${subject} body must be valid JSON.`));}
    };
    cleanup=()=>{request.removeListener('data',onData);request.removeListener('error',reject);request.removeListener('end',onEnd);};
    request.on('data',onData);request.once('error',reject);request.once('end',onEnd);
  });
  try{return await waitForRequest(body,signal);}
  finally{cleanup();}
}

// Browser transport for this app. The gateway admits the same finite route set.
let diagnosticWindow=0,diagnosticCount=0;
const apiEndpoints=new Set(['hemicycle','voting-lists','upcoming-votes','ballot-comparisons','client-errors','healthz','directory','profile','portrait','speeches','activities','document','document-context','amendment-neighbours','provisional-agreement','document-pages','document-image','commission-followups','speech','speech-transcript','activity-index','latest-activities','insights','topics','outside','references','reference-summary','amendments','motion-comparison','motion-amendments','member-votes','decision-votes','member-attendance','member-vote-explanations','member-vote-record','vote-periods','source-record','corpus','speech-statistics','speech-media','speech-context','plenary-live']);

// Weak comparison of an If-None-Match list, as 304 revalidation requires.
const matchesEtag=(header,tag)=>typeof header==='string'&&header.split(',').some(value=>{value=value.trim();return value==='*'||value.replace(/^W\//,'')===tag;});

async function handleApi(request,response,url,apiPrefix){
 if(!allowCrossOriginRead(request,response))assertSameOrigin(request);
 if(url.pathname===apiPrefix+'/client-errors') {
   requireMethod(request,['POST']);
   if(Date.now()-diagnosticWindow>60_000){diagnosticWindow=Date.now();diagnosticCount=0;}
   if(++diagnosticCount>120)throw new HttpError(429,'diagnostics_busy','Diagnostics busy');
   const body=await jsonRequestBody(request,{limit:4096,subject:'diagnostic',size:'4 KiB'});
   const event=clientErrorEvent(body);
   if(!event)throw new HttpError(400,'invalid_diagnostic','Invalid diagnostic');
   errorLog.write(event);
   setCommonSecurityHeaders(response);response.statusCode=204;
   response.setHeader('Cache-Control','no-store');response.setHeader('CDN-Cache-Control','no-store');response.end();return;
 }

 const versions=url.searchParams.getAll('v');
 if(versions.length>1 || versions.length===1 && (!/^[a-f0-9]{12}$/.test(versions[0]) && (!/^[1-9][0-9]*$/.test(versions[0]) || !Number.isSafeInteger(Number(versions[0])))))
   throw new HttpError(400,'invalid_api_version','v must be a single contract version.');
 const segments=routeSegments(url.pathname,apiPrefix);
 // Keep current API-versioned URLs working for clients from before the split.
 const portraitRoute=segments.length===2&&segments[0]==='portrait';
 const currentVersion=versions[0]===String(API_VERSION)||portraitRoute&&[PORTRAIT_VERSION,...LEGACY_PORTRAIT_VERSIONS].map(String).includes(versions[0]);
 url.searchParams.delete('v');
 if(versions.length && !currentVersion){
   sendJson(request,response,409,{error:{code:'api_version_mismatch',message:'A new version of the explorer is available.',apiVersion:API_VERSION}});
   return;
 }
 const endpoint=segments[0]||'';
 if(endpoint&&!apiEndpoints.has(endpoint))throw new HttpError(404,'not_found','The requested API endpoint does not exist.');
 const isSavedPost=segments.length===2&&endpoint==='insights'&&segments[1]==='saved';
 const allowsPost=isSavedPost||segments.length===2&&endpoint==='corpus'&&segments[1]==='search';
 if(request.method==='OPTIONS'){setCommonSecurityHeaders(response);response.statusCode=204;response.setHeader('Allow',allowsPost?'GET, HEAD, POST, OPTIONS':'GET, HEAD, OPTIONS');response.setHeader('Cache-Control','no-store');response.setHeader('CDN-Cache-Control','no-store');response.setHeader('Vary','Origin');response.end();return;}
 requireMethod(request,allowsPost?['GET','HEAD','POST']:['GET','HEAD']);
 if(!endpoint||endpoint==='healthz'&&segments.length===1){requireQuery(url.searchParams,[]);sendJson(request,response,200,{ok:true,service:'parliament-explorer',apiVersion:API_VERSION,...(!endpoint?{endpoints:[...apiEndpoints]}:{}),time:new Date().toISOString()});return;}
 if(endpoint==='plenary-live'&&segments.length===1){requireQuery(url.searchParams,[]);const live=await plenaryLive.snapshot();sendJson(request,response,200,live,currentVersion&&!request.headers.authorization?plenaryLiveCachePolicy(live):undefined);return;}
    const queryKeys={directory:['lang','retry'],profile:['lang'],portrait:['lang','size','f'],speeches:['lang','offset','catalogue','revision'],activities:['lang'],document:['lang','member'],speech:['lang'],'speech-transcript':['lang'],'source-record':['lang','url'],'motion-comparison':['lang','joint','stage']};
    if(Object.hasOwn(queryKeys,segments[0]))requireQuery(url.searchParams,queryKeys[segments[0]]);
    const language = odpLanguage(url.searchParams.get("lang") || "en");
    if (segments.length === 2 && segments[0] === "portrait") {
      const original = await odpPortrait(positiveId(segments[1]));
      const size = url.searchParams.get('size') ?? 'card', format = url.searchParams.get('f') ?? 'webp';
      if (!Object.hasOwn(PORTRAIT_SIZES, size) || !Object.hasOwn(PORTRAIT_FORMATS, format)) throw new HttpError(400, 'invalid_portrait_option', 'size must be card or thumb and f must be webp or avif.');
      // Unversioned, API-versioned and version 1 requests keep the original bytes.
      const image = ['2', String(PORTRAIT_VERSION)].includes(versions[0]) ? await portraitRenditions.get(original, {size, format}) : original;
      setCommonSecurityHeaders(response);
      const policy = request.headers.authorization ? {cacheControl: 'no-store', cdnCacheControl: 'no-store'} : portraitCachePolicy(image);
      const etag = `"${createHash('sha256').update(image.body).digest('base64url')}"`;
      response.setHeader("Content-Type", image.contentType);
      response.setHeader("Cache-Control", policy.cacheControl);
      response.setHeader("CDN-Cache-Control", currentVersion ? policy.cdnCacheControl : 'no-store');
      response.setHeader("Vary", "Origin");
      response.setHeader("ETag", etag);
      if (request.headers['if-none-match'] === etag) {
        response.statusCode = 304;
        response.removeHeader('Content-Type');
        response.end();
        return;
      }
      response.setHeader("Content-Length", image.body.length);
      response.statusCode = 200;
      response.end(request.method === "HEAD" ? undefined : image.body);
      return;
    }
    if(segments[0]==='document-image'&&segments.length===3){
      requireQuery(url.searchParams,[]);
      const image=await documentImage(segments[1],segments[2]);
      setCommonSecurityHeaders(response);response.setHeader('Content-Type',image.mime);
      const imagePolicy=documentImageCachePolicy(request);response.setHeader('Cache-Control',imagePolicy.cacheControl);response.setHeader('CDN-Cache-Control',imagePolicy.cdnCacheControl);
      const imageTag='"'+segments[2]+(image.rendition?'-'+image.rendition:'')+'"';
      response.setHeader('ETag',imageTag);
      response.setHeader('X-Document-SHA256',segments[1]);response.setHeader('X-Image-SHA256',segments[2]);
      if(matchesEtag(request.headers['if-none-match'],imageTag)){response.statusCode=304;response.removeHeader('Content-Type');response.end();return;}
      response.setHeader('Content-Length',image.body.length);
      response.end(request.method==='HEAD'?undefined:image.body);return;
    }
    if(segments[0]==='document-pages'&&segments.length===2){
      requireQuery(url.searchParams,['lang']);
      const pdf=await documentPages.query(segments[1],language);
      setCommonSecurityHeaders(response);response.setHeader('Content-Type','application/pdf');
      response.setHeader('Content-Disposition','inline');response.setHeader('Cache-Control','private, no-cache');response.setHeader('CDN-Cache-Control','no-store');
      response.setHeader('ETag','"'+pdf.sha256+'"');
      response.setHeader('X-Document-SHA256',pdf.sha256);response.setHeader('X-Document-Source',pdf.sourceUrl);response.setHeader('X-Document-Retrieved-At',pdf.fetchedAt);response.setHeader('Content-Language',pdf.language);
      if(matchesEtag(request.headers['if-none-match'],'"'+pdf.sha256+'"')){response.statusCode=304;response.removeHeader('Content-Type');response.removeHeader('Content-Disposition');response.end();return;}
      response.setHeader('Content-Length',pdf.body.length);
      response.end(request.method==='HEAD'?undefined:pdf.body);return;
    }
    let result;
    if(segments[0]==='source-record' && segments.length===1)result=await sourceRecord(url.searchParams.get('url'),language);
    else if(segments[0]==='motion-comparison' && segments.length===2) {
      result=await motionComparison(segments[1],url.searchParams.get('joint'),{stage:url.searchParams.get('stage') || 'original-joint',language});
    }
    else if(segments[0]==='motion-amendments' && segments.length===2) {
      const query=motionAmendmentsQuery(segments[1],url.searchParams);
      result=motionAmendmentsPage(activityIndex().store,query);
    }
    else if (segments[0] === 'vote-periods' && segments.length===1) {
      result=await votePeriods.query(url.searchParams);
    }
    else if(segments[0]==='member-attendance'&&segments.length===2) {
      result=await memberAttendance.query(positiveId(segments[1]),memberAttendanceQuery(url.searchParams));
    }
    else if (segments[0] === 'member-votes' && segments.length===2) {
      result=await memberVotes.query(positiveId(segments[1]),memberVotesQuery(url.searchParams));
    }
    else if (segments[0] === 'member-vote-record' && segments.length===2) {
      const query={...memberVoteRecordQuery(url.searchParams),language:memberVoteRecordLanguage(url.searchParams)};
      result=await memberVoteRecordService.query(positiveId(segments[1]),query);
    }
    else if (segments[0] === 'upcoming-votes' && segments.length===1) {
      result=await upcomingVotes(upcomingVotesQuery(url.searchParams),{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
    }
    else if (segments[0] === 'ballot-comparisons' && segments.length===1) {
      result=await ballotComparisons(upcomingVotesQuery(url.searchParams),{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
    }
    else if (segments[0] === 'decision-votes' && segments.length===2) {
      result=await decisionVotes(decisionVotesQuery(segments[1],url.searchParams),{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
    }
    else if(segments[0]==='commission-followups'&&segments.length===2) {
      result=await commissionFollowups.query(commissionFollowupsQuery(segments[1],url.searchParams),{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
    }
    else if (segments[0] === 'member-vote-explanations' && segments.length===2) {
      result=await memberVoteExplanations.query(positiveId(segments[1]),memberVoteExplanationsQuery(url.searchParams));
    }
    else if(segments[0]==='document-context'&&segments.length===2) {
      const passage=wantsDocumentPassage(url.searchParams),single=wantsDocumentProvision(url.searchParams);
      const {provision,...query}=single?documentProvisionQuery(segments[1],url.searchParams):passage?documentPassageQuery(segments[1],url.searchParams):documentContextQuery(segments[1],url.searchParams);
      result=await (query.finalText?amendmentFinalText:documentContext).query(query,{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
      if(single)result=documentProvisionReply(result,provision);
      else if(passage)result=documentPassageReply(result);
    }
    else if(segments[0]==='amendment-neighbours'&&segments.length===1) {
      const query=amendmentNeighboursQuery(url.searchParams);
      result=indexedRead(store=>amendmentNeighbours(store,query));
    }
    else if(segments[0]==='provisional-agreement'&&segments.length===2) {
      result=await provisionalAgreement.query(provisionalAgreementQuery(segments[1],url.searchParams),{store:process.env.ACTIVITY_INDEX_ENABLED==='true'?activityIndex().store:null});
    }
    else if (segments[0] === 'amendments' && (segments.length===1 || segments.length===2&&segments[1]==='failures')) {
      const failures=segments.length===2,query=amendmentQuery(url.searchParams,{failures});
      result=failures?indexedRead(store=>amendmentFailures(store,query)):await readAmendmentsPage(activityIndex().store,query,requestSignal());
    }
    else if (segments[0] === 'outside' && segments.length === 2) {
      const query=outsideQuery(url.searchParams);
      result=indexedRead(store=>segments[1]==='directory'?outsideDirectory(store,query):outsideSpeaker(store,segments[1],query));
    }
    else if (segments.length === 2 && segments[0] === 'insights' && segments[1] === 'procedure-progress') {
      result=await official().progress.query(procedureProgressQuery(url.searchParams));
    }
    else if (segments.length === 2 && segments[0] === 'hemicycle') {
      requireQuery(url.searchParams,[]);
      let store=null;try{store=activityIndex().store;}catch{/* Without the index the source is read directly. */}
      result=await hemicycleResponse(segments[1],{store});
      sendJson(request,response,200,result,hemicycleCachePolicy({versioned:currentVersion,authorised:Boolean(request.headers.authorization)}));
      return;
    }
    else if (segments.length === 1 && segments[0] === 'voting-lists') {
      result=votingListsResponse(activityIndex().store,url.searchParams);
    }
    else if (segments.length === 2 && segments[0] === 'insights' && segments[1] === 'press-releases') {
      const query=pressMentionsQuery(url.searchParams);
      pressMentions??=new PressMentions(activityIndex().press,official().sources);
      result=await pressMentions.query(query);
    }
    else if (segments.length===2 && ((segments[0]==='topics'&&['search','overview','detail','story-facts'].includes(segments[1]))||(segments[0]==='insights'&&segments[1]==='record-topics'))) {
      result=await readTopics(activityIndex().store.filename,segments[0]==='topics'?segments[1]:'records',url.searchParams,{pressFilename:activityIndex().press.filename,store:activityIndex().store});
    }
    else if (segments.length === 2 && segments[0] === 'insights' && segments[1] === 'group-voices') {
      result=await readTopics(activityIndex().store.filename,'group-voices',url.searchParams);
    }
    else if (segments.length===2 && segments[0]==='insights' && segments[1]==='following-dossiers') {
      result=followingDossiers(activityIndex().store,url.searchParams);
      const cacheControl=request.headers.authorization?'no-store':'public, max-age=3600';
      sendJson(request,response,200,result,{cacheControl,cdnCacheControl:currentVersion?cacheControl:'no-store'});
      return;
    }
    else if (segments.length === 2 && segments[0] === 'insights' && ['following-status','following-manifest','following-member','following-membership','following-groups','group-history'].includes(segments[1])) {
      const reply=followingResponse(activityIndex().store,segments[1],url.searchParams);
      const cacheControl=request.headers.authorization?'no-store':reply.cacheControl||'no-store';
      sendJson(request,response,reply.status,reply.body,{cacheControl,cdnCacheControl:currentVersion?cacheControl:'no-store'});
      return;
    }
    else if (isSavedPost && request.method==='POST') {
      requireQuery(url.searchParams,['lang']);
      const body=await jsonRequestBody(request,{limit:8192,subject:'saved questions',size:'8 KiB'});
      requestSignal()?.throwIfAborted();
      const selection=savedPostQuery(url.searchParams,body);
      result=savedStates(activityIndex().store,selection);
      result.followups=await corpusFollowups(selection.questions,selection.language,result.coverage.servingGeneration);
    }
    else if (segments.length === 2 && segments[0] === 'insights') {
      insightService ??= createInsights(activityIndex().store,{officialSources:official().sources,eurovocCatalog:official().catalog});
      result = await insightService.query(segments[1], url.searchParams);
    }
    else if (segments.length === 1 && segments[0] === 'references') result = await official().references.query(referencesQuery(url.searchParams));
    // Dossier summaries for reading references do not depend on the activity index.
    else if (segments.length === 1 && segments[0] === 'reference-summary') result = await official().procedures.query({...procedureContextQuery(url.searchParams),order:REFERENCE_SUMMARY_ORDER});
    else if (segments.length === 2 && segments[0] === 'activity-index' && segments[1] === 'status') {
      if ([...url.searchParams.keys()].some(key => key!=='lang' || url.searchParams.getAll(key).length!==1)) throw new HttpError(400,'invalid_query','Unsupported or repeated status query parameter.');
      result = activityIndexStatus();
    }
    else if (segments.length === 2 && segments[0] === 'corpus' && segments[1] === 'status') {
      if ([...url.searchParams.keys()].some(key => key!=='lang' || url.searchParams.getAll(key).length!==1)) throw new HttpError(400,'invalid_query','Unsupported or repeated status query parameter.');
      result = await corpusStatus();
    }
    else if (segments.length === 2 && segments[0] === 'corpus' && segments[1] === 'search') {
      const allowed = new Set(['lang','q','kind','kinds','text-lang','member','country','addressee','from','to','limit','offset','group','date-basis','sort','source-ids']);
      if ([...url.searchParams.keys()].some(key => !allowed.has(key) || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400,'invalid_query','Unsupported or repeated search query parameter.');
      if(request.method==='POST') {
        requireQuery(url.searchParams,['lang']);
        const body=await jsonRequestBody(request);
        requestSignal()?.throwIfAborted();
        result=await corpusSearch(corpusSearchOptions({uiLanguage:language,...body}));
      } else {
      const value = name => url.searchParams.get(name);
      const integer = (name,fallback,max,min=0) => {
        const text=value(name) ?? String(fallback), number=Number(text);
        if (!/^(0|[1-9]\d*)$/.test(text) || number>max || number<min) throw new HttpError(400,'invalid_query',`Invalid ${name}.`);
        return number;
      };
      result = await corpusSearch(corpusSearchOptions({query:value('q'),kind:value('kind'),kinds:value('kinds')===null?null:value('kinds').split(','),language:value('text-lang'),uiLanguage:language,
        member:value('member')===null?null:positiveId(value('member')),country:value('country'),addressee:value('addressee'),from:value('from'),to:value('to'),group:value('group'),dateBasis:value('date-basis'),sort:value('sort'),
        sourceIds:value('source-ids')===null?null:value('source-ids')===''?[]:value('source-ids').split(','),limit:integer('limit',20,CORPUS_LIMITS.searchLimit,1),offset:integer('offset',0,CORPUS_LIMITS.searchOffset)}));
      }
    }
    else if (segments.length === 2 && segments[0] === 'corpus' && segments[1] === 'text') {
      requireQuery(url.searchParams,['lang','source-id','source-key','q']);
      const sourceId=url.searchParams.get('source-id'),sourceKey=url.searchParams.get('source-key');
      if(!/^[A-Z0-9-]{1,100}$/.test(sourceId||''))throw new HttpError(400,'invalid_source_id','Use an exact source identifier.');
      if(typeof sourceKey!=='string'||!sourceKey||sourceKey.length>200||/[\u0000-\u001f\u007f]/.test(sourceKey))throw new HttpError(400,'invalid_source_key','Use the exact source key from a corpus search result.');
      const query=url.searchParams.get('q');
      if(query!==null&&!corpusQuery(query))throw new HttpError(400,'invalid_query','Use bounded words or quoted phrases for text highlighting.');
      result=await corpusText({sourceId,sourceKey,query});
    }
    else if (segments.length === 2 && segments[0] === 'latest-activities') {
      const allowed = new Set(['lang','category','limit','offset','source-id']);
      if ([...url.searchParams.keys()].some(key => !allowed.has(key) || url.searchParams.getAll(key).length !== 1)) throw new HttpError(400,'invalid_query','Unsupported or repeated activity query parameter.');
      const integer = (name,fallback,max) => {
        const text=url.searchParams.get(name) ?? String(fallback);
        const value=Number(text);
        if (!/^(0|[1-9]\d*)$/.test(text) || !Number.isSafeInteger(value) || value>max || name==='limit' && value<1) throw new HttpError(400,'invalid_query',`Invalid ${name}.`);
        return value;
      };
      const category=url.searchParams.get('category');
      if(category!==null && !Object.hasOwn(CATEGORIES,category))throw new HttpError(400,'invalid_category','Unknown activity category.');
      const sourceId=url.searchParams.get('source-id');
      if(sourceId!==null && !/^[A-Z0-9-]{1,100}$/.test(sourceId))throw new HttpError(400,'invalid_source_id','Invalid source identifier.');
      result=indexedRead(store=>questionStatuses(store,latestActivities(positiveId(segments[1]),{language,category,sourceId,limit:integer('limit',10,50),offset:integer('offset',0,1000000)})));
    }
    else if (segments.length === 2 && segments[0] === 'speech-context') {
      requireQuery(url.searchParams,['lang']);
      if(!/^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]{1,80}$/.test(segments[1]))throw new HttpError(400,'invalid_speech','Invalid speech identifier.');
      result=await interventions.context(segments[1]);
    }
    else if (segments.length === 2 && segments[0] === 'speech-statistics') {
      requireQuery(url.searchParams,['lang','page']);
      const page=url.searchParams.get('page')||'0';
      if(!/^(0|[1-9]\d?)$/.test(page)||Number(page)>=INTERVENTION_LIMITS.memberPages)throw new HttpError(400,'invalid_page','Invalid statistics page.');
      result=await interventions.member(positiveId(segments[1]),Number(page));
    }
    else if (segments.length === 2 && segments[0] === 'speech-media') {
      if (!/^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]{1,80}$/.test(segments[1])) throw new HttpError(400,'invalid_speech','Invalid speech identifier.');
      if ([...url.searchParams.keys()].some(key => !['lang','audio'].includes(key) || url.searchParams.getAll(key).length!==1)) throw new HttpError(400,'invalid_query','Unsupported or repeated media query parameter.');
      const audio=url.searchParams.get('audio');
      if (audio!==null && audio!=='or') throw new HttpError(400,'invalid_audio','Use audio=or for explicitly selected original audio; otherwise the interface language is requested.');
      result=await speechMedia(segments[1],language,audio || language);
    }
    else if (segments.length === 1 && segments[0] === "directory") {
      const retry=url.searchParams.get('retry');
      if (retry!==null && retry!=='committee-details') throw new HttpError(400,'invalid_retry','Unsupported directory retry.');
      const requestedLang=url.searchParams.has('lang') ? language : null;
      result = await odpDirectory({retryCommitteeDetails:retry==='committee-details',lang:requestedLang});
    }
    else if (segments.length === 2 && segments[0] === "profile") result = await odpProfileWithMemberships(positiveId(segments[1]));
    else if (segments.length === 2 && segments[0] === "activities") result = await recentActivities(positiveId(segments[1]), language);
    else if (segments.length === 2 && segments[0] === "document" && /^[A-Z0-9-]{1,100}$/.test(segments[1])) result = await activityDocument(segments[1], url.searchParams.has("member")?positiveId(url.searchParams.get("member")):null, language);
    else if (segments.length === 2 && segments[0] === "speeches") {
      const rawOffset=url.searchParams.get('offset') ?? '0';
      const offset = Number(rawOffset);
      if (!/^(0|[1-9][0-9]*)$/.test(rawOffset) || !Number.isInteger(offset) || offset < 0 || offset > 10000) throw new HttpError(400, "invalid_offset", "Invalid speech page.");
      result = await odpSpeeches(positiveId(segments[1]), language, offset, {catalogue:url.searchParams.get('catalogue'),revision:url.searchParams.get('revision')});
    } else if (segments.length === 2 && segments[0] === "speech-transcript" && /^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]+$/.test(segments[1])) result = await speechTranscript(segments[1], language);
    else if (segments.length === 2 && segments[0] === "speech" && /^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]+$/.test(segments[1])) result = await odpSpeech(segments[1], language);
    else throw new HttpError(404, "not_found", "Unknown explorer endpoint.");
    const policy=apiCachePolicy(request, url, result);
    sendJson(request, response, 200, result, {...policy,...(segments[0]==='member-votes'&&result?.pagination?.mode==='period'?{responseLimitBytes:MEMBER_VOTES_PERIOD_RESPONSE_BYTES}:{}),...(!currentVersion?{cdnCacheControl:'no-store'}:{})});
    return;
}
const SLOW_REQUEST_MS=1000,MIB=1024*1024;
// One line per API request that took SLOW_REQUEST_MS or more, written after the response is sent or failed.
// It complements [request-budget], which fires only for timeouts and adds upstream and event-loop state;
// a timed-out request appears in both, and this line alone gives the full count of slow requests.
// mainCpuMs covers this thread only (process.cpuUsage() would include the writer threads); memory deltas are
// process-wide. Both include any requests served concurrently. status is null when no response was sent.
// Older Node 22 and 24 releases that package.json admits lack process.threadCpuUsage; mainCpuMs is null there.
const threadCpu=typeof process.threadCpuUsage==='function'?previous=>process.threadCpuUsage(previous):()=>null;
function logSlowRequest(response,route,started,cpuStart,memoryStart) {
  const elapsedMs=Math.round(performance.now()-started);
  if(elapsedMs<SLOW_REQUEST_MS)return;
  const cpu=threadCpu(cpuStart||undefined),memory=process.memoryUsage();
  collectAfterBurst({heapGrowth:memory.heapUsed-memoryStart.heapUsed,rssGrowth:memory.rss-memoryStart.rss});
  console.warn('[request-slow]',JSON.stringify({route,status:response.headersSent?response.statusCode:null,elapsedMs,mainCpuMs:cpu?Math.round((cpu.user+cpu.system)/1000):null,rssDeltaMiB:Math.round((memory.rss-memoryStart.rss)/MIB),heapDeltaMiB:Math.round((memory.heapUsed-memoryStart.heapUsed)/MIB)}));
}
export async function handleRequest(request, response) {
  const started=performance.now(),eventLoop=performance.eventLoopUtilization();let route='/',cpuStart=null,memoryStart=null;
  const requestId=randomUUID();
  response.setHeader('X-Request-Id',requestId);
  response.explorerStartedAt=started;
  try {
    const url = parseRequestTarget(request);
    route=url.pathname;
    const apiPrefix = apiPrefixOf(url);
    if (apiPrefix) {
      cpuStart=threadCpu();memoryStart=process.memoryUsage();
      const budget=createRequestBudget(requestBudgetMs(url,apiPrefix));
      const closed=()=>{if(!response.writableEnded)budget.abort(cancelledRequest());};
      response.once('close',closed);
      try {await runWithRequestSignal(budget.signal,()=>waitForRequest(handleApi(request,response,url,apiPrefix)));}
      finally {budget.dispose();response.removeListener('close',closed);}
      return;
    }

    if (url.pathname === "/healthz") {
      cpuStart=threadCpu();memoryStart=process.memoryUsage();
      url.pathname = `${apiPrefixes.at(-1)}/healthz`;
      await handleApi(request, response, url, apiPrefixes.at(-1));
      return;
    }

    if (await serveStatic(request, response, url)) {
      return;
    }
    throw new HttpError(404, "not_found", "The requested resource does not exist");
  } catch (error) {
    if(!request.url?.startsWith('/api/client-errors')&&error.code!=='request_cancelled')errorLog.write(serverErrorEvent(request,error,{requestId,elapsedMs:Math.round(performance.now()-started)}));
    if(error.code==='request_timeout')console.warn('[request-budget]',JSON.stringify({code:error.code,route,elapsedMs:Math.round(performance.now()-started),...(process.env.EXPLORER_PROCESS_ROLE==='api'?{role:'api'}:{upstream:upstreamStatus(),odpHeaders:odpHeaderStatus()}),eventLoopDelay:eventLoopDelay?.snapshot(),eventLoopUtilization:performance.eventLoopUtilization(eventLoop).utilization}));
    if(response.destroyed||response.writableEnded)return;
    if (!response.headersSent) {
      sendError(request, response, error);
    } else if (!response.writableEnded) {
      response.destroy();
    }
  } finally {
    if(memoryStart)logSlowRequest(response,route,started,cpuStart,memoryStart);
  }
}

export const server = http.createServer(handleRequest);

server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 1000;

// Many ordinary requests leave garbage that no single burst accounts for.
// Health probes arrive every 30 s and would otherwise never leave the thread quiet.
const healthProbe=request=>/^\/(?:api\/)?healthz(?:\?|$)/.test(request.url||'');
const watchHttpHeap=()=>watchServerHeap(server,{ignore:healthProbe,onCollect:({pauseMs,beforeBytes,afterBytes,committedBeforeBytes,committedAfterBytes})=>
  console.warn('[heap-release]',JSON.stringify({pauseMs:Math.round(pauseMs),heapUsedBeforeMiB:Math.round(beforeBytes/MIB),heapUsedAfterMiB:Math.round(afterBytes/MIB),heapTotalBeforeMiB:Math.round(committedBeforeBytes/MIB),heapTotalAfterMiB:Math.round(committedAfterBytes/MIB)}))});
export function startServer() {
  eventLoopDelay ??= measureEventLoopDelay();
  server.once('close',()=>{eventLoopDelay?.stop();eventLoopDelay=undefined;});
  watchHttpHeap();
  server.listen(config.port, config.host, () => {
    console.log(`[parliament-explorer] listening on http://${config.host}:${config.port}`);
  });
}

let shuttingDown=false;
function shutDown(signal) {
  if(shuttingDown)return;
  shuttingDown=true;
  void stopWriters().catch(error=>console.error('[source-writers]',error.message));
  stopQuietWarmups();
  stopBodyWarmup();
  stopPlenaryWarmup();
  stopMonitoring();
  console.log(`[parliament-explorer] received ${signal}; shutting down`);
  const forceTimer = setTimeout(() => {
    process.exitCode = 1;
    server.closeAllConnections();
  }, 5000);
  forceTimer.unref();
  server.close((error) => {
    clearTimeout(forceTimer);
    process.exitCode = error ? 1 : 0;
    // The IPC channel of a split API process would keep it alive.
    if(process.connected)process.disconnect();
  });
}

// Publications arrive from the writer: in this process in single mode, over IPC from the front in split mode.
let publishedGeneration;
function handlePublication(message) {
  // Cache keys and Following/amendment readiness are read from committed
  // WAL snapshots. A new generation also wakes the existing warm-up hook.
  if(message.source==='activity')warmTopicOverviews(activityIndex().store);
  if(message.source==='activity'&&message.revision.active!==publishedGeneration){
    publishedGeneration=message.revision.active;
    if(publishedGeneration)stopPlenaryWarmup.wake?.();
  }
}
function startWarmups() {
  if(booleanFromEnvironment('ACTIVITY_INDEX_ENABLED'))warmTopicOverviews(activityIndex().store);
}
function startBackgroundWarmups() {
  stopBodyWarmup = startCorporateBodyWarmup();
  stopPlenaryWarmup = startPlenaryWarmup(async()=>{
    insightService ??= createInsights(activityIndex().store,{officialSources:official().sources,eurovocCatalog:official().catalog});
    return insightService.warmPlenary();
  });
}

export function runServer() {
  useActivityIndexReader();useCorpusReader();
  try {prepareStartupIndexes();}
  catch(error){console.error('[index-prepare]',error.message);process.exit(1);}
  server.on("error", (error) => {
    console.error(`[parliament-explorer] server error: ${error.message}`);
    process.exitCode = 1;
  });
  process.on("SIGINT", () => shutDown("SIGINT"));
  process.on("SIGTERM", () => shutDown("SIGTERM"));
  server.once('listening',()=>{
    stopMonitoring=startOdpMonitoring();
    startWarmups();
    stopWriters = startSourceWriters({onPublication:handlePublication});
    startBackgroundWarmups();
  });
  startServer();
}

// The API process of a split deployment (see front.mjs). It serves visitors from
// read-only stores. Upstream admission, source retention, writer hints and the
// error log go over IPC to the front, which owns the queue, the writer and the log.
export function runApiProcess() {
  const control=ipcPort(process,'control');
  setUpstreamBridge(new UpstreamRpcClient(ipcPort(process,'upstream'),{defaultPriority:'interactive'}));
  setRetentionForwarder(retentionClient(ipcPort(process,'retention')).send);
  errorLog.write=event=>control.postMessage({type:'error-event',event})||true;
  useActivityIndexReader();useCorpusReader();
  if(booleanFromEnvironment('ACTIVITY_INDEX_ENABLED')||booleanFromEnvironment('CORPUS_ENABLED')){
    const hints=ipcPort(process,'hints');
    forwardSittingSnapshotHints(hints);forwardOfficialHints(hints);forwardDocumentBodyHints(hints);
  }
  control.on('message',message=>{
    if(message?.type==='publication')handlePublication(message.message);
    else if(message?.type==='shutdown')shutDown('shutdown');
  });
  server.on('error',error=>{
    console.error(`[parliament-explorer] api server error: ${error.message}`);
    process.exit(1);
  });
  process.on('SIGINT',()=>shutDown('SIGINT'));
  process.on('SIGTERM',()=>shutDown('SIGTERM'));
  // The front is the only client; without it this process has no purpose.
  process.on('disconnect',()=>shutDown('disconnect'));
  server.once('listening',()=>{
    // The front starts this process for a visitor, often with a burst of requests behind them.
    stopQuietWarmups=afterServerQuiet(server,()=>{startWarmups();startBackgroundWarmups();},{ignore:healthProbe});
    control.postMessage({type:'listening',port:server.address().port});
  });
  eventLoopDelay ??= measureEventLoopDelay();
  server.once('close',()=>{eventLoopDelay?.stop();eventLoopDelay=undefined;});
  watchHttpHeap();
  server.listen(0,'127.0.0.1');
}

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) runServer();
