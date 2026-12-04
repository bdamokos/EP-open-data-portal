import {reportUiError} from './errorDiagnostics.mjs';
import {UiMessageError} from './uiErrors.mjs';
import {defaultUi} from './uiDefault.mjs';
import {versionedApiUrl} from '../server/api-version.mjs';
import {reportApiVersionMismatch} from './apiVersionMismatch.mjs';

// Browser budgets include the server's queue wait inside its 30s request budget,
// plus transport headroom. Questions can prepare an analysis of 5,000 saved
// sources inside that budget; other local index/corpus reads keep the short default.
export function dataTimeoutFor(route) {
  const path = route.split('?')[0];
  if (path === 'plenary-live') return 15_000;
  if (path.startsWith('hemicycle/')) return 35_000;
  if (path.startsWith('motion-comparison/')) return 90_000;
  if (path.startsWith('speech-context/')) return 60_000;
  if (path.startsWith('profile/')) return 40_000;
  if (path.startsWith('member-vote-explanations/')) return 35_000;
  if (/^(directory$|vote-periods$|speeches\/|activities\/|speech-statistics\/|speech\/|document\/|document-context\/|provisional-agreement\/|commission-followups\/|member-votes\/|decision-votes\/|member-attendance\/|speech-media\/|references$|reference-summary$|source-record$)/.test(path)) return 35_000;
  if (/^insights\/(questions|speech-cloud|procedure-context|procedure-progress|press-releases|topic-trends|legislation|participation|week-results|week-story|dossier-activity|dossier-references)$/.test(path)) return 35_000;
  return 8_000;
}

