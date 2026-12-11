import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { CorpusStore } from './corpus-store.mjs';
import { HttpError } from './http-utils.mjs';

const CORPUS_READER_WORKER='corpus-reader';

// SQLite searches and status scans are synchronous. Run them on a read-only
// connection off the API thread; allow one query at a time and terminate slow
// readers so broad searches cannot queue unbounded work or delay writer leases.
export class CorpusReader {
  constructor(directory,{indexFile=null,timeoutMs=5000,statusTimeoutMs=6500}={}) {
    Object.assign(this,{directory,indexFile,timeoutMs,statusTimeoutMs});this.busy=false;
  }
  async query(operation,params) {
    if(this.busy)throw new HttpError(503,'corpus_busy','A corpus query is already running. Please retry shortly.');
    this.busy=true;
    // Cold count scans get a little more time, within the client's 8 s bound.
    const timeoutMs=operation==='status'?this.statusTimeoutMs:this.timeoutMs;
    let worker,timer,timedOut=false;
    try {
      worker=new Worker(new URL(import.meta.url),{workerData:{type:CORPUS_READER_WORKER,directory:this.directory,indexFile:this.indexFile,operation,params,deadlineMs:Date.now()+timeoutMs}});
      return await new Promise((resolve,reject)=>{
        timer=setTimeout(()=>{timedOut=true;reject(operation==='status'
          ?new HttpError(503,'corpus_status_timeout','Corpus status is temporarily unavailable. It may still be warming up. Coverage is unknown; please retry shortly.')
          :new HttpError(503,'corpus_query_timeout','The corpus query took too long. Try fewer words or narrower filters.'));},timeoutMs);
        worker.once('message',message=>message.error?reject(new Error(message.error)):resolve(message.result));
        worker.once('error',reject);
        worker.once('exit',code=>reject(new Error(`Corpus reader exited before returning a result (${code}).`)));
      });
    } finally {
      clearTimeout(timer);
      // Native SQLite or optional cache-file I/O can delay termination. Return
      // transcript results/timeouts immediately, but keep the slot until exit.
      if(worker && (timedOut||operation.startsWith('speech-')&&operation!=='speech-week-facts')) {
        void worker.terminate().then(()=>{this.busy=false;},()=>{});
      }
      else {if(worker)await worker.terminate();this.busy=false;}
    }
  }
}

// Identity enrichment is optional. Leave time for returning the retained text
// even when a cached roster/profile read is slow or unavailable.
// odp.mjs starts upstream services at import, so reader workers load it only
// for the transcript operation that enriches identities.
export async function retainedSpeechMetadata(result,{deadlineMs=Date.now()+1000,enrich}={}) {
  if(!enrich){
    // A failed import only loses identity enrichment, not the retained header.
    try{const {cachedSpeakerIdentities}=await import('./odp.mjs');enrich=(...args)=>cachedSpeakerIdentities.enrich(...args);}
    catch{enrich=people=>people;}
  }
  const {summary,speakers:people,sourceUrl,fetchedAt,headerSources,availableTextLanguages=[]}=result.metadataRecord;
  const waitMs=Math.max(0,Math.min(250,deadlineMs-Date.now()-100));
  let speakers=people,timer;
  if(waitMs>0)try {
    speakers=await Promise.race([
      enrich(people,summary.date,{chairs:people.filter(person=>person.sittingRole==='chair').map(person=>person.id),profileIds:people.map(person=>person.id)}),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(people),waitMs);}),
    ]);
  }catch { /* The retained header remains usable without identity enrichment. */ }
  finally {clearTimeout(timer);}
  return {...summary,speakers,xml:null,textLanguage:result.textLanguage,translationType:result.translationType,
    sourceFragmentKey:result.sourceFragmentKey,availableTextLanguages:[...new Set([...result.availableTextLanguages,...availableTextLanguages])],fetchedAt:result.fetchedAt,
    textCache:{sourceFetchedAt:result.fetchedAt,stale:false,refreshInProgress:false,refreshError:null,availableLanguages:result.availableTextLanguages,coverage:'returned-languages-only'},
    video:{available:false,reason:'Recording lookup uses the separate speech media service.'},
    metadataSource:{url:sourceUrl,fetchedAt,headerSources}};
}

// Worker bodies run inside a function so this module has no top-level await;
// see activity-generation-worker.mjs. Other workers import this module
// transitively, so the body runs only for workers this reader started.
if(!isMainThread && workerData?.type===CORPUS_READER_WORKER)void (async()=>{
  let store;
  try {
    store=new CorpusStore(workerData.directory,{indexFile:workerData.indexFile,readOnly:true});
    const result=workerData.operation==='question-followups'
      ?(await import('./question-followups.mjs')).questionFollowups(store,workerData.params)
      :workerData.operation==='speech-week-facts'?store.weekSpeechFacts(workerData.params):workerData.operation==='speech-cloud'?store.weekCloud(workerData.params):workerData.operation==='speech-transcript'?store.speechTranscript(workerData.params):workerData.operation==='speech-data'?store.speechData(workerData.params):workerData.operation==='speech-page'?store.speechPage(workerData.params):workerData.operation==='status'?store.status(workerData.params):workerData.operation==='text'?store.text(workerData.params):store.search(workerData.params);
    if(workerData.operation==='speech-transcript'&&result.metadataRecord) {
      try {
        result.metadata=await retainedSpeechMetadata(result,{deadlineMs:workerData.deadlineMs});
      }catch {result.metadataUnavailable=true;}
    }
    if(workerData.operation==='speech-transcript')delete result.metadataRecord;
    parentPort.postMessage({result:workerData.operation==='search' && result?{...result,coverage:store.coverage()}:result});
  } catch(error) {parentPort.postMessage({error:error.message});}
  finally {store?.close();}
})();
