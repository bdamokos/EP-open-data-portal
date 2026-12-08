import {retentionClient,setRetentionForwarder} from './base-source-rpc.mjs';
import {forwardOfficialHints} from './official-context-hints.mjs';
import {forwardDocumentBodyHints} from './document-body-hints-rpc.mjs';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Worker,MessageChannel} from 'node:worker_threads';
import {booleanFromEnvironment} from './config.mjs';
import {defaultUpstreamServices} from './upstream-services.mjs';
import {serveUpstreamPort} from './upstream-rpc.mjs';
import {forwardSittingSnapshotHints} from './sitting-snapshot-hints-rpc.mjs';

// One worker owns both existing loops. A replacement starts only after exit;
// durable SQLite leases still fence any unfinished generation task.
// The writer is busy most of the time, so V8 kept its young generation at the
// default maximum (64 MiB) for good. A small one means more scavenges and earlier
// promotion of objects that live across a batch, which the heap watch collects.
export const SOURCE_WRITER_HEAP=Object.freeze({maxOldGenerationSizeMb:512,maxYoungGenerationSizeMb:16});
export function startSourceWriters({
  enabled=booleanFromEnvironment('ACTIVITY_INDEX_ENABLED')||booleanFromEnvironment('CORPUS_ENABLED'),
  createWorker=(url,options)=>new Worker(url,options),
  workerUrl=new URL('./source-writers-thread.mjs',import.meta.url),workerData={},
  services=defaultUpstreamServices().upstreamPortServices(),onPublication=()=>{},log=console.error,
  restartMs=1000,maxRestartMs=60_000,drainMs=8_000,
}={}) {
  let worker,disposeRetention,disposePort,restartTimer,stopping=false,attempt=0,exited=Promise.resolve();
  const launch=()=>{
    if(stopping)return;
    const {port1,port2}=new MessageChannel();
    const capture=new MessageChannel(),client=retentionClient(capture.port1);
    setRetentionForwarder(client.send);disposeRetention=()=>{setRetentionForwarder(null);client.close();};
    disposePort=serveUpstreamPort(port1,services);
    const started=Date.now(),leaseOwners={activity:randomUUID(),corpus:randomUUID()},leaseFiles=new Map();
    try {worker=createWorker(workerUrl,{workerData:{...workerData,sourceWriter:true,retentionPort:capture.port2,leaseOwners,upstreamPort:port2},transferList:[port2,capture.port2],resourceLimits:{...SOURCE_WRITER_HEAP}});}
    catch(error){disposeRetention();capture.port2.close();disposePort();port2.close();log('[source-writers]',error.message);schedule();return;}
    const stopHints=forwardSittingSnapshotHints(worker),stopOfficialHints=forwardOfficialHints(worker),stopBodyHints=forwardDocumentBodyHints(worker);
    exited=new Promise(resolve=>{
      worker.on('message',message=>{
        if(message?.type==='lease-owner'&&Object.hasOwn(leaseOwners,message.source))leaseFiles.set(message.source,message.filename);
        if(message?.type==='publication')onPublication(message);
      });
      worker.once('error',error=>log('[source-writers]',error.message));
      worker.once('exit',code=>{
        stopHints();stopOfficialHints();stopBodyHints();disposeRetention();disposePort();worker=undefined;
        // Exit proves this isolate can no longer write. Never clear another
        // process's lease, including a takeover that raced with termination.
        for(const [source,filename] of leaseFiles){
          let db;
          try {db=new DatabaseSync(filename);db.prepare('DELETE FROM lease WHERE id=1 AND owner=?').run(leaseOwners[source]);}
          catch(error){log('[source-writers]',`Lease cleanup failed: ${error.message}`);}
          finally {db?.close();}
        }
        resolve();
        if(!stopping){log('[source-writers]',`Worker exited (${code}); restarting.`);if(Date.now()-started>=60_000)attempt=0;schedule();}
      });
    });
  };
  const schedule=()=>{
    const delay=Math.min(maxRestartMs,restartMs*2**Math.min(attempt++,16));
    restartTimer=setTimeout(launch,delay);restartTimer.unref();
  };
  if(enabled)launch();
  let stopPromise;
  return ()=>stopPromise??=(async()=>{
    stopping=true;clearTimeout(restartTimer);disposeRetention?.();
    if(!worker)return;
    worker.postMessage({type:'shutdown'});
    const timer=setTimeout(()=>{
      log('[source-writers]','Drain deadline exceeded; terminating worker and releasing its leases after exit.');
      void worker?.terminate();
    },drainMs);timer.unref();
    try {await exited;}finally {clearTimeout(timer);}
  })();
}
