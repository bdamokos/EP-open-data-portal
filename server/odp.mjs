import {speechSearchPage} from './speech-search-page.mjs';
import {backfillContext,checkBackfillCapacity} from './base-source-backfill-context.mjs';
import {retainBaseObservation} from './base-source-store.mjs';
import {retainedSpeechPage} from './corpus-speeches.mjs';
import {organizationMembershipSnapshot,organizationMembershipStatus} from './organization-memberships.mjs';
import { HttpError } from "./http-utils.mjs";
import {createReadStream} from "node:fs";
import {readFile,writeFile,unlink,stat} from "node:fs/promises";
import {writeCacheFile} from './cache-publication.mjs';
import {CacheDiskBudget} from './cache-disk-budget.mjs';
import {agendaFreshMs,agendaSettledAfter} from './plenary-cache-policy.mjs';
import path from "node:path";
import { createHash,randomUUID } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { transcriptLanguage } from "./transcript-language.mjs";
import {retryAfterSeconds} from './upstream-queue.mjs';
import {ODP_RATE_LIMIT,createUpstreamServices,adoptUpstreamServices} from './upstream-services.mjs';
import {speechSpeakerDetails} from './speech-speakers.mjs';
import {SpeakerIdentities} from './speaker-identity.mjs';
import {PortraitCache} from './portrait-cache.mjs';
import {admit as admitMemory,touch as touchMemory,release as releaseMemory} from './memory-budget.mjs';
import {createCommitteeMembershipReader} from './committee-memberships.mjs';
import {parliamentaryService} from './parliamentary-service.mjs';
import {profileMemberships,createProfileMembershipReader,reference} from './profile-memberships.mjs';
import {requestSignal,runWithRequestSignal,waitForRequest,cancelledRequest,createRequestBudget,sharedRequest,isLocalRequestFailure} from './request-budget.mjs';
import {userAgent} from './user-agent.mjs';
import {allowedLanguages,speechSummary,chooseTranscript} from './speech-summary.mjs';
import {compareMembers} from '../src/memberOrder.mjs';
import {sourceGender} from './gender.mjs';

