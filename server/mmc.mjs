import {booleanFromEnvironment} from './config.mjs';
import {readFile} from 'node:fs/promises';
import {writeCacheFile} from './cache-publication.mjs';
import path from 'node:path';
import { boundedUpstream, upstreamResponseError, odp, speechSummary } from './odp.mjs';
import { activityIndex } from './activity-index-worker.mjs';
import { HttpError } from './http-utils.mjs';
import { playerContent, playerAudioMapping, settledRecordingTtl } from './player-content.mjs';
import {requestSignal,sharedRequest,waitForRequest,isLocalRequestFailure} from './request-budget.mjs';
import {userAgent} from './user-agent.mjs';
import {retainedSpeechMetadata} from './corpus-speeches.mjs';
import {MMC_BASE,validateCatalogue,recordingCatalogue} from './mmc-catalogue.mjs';

export {MMC_BASE,validateCatalogue};
export const SPEECH_MEDIA_VERSION=4;
const DAY = 86400000;
const root = () => process.env.ODP_CACHE_DIR ? path.join(process.env.ODP_CACHE_DIR, 'mmc') : null;
const pending = new Map();
const memory = new Map();
const failures = new Map();
const idPattern = /^\d{8}-[A-Z0-9-]{1,80}$/;
const speechPattern = /^MTG-PL-\d{4}-\d{2}-\d{2}-[A-Z0-9-]{1,80}$/;
const reason = {
  'catalogue-missing': 'Recording unavailable.',
  'catalogue-invalid': 'The saved recording catalogue could not be verified.',
  'catalogue-unavailable': 'Recording unavailable.',
  'missing-times': 'This contribution has no usable video start and end times.',
  'invalid-duration': 'The returned speech duration exceeds the one-hour prototype clip limit.',
  'not-recorded-speech': 'This contribution is not a recorded oral speech.',
  'metadata-unavailable': 'Recording details are temporarily unavailable.',
  'outside-recording': 'The speech is outside the returned recording coverage.',
  'ambiguous': 'More than one recording covers this speech; the match needs checking.',
  'audio-unverified': 'This recording’s requested language track has not been verified.',
  'audio-unavailable': 'This recording does not offer the requested language track.',
  'audio-selection-unverified': 'Automatic selection of this recording’s requested language track has not been verified.',
  'audio-metadata-unavailable': 'The recording’s audio mapping is temporarily unavailable.',
  'audio-metadata-mismatch': 'The player audio metadata does not match the recording’s identity and coverage.',
};

async function smallJson(filename, limit = 2 * 1024 * 1024) {
  const text = await readFile(filename, 'utf8');
  if (Buffer.byteLength(text) > limit) throw new Error('Metadata exceeded size limit.');
  return JSON.parse(text);
}

export function officialEmbed(detail, id) {
  if (detail?.mediaBusinessId !== id) return null;
  for (const asset of detail.mediaAssets || []) {
    try {
      const url = new URL(asset.url);
      if (url.origin === 'https://webstreaming.europarl.europa.eu' && !url.username && !url.password && !url.hash && url.pathname === '/ep/embed/embed.html' && url.searchParams.getAll('event').length === 1 && url.searchParams.get('event') === id) return url.href;
    } catch { /* Unknown assets are not embeds. */ }
  }
  return null;
}

async function freshDetail(id, directory) {
  if (pending.has(id)) return waitForRequest(pending.get(id));
  const task = sharedRequest(signal=>boundedUpstream(async () => {
    const url = MMC_BASE + '/media/' + id;
    const response = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': userAgent('recording metadata') }, signal: AbortSignal.any([signal,AbortSignal.timeout(25000)]), redirect: 'error' });
    const limited=upstreamResponseError(response,{source:'multimedia'});
    if(limited){await response.body?.cancel();throw limited;}
    if (!response.ok) {await response.body?.cancel();throw new Error(`Multimedia recording details unavailable (${response.status}).`);}
    const text = await response.text();
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new Error('Multimedia metadata exceeded size limit.');
    const payload = JSON.parse(text), detail = payload.resultJSON?.content;
    signal.throwIfAborted();
    if (!officialEmbed(detail, id) || !Number.isFinite(Date.parse(detail.meetingStartDate)) || Date.parse(detail.meetingEndDate) <= Date.parse(detail.meetingStartDate)) throw new Error('Multimedia returned invalid recording details.');
    const record = { url, fetchedAt: new Date().toISOString(), payload };
    memory.set(id, record);
    failures.delete(id);
    if (directory) {
      const filename = path.join(directory, 'recordings', id + '.json');
      await writeCacheFile(filename,JSON.stringify(record),{signal});
    }
    signal.throwIfAborted();
    return { ...record, stale: false };
  },{source:'multimedia',signal})).catch(error=>{if(!isLocalRequestFailure(error))failures.set(id,{retryAt:Date.now()+3600000,message:String(error.message).slice(0,200)});throw error;}).finally(() => pending.delete(id));
  pending.set(id, task);
  return waitForRequest(task);
}