function retryTime(value, now) {
  if (value == null || String(value).trim() === '') return null;
  const seconds = Number(value);
  const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

export function responseRetryAt(response,data,now=Date.now()) {
  const times=[Number.isFinite(data?.error?.retryAt)?data.error.retryAt:null,retryTime(response.headers.get('Retry-After'),now),retryTime(data?.error?.retryAfter,now)].filter(at=>at!==null);
  return times.length?Math.max(...times):undefined;
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const finish = () => { signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(finish, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

// GET only: one deadline covers response bodies, backoff and every attempt.
// Short busy responses get at most two retries and six seconds of backoff.
export async function readJson(url, { signal, priority = 'auto', getPriority = () => priority, timeoutMs = 8_000, fetchImpl = fetch } = {}, ui = defaultUi) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timeoutError = new UiMessageError('batch6.client.the.request.took.too.long.try.again.43');
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  const active = controller.signal;
  let waited = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      active.throwIfAborted();
      const response = await fetchImpl(versionedApiUrl(url), { method: 'GET', signal: active, priority: getPriority(), credentials: 'omit', headers: { Accept: 'application/json' } });
      const data = await response.json().catch(error => {
        if(active.aborted)throw active.reason;
        if(error?.name==='AbortError'||response.ok&&error?.name!=='SyntaxError')throw error;
        return null;
      });
      active.throwIfAborted();
      reportApiVersionMismatch(response.status, data);
      if (response.ok) {
        if (!data) throw new UiMessageError('batch6.client.something.went.wrong.try.again.55');
        return data;
      }
      const now = Date.now();
      const at = responseRetryAt(response,data,now) ?? null;
      const error = Object.assign((typeof data?.error?.message==='string'&&data.error.message?new Error(data.error.message):new UiMessageError('batch6.client.the.data.service.is.unavailable.status.64',{status:String(response.status)})), {
        status: response.status, code: data?.error?.code, retryAt: at ?? undefined,
      });
      const transient = response.status === 503 && ['busy', 'upstream_busy', 'odp_rate_limited', 'request_timeout'].includes(error.code);
      const delay = at === null ? null : Math.max(250, at - now);
      if (!transient || delay === null || delay > 3000 || waited + delay > 6000 || attempt >= 2 || getPriority() === 'low') throw error;
      waited += delay;
      await pause(delay, active);
    }
  } catch(error) {
    if(!signal?.aborted)reportUiError(active.aborted?timeoutError:error,{request:url});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createDataClient(load, { maxEntries = 60, maxAge = 30_000, maxAgeFor = () => maxAge, timeoutFor = () => 8_000, prefetchDelay = 150 } = {}) {
  const cache = new Map();
  const pending = new Map();
  const prefetches = new Set();
  let prefetchTimer, prefetching = false;
  const peek = route => cache.get(route)?.data ?? null;
  const updatePriority = entry => {
    entry.priority = [...entry.consumers].some(consumer => consumer.priority !== 'low') ? 'auto' : 'low';
  };
  const release = consumer => {
    const entry = consumer.entry;
    entry.consumers.delete(consumer);
    updatePriority(entry);
    // React StrictMode can release and reacquire in the same effect flush.
    // Let that consumer rejoin before cancelling the underlying read.
    if (!entry.consumers.size) queueMicrotask(() => {
      if (entry.settled || entry.invalidated || entry.consumers.size) return;
      entry.abandoned = true;
      if (pending.get(entry.route) === entry) pending.delete(entry.route);
      entry.stop(new DOMException('The request is no longer needed.', 'AbortError'));
    });
  };
  const start = (route, priority) => {
    const controller = new AbortController();
    const entry = { route, controller, priority, consumers: new Set(), settled: false, abandoned: false, invalidated: false, replacement: null, promise: null, stop: null };
    let timer;
    const stopped = new Promise((_, reject) => { entry.stop = reason => {
      clearTimeout(timer);
      controller.abort(reason);
      reject(reason);
    }; });
    timer = setTimeout(() => entry.stop(new UiMessageError('batch6.client.the.request.took.too.long.try.again.43')), timeoutFor(route));
    const request = Promise.race([Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(route, controller.signal, { priority: entry.priority, getPriority: () => entry.priority });
    }), stopped])
      .then(data => {
        // Superseded callers receive the replacement, even if a loader ignores abort.
        if (entry.invalidated) return entry.replacement.promise;
        if (entry.abandoned) throw controller.signal.reason;
        const followups=route.startsWith('commission-followups/');
        const unavailableSpeech=/^(speeches|speech-statistics)\//.test(route)&&(data.status==='unavailable'||data.coverage?.issues?.includes('source-unavailable'));
        const clean=!unavailableSpeech&&(!followups||(!data.gaps?.length&&!data.sources?.some(source=>source.stale||source.refreshInProgress||source.refreshError)));
        cache.delete(route);
        if(clean)cache.set(route, { data, at: Date.now() });
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
        return data;
      }, error => {
        if (entry.invalidated) return entry.replacement.promise;
        if (!entry.abandoned && (error.status === 401 || error.status === 403)) cache.clear();
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        entry.settled = true;
        entry.consumers.clear();
        if (pending.get(route) === entry) pending.delete(route);
      });
    entry.promise = request;
    pending.set(route, entry);
    return entry;
  };
  const get = (route, { force = false, priority = 'auto', signal } = {}) => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const saved = cache.get(route);
    if (!force && saved && Date.now() - saved.at < maxAgeFor(saved.data,route)) return Promise.resolve(saved.data);
    const entry = pending.get(route) || start(route, priority);
    const consumer = { entry, priority };
    entry.consumers.add(consumer);
    updatePriority(entry);
    // Calls without a signal deliberately retain the read until it settles,
    // including an in-flight prefetch whose remaining batch was cancelled.
    if (!signal) return entry.promise;
    return new Promise((resolve, reject) => {
      const abort = () => { release(consumer); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      entry.promise.then(data => {
        signal.removeEventListener('abort', abort);
        release(consumer);
        resolve(data);
      }, error => {
        signal.removeEventListener('abort', abort);
        release(consumer);
        reject(error);
      });
    });
  };
  const schedulePrefetch = () => {
    if (prefetchTimer || prefetching || !prefetches.size) return;
    prefetchTimer = setTimeout(async () => {
      prefetchTimer = null;
      // Leave capacity for reads the user has actually requested.
      if ([...pending.values()].some(entry => entry.priority !== 'low')) { schedulePrefetch(); return; }
      const batch = prefetches.values().next().value;
      if (!batch) return;
      const route = batch.next().value;
      if (!route) { prefetches.delete(batch); schedulePrefetch(); return; }
      prefetching = true;
      try { await get(route, { priority: 'low' }); }
      catch { prefetches.delete(batch); } // Speculation must not surface errors or keep hitting a busy upstream.
      finally { prefetching = false; schedulePrefetch(); }
    }, prefetchDelay);
  };
  return { peek, get, reuse(from,to,data) {
    const saved=cache.get(from);
    if(!saved||saved.data!==data||cache.has(to)||pending.has(to))return false;
    cache.set(to,{...saved});
    while(cache.size>maxEntries)cache.delete(cache.keys().next().value);
    return true;
  }, prefetch(routes) {
    if (!routes.length) return () => {};
    const batch = new Set(routes).values();
    prefetches.add(batch);
    schedulePrefetch();
    // Keep an in-flight read available to a foreground caller joining it.
    return () => {
      prefetches.delete(batch);
      if (!prefetches.size) { clearTimeout(prefetchTimer); prefetchTimer = null; }
    };
  }, expireMatching(matches) {
    for (const [route, entry] of cache) if (matches(route)) entry.at = -Infinity;
    for (const [route, entry] of [...pending]) if (matches(route)) {
      pending.delete(route);
      if (!entry.consumers.size) {
        entry.abandoned = true;
        entry.stop(new DOMException('The request is no longer needed.', 'AbortError'));
        continue;
      }
      const replacement = start(route, entry.priority);
      for (const consumer of entry.consumers) {
        consumer.entry = replacement;
        replacement.consumers.add(consumer);
      }
      entry.consumers.clear();
      entry.replacement = replacement;
      entry.invalidated = true;
      entry.stop(new DOMException('The request was replaced.', 'AbortError'));
    }
  } };
}

const LONG_MAX_AGE = 300_000;
const DEFAULT_MAX_AGE = 30_000;
const sourceGap = source => Boolean(source?.stale || source?.refreshInProgress || source?.refreshError);
// Directory and vote-period reads stay saved for five minutes only when they are
// whole: partial, unavailable or stale calendars and committee-detail errors
// keep the short default so a recovered server is picked up on the next visit.
export function sharedReadMaxAge(data, route) {
  if (!/^(directory|vote-periods)$/.test(route) || !data || typeof data !== 'object') return DEFAULT_MAX_AGE;
  if (route === 'directory') return data.committeeDetails?.error ? DEFAULT_MAX_AGE : LONG_MAX_AGE;
  const coverage = data.coverage;
  if (coverage?.status !== 'complete' || coverage.retryable === true || data.stale || data.error) return DEFAULT_MAX_AGE;
  if (Array.isArray(coverage.years) && coverage.years.some(year => year?.error || year?.sources?.some(sourceGap))) return DEFAULT_MAX_AGE;
  return LONG_MAX_AGE;
}
