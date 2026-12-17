import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {MemberVoteRecordReader,memberVoteRecordReadFailure} from './member-vote-record.mjs';
import {HttpError} from './http-utils.mjs';
import {absolutePathFromEnvironment} from './config.mjs';
import {requestSignal} from './request-budget.mjs';

const unavailableMessage='Voting records are temporarily unavailable.';
const unavailable=()=>new HttpError(503,'member_vote_record_unavailable',unavailableMessage);
const retryable=code=>Object.assign(new HttpError(503,code,unavailableMessage),{retryAfter:1});

// Run one read at a time off the HTTP thread, including while a worker retires.
export class MemberVoteRecordService {
  #worker=null;
  #idleTimer;
  #retirement=null;
  #active=false;
  #rejectRequest;
  #requestId=0;

  constructor({directory=()=>absolutePathFromEnvironment('ACTIVITY_INDEX_DIR'),timeoutMs=5000,idleMs=60_000}={}) {
    this.directory=directory;
    this.timeoutMs=timeoutMs;
    this.idleMs=idleMs;
  }

  get busy() {return this.#active||this.#retirement!==null;}

  #startWorker() {
    const worker=new Worker(new URL(import.meta.url),{
      workerData:{type:'member-vote-record'},resourceLimits:{maxOldGenerationSizeMb:256},
    });
    const fail=error=>{
      if(this.#worker!==worker)return;
      this.#rejectRequest?.(error);
      void this.#retireWorker();
    };
    worker.on('error',()=>fail(retryable('busy')));
    worker.once('exit',()=>fail(unavailable()));
    return worker;
  }

  #retireWorker() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer=undefined;
    if(this.#worker) {
      const worker=this.#worker;
      this.#worker=null;
      this.#retirement=worker.terminate().finally(()=>{this.#retirement=null;});
    }
    return this.#retirement;
  }

  async close() {
    this.#rejectRequest?.(unavailable());
    await this.#retireWorker();
  }

  async query(id,query) {
    if(this.busy)throw retryable('busy');
    this.#active=true;
    clearTimeout(this.#idleTimer);
    this.#idleTimer=undefined;
    const signal=requestSignal();
    let worker,timer,abort,onMessage;
    try {
      signal?.throwIfAborted();
      worker=this.#worker??=this.#startWorker();
      worker.ref();
      const requestId=++this.#requestId;
      const result=await new Promise((resolve,reject)=>{
        this.#rejectRequest=reject;
        timer=setTimeout(()=>reject(retryable('request_timeout')),this.timeoutMs);
        abort=()=>reject(signal.reason);
        signal?.addEventListener('abort',abort,{once:true});
        onMessage=message=>{
          if(message.requestId!==requestId)return;
          if(message.error) {
            const error=new HttpError(message.status||503,message.code||'member_vote_record_unavailable',message.error);
            if(Number.isFinite(message.retryAfter))error.retryAfter=message.retryAfter;
            reject(error);
          } else resolve(message.result);
        };
        worker.on('message',onMessage);
        const directory=typeof this.directory==='function'?this.directory():this.directory;
        worker.postMessage({requestId,directory,id,query});
      });
      if(this.#worker===worker) {
        worker.unref();
        this.#idleTimer=setTimeout(()=>{void this.#retireWorker();},this.idleMs);
        this.#idleTimer.unref();
      }
      return result;
    } catch(error) {
      await this.#retireWorker();
      throw error;
    } finally {
      clearTimeout(timer);
      if(abort)signal?.removeEventListener('abort',abort);
      if(onMessage)worker.off('message',onMessage);
      this.#rejectRequest=undefined;
      this.#active=false;
    }
  }
}

function readRecord(directory,id,query) {
  // Reopen the file for each snapshot so a replacement at this path is visible.
  const db=directory?new DatabaseSync(path.join(directory,'activities-v1.sqlite'),{readOnly:true}):null;
  try {
    db?.exec('PRAGMA busy_timeout=250; BEGIN');
    return new MemberVoteRecordReader({snapshots:{connection:()=>db}}).query(id,query);
  } finally {
    // Closing also ends the read transaction before the worker replies.
    db?.close();
  }
}

if(!isMainThread&&workerData?.type==='member-vote-record') {
  parentPort.on('message',({requestId,directory,id,query})=>{
    let response;
    try {
      response={result:readRecord(directory,id,query)};
    } catch(error) {
      const failure=memberVoteRecordReadFailure(error);
      response={error:failure.message,status:failure.status,code:failure.code,retryAfter:failure.retryAfter};
    }
    parentPort.postMessage({requestId,...response});
  });
}
export const memberVoteRecordService=new MemberVoteRecordService();