export async function recordingDetail(id, directory) {
  requestSignal()?.throwIfAborted();
  if (!idPattern.test(id)) throw new Error('Invalid recording identifier.');
  let saved = memory.get(id);
  if (!saved && directory) {
    try { saved = await smallJson(path.join(directory, 'recordings', id + '.json')); } catch { /* Cold cache. */ }
  }
  requestSignal()?.throwIfAborted();
  if (saved && saved.url === MMC_BASE + '/media/' + id && officialEmbed(saved.payload?.resultJSON?.content, id) && Number.isFinite(Date.parse(saved.fetchedAt))) {
    memory.set(id, saved);
    const stale = Date.now() - Date.parse(saved.fetchedAt) >= settledRecordingTtl(saved.fetchedAt, saved.payload?.resultJSON?.content?.meetingEndDate);
    if (stale && (!failures.has(id) || failures.get(id).retryAt<=Date.now())) void freshDetail(id, directory).catch(() => {});
    return { ...saved, stale, refreshError: failures.get(id)?.message || null };
  }
  if (failures.get(id)?.retryAt>Date.now()) throw new Error(failures.get(id).message);
  return freshDetail(id, directory);
}

export function clipUrl(base, language, audio, start, end) {
  const url = new URL(base);
  url.searchParams.delete('start');
  url.searchParams.delete('end');
  url.searchParams.set('language', language);
  url.searchParams.set('audio', audio);
  url.searchParams.set('autoplay', 'true');
  url.searchParams.set('analytics', 'false');
  // The published embed parser rejects percent-encoded ISO colons.
  return url.href + '&start=' + start + '&end=' + end;
}

const meetingRange = record => {
  const detail = record.payload.resultJSON.content;
  return [detail.meetingStartDate, detail.meetingEndDate];
};

