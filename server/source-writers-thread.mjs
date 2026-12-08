import {BaseSourceBackfill} from './base-source-backfill.mjs';
import {PlacementLog} from './placement-log.mjs';
import {serveRetention} from './base-source-rpc.mjs';
import {retainBaseObservation} from './base-source-store.mjs';
import {acceptOfficialHints} from './official-context-hints.mjs';
import {acceptDocumentBodyHints} from './document-body-hints-rpc.mjs';
import {parentPort,workerData} from 'node:worker_threads';
import {odpCacheStatus,setUpstreamBridge} from './odp.mjs';
import {UpstreamRpcClient} from './upstream-rpc.mjs';
import {activityIndex,startActivityIndex} from './activity-index-worker.mjs';
import {corpus,startCorpus} from './corpus-worker.mjs';
import {observePublications} from './source-publications.mjs';
import {booleanFromEnvironment} from './config.mjs';
import {acceptSittingSnapshotHints} from './sitting-snapshot-hints-rpc.mjs';
import {watchHeapGrowth} from './memory-release.mjs';

const stopRetention=serveRetention(workerData.retentionPort,retainBaseObservation);
const rpc=new UpstreamRpcClient(workerData.upstreamPort);
setUpstreamBridge(rpc);
let stopActivity=()=>{},stopCorpus=()=>{},closing=false;
// The writer is rarely idle, so V8 would otherwise keep its garbage. Its live
// heap is ~50 MiB, so it collects after half that again, at most once a minute;
// the pauses stop only this background thread.
const heapWatch=watchHeapGrowth({growthBytes:24*1024*1024,minIntervalMs:60_000});
// The writer's own share of memory, which the process-wide figures hide.
const MIB=1024*1024;
const logMemory=()=>{
  const {heapUsed,heapTotal,external,arrayBuffers}=process.memoryUsage(),released=heapWatch.stats();
  console.warn('[writer-memory]',JSON.stringify({odpCache:odpCacheStatus(),heapUsedMiB:Math.round(heapUsed/MIB),heapTotalMiB:Math.round(heapTotal/MIB),externalMiB:Math.round(external/MIB),arrayBuffersMiB:Math.round(arrayBuffers/MIB),
    heapReleases:{count:released.collections,pauseMs:Math.round(released.pauseMs),maxPauseMs:Math.round(released.maxPauseMs)}}));
};
logMemory();
const memoryTimer=setInterval(logMemory,10*60_000);
memoryTimer.unref();
const stores=[];
const unobserve=[];
function identifyLease(service,source) {
  service.store.owner=workerData.leaseOwners[source];
  parentPort.postMessage({type:'lease-owner',source,filename:service.store.filename});
}
parentPort.on('message',message=>{
  if(!closing&&acceptOfficialHints(message)){parentPort.postMessage({type:'official-context-hints-received'});return;}
  if(!closing&&acceptDocumentBodyHints(message)){parentPort.postMessage({type:'document-body-hints-received'});return;}
  if(!closing&&acceptSittingSnapshotHints(message)){
    parentPort.postMessage({type:'sitting-hints-received'});return;
  }
  if(message?.type!=='shutdown'||closing)return;
  closing=true;clearInterval(memoryTimer);heapWatch();
  void (async()=>{
    await Promise.all([stopActivity(),stopCorpus()]);
    await stopRetention();
    for(const stop of unobserve)stop();
    for(const service of stores){service.press?.close();service.store.close();}
    rpc.close();parentPort.close();
  })().catch(error=>{console.error('[source-writers]',error.message);process.exitCode=1;rpc.close();parentPort.close();});
});
if(booleanFromEnvironment('ACTIVITY_INDEX_ENABLED')){
  const service=activityIndex();identifyLease(service,'activity');stores.push(service);unobserve.push(observePublications(service.store,'activity',message=>parentPort.postMessage(message)));
  // Generation preparation/publication already use a nested thread under this
  // same writer's lease. Notify after its committed result is visible here.
  const execute=service.worker.generationExecutor;
  service.worker.generationExecutor=async(...args)=>{const value=await execute(...args);service.store.onCommit?.();return value;};
  if(booleanFromEnvironment('BASE_SOURCE_BACKFILL'))service.worker.baseBackfill=new BaseSourceBackfill(service.store);
  if(booleanFromEnvironment('PLACEMENT_LOG_ENABLED',true))service.worker.placementLog=new PlacementLog(service.store);
  stopActivity=startActivityIndex();
}
if(booleanFromEnvironment('CORPUS_ENABLED')){
  const service=corpus();identifyLease(service,'corpus');stores.push(service);unobserve.push(observePublications(service.store,'corpus',message=>parentPort.postMessage(message)));
  stopCorpus=startCorpus();
}
