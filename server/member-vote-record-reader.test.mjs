import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {Worker} from 'node:worker_threads';
import {ActivityStore} from './activity-index-store.mjs';
import {groupHistorySchema} from './group-history.mjs';
import {MemberVoteRecordService} from './member-vote-record-reader.mjs';
import {MemberVoteRecordReader} from './member-vote-record.mjs';
import {MEMBER_VOTE_SNAPSHOT_VERSION} from './member-vote-snapshot-version.mjs';
import {runWithRequestSignal} from './request-budget.mjs';

const query={language:'en',scope:'all',tag:null,limit:5,offset:0};
const busy=error=>error.status===503&&error.code==='busy'&&error.retryAfter===1;
const unavailable=error=>error.status===503&&error.code==='member_vote_record_unavailable';

function setup(t,options) {
  const directory=mkdtempSync(path.join(os.tmpdir(),'member-record-reader-'));
  const service=new MemberVoteRecordService({directory,...options});
  t.after(async()=>{
    await service.close();
    rmSync(directory,{recursive:true,force:true});
  });
  const store=new ActivityStore(directory);
  try {assert(store.acquire());}
  finally {store.close();}
  const messages=t.mock.method(Worker.prototype,'postMessage').mock;
  return {directory,file:path.join(directory,'activities-v1.sqlite'),service,messages,lastWorker:()=>messages.calls.at(-1).this};
}

function addSitting(db,date) {
  db.prepare("INSERT INTO sitting_snapshots(kind,version,id) VALUES('votes',?,?)").run(MEMBER_VOTE_SNAPSHOT_VERSION,'MTG-PL-'+date);
}

test('the bounded reader reuses one worker and reads fresh snapshots with identical response bytes',async t=>{
  const {file,service,lastWorker}=setup(t);
  const request=service.query('1',query);
  await assert.rejects(service.query('2',query),busy);
  const before=await request;
  const worker=lastWorker();
  assert.equal(before.member.id,'1');
  assert.equal(before.coverage.status,'unavailable');
  assert.equal(service.busy,false);
  assert.equal(JSON.stringify(await service.query('1',query)),JSON.stringify(before));
  assert.equal(lastWorker(),worker);

  const db=new DatabaseSync(file);
  try {
    addSitting(db,'2026-10-07');
    const after=await service.query('1',query);
    assert.deepEqual(after.coverage,{sittings:1,included:0,missing:1,status:'pending',unprojectedDecisions:0});
    groupHistorySchema(db);
    const history={members:{'1':{coverage:'complete',mandateCoverage:'complete',mandates:[{start:'2024-07-16',end:null}],
      ambiguous:[],groups:[{code:'S&D',org:'org/S&D',groupId:'org/S&D',start:'2024-07-16',end:null}]}},catalogue:{sources:[],bodies:[]}};
    db.prepare('INSERT INTO group_history_snapshots VALUES (?,?)').run(2,JSON.stringify(history));
    db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('active','2')").run();
    const current=await service.query('1',query);
    assert.deepEqual(current.group,{code:'S&D',status:'attached'});
    const expected=new MemberVoteRecordReader({snapshots:{connection:()=>db}}).query('1',query);
    assert.equal(JSON.stringify(current),JSON.stringify(expected));
  } finally {db.close();}
  assert.equal(lastWorker(),worker);
});

test('an idle worker expires and the next request starts a new worker',async t=>{
  const {service,lastWorker}=setup(t,{idleMs:15});
  await service.query('1',query);
  const worker=lastWorker();
  worker.ref(); // Keep this test alive while observing an unref'ed timer.
  await once(worker,'exit',{signal:AbortSignal.timeout(2000)});
  assert.equal(service.busy,false);
  assert.equal((await service.query('2',query)).member.id,'2');
  assert.notEqual(lastWorker(),worker);
});

test('timeout retires a worker waiting on SQLite before admitting the next request',async t=>{
  const {file,service,lastWorker}=setup(t);
  await service.query('1',query);
  const worker=lastWorker();
  const lock=new DatabaseSync(file);
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    service.timeoutMs=1;
    await assert.rejects(service.query('1',query),error=>error.code==='request_timeout'&&error.retryAfter===1);
    assert.equal(worker.threadId,-1);
  } finally {lock.close();}
  assert.equal(service.busy,false);
  service.timeoutMs=5000;
  assert.equal((await service.query('2',query)).member.id,'2');
  assert.notEqual(lastWorker(),worker);
});