export function matchRecording(speech, details, range = meetingRange) {
  const start = Date.parse(speech.start), end = Date.parse(speech.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { status: 'missing-times' };
  const matches = details.filter(record => {
    const [from, to] = range(record);
    return start >= Date.parse(from) && end <= Date.parse(to);
  });
  if (matches.length !== 1) return { status: matches.length ? 'ambiguous' : 'outside-recording' };
  return { status: 'matched', record: matches[0], startUtc: new Date(Math.floor(start / 1000) * 1000).toISOString().replace('.000Z', 'Z'), endUtc: new Date(Math.ceil(end / 1000) * 1000).toISOString().replace('.000Z', 'Z') };
}

async function speechForMedia(id) {
  if (!speechPattern.test(id)) throw new HttpError(400, 'invalid_speech', 'Invalid speech identifier.');
  if (booleanFromEnvironment('ACTIVITY_INDEX_ENABLED')) {
    const store = activityIndex().store;
    const saved = store.db.prepare('SELECT body FROM items WHERE generation=? AND source_key=? LIMIT 1').get(store.servingGeneration?.() ?? store.status().servingGeneration, '/speeches/' + id);
    if (saved) {
      const row=JSON.parse(saved.body);
      return { id:row.sourceId, date:row.date, start:row.start, end:row.end, kind:row.speechKind };
    }
  }
  const retained=await retainedSpeechMetadata(id);
  if(retained)return retained.summary;
  const result = await odp('/speeches/' + id);
  const activity = result.payload.data.find(row => row.activity_id === id);
  if (!activity) throw new HttpError(404, 'speech_not_found', 'This speech is unavailable.');
  return speechSummary(activity);
}

export async function speechMedia(id, language, audio = language, dependencies = {}) {
  const directory = dependencies.directory ?? root();
  const speech = await (dependencies.speech || speechForMedia)(id);
  const base = { speechId: id, available: false, embedUrl: null, originalEmbedUrl: null, requestedAudio: audio, initialAudio: audio, availableAudioLanguages: [], audioVerification: 'unverified', selectionMethod: null, selectionVerifiedLanguages: [], requiresAudioCheck: false, audioMapping: null, recording: null, clip: null, provenance: { documentedSpeechApi: true, documentedMediaApi: false, documentedPlayerControl: false, documentedAudioContentApi: false, htmlScraping: false, catalogueRefresh: 'Automatic date-scoped public search with retained snapshots and bounded retry.' } };
  const fail = (status, additions = {}) => ({ ...base, ...additions, status, reason: reason[status] });
  if (!['PLENARY_DEBATE_SPEECH', 'VOTE_EXPLANATION_ORAL', 'PLENARY_PROCEEDING_SPEECH', 'PLENARY_CHAIR_SPEECH'].includes(speech.kind)) return fail('not-recorded-speech');
  if (!Number.isFinite(Date.parse(speech.start)) || !Number.isFinite(Date.parse(speech.end)) || Date.parse(speech.end) <= Date.parse(speech.start)) return fail('missing-times');
  if (Date.parse(speech.end)-Date.parse(speech.start)>3600000) return fail('invalid-duration');
  let catalogue;
  try { catalogue = dependencies.catalogue ? validateCatalogue(dependencies.catalogue) : await (dependencies.loadCatalogue || recordingCatalogue)(speech.date,directory); }
  catch (error) { if(isLocalRequestFailure(error))throw error;return fail(dependencies.catalogue?'catalogue-invalid':'catalogue-unavailable'); }
  base.provenance.catalogue = { fetchedAt: catalogue.fetchedAt, dateFrom: catalogue.dateFrom, dateTo: catalogue.dateTo, total: catalogue.total, sourcePages: catalogue.sourcePages.map(page => page.url), acquisition: catalogue.acquisition, stale:Boolean(catalogue.stale),refreshInProgress:Boolean(catalogue.refreshInProgress),refreshError:catalogue.refreshError||null };
  const candidates = catalogue.records.filter(row => row.start.slice(0, 10) === speech.date && row.status === 'RECORDED');
  if (!candidates.length) return fail('catalogue-missing');
  const results = await Promise.allSettled(candidates.map(row => (dependencies.detail || recordingDetail)(row.id, directory)));
  // A failed candidate could overlap the successful one; do not silently choose it.
  if (results.some(result => result.status === 'rejected')) return fail('metadata-unavailable');
  const recordings = results.map(result => result.value);
  // Every candidate establishes uniqueness, including recordings that do not overlap.
  base.provenance.recordingSources = recordings.map(record => ({url: record.url, fetchedAt: record.fetchedAt, stale: Boolean(record.stale), refreshInProgress: Boolean(record.refreshInProgress), refreshError: record.refreshError || null}));
  // Detail times can stay at the scheduled sitting while the player reports the stream it holds, so every candidate's player decides the match and its uniqueness.
  const players = await Promise.allSettled(recordings.map(record => (dependencies.content || playerContent)(record.payload.resultJSON.content.mediaBusinessId, directory)));
  const playerFailed = players.some(result => result.status === 'rejected');
  base.provenance.playerSources = players.flatMap(result => result.status === 'fulfilled' ? [{url: result.value.url, recordingId: result.value.payload?.commonId ?? null, fetchedAt: result.value.fetchedAt, stale: Boolean(result.value.stale), refreshError: result.value.refreshError || null}] : []);
  const playerOf = record => players[recordings.indexOf(record)].value;
  const playerMatch = playerFailed ? null : matchRecording(speech, recordings, record => {
    const payload = playerOf(record).payload;
    return payload?.commonId === record.payload.resultJSON.content.mediaBusinessId ? [payload.startDate, payload.endDate] : [];
  });
  if (playerMatch?.status === 'ambiguous') return fail('ambiguous');
  // A detail match without a usable player still identifies the recording for its full-recording link.
  const match = playerMatch?.status === 'matched' ? playerMatch : matchRecording(speech, recordings);
  if (match.status !== 'matched') return fail(playerFailed ? 'audio-metadata-unavailable' : match.status);
  const detail = match.record.payload.resultJSON.content, official = officialEmbed(detail, detail.mediaBusinessId);
  const additions = {
    originalEmbedUrl: clipUrl(official, language, 'or', match.startUtc, match.endUtc),
    recording: { id: detail.mediaBusinessId, start: detail.meetingStartDate, end: detail.meetingEndDate, websiteUrl: 'https://multimedia.europarl.europa.eu/' + language + '/webstreaming/plenary-session_' + detail.mediaBusinessId, officialEmbedUrl: official, sourceUrl: match.record.url, sourceFetchedAt: match.record.fetchedAt, stale: match.record.stale || false, refreshError:match.record.refreshError || null },
    clip: { startUtc: match.startUtc, endUtc: match.endUtc, speechStart: speech.start, speechEnd: speech.end, precision: 'UTC seconds rounded outward; streaming segments may add padding, not frame exact.' },
  };
  if (playerFailed) return fail('audio-metadata-unavailable', additions);
  if (playerMatch.status !== 'matched') return fail('audio-metadata-mismatch', additions);
  const content = playerOf(match.record);
  let mapping;
  try { mapping = playerAudioMapping(content); }
  catch { return fail('audio-metadata-unavailable', additions); }
  Object.assign(additions, {
    audioMapping: mapping,
    availableAudioLanguages: mapping.channels.map(channel => channel.language),
    audioVerification: 'official-content-map',
    selectionMethod: 'official-embed-parameter',
  });
  if (!additions.availableAudioLanguages.includes(audio)) return fail('audio-unavailable', additions);
  // The official player applies audio and autoplay during its own startup.
  return { ...base, ...additions, status: 'matched', available: true, reason: null, embedUrl: clipUrl(official, language, audio, match.startUtc, match.endUtc) };
}
