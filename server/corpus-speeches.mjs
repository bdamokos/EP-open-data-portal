import {booleanFromEnvironment, absolutePathFromEnvironment} from './config.mjs';
import {existsSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {SerialFactReads} from './week-story-queue.mjs';
import {CorpusReader} from './corpus-reader.mjs';
import {speechReadState} from './corpus-store.mjs';
import {requestSignal,waitForRequest} from './request-budget.mjs';
import {setTimeout as delay} from 'node:timers/promises';

// Internal bounded reads only. Source workers keep fetching official updates;
// interactive consumers never create a corpus, acquire its lease or refresh it.
const corpusDirectory=()=>{
  const current=absolutePathFromEnvironment('CORPUS_DIR');
  const found=booleanFromEnvironment('CORPUS_ENABLED')&&current&&existsSync(path.join(current,'corpus-v1.sqlite'))?current:null;
  if(!found)closeSpeechReadProbe();
  return found;
};

// Every read starts a worker and unpacks its rows again, so recent answers are
// kept until the rows they came from change. They are kept as JSON: each caller
// gets its own copy to change.
export class KeptAnswers {
  constructor({maxEntries,maxBytes}){Object.assign(this,{maxEntries,maxBytes});this.entries=new Map();this.bytes=0;}
  get(key,state) {
    const entry=this.entries.get(key);if(!entry)return null;
    this.delete(key);if(entry.state!==state)return null;
    this.entries.set(key,entry);this.bytes+=entry.bytes;return entry.json;
  }
  set(key,state,json) {
    this.delete(key);
    const bytes=2*(key.length+state.length+json.length);if(bytes>this.maxBytes)return;
    this.entries.set(key,{state,json,bytes});this.bytes+=bytes;
    while(this.entries.size>this.maxEntries||this.bytes>this.maxBytes)this.delete(this.entries.keys().next().value);
  }
  delete(key){const entry=this.entries.get(key);if(entry){this.entries.delete(key);this.bytes-=entry.bytes;}}
}
const speechAnswers=new KeptAnswers({maxEntries:64,maxBytes:16*1024*1024}),weekAnswers=new KeptAnswers({maxEntries:12,maxBytes:8*1024*1024});

// One idle read-only connection checks the state on the API thread: a few
// indexed rows, never a speech body. Any failure leaves the read to a worker.
let probe;
export function closeSpeechReadProbe() {
  if(!probe)return;
  try{probe.db.close();}catch{}
  probe=null;
}
function fileIdentity(current) {
  try {
    const file=path.join(current,'corpus-v1.sqlite'),{dev,ino}=statSync(file,{bigint:true});
    return JSON.stringify([file,String(dev),String(ino)]);
  }catch {return null;}
}
function currentState(current,params) {
  const identity=fileIdentity(current);
  if(!identity){closeSpeechReadProbe();return null;}
  try {
    if(probe?.identity!==identity) {
      closeSpeechReadProbe();
      const db=new DatabaseSync(path.join(current,'corpus-v1.sqlite'),{readOnly:true});
      try {db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON; PRAGMA cache_size=-256;');}catch(error){db.close();throw error;}
      probe={identity,db};
    }
    const found=speechReadState(probe.db,params);return found&&{...found,identity};
  }catch {closeSpeechReadProbe();return null;}
}
// Role evidence quotes the corpus-wide speech revision, which any speech write
// advances. State the current one, as a fresh read would.
function parseAnswer(json,evidenceRevision) {
  const result=JSON.parse(json);
  if(evidenceRevision!==undefined)for(const {metadata} of result.records)for(const {roleSource} of metadata?.speakers||[])if(roleSource&&'historyComplete' in roleSource) {
    if(Number.isSafeInteger(evidenceRevision))roleSource.evidenceRevision=evidenceRevision;else delete roleSource.evidenceRevision;
  }
  return result;
}
async function keptRead(answers,current,params,load) {
  const found=currentState(current,params);
  if(!found)return load(params,fileIdentity(current));
  const key=JSON.stringify([found.identity,params]),kept=answers.get(key,found.state);
  if(kept)return parseAnswer(kept,found.evidenceRevision);
  const answer=await load({...params,revisioned:true},found.identity);if(!answer)return null;
  // The worker names the state and file identity of its own snapshot, and we
  // confirm the corpus file was not replaced before or during the read.
  if(answer.state&&answer.identity===found.identity&&fileIdentity(current)===found.identity)answers.set(key,answer.state,answer.json);
  return parseAnswer(answer.json);
}

let directory,readers=[],waiting=0;
async function read(operation,params) {
  requestSignal()?.throwIfAborted();
  const current=corpusDirectory();if(!current)return null;
  if(directory!==current){directory=current;readers=Array.from({length:2},()=>new CorpusReader(current,{timeoutMs:2000}));}
  const pool=readers;let reader=pool.find(candidate=>!candidate.busy);
  try {
    // Parallel cloud/statistics walks can request their next page before the
    // previous worker exits. Wait briefly within the same bounded capacity.
    if(!reader) {
      if(waiting>=8)return null;
      waiting++;
      try {
        const deadline=performance.now()+250;
        do {await delay(10,undefined,{signal:requestSignal()});reader=pool.find(candidate=>!candidate.busy);}while(!reader&&performance.now()<deadline);
      }finally {waiting--;}
    }
    if(!reader)return null;
    return await waitForRequest(reader.query(operation,params));
  }
  catch {requestSignal()?.throwIfAborted();return null;}
}
// Only metadata reads are kept. Transcript batches are large and rarely repeat.
export async function retainedSpeechData(params) {
  requestSignal()?.throwIfAborted();
  const load=params=>read('speech-data',params),current=params.metadataOnly&&corpusDirectory();
  return current?keptRead(speechAnswers,current,params,load):load(params);
}
export const retainedSpeechPage=params=>read('speech-page',params);
export async function retainedSpeechMetadata(id) {
  const result=await retainedSpeechData({sourceIds:[id],metadataOnly:true});
  return result?.records[0]?.metadata||null;
}

export const retainedWeekCloud=params=>read('speech-cloud',params);

// A separate serial slot: large weekly metadata reads never occupy the 2 s pool.
let weekReader,weekDirectory;const weekReads=new SerialFactReads();
export async function retainedWeekSpeechFacts(params) {
  const current=corpusDirectory();if(!current)return {records:[]};
  // Facts carry no language, so every language and view of a week shares them.
  try{return await keptRead(weekAnswers,current,params,(loadParams,identity)=>weekReads.read(JSON.stringify([current,identity,loadParams]),async()=>{
    if(weekDirectory!==current){weekDirectory=current;weekReader=new CorpusReader(current,{timeoutMs:8000});}
    return weekReader.query('speech-week-facts',loadParams);
  }));}
  catch{requestSignal()?.throwIfAborted();return null;}
}
