import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {observeSqlite,loopTimer,SqliteProfile,threadReadBytes} from './sqlite-observability.mjs';

// A fake per-thread read counter: each read advances it by `next` bytes.
function counter(){const state={total:0,next:0};return {state,read:()=>{state.total+=state.next;return state.total;}};}

test('a writer-thread profile ranks statements by bytes read and time, without bindings',()=>{
  const logs=[],{state,read}=counter();let tick=0;
  const profile=new SqliteProfile({intervalMs:0,log:(...parts)=>logs.push(parts),readBytes:read,now:()=>tick,thread:'writer'});
  const db=observeSqlite(new DatabaseSync(':memory:'),'activity',{enabled:false,profile,now:()=>tick});
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, body TEXT)');
  const insert=db.prepare('INSERT INTO t(body) VALUES (?)');
  for(let i=0;i<3;i++)insert.run('binding-secret-'+i);
  // Counted once before and once after each call: 1 MiB per call here.
  state.next=1024*1024;
  const get=db.prepare('SELECT body FROM t WHERE id=?');
  get.get(1);get.get(2);
  state.next=0;
  for(const row of db.prepare('SELECT id FROM t ORDER BY id').iterate()){assert(row);tick+=100;}
  profile.flush();
  assert.equal(logs.length,1);assert.equal(logs[0][0],'[sqlite-profile]');
  const report=JSON.parse(logs[0][1]);
  assert.equal(report.thread,'writer');
  assert.equal(JSON.stringify(report).includes('binding-secret'),false);
  const [heaviest]=report.byRead;
  assert.match(heaviest.statement,/^activity SELECT body FROM t WHERE id=\?/);
  assert.equal(heaviest.calls,2);assert.equal(heaviest.readMiB,2);assert.equal(heaviest.rows,2);
  // Caller time between rows is excluded; only the iterator's own time counts.
  const scan=report.byTime.find(entry=>entry.statement.startsWith('activity SELECT id FROM t'));
  assert.equal(scan.rows,3);assert.equal(scan.ms,0);
  assert.equal(report.byRead.find(entry=>entry.statement.startsWith('activity INSERT')).calls,3);
  // A logged window starts again, and an empty window logs nothing.
  profile.flush();assert.equal(logs.length,1);
  db.close();
});

test('the profile bounds its labels and leaves slow logging to the main-thread setting',()=>{
  const logs=[];
  const profile=new SqliteProfile({intervalMs:0,log:(...parts)=>logs.push(parts),readBytes:()=>null,now:()=>0});
  const db=observeSqlite(new DatabaseSync(':memory:'),'corpus',{enabled:false,profile,log:(...parts)=>logs.push(parts),threshold:0});
  for(let i=0;i<250;i++)db.prepare(`SELECT ${i} value`).get();
  assert.equal(logs.length,0);
  // 200 labels, then one shared bucket that still counts every call.
  assert.equal(profile.stats.size,201);assert.equal(profile.stats.get('corpus (other)').calls,300);
  profile.flush();
  const report=JSON.parse(logs[0][1]);
  assert.equal(report.calls,500);assert.equal(report.byTime.length,10);
  // Without a counter, reads are unknown rather than zero.
  assert.equal(report.readMiB,null);assert.equal(report.byTime[0].readMiB,null);
  db.close();
});

test('without a profile or main-thread logging, statements are not wrapped',()=>{
  const db=observeSqlite(new DatabaseSync(':memory:'),'test',{enabled:false,profile:null});
  assert.equal(db.prepare,DatabaseSync.prototype.prepare);
  db.close();
});

test('slow loops report what their thread read meanwhile',()=>{
  const logs=[],{state,read}=counter();let tick=0;
  const finish=loopTimer('activity-task',{now:()=>tick,log:(...parts)=>logs.push(parts),readBytes:read});
  state.next=3*1024*1024;tick+=300;finish({requests:1});
  const entry=JSON.parse(logs[0][1]);
  assert.equal(entry.threadReadMiB,3);assert.equal(entry.requests,1);
  const quiet=loopTimer('corpus',{now:()=>0,log:(...parts)=>logs.push(parts),readBytes:()=>null});quiet();
  assert.equal(logs.length,1);
});

test('the thread read counter is available on Linux',{skip:process.platform!=='linux'},()=>{
  const value=threadReadBytes();
  assert(Number.isInteger(value)&&value>=0);
});

test('reading the thread counter does not count as reads',{skip:process.platform!=='linux'},()=>{
  const first=threadReadBytes();
  for(let i=0;i<1000;i++)threadReadBytes();
  // About 300 bytes a read would add some 300 KB if left in the counter.
  assert(threadReadBytes()-first<4096);
});

test('the thread read counter is unknown off Linux',{skip:process.platform==='linux'},()=>{
  assert.equal(threadReadBytes(),null);
});

test('a short-lived thread flushes its partial profile window on request',async()=>{
  const {Worker}=await import('node:worker_threads');
  const module=new URL('./sqlite-observability.mjs',import.meta.url).href;
  const worker=new Worker(`
    const {parentPort}=await import('node:worker_threads');
    const {DatabaseSync}=await import('node:sqlite');
    const {observeSqlite,flushThreadProfile}=await import(${JSON.stringify(module)});
    const logs=[];console.warn=(...parts)=>logs.push(parts);
    const db=observeSqlite(new DatabaseSync(':memory:'),'activity');
    db.prepare('SELECT 1 AS one').get();
    flushThreadProfile();db.close();
    parentPort.postMessage(logs);`,{eval:true,env:{...process.env,SQLITE_PROFILE_MINUTES:'60'}});
  const [logs]=await Promise.all([new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);})]);
  await worker.terminate();
  const line=logs.find(parts=>parts[0]==='[sqlite-profile]');
  assert(line,'the hour-long window was flushed before the thread ended');
  assert(JSON.parse(line[1]).byTime.some(entry=>/^activity .*SELECT 1 AS one/.test(entry.statement)));
});