export const ODP_BASE = "https://data.europarl.europa.eu/api/v2";
const TTL = 6 * 60 * 60 * 1000;
const MAX_SOURCE_BYTES = 12 * 1024 * 1024;
// JSON number normalization can expand a valid wire value (1e20 becomes 21 digits).
const MAX_DISK_RECORD_BYTES = 6 * MAX_SOURCE_BYTES + 64 * 1024;
const MAX_CACHE_ENTRIES = 1800;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const cache = new Map();
// Retain only small, exact-ID body bounds observed through the normal source
// cache. No extra source requests and no family/successor expansion.
const knownOrganizationBodies=new Map();
// The built directory members. One value only, replaced whole: see directoryMembers.
let memberProjection=null;
// A body affects a built membership only through whether its dates leave the projected
// day open, closed or unknown; a membership open on that day shows which.
function organizationBoundsChanged(id,before,after) {
  if(!memberProjection?.organizations.has(id))return;
  const {day}=memberProjection,status=temporal=>organizationMembershipStatus({start:day,end:null},day,{temporal});
  if(status(before)!==status(after))memberProjection=null;
}
function rememberOrganizationBody(key,record) {
  const match=key.match(/^https:\/\/data\.europarl\.europa\.eu\/api\/v2\/corporate-bodies\/([1-9]\d*|ep-[1-9]\d*)\?/);
  if(!match||record.payload?.data?.length!==1)return;
  const id=match[1],body=record.payload.data[0];
  if(reference(body?.id).replace(/^https:\/\/data\.europarl\.europa\.eu\//,'')!=='org/'+id||String(body.identifier)!==id)return;
  const prior=knownOrganizationBodies.get(id);
  if(prior&&prior.fetchedAt>record.fetchedAt)return;
  knownOrganizationBodies.delete(id);
  knownOrganizationBodies.set(id,{temporal:body.temporal,fetchedAt:record.fetchedAt});
  organizationBoundsChanged(id,prior?.temporal,body.temporal);
  if(knownOrganizationBodies.size>MAX_CACHE_ENTRIES) {
    const [oldest,{temporal}]=knownOrganizationBodies.entries().next().value;
    knownOrganizationBodies.delete(oldest);
    organizationBoundsChanged(oldest,temporal,undefined);
  }
}
let cacheBytes = 0;
const pending = new Map();
const {observations,localSourceQueue,assertUpstreamSource,upstreamPortServices,upstreamStatus,odpObservations,odpHeaderStatus,startOdpMonitoring:startUpstreamMonitoring}=adoptUpstreamServices(createUpstreamServices());
// The HTTP thread's monitor also reports this thread's response cache (a split front has none).
const startOdpMonitoring=options=>startUpstreamMonitoring({...options,details:()=>({cache:odpCacheStatus()})});
export {ODP_RATE_LIMIT,upstreamPortServices,upstreamStatus,odpObservations,odpHeaderStatus,startOdpMonitoring};
let upstreamBridge;
export function setUpstreamBridge(bridge){upstreamBridge=bridge;}
export const observedOdpFetch=(url,options)=>(upstreamBridge||observations).fetch(url,options);
// Each thread that loads this module has its own memory cache.
export const odpCacheStatus=()=>({entries:cache.size,bytes:cacheBytes});
function sourceQueue(source,options) {
  if(!upstreamBridge)return localSourceQueue(source,options);
  assertUpstreamSource(source);
  return upstreamBridge.queue(source);
}
const refreshFailures = new Map();
const cacheDir = process.env.ODP_CACHE_DIR;
// Agenda warming must not grow the general source directory indefinitely.
const agendaDirectory=cacheDir&&path.join(cacheDir,'plenary-agendas-v1');
const agendaBudget=agendaDirectory&&new CacheDiskBudget(agendaDirectory,{maxBytes:32*1024*1024,maxEntries:160,pattern:/^[a-f0-9]{64}\.json$/,onRemove:sourceFileRemoved});
const plenaryDirectory=cacheDir&&path.join(cacheDir,'plenary-sources-v1');
// Raw detail and speech pages share one budget across successive warm-up weeks.
const plenaryBudget=plenaryDirectory&&new CacheDiskBudget(plenaryDirectory,{maxBytes:128*1024*1024,maxEntries:1800,pattern:/^[a-f0-9]{64}\.json$/,onRemove:sourceFileRemoved});
const isAgendaKey=key=>/^\/api\/v2\/meetings\/MTG-PL-\d{4}-\d{2}-\d{2}\/foreseen-activities$/.test(new URL(key).pathname);
let agendaRevision='initial',agendaRevisionLoaded,agendaRevisionDirty=false,agendaMarkerSaved=false,agendaPendingOverflow=false,agendaPublications=Promise.resolve();
// Bound failed-publication bookkeeping; overflow keeps views memory-only until restart.
const agendaPendingSources=new Set();
async function saveAgendaRevision(value) {
  if(!agendaDirectory)return true;
  try {return await writeCacheFile(path.join(agendaDirectory,'revision.json'),JSON.stringify(value),{signal:null});}
  catch(error){console.warn('[agenda-cache-revision]',error.code||error.name);return false;}
}
async function settleAgendaRevision() {
  if(agendaPendingSources.size||agendaPendingOverflow)return;
  // Never make a memory-only view key durable, even after recovery.
  const revision=randomUUID();
  if(await saveAgendaRevision({revision})) {
    agendaRevision=revision;agendaRevisionDirty=false;agendaMarkerSaved=false;
  }
}
async function loadAgendaRevision() {
  agendaRevisionLoaded??=(async()=>{
    if(!agendaDirectory)return;
    try {
      const saved=JSON.parse(await readFile(path.join(agendaDirectory,'revision.json'),'utf8'));
      if(/^[a-f0-9-]{36}$/.test(saved.revision)) {
        if(saved.pending) {
          // An interrupted publication may have changed only some raw files.
          // Start a new view namespace for the bytes actually retained now.
          agendaRevision=randomUUID();agendaRevisionDirty=true;agendaMarkerSaved=true;
          await settleAgendaRevision();
        }else agendaRevision=saved.revision;
      }
    }catch{}
  })();
  await agendaRevisionLoaded;
}
export async function agendaCacheRevision() {
  await loadAgendaRevision();await agendaPublications;return agendaRevision;
}
export async function agendaCacheRevisionIsDurable(revision) {
  return await agendaCacheRevision()===revision&&!agendaRevisionDirty;
}
function publishAgenda(record,publish) {
  const job=agendaPublications.then(async()=>{
    await loadAgendaRevision();
    const previous=newestSource(record.url,await readDiskSource(record.url));
    if(!previous||JSON.stringify(previous.payload)!==JSON.stringify(record.payload)) {
      agendaRevision=randomUUID();
      agendaRevisionDirty=true;
      if(agendaPendingSources.size<MAX_CACHE_ENTRIES)agendaPendingSources.add(record.url);
      else if(!agendaPendingSources.has(record.url))agendaPendingOverflow=true;
    }
    if(agendaRevisionDirty&&!agendaMarkerSaved) {
      // Invalidate old disk views before changing any raw bytes. The pending
      // marker is never used as an in-memory view key or a committed revision.
      agendaMarkerSaved=await saveAgendaRevision({revision:randomUUID(),pending:true});
    }
    const published=await publish(!agendaRevisionDirty||agendaMarkerSaved);
    if(published)agendaPendingSources.delete(record.url);
    // Another agenda cannot make an earlier memory-only correction durable.
    // Its own unchanged or changed retry must first publish that source.
    if(agendaRevisionDirty&&published)await settleAgendaRevision();
  });
  agendaPublications=job.catch(()=>{});return job;
}
export function odpLanguage(value) {
  if (!allowedLanguages.has(value))
    throw new HttpError(
      400,
      "invalid_language",
      "Choose a supported interface language.",
    );
  return value;
}
export async function boundedUpstream(operation, {source='odp',priority=backfillContext()?'background':'interactive',signal=priority==='background'?undefined:requestSignal(),backgroundRank=backfillContext()?1:0}={}) {
  const queue=sourceQueue(source,{backgroundRank});
  return queue.run(operation,{priority,signal,backgroundRank});
}
export function backoffUpstream(seconds,{source='odp'}={}) {
  sourceQueue(source).backoff(seconds);
}
export function upstreamResponseError(response,{source='odp'}={}) {
  sourceQueue(source).recordResponse?.(response.status??response.statusCode);
  if(![429,503].includes(response.status??response.statusCode))return null;
  const seconds=retryAfterSeconds(response.headers?.get?response.headers.get('retry-after'):response.headers?.['retry-after']);
  backoffUpstream(seconds,{source});
  return Object.assign(new HttpError(503,'upstream_busy','The public source is temporarily limiting requests. Please try again after the pause.'),{retryAfter:seconds,retryAt:Date.now()+seconds*1000});
}
const firstString = (value) =>
  typeof value === "string"
    ? value
    : Array.isArray(value)
      ? value.find((x) => typeof x === "string") || ""
      : "";
function filename(key,cacheGroup=null) {
  return path.join(
    isAgendaKey(key)?agendaDirectory:cacheGroup==='plenary'?plenaryDirectory:cacheDir,
    createHash("sha256").update(key).digest("hex") + ".json",
  );
}
// Records loaded from disk and upstream share this in-memory budget.
// A record whose file is on disk also joins the thread's shared memory budget,
// so evicting it falls back to that same file. Bounded plenary and agenda
// directories report removed files; their records leave the shared budget and
// stay under this cache's own limits.
const memoryOwner={budgetRefs:new Map(),drop(key){const held=cache.get(key);if(held){cacheBytes-=held.bytes;cache.delete(key);}}};
const budgetFiles=new Map();
function admitSource(key,record) {
  const held=cache.get(key);
  if(!cacheDir||held?.record!==record||held.bytes>MAX_DISK_RECORD_BYTES)return;
  admitMemory(memoryOwner,key,held.bytes);
  if(isAgendaKey(key)||held.cacheGroup==='plenary')budgetFiles.set(path.basename(filename(key)),key);
}
function sourceFileRemoved(name) {
  const key=budgetFiles.get(name);
  if(key!==undefined){budgetFiles.delete(name);releaseMemory(memoryOwner,key);}
}
// Background reads leave recency alone: memory keeps what visitors read.
function heldSource(key,touch=true) {
  const held=cache.get(key);
  if(held&&touch)touchMemory(memoryOwner,key);
  return held;
}
function rememberSource(key, record, serialized = JSON.stringify(record),cacheGroup=null) {
  rememberOrganizationBody(key,record);
  const bytes = Buffer.byteLength(serialized);
  const previous = cache.get(key);
  if (previous) {
    cacheBytes -= previous.bytes;
    cache.delete(key);
    releaseMemory(memoryOwner,key);
  }
  if (bytes > MAX_CACHE_BYTES) return;
  cache.set(key, {record, bytes,cacheGroup});
  cacheBytes += bytes;
  while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
    const oldest = cache.keys().next().value;
    cacheBytes -= cache.get(oldest).bytes;
    cache.delete(oldest);
    releaseMemory(memoryOwner,oldest);
  }
}
// Single reads and batch seeds may publish the same key concurrently. Each
// key's compare-and-publish runs alone and compares against the record on
// disk, so an older record never replaces a newer one in memory or on disk.
const sourceLocks = new Map();
function withSourceLock(key, operation) {
  const prior = sourceLocks.get(key);
  const run = (async () => { await prior; return operation(); })();
  const settled = run.catch(() => {});
  sourceLocks.set(key, settled);
  void settled.finally(() => {if (sourceLocks.get(key) === settled) sourceLocks.delete(key);});
  return run;
}
async function readDiskSource(key, signal) {
  if (!cacheDir) return null;
  try {
    const record = JSON.parse((await readSourceFile(key, signal)).raw);
    return record.url === key && Number.isFinite(record.fetchedAt) && Array.isArray(record.payload?.data) ? record : null;
  } catch { signal?.throwIfAborted(); return null; }
}
async function readSourceFile(key,signal) {
  const names=isAgendaKey(key)?[{file:filename(key),cacheGroup:null}]:[{file:filename(key,'plenary'),cacheGroup:'plenary'},{file:filename(key),cacheGroup:null}];
  if(isAgendaKey(key))names.push({file:path.join(cacheDir,createHash('sha256').update(key).digest('hex')+'.json'),cacheGroup:null});
  const legacy=Buffer.from(key).toString('base64url')+'.json';
  if(legacy.length<=255)names.push({file:path.join(cacheDir,legacy),cacheGroup:null});
  for(const {file,cacheGroup} of names) {
    try {return {raw:await readSourceRecord(file,signal),cacheGroup};}
    catch{signal?.throwIfAborted();}
  }
  throw new Error('Source record is not retained.');
}
// The latest of the memory record and a record just read from disk. Memory may
// have advanced while the disk read was pending.
function newestSource(key, record) {
  const held = cache.get(key)?.record;
  return held && (!record || held.fetchedAt >= record.fetchedAt) ? held : record;
}
// Inside a lock the write itself is never cancelled: the lock is released only
// once the file is published, and a cancelled caller merely stops waiting.
const publishLocked = async (key, serialized,cacheGroup=null) => {
  try {
    const file=filename(key,cacheGroup);
    const published=await writeCacheFile(file,serialized,{signal:null});
    if(published&&isAgendaKey(key))await agendaBudget.saved(path.basename(file),Buffer.byteLength(serialized));
    else if(published&&cacheGroup==='plenary')await plenaryBudget.saved(path.basename(file),Buffer.byteLength(serialized));
    if(published&&(isAgendaKey(key)||cacheGroup==='plenary'))return (await stat(file)).isFile();
    return published;
  }catch{return false;/* Available source data survives a failed reproducible disk write. */}
};
function publishSourceFile(key, record, serialized, signal,cacheGroup=null) {
  return waitForRequest(withSourceLock(key, async () => {
    const disk = await readDiskSource(key, signal);
    if(signal?.aborted)return false;
    if(disk&&disk.fetchedAt>=record.fetchedAt)return JSON.stringify(disk.payload)===JSON.stringify(record.payload);
    if(isAgendaKey(key)||cacheGroup==='plenary') {
      const legacy=Buffer.from(key).toString('base64url')+'.json';
      const old=[path.join(cacheDir,createHash('sha256').update(key).digest('hex')+'.json'),...(legacy.length<=255?[path.join(cacheDir,legacy)]:[])];
      try {
        // Migrate the retained observation before removing aliases. If cleanup
        // or the fresh write fails, it remains available across a restart.
        const preserved=async()=>{
          try {
            const saved=JSON.parse(await readSourceRecord(filename(key,cacheGroup),signal));
            return saved.url===key&&Number.isFinite(saved.fetchedAt)&&saved.fetchedAt>=disk.fetchedAt&&Array.isArray(saved.payload?.data);
          }catch{signal?.throwIfAborted();return false;}
        };
        if(disk&&!await preserved()) {
          if(!await publishLocked(key,JSON.stringify(disk),cacheGroup)||!await preserved())return false;
        }
        for(const file of old)await unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;});
      }catch(error){console.warn('[source-cache-migration]',error.code||error.name);return false;}
    }
    // Publish new bytes only after retiring aliases, so eviction can never
    // uncover an older flat-file observation of a successfully saved update.
    return publishLocked(key, serialized,cacheGroup);
  }), signal ?? null);
}
async function readSourceRecord(file, signal) {
  signal?.throwIfAborted();
  // The inclusive end permits one overflow byte without trusting a prior stat.
  const stream = createReadStream(file, {start: 0, end: MAX_DISK_RECORD_BYTES, signal});
  const parts = [];
  let bytes = 0;
  for await (const chunk of stream) {
    signal?.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > MAX_DISK_RECORD_BYTES) throw new Error('Saved Parliament source exceeds the allowed size.');
    parts.push(chunk);
  }
  signal?.throwIfAborted();
  return Buffer.concat(parts, bytes).toString('utf8');
}
// Every cache check formats a day; constructing the formatter dominates that.
const brusselsDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Brussels",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const dayOf = (timestamp) => brusselsDay.format(new Date(timestamp));
const today = () => dayOf(Date.now());
function observeSource(entry,priority,signal) {
  if(priority==='background'){
    if(!entry.backgroundOwner){
      entry.backgroundOwner=true;entry.budget.dispose();
      // Existing readers gain their own bounded background wait. Their departure
      // or the old foreground job deadline must not cancel the new durable owner.
      for(const follow of entry.foregroundWaiters)follow();
    }
    sourceQueue('odp').reprioritize(entry,entry.readers>0?'interactive':'background');
    return entry.promise;
  }
  entry.readers++;
  if(entry.backgroundOwner)sourceQueue('odp').reprioritize(entry,'interactive');
  let follow;
  const read=entry.backgroundOwner?sourceQueue('odp').joinBackground(entry.promise,{signal}):new Promise((resolve,reject)=>{
    follow=()=>sourceQueue('odp').joinBackground(entry.promise,{signal}).then(resolve,reject);
    entry.foregroundWaiters.add(follow);
    waitForRequest(entry.promise,signal).then(resolve,reject);
  });
  return read.finally(()=>{
    if(follow)entry.foregroundWaiters.delete(follow);
    entry.readers--;
    if(entry.backgroundOwner&&entry.readers===0)sourceQueue('odp').reprioritize(entry,'background');
    if(!entry.settled&&!entry.backgroundOwner&&entry.readers===0)entry.budget.abort(signal?.reason||cancelledRequest());
  });
}
export async function odp(
  endpoint,
  params = {},
  { force = false, ttl = TTL, daily = false, staleWhileRevalidate = false, cachedOnly=false, validate, retain=true, memory=true, cacheGroup=null,priority=backfillContext()?'background':'interactive',signal=priority==='background'?undefined:requestSignal() } = {},
) {
  signal?.throwIfAborted();
  checkBackfillCapacity();
  if(backfillContext()){ttl=Infinity;staleWhileRevalidate=false;}
  // All agenda consumers share one policy, including live-status and vote reads.
  // Explicit maintenance refreshes still use force; cache age alone never
  // re-downloads a completed week's agenda.
  const agendaMs=agendaFreshMs(endpoint),settledAfter=agendaSettledAfter(endpoint);
  if(agendaMs!==null)ttl=Math.max(ttl,agendaMs);
  const url = new URL(ODP_BASE + endpoint);
  for (const [key, value] of Object.entries({
    ...params,
    format: "application/ld+json",
  }))
    url.searchParams.set(key, String(value));
  const key = url.href;
  cacheGroup=cacheGroup==='plenary'?'plenary':cache.get(key)?.cacheGroup||null;
  let stored = heldSource(key,memory)?.record;
  if (!stored && cacheDir && !force) {
    try {
      const saved=await readSourceFile(key,signal);
      signal?.throwIfAborted();
      cacheGroup=saved.cacheGroup||cacheGroup;
      const record=JSON.parse(saved.raw);
      if(record.url===key && Number.isFinite(record.fetchedAt) && Array.isArray(record.payload?.data)) {
        stored=newestSource(key,record);
        // Background walks read retained records without pinning them; a
        // visitor's own read promotes the record into memory.
        if(stored===record){if(memory){rememberSource(key,record,undefined,cacheGroup);admitSource(key,record);}else rememberOrganizationBody(key,record);}
        if(isAgendaKey(key))agendaBudget.used(path.basename(filename(key)));
        else if(saved.cacheGroup==='plenary')plenaryBudget.used(path.basename(filename(key,'plenary')));
      }
    } catch { /* Missing or invalid reproducible cache. */ }
  }
  if(!stored&&backfillContext()){
    const held=await backfillContext().held?.({url:key,accept:'application/ld+json'});
    if(held)stored={url:key,payload:JSON.parse(held.buffer),fetchedAt:Date.parse(held.record.fetchedAt)};
  }
  signal?.throwIfAborted();
  if(stored&&validate) {
    try {validate(stored.payload);} catch {stored=undefined;}
  }
  if(stored&&/^\/corporate-bodies\/(?:[1-9]\d*|ep-[1-9]\d*)$/.test(endpoint))ttl=bodyAgeLimit(stored,ttl);
  if(cachedOnly) {
    if(!stored)throw new HttpError(404,'odp_cache_miss','This source record is not retained.');
    return {...stored,stale:stored.fetchedAt<settledAfter || Date.now()-stored.fetchedAt>=ttl || daily&&dayOf(stored.fetchedAt)!==today()};
  }
  if (
    !force &&
    stored &&
    stored.fetchedAt >= settledAfter &&
    Date.now() - stored.fetchedAt < ttl &&
    (!daily || dayOf(stored.fetchedAt) === today())
  )
    return stored;
  if (!force && stored && staleWhileRevalidate) {
    const failure=refreshFailures.get(key);
    if (!pending.has(key) && (!failure || failure.retryAt<=Date.now()))
      void odp(endpoint,params,{force:true,ttl,daily,validate,cacheGroup,memory,priority:'background'}).catch(()=>{});
    return {...stored,stale:true,refreshInProgress:pending.has(key),refreshError:failure?.message || null};
  }
  signal?.throwIfAborted();
  const shared=pending.get(key);
  if(shared){if(validate)shared.validators.add(validate);if(memory)shared.memory=true;if(cacheGroup==='plenary')shared.cacheGroup='plenary';return observeSource(shared,priority,signal);}
  // Cold interactive work includes admission and body in one bounded job.
  // Background retries retain their owner while waiting through upstream pauses.
  const budget=priority==='background'?{signal:undefined,abort:()=>{},dispose:()=>{}}:createRequestBudget(30_000);
  const entry={priority,budget,cacheGroup,memory,backgroundOwner:priority==='background',readers:0,foregroundWaiters:new Set(),validators:new Set(validate?[validate]:[]),settled:false,promise:null};
  const job = runWithRequestSignal(undefined,async () => {
    let rateFailures=0;
    for(;;){
      let release;
      let rateLimitError;
      const reschedule=new AbortController();
      try {
        // Each attempt is admitted separately, including background retries.
        const response = await sourceQueue('odp',{backgroundRank:backfillContext()?1:0}).runHeld(releaseSlot=>{
          // Retain the connection through status handling and body consumption.
          release=releaseSlot;
          return observedOdpFetch(url, {
          headers: {
            Accept: "application/ld+json",
            "User-Agent":
              userAgent("parliamentary data"),
          },
          signal: AbortSignal.any([reschedule.signal,AbortSignal.timeout(25_000),...(budget.signal?[budget.signal]:[])]),
          redirect: 'error',
          });
        },{priority:entry.readers>0||!entry.backgroundOwner?'interactive':'background',signal:budget.signal,owner:entry,backgroundOwner:entry.backgroundOwner,backgroundRank:backfillContext()?1:0,yieldBackground:()=>reschedule.abort()});
        if(response.status===429||response.status===503){
          const retryAfter=retryAfterSeconds(response.headers.get('retry-after'));
          rateFailures++;
          rateLimitError=Object.assign(new HttpError(503,'odp_rate_limited','Parliament is temporarily limiting requests. Please try again after the pause.'),{retryAfter,retryAt:Date.now()+retryAfter*1000});
          backoffUpstream(retryAfter);
          await response.body?.cancel();
          if(rateFailures>=(entry.backgroundOwner?3:1))throw rateLimitError;
          // Body cancellation may have yielded this operation. Always enter the
          // next admission with a fresh controller and the consumed failure count.
          continue;
        }
        if (!response.ok) {
          let source=null,responseBytes=0;
          if(response.status===404){
            // Preserve the actual HTTP observation. Only a domain reader can
            // decide whether a missing child collection means an empty one.
            const hash=createHash('sha256');
            if(response.body)for await(const chunk of response.body){responseBytes+=chunk.byteLength;if(responseBytes>MAX_SOURCE_BYTES)throw new HttpError(502,'odp_size','Parliament response exceeded the allowed size.');hash.update(chunk);}
            reschedule.signal.throwIfAborted();budget.signal?.throwIfAborted();
            source={url:key,fetchedAt:Date.now(),contentHash:hash.digest('hex'),httpStatus:404};
          }else await response.body?.cancel();
          throw Object.assign(new HttpError(
            502,
            "odp_unavailable",
            `Parliament data is unavailable (${response.status}). Please try again.`,
          ),{upstreamStatus:response.status,source,responseBytes});
        }
        if (response.status === 204)
          throw Object.assign(new HttpError(502, "odp_no_content", "Parliament supplied no content for this request."), {source:{url:key,fetchedAt:Date.now(),httpStatus:204}});
        if (!response.headers.get("content-type")?.includes("json")) {
          await response.body?.cancel();
          throw new HttpError(
            502,
            "odp_invalid",
            "Parliament returned an unexpected response.",
          );
        }
        const parts=[];let bytes=0;
        for await(const chunk of response.body){bytes+=chunk.byteLength;if(bytes>MAX_SOURCE_BYTES)throw new HttpError(502,'odp_size','Parliament response exceeded the allowed size.');parts.push(chunk);}
        reschedule.signal.throwIfAborted();
        release?.();release=null;
        budget.signal?.throwIfAborted();
        const text=Buffer.concat(parts).toString('utf8');
        if(/^\/api\/v2\/(?:plenary-documents|committee-documents)\/[^/]+$/.test(new URL(key).pathname))await retainBaseObservation({url:key,status:200,fetchedAt:new Date().toISOString(),request:{accept:'application/ld+json'},headers:{'content-type':response.headers.get('content-type')}},Buffer.concat(parts));
        const payload = JSON.parse(text);
        if (!Array.isArray(payload.data))
          throw new HttpError(
            502,
            "odp_invalid",
            "Parliament returned an unexpected data structure.",
          );
        for(const validate of entry.validators)validate(payload);
        const record = { url: key, fetchedAt: Date.now(), payload };
        const serialized = JSON.stringify(record);
        refreshFailures.delete(key);
        const publish=async(persist=true)=>{
          // Resolve a forced read's storage location at publication, after its
          // pending job is visible to stale readers and coalescing callers.
          if(force&&retain&&cacheDir&&!entry.cacheGroup&&!isAgendaKey(key)) {
            try {if((await stat(filename(key,'plenary'))).isFile())entry.cacheGroup='plenary';}catch{}
          }
          // A memory-less background read that reaches disk stays on disk only.
          const onDisk=persist&&cacheDir&&Buffer.byteLength(serialized)<=MAX_DISK_RECORD_BYTES;
          const diskOnly=retain&&onDisk&&!entry.memory&&!cache.has(key);
          if (retain) {if(!diskOnly)rememberSource(key, record, serialized,entry.cacheGroup);else rememberOrganizationBody(key,record);}
          if(!persist)return false;
          if(retain&&cacheDir) {
            // A failed write must not leave the record nowhere.
            let published=false;
            try {published=Buffer.byteLength(serialized)<=MAX_DISK_RECORD_BYTES&&await publishSourceFile(key,record,serialized,budget.signal,entry.cacheGroup);}
            finally {if(!published&&diskOnly)rememberSource(key, record, serialized,entry.cacheGroup);}
            // Only a record that reached disk joins the shared budget.
            if(published)admitSource(key,record);
            return published;
          }
          return true;
        };
        if(retain&&isAgendaKey(key))await publishAgenda(record,publish);else await publish();
        budget.signal?.throwIfAborted();
        return record;
      } catch(error) {
        // Losing the last foreground reader must leave a retained owner, but not
        // a second background connection. Its replacement spends a real quota
        // start and waits for background capacity without a foreground deadline.
        if(!budget.signal?.aborted){
          if(rateLimitError&&rateFailures>=(entry.backgroundOwner?3:1))error=rateLimitError;
          else if(reschedule.signal.aborted&&entry.backgroundOwner)continue;
        }
        if(!budget.signal?.aborted&&!isLocalRequestFailure(error)) {
          refreshFailures.delete(key);
          refreshFailures.set(key,{retryAt:Date.now()+60*60*1000,message:String(error.message).slice(0,250)});
          while(refreshFailures.size>MAX_CACHE_ENTRIES)refreshFailures.delete(refreshFailures.keys().next().value);
        }
        throw error;
      } finally {
        release?.();
      }
    }
  });
  entry.promise=job.finally(()=>{entry.settled=true;budget.dispose();if(pending.get(key)===entry)pending.delete(key);});
  pending.set(key,entry);
  return observeSource(entry,priority,signal);
}
// The writer completes the roster once a day (roster-completion.mjs). This
// process reads the roster itself, at another moment. An older reading gives way
// to a recent check; a newer one gets the people who sat at the check and are
// missing from it.
let rosterCompletion=()=>null,rosterSitting=()=>[];
const completedRosters=new WeakMap();
// Rows supplied by the writer are not evidence from the HTTP reader's URL.
const writerRosterRows=new WeakSet();
export function setRosterCompletion(read,readSitting){rosterCompletion=read;rosterSitting=readSitting;}
function readRosterCompletion(){try {return rosterCompletion()||null;}catch{/* No saved index: the roster stands as supplied. */return null;}}
async function completedOdp(endpoint,params={},options={}) {
  const record=await odp(endpoint,params,options),completion=endpoint==='/meps/show-current'&&!Number(params.offset)?readRosterCompletion():null;
  if(!completion?.checkedAt)return record;
  // Without a recent check only the people known to be left out are added, so
  // that someone who leaves does not stay on an old list.
  const recent=Date.parse(today())-Date.parse(completion.date)<=86_400_000,key=completion.checkedAt+recent;
  const held=completedRosters.get(record.payload);
  if(held?.key===key)return {...record,payload:held.payload};
  const listed=new Set(record.payload.data.map(person=>String(person.identifier))),added=new Set(completion.added);
  let sitting;try {sitting=rosterSitting();}catch {return record;}
  const missing=sitting.filter(({identifier})=>!listed.has(identifier)&&(recent||added.has(identifier)));
  const superseded=recent&&sitting.length&&new Date(record.fetchedAt).getTime()<Date.parse(completion.checkedAt);
  for(const row of superseded?sitting:missing)writerRosterRows.add(row);
  const payload=superseded?{...record.payload,data:sitting}:missing.length?{...record.payload,data:[...record.payload.data,...missing]}:record.payload;
  completedRosters.set(record.payload,{key,payload});
  return {...record,payload};
}
export const speakerIdentities=new SpeakerIdentities({request:completedOdp});
export const cachedSpeakerIdentities=new SpeakerIdentities({request:(endpoint,params,options)=>completedOdp(endpoint,params,{...options,cachedOnly:true})});
async function list(endpoint, params = {}, {priority='interactive'}={}) {
  const nodes = [];
  const sources = [];
  let fetchedAt = Date.now();
  for (let offset = 0; offset < 10000; offset += 1000) {
    const record = await completedOdp(
      endpoint,
      { ...params, limit: 1000, offset },
      { daily: endpoint.endsWith("/show-current"), staleWhileRevalidate: true, priority },
    );
    sources.push(record);
    nodes.push(...record.payload.data);
    fetchedAt = Math.min(fetchedAt, record.fetchedAt);
    if (record.payload.data.length < 1000) return { nodes, fetchedAt, sources };
  }
  throw new HttpError(
    502,
    "odp_pagination",
    "Parliament data exceeds the supported page count.",
  );
}
// Profiles name dozens of corporate bodies, and each single read takes seconds
// upstream. /corporate-bodies/{id,id,...} returns the same elements as the
// single reads, so one batch seeds the exact per-ID records the validated
// readers already use. A seeded record keeps its per-ID cache key as `url` and
// names the request that actually returned it in `retrievedFrom`. Omitted or
// ambiguous elements fall back to single reads.
const BODY_BATCH = 100;
// Bodies rarely change, and the daily feed sync refreshes those Parliament
// republishes. The age limit is only a backstop for missed feed entries.
const BODY_TTL = 7 * 24 * 60 * 60 * 1000;
// A body whose retained record names a past end date no longer changes except
// through a feed correction, which the daily feed sync applies by ID.
const ENDED_BODY_TTL = 90 * 24 * 60 * 60 * 1000;
const bodyAgeLimit = (record, ttl = BODY_TTL) => {
  const end = record?.payload?.data?.[0]?.temporal?.endDate;
  return typeof end === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(end) && end < today() ? Math.max(ttl, ENDED_BODY_TTL) : ttl;
};
const bodyId = /^(?:[1-9]\d*|ep-[1-9]\d*)$/;
const bodyEndpoint = id => `/corporate-bodies/${id}`;
const sourceKey = endpoint => {
  const url = new URL(ODP_BASE + endpoint);
  url.searchParams.set('format', 'application/ld+json');
  return url.href;
};
// Reads a retained record. Only a profile's own bodies are promoted into the
// memory cache; a warmup over every body must not evict profile and roster records.
async function peekSource(key, signal, remember = false) {
  const held = heldSource(key,remember)?.record;
  if (held) return held;
  const record = newestSource(key, await readDiskSource(key, signal));
  if (remember && record && !cache.has(key)) {rememberSource(key, record);admitSource(key, record);}
  return record;
}
// A single read in flight, or a newer record in memory or on disk, keeps its
// record; the comparison and both publications happen under the key's lock.
function seedSource(key, record, {memory, signal}) {
  return waitForRequest(withSourceLock(key, async () => {
    const disk = await readDiskSource(key, signal);
    const latest = cache.get(key)?.record;
    if (signal?.aborted || pending.has(key) || [disk, latest].some(held => held && held.fetchedAt >= record.fetchedAt)) return;
    const serialized = JSON.stringify(record);
    refreshFailures.delete(key);
    rememberOrganizationBody(key, record);
    if (memory || latest) rememberSource(key, record, serialized);
    if (cacheDir && Buffer.byteLength(serialized) <= MAX_DISK_RECORD_BYTES && await publishLocked(key, serialized)) admitSource(key, record);
  }), signal ?? null);
}
// `updates` maps body IDs to feed publication times; an older retained record
// is refreshed even within its age limit.
export async function prefetchCorporateBodies(ids, {signal = requestSignal(), priority = 'interactive', memory = true, updates} = {}) {
  const wanted = [...new Set(ids.map(String))].filter(id => bodyId.test(id));
  for (let i = 0; i < wanted.length; i += BODY_BATCH) {
    const chunk = wanted.slice(i, i + BODY_BATCH);
    const missing = [];
    await Promise.all(chunk.map(async id => {
      const key = sourceKey(bodyEndpoint(id));
      // A recent single-read failure keeps its cooldown; the reader decides.
      if ((refreshFailures.get(key)?.retryAt || 0) > Date.now()) return;
      const held = await peekSource(key, signal, memory);
      if (!held || Date.now() - held.fetchedAt >= bodyAgeLimit(held) || held.fetchedAt < (updates?.get(id) ?? -Infinity)) missing.push(id);
    }));
    signal?.throwIfAborted();
    if (!missing.length) continue;
    missing.sort();
    // A batch of one is the single read itself, so it is retained normally. Every
    // selected body is missing, expired or republished, so cached data never answers.
    const batch = await odp(bodyEndpoint(missing.join(',')), {}, {signal, priority, retain:missing.length === 1, force:true});
    const found = new Map();
    for (const element of batch.payload.data) {
      const id = String(element?.id || '').replace(/^(?:https:\/\/data\.europarl\.europa\.eu\/)?org\//, '');
      if (!missing.includes(id) || /^\d+$/.test(id) && String(element.identifier) !== id) continue;
      found.set(id, found.has(id) ? null : element);
    }
    const context = batch.payload['@context'];
    await Promise.all([...found].filter(([, element]) => element).map(([id, element]) => {
      const key = sourceKey(bodyEndpoint(id));
      return seedSource(key, {url:key, retrievedFrom:batch.url, fetchedAt:batch.fetchedAt, payload:{data:[element], ...(context === undefined ? {} : {'@context':context})}}, {memory, signal});
    }));
  }
}
let bodyWarmup = null;
// Keeps every corporate body retained on disk so a profile's first view reads
// locally. Ended bodies are re-read only after their longer age limit; the feed
// sync refreshes any body Parliament republishes.
export function startCorporateBodyWarmup({intervalMs = 24 * 60 * 60 * 1000} = {}) {
  const run = () => {
    if (!cacheDir || bodyWarmup) return;
    bodyWarmup = (async () => {
      // Offset pages of this catalogue skip bodies; one page returns all of them.
      const all = await odp('/corporate-bodies', {limit:10000}, {priority:'background', staleWhileRevalidate:true, memory:false});
      await prefetchCorporateBodies(all.payload.data.map(node => node?.identifier), {priority:'background', memory:false, signal:undefined});
    })().catch(() => {}).finally(() => {bodyWarmup = null;});
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
export function validDuring(period, day = today()) {
  return Boolean(
    period?.startDate &&
    period.startDate <= day &&
    (!period.endDate || period.endDate >= day),
  );
}
export function activeCommittee(body, day = today()) {
  return /COMMITTEE_PARLIAMENTARY_(STANDING|SUB|TEMPORARY|SPECIAL)$/.test(body.classification || "") &&
    (!body.temporal?.startDate || body.temporal.startDate <= day) &&
    (!body.temporal?.endDate || body.temporal.endDate >= day);
}
const tail = (value) =>
  String(value || "")
    .split("/")
    .at(-1);
export function memberships(person, day) {
  return (Array.isArray(person.hasMembership)?person.hasMembership:[])
    .filter((m) =>
      reference(m?.membershipClassification).includes(
        "/COMMITTEE_PARLIAMENTARY_",
      ),
    )
    .map((m) => ({
      membershipId: m.id || null,
      id: tail(reference(m.organization)),
      role: tail(reference(m.role)),
      classification: tail(reference(m.membershipClassification)),
      start: m.memberDuring?.startDate || null,
      end: m.memberDuring?.endDate || null,
      current: validDuring(m.memberDuring, day),
    }));
}
export function organizationMemberships(person,day=today()) {
  return organizationMembershipSnapshot(person,day,knownOrganizationBodies).items;
}
export function memberSummary(p) {
  return {
    id: Number(p.identifier),
    firstName: p.givenName || "",
    lastName: p.familyName || p.label,
    sortName: p.sortLabel || p.familyName,
    countryCode: firstString(p["api:country-of-representation"]).trim() || null,
    groupCode: firstString(p["api:political-group"]).trim() || null,
    imageUrl:
      p.img ||
      `https://www.europarl.europa.eu/mepphoto/${Number(p.identifier)}.jpg`,
    gender: sourceGender(p.hasGender),
    hasCv: null,
    hasEmail: p.hasEmail == null ? null : Boolean(firstString(p.hasEmail).replace(/^mailto:/, "").trim()),
    hasNews: null,
    hasVideo: null,
  };
}
let directory;
let directoryPromise;
let directoryCheckedAt = 0;
let directoryStale = false;
let directorySources = [];
let directoryDetailsPromise;
let directoryDetailWork;
let committeeDetails = {complete:false,loaded:0,total:0,failed:0,error:null};
export const DIRECTORY_VERSION = 8;
export const PROFILE_VERSION = 11;
let directoryError = null;
let indexPromise;
let indexState = {
  complete: false,
  loaded: 0,
  total: 0,
  failed: 0,
  error: null,
};
const profileIndex = new Map();
const PROFILE_TTL=7*24*60*60*1000;
const profileRetryAt=new Map();
async function directoryData() {
  const day = today(), completedAt = readRosterCompletion()?.checkedAt || null;
  if (
    directory &&
    ((directory.day === day && directory.completedAt === completedAt && !directoryStale && Date.now() - directory.listedAt < TTL) ||
      Date.now() - directoryCheckedAt < 60_000)
  )
    return directory;
  if (directoryPromise) return directory || waitForRequest(directoryPromise);
  directoryCheckedAt = Date.now();
  directoryPromise = sharedRequest(async () => {
    const [roster, bodies] = await Promise.all([
      list("/meps/show-current"),
      list("/corporate-bodies/show-current"),
    ]);
    const selected = bodies.nodes.filter((b) => activeCommittee(b, day));
    const sources = [...roster.sources, ...bodies.sources];
    const retained = directoryDetailWork?.details;
    const details = new Map();
    // Read retained details locally first. Missing optional names must not hold
    // the current roster and committee identifiers behind upstream requests.
    await Promise.all(selected.map(async body => {
      try {
        const record = await odp(`/corporate-bodies/${body.identifier}`, {}, {cachedOnly:true, ttl:BODY_TTL});
        if (committeeRecord(body, record)) {details.set(body.identifier, record);sources.push(record);}
      } catch { /* The public catalogue remains usable without a detail record. */ }
      if (!details.has(body.identifier) && retained?.has(body.identifier)) {
        const record = {...retained.get(body.identifier),stale:true};
        details.set(body.identifier,record);sources.push(record);
      }
    }));
    requestSignal()?.throwIfAborted();
    directory = {
      day,
      completedAt,
      fetchedAt: Math.min(...sources.map(source => source.fetchedAt)),
      // Committee details follow the body age limit; the roster and catalogue
      // listings alone decide the directory's own freshness.
      listedAt: Math.min(...[...roster.sources, ...bodies.sources].map(source => source.fetchedAt)),
      members: roster.nodes
        .map(memberSummary)
        .sort(compareMembers),
      committees: selected.map(body => committeeSummary(body, details.get(body.identifier)?.payload.data[0], day)).filter(Boolean).sort((a, b) => a.code.localeCompare(b.code)),
    };
    directorySources = sources;
    directoryStale = sources.some(source => source.stale);
    committeeDetails = {complete:details.size === selected.length,loaded:details.size,total:selected.length,failed:0,error:null};
    directoryDetailWork = {target:directory, selected, details, invalid:new Set(), errors:new Set()};
    startDirectoryDetails(directoryDetailWork);
    directoryError = null;
    const ids = new Set(directory.members.map(member => member.id));
    for (const id of profileIndex.keys()) if (!ids.has(id)) {profileIndex.delete(id);profileRetryAt.delete(id);}
    const loaded = directory.members.filter(member => profileIndex.has(member.id)).length;
    indexState = {
      complete: loaded === directory.members.length,
      loaded,
      total: directory.members.length,
      failed: 0,
      error: null,
    };
    return directory;
  },120_000).catch(error => {
    directoryError = String(error.message);
    throw error;
  }).finally(() => {
    directoryPromise = null;
  });
  if (directory) {
    void directoryPromise.catch(() => {});
    return directory;
  }
  return waitForRequest(directoryPromise);
}
function committeeRecord(body, record) {
  const full = record?.payload.data[0];
  return full && String(full.identifier) === String(body.identifier) && full.classification ? full : null;
}
function committeeSummary(body, full = body, day = today()) {
  if (!activeCommittee(full, day)) return null;
  return {
    id: body.identifier,
    code: full.label || body.label,
    names: full.prefLabel || body.prefLabel || {},
    classification: tail(full.classification),
    start: full.temporal?.startDate,
    end: full.temporal?.endDate,
  };
}
function publishCommitteeRecord(target, body, record) {
  if (directory !== target) return;
  const prior = directorySources.find(source => source.url === record.url);
  if (prior && prior.fetchedAt > record.fetchedAt) return;
  if (directoryDetailWork?.target === target) directoryDetailWork.details.set(body.identifier,record);
  directorySources = directorySources.filter(source => source.url !== record.url).concat(record);
  const summary = committeeSummary(body,record.payload.data[0],target.day);
  target.committees = target.committees.filter(value => value.id !== body.identifier).concat(summary || []).sort((a,b) => a.code.localeCompare(b.code));
  target.fetchedAt = Math.min(...directorySources.map(source => source.fetchedAt));
  directoryStale = directorySources.some(source => source.stale);
}
function detailCoverage({target, selected, details, errors}) {
  if (directory === target) committeeDetails = {
    complete:details.size === selected.length,loaded:details.size,total:selected.length,failed:errors.size,
    error:errors.size ? 'Some committee details are unavailable. Showing retained names or committee codes.' : null,
  };
}
function startDirectoryDetails(work, {retry=false}={}) {
  if (directoryDetailsPromise) return;
  const {target, selected, details, invalid, errors} = work;
  const missing = selected.filter(body => {
    if (details.has(body.identifier) && !details.get(body.identifier).stale) return false;
    const url = new URL(ODP_BASE + `/corporate-bodies/${body.identifier}`);
    url.searchParams.set('format','application/ld+json');
    const failure = refreshFailures.get(url.href);
    if (failure) errors.add(body.identifier);
    // Preserve the source client's failure cooldown on automatic polling. A
    // malformed retained record requires an explicit refresh rather than loops.
    return retry || !invalid.has(body.identifier) && (!failure || failure.retryAt <= Date.now());
  });
  detailCoverage(work);
  if (!missing.length) return;
  // This uses the existing source writer and background queue. Readers never
  // wait for optional enrichment, and a failed detail never discards the roster.
  directoryDetailsPromise = (async () => {
    for (let i = 0; i < missing.length; i += 2) {
      await Promise.all(missing.slice(i, i + 2).map(async body => {
        try {
          const record = await odp(`/corporate-bodies/${body.identifier}`, {}, {priority:'background',ttl:BODY_TTL,force:invalid.has(body.identifier)});
          if (!committeeRecord(body, record)) {invalid.add(body.identifier);throw new Error('Committee details are unavailable.');}
          invalid.delete(body.identifier);errors.delete(body.identifier);
          publishCommitteeRecord(target,body,record);
        } catch {
          errors.add(body.identifier);
        }
        detailCoverage(work);
      }));
    }
  })().finally(() => {directoryDetailsPromise = null;});
}
// Exact raw profile-cache lookup only: no network request and no stale record.
export async function readCachedMepRecord(id,{now=Date.now(),signal}={}) {
  if(!/^[1-9]\d{0,8}$/.test(id))throw new Error('Invalid MEP identifier.');
  try {
    const record=await odp(`/meps/${id}`,{},{cachedOnly:true,ttl:7*24*60*60*1000,signal});
    if(record.fetchedAt>now||now-record.fetchedAt>=7*24*60*60*1000)return null;
    return record;
  }catch(error){if(signal?.aborted)throw error;return null;}
}
async function mepRecord(id, force = false, {priority='interactive',memory=true}={}) {
  const validate=payload=>{
    if(payload?.data?.length!==1||String(payload.data[0]?.identifier)!==String(id))
      throw new HttpError(404,'mep_not_found','This MEP profile is unavailable.');
  };
  const record = await odp(
    `/meps/${id}`,
    {},
    { force, ttl: PROFILE_TTL, priority, memory, validate },
  );
  const person = record.payload.data[0];
  if (!person || String(person.identifier) !== String(id))
    throw new HttpError(
      404,
      "mep_not_found",
      "This MEP profile is unavailable.",
    );
  return record;
}
async function loadProfile(id, force = false, {priority='interactive',memory=true}={}) {
  const record = await mepRecord(id,force,{priority,memory});
  const person = record.payload.data[0];
  // The per-person record carries country URIs and dated organization IDs,
  // not the current roster's codes. Use only an exact roster identifier join.
  const day = today();
  let roster, affiliationError = null;
  try { roster = await list("/meps/show-current", {}, {priority}); }
  catch (error) {
    requestSignal()?.throwIfAborted();
    affiliationError = 'Current roster affiliation is unavailable.';
  }
  const matches = roster?.nodes.filter(member => String(member.identifier) === String(person.identifier)) || [];
  if (matches.length > 1) affiliationError = 'Current roster affiliation is ambiguous.';
  const current = matches.length === 1 ? memberSummary(matches[0]) : null;
  const sourceSummary = source => ({url:source.url,fetchedAt:new Date(source.fetchedAt).toISOString(),stale:Boolean(source.stale)});
  const affiliationSources = current&&writerRosterRows.has(matches[0])?[]:(roster?.sources || []).map(sourceSummary);
  const result = {
    ...memberSummary(person),
    countryCode: current?.countryCode ?? null,
    groupCode: current?.groupCode ?? null,
    currentAffiliation: {
      day, personId:String(person.identifier),
      status:affiliationError ? 'unavailable' : current ? 'matched' : 'not-current',
      sources:affiliationSources, error:affiliationError,
    },
    birthDate: person.bday,
    birthPlace: person.placeOfBirth,
    parliamentaryService: parliamentaryService(person,day,affiliationError?'unavailable':current?'matched':'not-current'),
    email: firstString(person.hasEmail).replace(/^mailto:/, ""),
    memberships: memberships(person),
    organizationMemberships: organizationMemberships(person),
    organizationMembershipsComplete: organizationMembershipSnapshot(person,day,knownOrganizationBodies).complete,
    accounts: (person.account || []).map((a) => a.id),
    fetchedAt: new Date(record.fetchedAt).toISOString(),
    sources: [sourceSummary(record), ...affiliationSources],
  };
  // An older read can finish its roster lookup after a forced feed refresh.
  const key=Number(id);
  if(!(Date.parse(profileIndex.get(key)?.fetchedAt)>record.fetchedAt)) {
    profileIndex.set(key,result);
    profileRetryAt.delete(key);
  }
  return {profile:result,record};
}
export async function odpProfile(id, force = false, options={}) {
  return (await loadProfile(id,force,options)).profile;
}
const bodyRequest = (endpoint, params, options) => odp(endpoint, params, {ttl:BODY_TTL, ...options});
const readCommitteeMemberships = createCommitteeMembershipReader({request:bodyRequest});
const readProfileMemberships = createProfileMembershipReader({request:bodyRequest});
const rejectedProfileObservations = new Set();
// The profile page reads only these body fields. Raw observations and the full
// JSON-LD bodies stay server-side; every kept value is copied unchanged.
const WIRE_BODY_FIELDS=['id','identifier','label','classification','prefLabel','temporal','isVersionOf','represents','source'];
function wireMembershipHistory({observations:_observations,items,...history}) {
  return {...history,items:items.map(({observation:_observation,body,...item})=>({...item,body:body&&Object.fromEntries(WIRE_BODY_FIELDS.filter(key=>key in body).map(key=>[key,body[key]]))}))};
}
function wireCommitteeMemberships({items,...history}) {
  return {...history,items:items.map(card=>({...card,periods:card.periods.map(({observations:_observations,...period})=>period)}))};
}
export async function odpProfileWithMemberships(id) {
  let {profile,record} = await loadProfile(id);
  const parentSignal=requestSignal();
  if(rejectedProfileObservations.has(String(id))) {
    try {({profile,record}=await loadProfile(id,true));}
    catch {
      parentSignal?.throwIfAborted();
      record={...record,stale:true,refreshError:true};
    }
  }
  const observations=profileMemberships(record.payload.data[0],record);
  if(observations.observationComplete)rejectedProfileObservations.delete(String(id));
  else {
    rejectedProfileObservations.delete(String(id));rejectedProfileObservations.add(String(id));
    if(rejectedProfileObservations.size>256)rejectedProfileObservations.delete(rejectedProfileObservations.values().next().value);
  }
  const optionalSignal=AbortSignal.timeout(8000);
  const signal=AbortSignal.any([optionalSignal,...(parentSignal?[parentSignal]:[])]);
  // One batched read replaces dozens of serial body reads on a cold cache. The
  // readers below still validate every body and read singly what is missing.
  const organizations=Array.isArray(record.payload.data[0].hasMembership)?record.payload.data[0].hasMembership.map(row=>reference(row?.organization).replace(/^(?:https:\/\/data\.europarl\.europa\.eu\/)?org\//,'')):[];
  await prefetchCorporateBodies(organizations,{signal:AbortSignal.any([AbortSignal.timeout(5000),signal])}).catch(()=>{parentSignal?.throwIfAborted();});
  const membershipHistory=await readProfileMemberships(observations,{signal,parentSignal});
  const committeeMemberships=await readCommitteeMemberships(profile,today(),{signal:parentSignal,optionalSignal:signal});
  if(!membershipHistory.observationComplete) {
    committeeMemberships.complete=false;
    committeeMemberships.error=membershipHistory.observationAvailable?'Some membership records are incomplete. Available committee history is shown.':'Committee membership information is unavailable.';
  }
  const currentRosterMatched=profile.currentAffiliation.status==='matched';
  const {organizationMemberships:_organizations,organizationMembershipsComplete:_organizationsComplete,...wireProfile}=profile;
  return {...wireProfile,
    memberships:currentRosterMatched?profile.memberships:profile.memberships.map(row=>({...row,current:false})),
    membershipHistory:wireMembershipHistory(membershipHistory),
    committeeMemberships:wireCommitteeMemberships(currentRosterMatched?committeeMemberships:{...committeeMemberships,items:committeeMemberships.items.map(card=>({...card,roles:[],periods:card.periods.map(period=>({...period,current:false}))}))}),
  };
}
// Keep the last usable projection while refreshing a bounded batch. This
// runs independently of missing profiles and shares the background queue.
let renewingProfiles=false;
// Internal diagnostics only. A missing profile is tracked by indexState.
export function profileFreshness(now=Date.now()) {
  let oldest=null,overdue=0;
  const due=[];
  for(const {id} of directory?.members||[]) {
    const fetchedAt=profileIndex.get(id)?.fetchedAt;
    if(!fetchedAt)continue;
    if(!oldest||fetchedAt<oldest)oldest=fetchedAt;
    if(now-Date.parse(fetchedAt)<PROFILE_TTL)continue;
    overdue++;
    if(!(profileRetryAt.get(id)>now)&&due.length<8)due.push(id);
  }
  return {oldest,overdue,due};
}
function refreshExpiredProfiles() {
  if(renewingProfiles)return;
  const {due}=profileFreshness();
  if(!due.length)return;
  renewingProfiles=true;
  void (async()=>{
    for(const id of due) {
      if(!(Date.now()-Date.parse(profileIndex.get(id)?.fetchedAt)>=PROFILE_TTL))continue;
      try {await odpProfile(id,false,{priority:'background',memory:false});}
      catch {profileRetryAt.set(id,Date.now()+60*60_000);}
    }
  })().finally(()=>{renewingProfiles=false;});
}
function startIndex() {
  if (indexPromise || indexState.complete) return;
  // Successful profiles remain usable when another profile fails. Retrying a
  // partial index only reads missing exact IDs, rather than the whole roster.
  const missing = directory.members.filter(member => !profileIndex.has(member.id));
  indexPromise = (async () => {
    const failed = new Set();
    for (let i = 0; i < missing.length; i += 2) {
      await Promise.all(
        missing.slice(i, i + 2).map(async (m) => {
          try {
            // The index keeps the projected profile; the raw record stays on disk.
            await odpProfile(m.id,false,{priority:'background',memory:false});
          } catch (e) {
            failed.add(m.id);
            console.warn(`[odp] membership ${m.id}: ${e.message}`);
          } finally {
            indexState = {
              ...indexState,
              loaded: directory.members.filter(m => profileIndex.has(m.id)).length,
              failed: directory.members.filter(m => failed.has(m.id) && !profileIndex.has(m.id)).length,
            };
          }
        }),
      );
    }
    const loaded = directory.members.filter(m => profileIndex.has(m.id)).length;
    indexState = {
      ...indexState, loaded, total:directory.members.length,
      complete: loaded === directory.members.length,
      error: loaded < directory.members.length
        ? "Some membership profiles could not be loaded. Retry the membership index."
        : null,
    };
  })()
    .catch(() => {
      indexState.error = "Membership loading failed. Please retry.";
    })
    .finally(() => {
      indexPromise = null;
    });
}
// National party bodies are read from retained records only, never upstream. Their bounds and labels
// are rechecked at most every ten minutes; a body not yet retained leaves its members without a party.
const PARTY_RECHECK_MS=10*60*1000;
const partyLabels=new Map();
async function retainNationalParties() {
  const wanted=new Set();
  for(const profile of profileIndex.values())for(const row of profile.organizationMemberships??[])
    if(row.classification==='NATIONAL_POLITICAL_GROUP'&&bodyId.test(row.id))wanted.add(row.id);
  const now=Date.now();
  await Promise.all([...wanted].filter(id=>!(partyLabels.get(id)?.checked>now-PARTY_RECHECK_MS)).map(async id=>{
    const key=sourceKey(bodyEndpoint(id));
    const record=await peekSource(key);
    const body=record?.payload.data.length===1?record.payload.data[0]:null;
    const label=body&&String(body.identifier)===id&&typeof body.label==='string'?body.label.trim():'';
    if(record)rememberOrganizationBody(key,record);
    partyLabels.set(id,{label:label||null,checked:now});
    if(partyLabels.size>MAX_CACHE_ENTRIES)partyLabels.delete(partyLabels.keys().next().value);
  }));
}
function memberPartyId(orgMemberships) {
  if(!orgMemberships)return null;
  const open=orgMemberships.filter(row=>row.classification==='NATIONAL_POLITICAL_GROUP'&&row.current!==false);
  const ids=new Set(open.map(row=>row.id));
  if(ids.size!==1||!open.some(row=>row.current===true))return null;
  return [...ids][0];
}
function nationalParties(members) {
  const parties={};
  for(const member of members)
    if(member.partyId&&partyLabels.get(member.partyId)?.label)parties[member.partyId]=partyLabels.get(member.partyId).label;
  return parties;
}
function committeeNames(names,lang) {
  if(!lang||!names)return names||{};
  const selected={};
  if(Object.hasOwn(names,lang))selected[lang]=names[lang];
  if(lang!=='en'&&Object.hasOwn(names,'en'))selected.en=names.en;
  return selected;
}
function directoryMember(m,profile,day,organizations) {
  const orgRows=profile?.organizationMemberships?.map(row=>{
    // Only a membership its own dates leave open depends on the body's dates.
    let current=organizationMembershipStatus(row,day);
    if(current!==false) {organizations.add(row.id);current=organizationMembershipStatus(row,day,knownOrganizationBodies.get(row.id));}
    return {...row,current};
  }) ?? null;
  const committees=profile?.memberships?.filter(membership=>validDuring({startDate:membership.start,endDate:membership.end},day))
    .map(membership=>membership.start?[membership.id,membership.role,membership.start]:[membership.id,membership.role]) ?? null;
  const orgIds=orgRows===null?null:[...new Set(orgRows.filter(row=>row.current===true).map(row=>row.id))];
  const unknownOrgIds=orgRows===null?[]:[...new Set(orgRows.filter(row=>row.current===null).map(row=>row.id))];
  const complete=Boolean(profile?.organizationMembershipsComplete && orgRows?.every(row=>row.current!==null));
  const partyId=memberPartyId(orgRows);
  return Object.freeze({
    id: m.id,
    firstName: m.firstName,
    lastName: m.lastName,
    sortName: m.sortName,
    countryCode: m.countryCode,
    groupCode: m.groupCode,
    committees,
    orgIds,
    ...(unknownOrgIds.length?{unknownOrgIds}:{}),
    ...(!complete&&orgIds!==null?{organizationMembershipsComplete:false}:{}),
    ...(partyId?{partyId}:{}),
  });
}
// A member is rebuilt when its roster row, its profile or the day is another one.
// Rosters and profiles are replaced, never edited, so identity is the exact revision.
// Body dates are the remaining input; organizationBoundsChanged drops the value for those.
// Building never yields, so no input can change halfway. Responses share these members.
function directoryMembers(roster,day) {
  const held=memberProjection?.roster===roster&&memberProjection.day===day?memberProjection:null;
  const profiles=roster.map(m=>profileIndex.get(m.id));
  if(held&&profiles.every((profile,index)=>profile===held.profiles[index]))return held.members;
  const organizations=held?.organizations??new Set();
  const members=Object.freeze(roster.map((m,index)=>held&&profiles[index]===held.profiles[index]?held.members[index]:directoryMember(m,profiles[index],day,organizations)));
  memberProjection={roster,day,profiles,organizations,members};
  return members;
}
export async function odpDirectory({retryCommitteeDetails=false,lang=null}={}) {
  const d = await directoryData();
  if (directoryDetailWork) startDirectoryDetails(directoryDetailWork,{retry:retryCommitteeDetails});
  startIndex();
  // Include persisted sync metadata in the first ETag, even while profiles
  // are loading. Upstream synchronization itself stays in the background.
  await loadSyncState();
  scheduleSync();
  refreshExpiredProfiles();
  await retainNationalParties();
  const day = today(), completion = readRosterCompletion();
  const members = directoryMembers(d.members,day);
  return {
    day: d.day,
    committees: d.committees
      .filter(body => activeCommittee({ classification: body.classification, temporal: { startDate: body.start, endDate: body.end } }, day))
      .map(body => ({id: body.id, code: body.code, names: committeeNames(body.names, lang), classification: body.classification})),
    fetchedAt: new Date(d.fetchedAt).toISOString(),
    source: "European Parliament Open Data API v2",
    index: { ...indexState },
    committeeDetails: { ...committeeDetails },
    sync: { ...syncState },
    directoryCache: {
      computedAt: new Date(directoryCheckedAt).toISOString(),
      // The writer checks the day's roster for missing members in the early hours.
      awaitingRosterCheck: Boolean(completion) && (completion.date !== day || completion.checkedAt !== d.completedAt),
      stale: directoryStale || d.day !== day || Date.now() - d.listedAt >= TTL,
      refreshInProgress: Boolean(directoryPromise || directoryDetailsPromise || renewingProfiles || profileFreshness().overdue) || directorySources.some(source => pending.has(source.url)),
      refreshError: directoryError || directorySources.map(source => refreshFailures.get(source.url)?.message).find(Boolean) || null,
    },
    members,
    parties: nationalParties(members),
  };
}
export function orderedSpeeches(payload) {
  return speechSummaries(speechSearchPage(payload));
}
function speechSummaries(page) {
  return page.map(({node})=>node).filter(node=>node?.activity_id)
    .map(speechSummary)
    .sort(
      (a, b) => Date.parse(b.start || b.date) - Date.parse(a.start || a.date),
    );
}
export {speechSummary,transcriptFragments,chooseTranscript} from './speech-summary.mjs';
export const SPEECH_LIST_VERSION=4;
export async function odpSpeeches(id, language, offset, {request=odp,readCorpusPage=request===odp?retainedSpeechPage:null,catalogue=null,revision=null}={}) {
  if(catalogue!==null&&!['retained','public'].includes(catalogue)||revision!==null&&!/^\d+:\d+$/.test(revision))throw new HttpError(400,'invalid_pagination','Invalid speech continuation.');
  // Older callers have only an offset. Restart their walk rather than guess
  // which catalogue supplied the preceding page. The response offset is authoritative.
  let restarted=offset>0&&(!catalogue||catalogue==='retained'&&!revision);
  if(restarted)offset=0;
  let saved=catalogue==='public'?null:await readCorpusPage?.({member:String(id),kinds:['PLENARY_DEBATE_SPEECH','PLENARY_DEBATE_WRITTEN_STATEMENT'],metadataOnly:true,descending:true,limit:50,offset,...(offset>0&&revision?{expectedRevision:revision}:{})});
  requestSignal()?.throwIfAborted();
  if(saved?.changed) {
    restarted=true;offset=0;
    saved=await readCorpusPage?.({member:String(id),kinds:['PLENARY_DEBATE_SPEECH','PLENARY_DEBATE_WRITTEN_STATEMENT'],metadataOnly:true,descending:true,limit:50,offset:0});
  }
  if(saved?.total>0&&!saved.truncated&&saved.records?.every(row=>row.metadata))return {
    items:saved.records.map(row=>row.metadata.summary),total:saved.total,offset,restarted,
    pagination:{catalogue:'retained',revision:saved.revision,nextOffset:saved.nextOffset},
    fetchedAt:saved.records.map(row=>row.metadata.fetchedAt).filter(Boolean).sort().at(-1)||null,
    coverage:saved.coverage,
  };
  if(catalogue==='retained'&&offset>0){offset=0;restarted=true;}
  let record;
  try {record = await request("/speeches", {
    "person-id": id,
    "parliamentary-term": 10,
    "activity-type": "PLENARY_DEBATE_SPEECH,PLENARY_DEBATE_WRITTEN_STATEMENT",
    "sort-by": "sitting-date:desc,numbering:desc",
    limit: 50,
    offset,
  });}catch(error){
    if(error.code!=='odp_no_content')throw error;
    return {items:[],total:null,offset,restarted,pagination:{catalogue:'public',revision:null,nextOffset:null},status:'unavailable',coverage:{status:'unavailable'},fetchedAt:error.source?new Date(error.source.fetchedAt).toISOString():null};
  }
  const page=speechSearchPage(record.payload),items=speechSummaries(page);
  const end=offset+page.length,declared=record.payload.meta?.total;
  const total=Number.isSafeInteger(declared)&&declared>=end?declared:null;
  const more=total===null?page.length===50:end<total;
  const missing=page.length-items.length;
  const nextOffset=page.length>0&&more&&end<10000?end:null;
  const partial=missing>0||total===null||(more&&nextOffset===null);
  return {
    items,
    total,
    offset,restarted,
    pagination:{catalogue:'public',revision:null,nextOffset},
    ...(partial?{coverage:{status:'partial',missing,total}}:{}),
    fetchedAt: new Date(record.fetchedAt).toISOString(),
  };
}
export const SPEECH_DETAIL_VERSION=3;
export async function odpSpeech(id, language) {
  const {speechTranscript}=await import('./speech-transcript.mjs');
  let retainedBody=null;
  const fallback=async error=>{
    requestSignal()?.throwIfAborted();
    try {
      const retained=await speechTranscript(id,language,{allowFallback:true});
      requestSignal()?.throwIfAborted();
      if(retained.available)retainedBody=retained;
      if(retained.available&&retained.metadata)return {...retained.metadata,xml:retained.xml,
        ...(error?{sourceReadError:{code:error.code||'speech_source_unavailable',
          ...(typeof error.message==='string'?{message:error.message.slice(0,250)}:{}),
          ...(Number.isFinite(error.retryAt)?{retryAt:new Date(error.retryAt).toISOString()}:{})}}:{})};
    }catch {requestSignal()?.throwIfAborted();}
    return null;
  };
  try {
    const retained=await speechTranscript(id,language);
    if(retained.available&&retained.metadata)return {...retained.metadata,xml:retained.xml};
  }catch {requestSignal()?.throwIfAborted();}
  let record;
  try {
    record = await odp(`/speeches/${id}`, {"include-output": "xml_fragment"}, {staleWhileRevalidate:true});
  }catch(error) {
    const retained=await fallback(error);if(retained)return retained;throw error;
  }
  const refreshFailure=record.refreshError?{code:'speech_source_refresh_failed',message:record.refreshError}:undefined;
  const activity = record.payload.data.find(item=>item.activity_id===id);
  if (!activity) {
    const error=new HttpError(404, "speech_not_found", "This speech is unavailable.");
    const retained=await fallback(refreshFailure||error);if(retained)return retained;throw error;
  }
  const docs = activity.recorded_in_a_realization_of || [];
  let selected=chooseTranscript(docs,language,{readableOnly:true}),bodySource=null;
  if(!selected.xml){
    const retained=await fallback(refreshFailure);if(retained)return retained;
    const relative=value=>typeof value==='string'?value.replace(/^https?:\/\/data\.europarl\.europa\.eu\//,''):null;
    const expected='eli/dl/event/'+id,identityKeys=['id','@id'].filter(key=>Object.hasOwn(activity,key));
    const exact=record.payload.data.filter(node=>node.activity_id===id||['id','@id'].some(key=>relative(node?.[key])===expected));
    const terms=activity.parliamentary_term===undefined?null:Array.isArray(activity.parliamentary_term)?activity.parliamentary_term:[activity.parliamentary_term];
    const termMatches=terms===null||terms.length>0&&terms.every(term=>{
      if(typeof term==='string')return relative(term)==='org/ep-10';
      const keys=['id','@id'].filter(key=>Object.hasOwn(term||{},key));return keys.length>0&&keys.every(key=>relative(term[key])==='org/ep-10');
    });
    if(retainedBody&&exact.length===1&&identityKeys.length>0&&identityKeys.every(key=>relative(activity[key])===expected)&&
      termMatches&&retainedBody.documentDate===activity.activity_date&&['def/ep-activities/PLENARY_DEBATE_SPEECH','def/ep-activities/PLENARY_DEBATE_WRITTEN_STATEMENT'].includes(relative(activity.had_activity_type))) {
      bodySource=retainedBody;
      selected={xml:retainedBody.xml,textLanguage:retainedBody.textLanguage,sourceFragmentKey:retainedBody.sourceFragmentKey,
        translationType:retainedBody.translationType,availableTextLanguages:retainedBody.availableTextLanguages,languageTags:transcriptLanguage(retainedBody.xml).tags};
    }
  }
  const details=speechSpeakerDetails(activity);
  const speakers=await speakerIdentities.enrich(details,activity.activity_date,{chairs:details.filter(person=>person.sittingRole==='chair').map(person=>person.id),profileIds:details.map(person=>person.id)});
  return {
    ...speechSummary(activity),
    ...selected,
    speakers,
    textCache:bodySource?{sourceFetchedAt:bodySource.fetchedAt,sourceUrl:bodySource.sourceUrl,checkedAt:bodySource.checkedAt,stale:false,refreshInProgress:false,refreshError:null,availableLanguages:selected.availableTextLanguages,coverage:'returned-languages-only'}:{sourceFetchedAt:new Date(record.fetchedAt).toISOString(),stale:Boolean(record.stale),refreshInProgress:Boolean(record.refreshInProgress),refreshError:record.refreshError || null,availableLanguages:selected.availableTextLanguages,coverage:'returned-languages-only'},
    video: {
      available: false,
      reason:
        "A recording lookup and interpretation-track API is not available in the documented speech service.",
    },
    fetchedAt: bodySource?bodySource.fetchedAt:new Date(record.fetchedAt).toISOString(),
    ...(bodySource&&refreshFailure?{sourceReadError:refreshFailure}:{}),
    metadataSource:{url:record.url,fetchedAt:new Date(record.fetchedAt).toISOString()},
  };
}

// Log only a fixed classification once per feed and shape per process.
// Never log the supplied identifier, feed body or parser error.
const reportedFeedIds=new Set();
function reportFeedId(entity,id) {
  const shape=!id?'missing':!id.startsWith('https://data.europarl.europa.eu/')?'unexpected-origin':
    id.startsWith('https://data.europarl.europa.eu/'+entity+'/')?'unexpected-suffix':'unexpected-path';
  const key=entity+':'+shape;
  if(reportedFeedIds.has(key))return;
  reportedFeedIds.add(key);
  console.warn('[odp-feed-id]',entity,shape);
}
export function parseFeed(xml, entity, incomplete=()=>{}) {
  if(!['org','person'].includes(entity)||/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)
    throw new HttpError(502, "feed_invalid", "Parliament returned an invalid update feed.");
  const parsed = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    processEntities: false,
    parseTagValue: false,
  }).parse(xml);
  if (!Object.hasOwn(parsed, "feed"))
    throw new HttpError(
      502,
      "feed_invalid",
      "Parliament returned an invalid update feed.",
    );
  if([parsed.feed?.link].flat().some(link=>link?.['@_rel']==='next'))
    throw new HttpError(502,'feed_incomplete','Parliament returned a paginated update feed.');
  const entries = parsed.feed?.entry===undefined ? [] : [parsed.feed.entry].flat();
  const updates = new Map();
  const prefix='https://data.europarl.europa.eu/'+entity+'/';
  let ignored=0;
  for (const entry of entries) {
    const id=typeof entry?.id==='string'?entry.id:'';
    const key=id.startsWith(prefix)?id.slice(prefix.length):'';
    // The organisation feed also lists aliases and ep-0. Neither is a
    // retained body key. Never map an alias to a numeric committee by name.
    if(entity==='org'&&(key==='ep-0'||/^[A-Z]+(?:[0-9]+|[-_][A-Z]+)?$/.test(key))) {
      ignored++;
      continue;
    }
    if(!(entity==='org'?bodyId.test(key):/^[1-9]\d*$/.test(key))) {
      reportFeedId(entity,id);incomplete();continue;
    }
    const timestamp=typeof entry.updated==='string'?Date.parse(entry.updated):NaN;
    if(!Number.isFinite(timestamp)){incomplete();continue;}
    const existing = updates.get(key);
    if (!existing || timestamp>Date.parse(existing.updated))
      updates.set(key, { id:key, updated:entry.updated });
  }
  if(entries.length>ignored&&!updates.size)
    throw new HttpError(502,'feed_invalid','Parliament returned no usable update entries.');
  return [...updates.values()];
}
async function feed(endpoint, params, entity, incomplete) {
  const url = new URL(ODP_BASE + endpoint);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return boundedUpstream(async()=>{
    const r = await observedOdpFetch(url, {
      headers: {
        Accept: "application/atom+xml",
        "User-Agent":
          userAgent("update feed"),
      },
      signal: AbortSignal.timeout(25000),
      redirect: 'error',
    });
    const limited=upstreamResponseError(r);
    if(limited){await r.body?.cancel();throw limited;}
    if (r.status === 204) return [];
    if (!r.ok)
      throw new HttpError(
        502,
        "feed_unavailable",
        `Parliament update feed unavailable (${r.status}).`,
      );
    const xml = await r.text();
    if (xml.length > 12 * 1024 * 1024)
      throw new HttpError(
        502,
        "feed_size",
        "Parliament update feed exceeded the allowed size.",
      );
    return parseFeed(xml, entity, incomplete);
  },{priority:'background'});
}
let syncState = {
  lastSuccess: null,
  lastAttempt: null,
  changedMeps: 0,
  changedCommittees: 0,
  error: null,
};
let syncPromise;
let syncStateRead;
// Parliament republishes its records nightly; a daily check is enough, except
// during a plenary sitting and two hours after it, when records change hourly.
const SYNC_MS = 24 * 60 * 60 * 1000;
const PLENARY_SYNC_MS = 60 * 60 * 1000;
const PLENARY_TAIL_MS = 2 * 60 * 60 * 1000;
// The sitting's agenda blocks bound its hours: from the first block start to
// the last block end plus the tail. No timed block means no window.
export function plenarySyncWindow(rows, day) {
  const values = value => Array.isArray(value) ? value : value == null ? [] : [value];
  const times = (Array.isArray(rows) ? rows : [])
    .filter(row => String(row?.had_activity_type || '').endsWith('/MEETING_PART') && String(row.activity_id || '').startsWith(`MTG-PL-${day}-TF-`))
    .flatMap(row => [...values(row.activity_start_date), ...values(row.activity_end_date)])
    .map(value => Date.parse(value)).filter(Number.isFinite);
  return times.length ? {start:Math.min(...times), end:Math.max(...times) + PLENARY_TAIL_MS} : null;
}
const sittingWindows = new Map();
async function sittingWindow(day) {
  const saved = sittingWindows.get(day);
  // Today's agenda may be published or revised during the day, so every answer
  // about today, including an empty one, is rechecked hourly. A past day's read
  // agenda is final; an unavailable one is retried after an hour.
  if (saved && (saved.known && day !== dayOf(Date.now()) || Date.now() - saved.checkedAt < PLENARY_SYNC_MS)) return saved.window;
  let window = null, known = true;
  try {
    const rows = [];
    for (let offset = 0; offset < 200; offset += 50) {
      const record = await odp(`/meetings/MTG-PL-${day}/foreseen-activities`, {limit:50, offset}, {priority:'background', signal:undefined, ttl:PLENARY_SYNC_MS});
      rows.push(...record.payload.data);
      if (record.payload.data.length < 50) break;
    }
    window = plenarySyncWindow(rows, day);
  } catch (error) { if (error?.code !== 'odp_no_content') known = false; }
  sittingWindows.set(day, {checkedAt:Date.now(), window, known});
  for (const key of sittingWindows.keys()) if (sittingWindows.size > 4) sittingWindows.delete(key);
  return window;
}
// The Brussels calendar day before `day`; 24 hours earlier is wrong across DST.
export const previousDay = day => new Date(Date.parse(day + 'T12:00:00Z') - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
async function inPlenaryWindow(now = Date.now()) {
  // A late sitting's tail can cross midnight, so yesterday's window counts too.
  for (const day of [dayOf(now), previousDay(dayOf(now))]) {
    const window = await sittingWindow(day);
    if (window && now >= window.start && now <= window.end) return true;
  }
  return false;
}
function loadSyncState() {
  return syncStateRead??=readSyncState();
}
async function readSyncState() {
  if (cacheDir)
    try {
      const saved = JSON.parse(
        await readFile(path.join(cacheDir, "sync-state.json"), "utf8"),
      );
      if (saved.lastSuccess && Number.isFinite(Date.parse(saved.lastSuccess)))
        syncState = { ...syncState, ...saved };
    } catch {}
}
export async function syncOdpFeeds({ force = false } = {}) {
  await loadSyncState();
  if (syncPromise) return syncPromise;
  if (!force && syncState.lastAttempt) {
    const elapsed = Date.now() - Date.parse(syncState.lastAttempt);
    if (elapsed < PLENARY_SYNC_MS || elapsed < SYNC_MS && !(await inPlenaryWindow().catch(() => false))) return syncState;
    if (syncPromise) return syncPromise;
  }
  syncPromise = (async () => {
    const d = await directoryData();
    const began = new Date().toISOString();
    const start = new Date(
      (syncState.lastSuccess
        ? Date.parse(syncState.lastSuccess)
        : Date.now() - 30 * 24 * 60 * 60 * 1000) -
        24 * 60 * 60 * 1000,
    )
      .toISOString()
      .slice(0, 10);
    syncState = { ...syncState, lastAttempt: began, error: null };
    try {
      let partial=false;
      const incomplete=()=>{partial=true;};
      const people = await feed(
        "/meps/feed",
        { timeframe: "custom", "start-date": start },
        "person",incomplete,
      );
      const bodies = await feed("/corporate-bodies/feed", {}, "org",incomplete);
      let changedMeps = 0,
        changedCommittees = 0;
      const current = new Set(d.members.map((m) => String(m.id)));
      let profileFailure;
      for (const update of people.filter((p) => current.has(p.id))) {
        try {
          const p = await odpProfile(update.id,false,{priority:'background'});
          if (Date.parse(update.updated) > Date.parse(p.fetchedAt)) {
            await odpProfile(update.id,true,{priority:'background'});
            changedMeps++;
          }
        } catch(error) {
          // Keep the previous watermark, but let unrelated updates through.
          profileFailure??=error;
        }
      }
      // Retained bodies follow the feed in background batches on disk. A failure
      // leaves them for the next sync, whose feed still lists them.
      await prefetchCorporateBodies(bodies.map(update => update.id), {priority:'background', memory:false, signal:undefined,
        updates:new Map(bodies.map(update => [update.id, Date.parse(update.updated)]))}).catch(() => {});
      for (const update of bodies) {
        const body = d.committees.find((c) => c.id === update.id);
        if (!body) continue;
        const catalogue = {identifier:body.id,label:body.code};
        // A retained record that fails validation is read again, so a corrected
        // upstream record recovers without waiting for another feed entry.
        const validate = payload => {if (!committeeRecord(catalogue,{payload})) throw new Error('Committee details are unavailable.');};
        let record = await odp(`/corporate-bodies/${update.id}`,{}, {priority:'background',ttl:BODY_TTL,validate});
        if (Date.parse(update.updated) > record.fetchedAt)
          record = await odp(`/corporate-bodies/${update.id}`, {}, {force:true,priority:'background',validate});
        // A read shared with another caller may resolve without this validator,
        // so the returned record is checked again before it is published.
        validate(record.payload);
        // The directory shows a committee's details until a newer record exists.
        const shown = directorySources.find(source => source.url === record.url);
        if (shown && shown.fetchedAt >= record.fetchedAt) continue;
        publishCommitteeRecord(d,catalogue,record);
        if (directoryDetailWork?.target === d) {
          directoryDetailWork.invalid.delete(body.id);directoryDetailWork.errors.delete(body.id);
          detailCoverage(directoryDetailWork);
        }
        changedCommittees++;
      }
      if(profileFailure)throw profileFailure;
      if(partial)throw new HttpError(502,'feed_incomplete','Some Parliament update entries were unavailable.');
      syncState = {
        lastSuccess: began,
        lastAttempt: began,
        changedMeps,
        changedCommittees,
        error: null,
      };
      if (cacheDir)
        await writeFile(
          path.join(cacheDir, "sync-state.json"),
          JSON.stringify(syncState),
        );
    } catch (e) {
      syncState = { ...syncState, error: e.message };
    }
    return syncState;
  })();
  try {
    return await syncPromise;
  } finally {
    syncPromise = null;
  }
}
function scheduleSync() {
  void syncOdpFeeds().catch(() => {});
}
export async function preloadOdp() {
  await odpDirectory();
  if (indexPromise) await indexPromise;
  if (directoryDetailsPromise) await directoryDetailsPromise;
  if (!committeeDetails.complete)
    throw new Error(committeeDetails.error || "Committee detail preload is incomplete.");
  if (!indexState.complete)
    throw new Error(indexState.error || "Membership preload is incomplete.");
  const sync = await syncOdpFeeds({ force: true });
  if (sync.error) throw new Error(sync.error);
  return odpDirectory();
}

const portraits = new PortraitCache();
export async function odpPortrait(id) {
  // Portraits need only the person record, not current roster enrichment.
  return portraits.get(id, async (memberId, {priority}) => memberSummary((await mepRecord(memberId,false,{priority})).payload.data[0]).imageUrl);
}