test('abort keeps the reader busy until its worker exits and recovery ignores a stale reply',async t=>{
  const {service,messages,lastWorker}=setup(t);
  await service.query('1',query);
  const worker=lastWorker();
  const controller=new AbortController();
  const cancelled=runWithRequestSignal(controller.signal,()=>service.query('1',query));
  const oldRequestId=messages.calls.at(-1).arguments[0].requestId;
  controller.abort();
  const rejected=assert.rejects(cancelled,{name:'AbortError'});
  await assert.rejects(service.query('2',query),busy);
  await rejected;
  assert.equal(worker.threadId,-1);
  assert.equal(service.busy,false);

  const next=service.query('2',query);
  const newWorker=lastWorker();
  assert.notEqual(newWorker,worker);
  assert.ok(messages.calls.at(-1).arguments[0].requestId>oldRequestId);
  newWorker.emit('message',{requestId:oldRequestId,result:{member:{id:'1'}}});
  assert.equal((await next).member.id,'2');
});

test('the worker reads a replaced database and retires on a read error',async t=>{
  const {file,service,lastWorker}=setup(t);
  assert.equal((await service.query('1',query)).coverage.sittings,0);
  const worker=lastWorker();
  const replacement=file+'.replacement';
  const db=new DatabaseSync(file);
  try {
    addSitting(db,'2026-10-07');
    db.prepare('VACUUM INTO ?').run(replacement);
    addSitting(db,'2026-10-08');
  } finally {db.close();}
  assert.equal((await service.query('1',query)).coverage.sittings,2);
  renameSync(replacement,file);
  assert.equal((await service.query('1',query)).coverage.sittings,1);
  assert.equal(lastWorker(),worker);

  const backup=file+'.valid';
  renameSync(file,backup);
  writeFileSync(file,'Not a SQLite database');
  await assert.rejects(service.query('1',query),unavailable);
  assert.equal(worker.threadId,-1);
  assert.equal(service.busy,false);
  renameSync(backup,file);
  assert.equal((await service.query('1',query)).coverage.sittings,1);
  assert.notEqual(lastWorker(),worker);
});

test('an active worker outlives the idle window and a SQLite lock retains retry metadata',async t=>{
  const {file,service,lastWorker}=setup(t,{idleMs:15});
  await service.query('1',query);
  const worker=lastWorker();
  const lock=new DatabaseSync(file);
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    await assert.rejects(service.query('1',query),busy);
    assert.equal(lastWorker(),worker);
    assert.equal(worker.threadId,-1);
  } finally {lock.close();}
  assert.equal(service.busy,false);
  assert.equal((await service.query('1',query)).member.id,'1');
});

test('an unexpected worker exit releases the reader for a fresh request',async t=>{
  const {service,lastWorker}=setup(t);
  const request=service.query('1',query);
  const worker=lastWorker();
  const rejected=assert.rejects(request,unavailable);
  await worker.terminate();
  await rejected;
  assert.equal(service.busy,false);
  assert.equal((await service.query('2',query)).member.id,'2');
  assert.notEqual(lastWorker(),worker);
});

test('close terminates an idle worker and waits for retirement before new admission',async t=>{
  const {service,lastWorker}=setup(t);
  await service.query('1',query);
  const worker=lastWorker();
  const closing=service.close();
  await assert.rejects(service.query('2',query),busy);
  await closing;
  assert.equal(worker.threadId,-1);
  assert.equal(service.busy,false);
  assert.equal((await service.query('2',query)).member.id,'2');
  assert.notEqual(lastWorker(),worker);
});

test('an idle worker and its expiry timer let the process exit on its own',async t=>{
  const {directory}=setup(t);
  const moduleUrl=new URL('./member-vote-record-reader.mjs',import.meta.url).href;
  const {stdout}=await promisify(execFile)(process.execPath,['--eval',`
    import {MemberVoteRecordService} from ${JSON.stringify(moduleUrl)};
    const service=new MemberVoteRecordService({directory:${JSON.stringify(directory)}});
    const response=await service.query('1',${JSON.stringify(query)});
    console.log(response.member.id);
  `],{timeout:5000});
  assert.equal(stdout.trim(),'1');
});
