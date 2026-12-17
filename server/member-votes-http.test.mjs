import {loopback} from './test-support/loopback.mjs';
import {test} from 'node:test';
import {API_VERSION} from './api-version.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {gzipSync} from 'node:zlib';
import {MemberVotes,memberVotes,MEMBER_VOTE_SNAPSHOT_VERSION,MEMBER_VOTES_LIMITS} from './member-votes.mjs';
import {prepareSittingSnapshots,SittingSnapshotReader,SittingSnapshotHints,SITTING_CALENDAR_VERSION} from './sitting-snapshot-store.mjs';
import {HttpError} from './http-utils.mjs';

const API='https://data.europarl.europa.eu/api/v2';
const sittingId='MTG-PL-2026-10-07';
const clock=()=>Date.parse('2026-10-17T19:00:00Z');
const sourceFixture=JSON.parse(readFileSync(new URL('./fixtures/insights-live-20261014.json',import.meta.url),'utf8'));

function fixtureService({unavailable=false}={}) {
  const calls=[];
  // A deliberately reduced graph retains the existing public fixture's actual
  // voter arrays, labels and links, with only two declared result children.
  // It is a contract fixture, not a claim about the sitting's total vote count.
  const named=sourceFixture.decisions.payload.data.slice(0,2).map(node=>({...node,type:'Vote'}));
  const decisionIds=new Set(named.map(node=>node.id));
  const resultIds=new Set(named.flatMap(node=>node.inverse_consists_of));
  const results=sourceFixture.results.payload.data.filter(node=>resultIds.has(node.id)).map(node=>({...node,consists_of:node.consists_of.filter(id=>decisionIds.has(id))}));
  const meeting={...sourceFixture.meetings.payload.data.find(node=>node.activity_id===sittingId),consists_of:results.map(node=>node.id)};
  const census=named.map(node=>Object.fromEntries(Object.entries(node).filter(([key])=>!key.startsWith('had_voter_'))));
  const request=async(endpoint,params={})=>{
    calls.push({endpoint,params});
    if(unavailable)throw Object.assign(new Error('Fixture public source unavailable'),{code:'fixture_source_unavailable'});
    let data;
    if(endpoint==='/meetings/'+sittingId||endpoint==='/meetings')data=[meeting];
    else if(endpoint==='/meetings/'+sittingId+'/decisions')data=params['filter-output']==='voters'?census:named;
    else if(endpoint==='/meetings/'+sittingId+'/vote-results')data=results;
    else if(endpoint==='/meetings/'+sittingId+'/foreseen-activities')data=sourceFixture.foreseen.payload.data;
    else assert.fail('Unexpected public source request: '+endpoint);
    return {url:API+endpoint+'?'+new URLSearchParams(params),fetchedAt:clock(),stale:false,refreshInProgress:false,refreshError:null,payload:{data:Number(params.offset||0)===0?structuredClone(data):[]}};
  };
  return {service:new MemberVotes({readChairs:async()=>null,request,clock}),calls};
}

test('member-votes HTTP contract retains actual positions, bounded snapshot pagination and explicit failures',loopback,async t=>{
  const originalFetch=globalThis.fetch,originalQuery=memberVotes.query;
  const enabled={activity:process.env.ACTIVITY_INDEX_ENABLED,corpus:process.env.CORPUS_ENABLED};
  process.env.ACTIVITY_INDEX_ENABLED='false';process.env.CORPUS_ENABLED='false';
  globalThis.fetch=async(input,options)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url);
    assert.equal(url.hostname,'127.0.0.1','HTTP contract tests must not access the network');
    return originalFetch(input,options);
  };
  let server;
  t.after(async()=>{
    memberVotes.query=originalQuery;globalThis.fetch=originalFetch;
    if(server?.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    for(const [key,value] of [['ACTIVITY_INDEX_ENABLED',enabled.activity],['CORPUS_ENABLED',enabled.corpus]]){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  });
  ({server}=await import('./index.mjs?member-votes-http-test'));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${server.address().port}/api/member-votes/`;
  const fixture=fixtureService();memberVotes.query=fixture.service.query.bind(fixture.service);
  const route=base+'197591',period='v='+API_VERSION+'&sitting='+sittingId;
  const firstResponse=await fetch(route+'?'+period+'&lang=hu&limit=1&decision='+sittingId+'-DEC-197457');
  assert.equal(firstResponse.status,200);
  const first=await firstResponse.json();
  assert.equal(first.version,16);
  assert.deepEqual(first.member,{id:'197591',uri:'https://data.europarl.europa.eu/person/197591',mandateStatus:'not-assessed',historicalGroupStatus:'not-collected'});
  assert.deepEqual(first.period,{kind:'sitting',week:null,sittingId,from:'2026-10-07',to:'2026-10-07'});
  assert.match(first.snapshotId,/^[a-f0-9]{64}$/);
  assert.deepEqual(first.pagination,{offset:0,limit:1,returned:1,observedTotal:2,recordedTotal:2,filteredTotal:2,nextOffset:1});
  assert.equal(first.coverage.termWide,false);
  assert.equal(first.coverage.collectionComplete,true);
  assert.deepEqual(first.coverage.scannedSittingIds,[sittingId]);
  assert.equal(first.selected.status,'found');
  assert.equal(first.selected.item.id,sittingId+'-DEC-197457');
  assert.deepEqual(first.selected.item.actualPosition,{status:'recorded',position:'for'});
  assert.deepEqual(first.selected.item.intention,{status:'reported',positions:['abstaining']});
  assert.equal(first.selected.item.historicalGroup,null);
  assert.equal(first.selected.item.titleLanguage,'hu');
  assert.deepEqual(first.selected.item.context.procedureIds,['2025-2117']);
  assert(first.selected.item.sources.decisions.every(source=>source.url.startsWith(API)&&source.fetchedAt&&/^[a-f0-9]{64}$/.test(source.contentHash)));
  const requestsAfterCollection=fixture.calls.length;
  const selectedId=first.items[0].id;
  const secondResponse=await fetch(route+'?'+period+'&lang=hu&limit=1&offset=1&snapshot='+first.snapshotId+'&decision='+selectedId);
  assert.equal(secondResponse.status,200);
  const second=await secondResponse.json();
  assert.equal(second.snapshotId,first.snapshotId);
  assert.deepEqual(second.pagination,{offset:1,limit:1,returned:1,observedTotal:2,recordedTotal:2,filteredTotal:2,nextOffset:null});
  assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,2);
  assert.equal(second.selected.status,'found');
  assert.equal(second.selected.item.id,selectedId);
  assert(!second.items.some(item=>item.id===selectedId),'selection remains available outside the current page');
  assert.equal(fixture.calls.length,requestsAfterCollection,'normal pagination must read the collected snapshot');
  const otherMember=await fetch(base+'42?'+period+'&snapshot='+first.snapshotId);
  assert.equal(otherMember.status,200);
  assert.equal((await otherMember.json()).selected.status,'not-requested');
  assert.equal(fixture.calls.length,requestsAfterCollection,'public source collection is shared across members');
  const head=await fetch(route+'?'+period,{method:'HEAD'});
  assert.equal(head.status,200);assert.equal(await head.text(),'');
  assert.match(head.headers.get('content-type'),/^application\/json/);
  assert.equal((await fetch(route+'?'+period,{method:'POST'})).status,405);
  assert.equal((await fetch(route+'?'+period,{headers:{Origin:'https://example.invalid'}})).status,403);
  for(const id of ['0','-1','abc','9007199254740992'])assert.equal((await fetch(base+id+'?'+period)).status,400,id);
  for(const query of [
    period+'&limit=0',period+'&limit=101',period+'&offset=-1',period+'&offset=1e2',period+'&offset=10001',
    period+'&limit=1&limit=2',period+'&lang=en&lang=hu',period+'&url=https://example.invalid',
    period+'&snapshot=',period+'&snapshot=ABC',period+'&lang=',period+'&positions=',period+'&positions=bad',period+'&positions=all&positions=recorded',
    'week=','week=2026-10-06','week=2026-02-30','week=2999-01-04',
    'sitting=MTG-PL-2024-07-15','sitting=MTG-PL-2026-02-30',
    period+'&week=2026-10-05',period+'&decision=MTG-PL-2026-10-08-DEC-197457'
  ])assert.equal((await fetch(route+'?'+query)).status,400,query);
  const unknownSnapshot=await fetch(route+'?'+period+'&snapshot='+'0'.repeat(64));
  assert.equal(unknownSnapshot.status,409);
  assert((await unknownSnapshot.json()).error.code);
  const failed=fixtureService({unavailable:true});memberVotes.query=failed.service.query.bind(failed.service);
  const failureResponse=await fetch(route+'?'+period+'&decision='+sittingId+'-DEC-197457');
  assert.equal(failureResponse.status,200);
  const failure=await failureResponse.json();
  assert.deepEqual(failure.items,[]);
  assert.equal(failure.coverage.status,'unavailable');
  assert.equal(failure.coverage.collectionComplete,false);
  assert.equal(failure.coverage.termWide,false);
  assert.deepEqual(failure.coverage.failedSittingIds,[sittingId]);
  assert.equal(failure.selected.status,'unavailable');
  const latestResponse=await fetch(route+'?week=latest');
  assert.equal(latestResponse.status,200);
  const latest=await latestResponse.json();
  assert.deepEqual(latest.period,{kind:'week',week:null,sittingId:null,from:null,to:null});
  assert.equal(latest.coverage.status,'unavailable');
  assert.equal(latest.coverage.collectionComplete,false);
  assert.equal(latest.coverage.catalogue.state,'unavailable');
  assert.deepEqual(latest.items,[]);

  await t.test('a four-sitting week uses decoded snapshot bytes and reports skipped sitting IDs',async t=>{
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    prepareSittingSnapshots({db,assertWriter(){},set(){}});
    const now=()=>Date.parse('2026-12-17T19:00:00Z');
    const hints=new SittingSnapshotHints(),snapshots=new SittingSnapshotReader({db,clock:now,hints});
    const retain=(kind,version,id,json)=>db.prepare('INSERT INTO sitting_snapshots (kind,version,id,complete,next_check,body) VALUES (?,?,?,1,?,?)').run(kind,version,id,Number.MAX_SAFE_INTEGER,gzipSync(json));
    const catalogue=await fixture.service.catalogue({sitting:sittingId},{bytes:0});
    const day=await fixture.service.sitting(catalogue.nodes[0],{bytes:0});
    const dates=['2026-12-14','2026-12-15','2026-12-16','2026-12-17'];
    const ids=dates.map(date=>'MTG-PL-'+date);
    const records=dates.map((date,index)=>{
      const saved=JSON.parse(JSON.stringify({node:catalogue.nodes[0],catalogue,day}).replaceAll(sittingId.slice(7),date));
      // Reconciled repeated decision pages can account for most source bytes.
      saved.bytes=(index===1?19:2)*1024*1024;
      saved.catalogueBytes=1024;
      if(index===1)saved.day.decisions[0].fixturePadding='é'.repeat(6*1024*1024);
      return saved;
    });
    const bodies=records.map(record=>JSON.stringify(record));
    records.forEach((record,index)=>retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,ids[index],bodies[index]));
    const calendar={nodes:records.map(record=>record.node),coverage:{...catalogue.coverage,rows:ids.length},bytes:128*1024};
    const calendarBody=JSON.stringify(calendar);
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody);
    assert(records.reduce((bytes,record)=>bytes+record.bytes,calendar.bytes)>MEMBER_VOTES_LIMITS.periodBytes);
    const calls=[];
    const bind=limits=>{
      const service=new MemberVotes({clock:now,snapshots,limits,request:async endpoint=>{
        calls.push(endpoint);throw new Error('Unexpected public source request: '+endpoint);
      }});
      memberVotes.query=service.query.bind(service);
    };
    const weekRoute=route+'?v='+API_VERSION+'&week=2026-12-14';
    bind({});
    const response=await fetch(weekRoute);
    assert.equal(response.status,200);
    const complete=await response.json();
    assert.equal(complete.coverage.status,'complete');
    assert.equal(complete.coverage.collectionComplete,true);
    assert.deepEqual(complete.coverage.scannedSittingIds,ids);
    assert.equal(complete.pagination.observedTotal,8);

    // Exactly enough decoded bytes for the calendar and the three smaller sittings.
    const retainedBytes=[calendarBody,bodies[0],bodies[2],bodies[3]].reduce((bytes,body)=>bytes+Buffer.byteLength(body),0);
    bind({retainedBytes});
    const bounded=await fetch(weekRoute);
    assert.equal(bounded.status,200);
    const partial=await bounded.json();
    assert.equal(partial.coverage.status,'partial');
    assert.equal(partial.coverage.collectionComplete,false);
    assert.deepEqual(partial.coverage.expectedSittingIds,ids);
    assert.deepEqual(partial.coverage.scannedSittingIds,[ids[0],ids[2],ids[3]]);
    assert.deepEqual(partial.coverage.failedSittingIds,[ids[1]]);
    assert.equal(partial.pagination.observedTotal,6);
    const pinned=await fetch(weekRoute+'&snapshot='+complete.snapshotId);
    assert.equal(pinned.status,503);
    assert.equal((await pinned.json()).error.code,'vote_snapshot_verification_unavailable');

    bind({retainedBytes:Buffer.byteLength(bodies[0])});
    const single=await fetch(route+'?v='+API_VERSION+'&sitting='+ids[0]);
    assert.equal(single.status,200);
    assert.deepEqual((await single.json()).coverage.scannedSittingIds,[ids[0]]);

    bind({retainedBytes:Buffer.byteLength(calendarBody)-1});
    const catalogueLimited=await fetch(weekRoute);
    assert.equal(catalogueLimited.status,200);
    const unavailable=await catalogueLimited.json();
    assert.equal(unavailable.coverage.status,'unavailable');
    assert.equal(unavailable.coverage.catalogue.error.code,'vote_snapshot_size');
    assert.deepEqual(unavailable.coverage.scannedSittingIds,[]);
    assert.deepEqual(calls,[]);
    assert.equal(hints.size,0);
  });

  await t.test('expired complete snapshots serve exact retained votes during refresh failures',async t=>{
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    prepareSittingSnapshots({db,assertWriter(){},set(){}});
    const hints=new SittingSnapshotHints(),snapshots=new SittingSnapshotReader({db,clock,hints});
    const catalogue=await fixture.service.catalogue({sitting:sittingId},{bytes:0}),node=catalogue.nodes[0];
    const day=await fixture.service.sitting(node,{bytes:0});
    const body=JSON.stringify({node,catalogue,day}),calendar={nodes:[node],coverage:{...catalogue.coverage,year:2026}};
    const calendarBody=JSON.stringify(calendar);
    const retain=(kind,version,id,json,next=clock())=>db.prepare('INSERT OR REPLACE INTO sitting_snapshots (kind,version,id,complete,next_check,body) VALUES (?,?,?,1,?,?)').run(kind,version,id,next,gzipSync(json));
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,clock()+1);
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body,clock()+1);
    const week=route+'?v='+API_VERSION+'&week=2026-10-05';
    const busy=Object.assign(new HttpError(503,'upstream_busy','Rate limited'),{retryAfter:34});
    const originError=Object.assign(new HttpError(502,'odp_unavailable','Parliament data is unavailable (500). Please try again.'),{upstreamStatus:500});
    const rateLimit=new HttpError(429,'odp_rate_limited','Origin rate limit');
    const calls=[];
    let failure=null,oversized=false,changedChildren=false;
    const bind=(limits={})=>{
      const service=new MemberVotes({clock,snapshots,limits:{cacheMs:0,...limits},readChairs:async()=>null,request:async(endpoint,params)=>{
        calls.push(endpoint);
        if(failure&&(!changedChildren||params['vote-method']))throw failure;
        const record=await fixture.service.request(endpoint,params);
        if(oversized)record.payload.padding='x'.repeat(6*1024*1024);
        if(changedChildren&&endpoint.endsWith('/vote-results'))record.payload.data[0].consists_of=[];
        return record;
      }});
      memberVotes.query=service.query.bind(service);
    };
    bind();
    const fresh=await (await fetch(week)).json();
    const source=fresh.sittingSources[sittingId].results[0];
    assert.equal(source.stale,false);
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body);

    for(const error of [busy,rateLimit,originError,new TypeError('fetch failed'),null]){
      failure=error;oversized=!error;
      const before=calls.length;
      const response=await fetch(week);
      assert.equal(response.status,200);
      const fallback=await response.json();
      assert(calls.length>before,'the expired observation triggers live acquisition first');
      assert.equal(fallback.snapshotId,fresh.snapshotId,error?.code||error?.message||'oversized');
      assert.equal(fallback.coverage.collectionComplete,true);
      assert.deepEqual(fallback.coverage.scannedSittingIds,[sittingId]);
      assert.equal(fallback.pagination.recordedTotal,2);
      assert.deepEqual(fallback.sittingSources[sittingId].results[0],{...source,stale:true,refreshError:error?.message||'Parliament vote data exceeds the bounded source size.'});
      assert(fallback.coverage.sittings[0].decisions.sources.every(source=>source.stale));
    }
    assert(hints.drain().some(hint=>hint.kind==='votes'&&hint.id===sittingId));

    failure=busy;oversized=false;
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody);
    const both=await fetch(week);
    assert.equal(both.status,200);
    const retained=await both.json();
    assert.equal(retained.coverage.catalogue.state,'partial');
    assert.equal(retained.coverage.catalogue.error.code,'upstream_busy');
    assert.equal(retained.coverage.catalogue.sources[0].stale,true);
    assert.equal(retained.pagination.recordedTotal,2);
    const single=await fetch(route+'?'+period);
    assert.equal(single.status,200);
    assert.equal((await single.json()).coverage.catalogue.sources[0].stale,true);

    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,clock()+1);
    bind({retainedBytes:Buffer.byteLength(calendarBody)+Buffer.byteLength(body)-1});
    const bounded=await fetch(week);
    assert.equal(bounded.status,200);
    assert.deepEqual((await bounded.json()).coverage.failedSittingIds,[sittingId]);

    bind();
    const changed={...calendar,nodes:[{...node,consists_of:[]}]};
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',JSON.stringify(changed),clock()+1);
    assert.equal((await fetch(week)).status,503,'known declaration changes rule out last-good votes');
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,clock()+1);
    failure=originError;changedChildren=true;
    const discrepant=await (await fetch(week)).json();
    assert.equal(discrepant.coverage.collectionComplete,false);
    assert(discrepant.coverage.sittings[0].results.sources.every(source=>!source.stale),'new child declarations are kept');
    failure=busy;changedChildren=false;
    for(const [column,value] of [['complete',0],['version',MEMBER_VOTE_SNAPSHOT_VERSION+1],['body',gzipSync('invalid json')]]){
      retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body);
      db.prepare(`UPDATE sitting_snapshots SET ${column}=? WHERE kind='votes' AND version=?`).run(value,MEMBER_VOTE_SNAPSHOT_VERSION);
      assert.equal((await fetch(week)).status,503,column);
    }
    db.prepare("DELETE FROM sitting_snapshots WHERE kind='votes'").run();
    const cold=await fetch(week);
    assert.equal(cold.status,503);
    assert.equal((await cold.json()).error.code,'upstream_busy');
    failure=originError;
    const unavailable=await fetch(week);
    assert.equal(unavailable.status,200);
    assert.equal((await unavailable.json()).coverage.status,'unavailable');
    failure=null;
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body,clock()+1);
    const recovered=await (await fetch(week)).json();
    assert.deepEqual(recovered.sittingSources[sittingId].results[0],source);
  });

  await t.test('live voting corrections, new decisions, decode-limited fallbacks and early-January latest weeks are preserved',async t=>{
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    prepareSittingSnapshots({db,assertWriter(){},set(){}});
    const hints=new SittingSnapshotHints(),snapshots=new SittingSnapshotReader({db,clock,hints});
    const catalogue=await fixture.service.catalogue({sitting:sittingId},{bytes:0}),node=catalogue.nodes[0];
    const day=await fixture.service.sitting(node,{bytes:0});
    const body=JSON.stringify({node,catalogue,day}),calendar={nodes:[node],coverage:{...catalogue.coverage,year:2026}};
    const calendarBody=JSON.stringify(calendar);
    const retain=(kind,version,id,json,next=clock())=>db.prepare('INSERT OR REPLACE INTO sitting_snapshots (kind,version,id,complete,next_check,body) VALUES (?,?,?,1,?,?)').run(kind,version,id,next,gzipSync(json));
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,clock()+1);
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body);
    const week=route+'?v='+API_VERSION+'&week=2026-10-05';
    const originError=Object.assign(new HttpError(502,'odp_unavailable','Origin 500'),{upstreamStatus:500});
    const busy=Object.assign(new HttpError(503,'upstream_busy','Rate limited'),{retryAfter:34});
    let mode='corrected-agenda-500';
    const bind=(limits={},nowClock=clock)=>{
      const service=new MemberVotes({clock:nowClock,snapshots,limits:{cacheMs:0,...limits},readChairs:async()=>null,request:async(endpoint,params)=>{
        if(mode==='corrected-agenda-500'){
          if(endpoint.endsWith('/foreseen-activities'))throw originError;
          const record=structuredClone(await fixture.service.request(endpoint,params));
          if(endpoint.endsWith('/decisions')&&record.payload.data[0])record.payload.data[0].number_of_votes_favor=999;
          return record;
        }
        if(mode==='new-decision-results-500'){
          if(endpoint.endsWith('/vote-results'))throw originError;
          const record=structuredClone(await fixture.service.request(endpoint,params));
          if(endpoint.endsWith('/decisions')&&!params['vote-method']&&record.payload.data[0]){
            const extra=structuredClone(record.payload.data[0]);
            extra.id='eli/dl/event/'+sittingId+'-DEC-999999';extra.activity_id=sittingId+'-DEC-999999';
            record.payload.data.push(extra);
          }
          return record;
        }
        if(mode==='results-500-same-decisions'){
          if(endpoint.endsWith('/vote-results'))throw originError;
          return fixture.service.request(endpoint,params);
        }
        if(mode==='jan-busy')throw busy;
        return fixture.service.request(endpoint,params);
      }});
      memberVotes.query=service.query.bind(service);
    };
    bind();
    const corrected=await (await fetch(week)).json();
    assert.equal(corrected.items.find(v=>v.totals?.for===999)?.totals.for,999,'live corrected vote wins over stale snapshot when only agenda fails');
    assert.equal(corrected.sittingSources[sittingId].decisions[0].stale,false);

    mode='new-decision-results-500';
    const added=await (await fetch(week)).json();
    assert(added.items.some(v=>v.id===sittingId+'-DEC-999999'),'newly published decision is not hidden behind old retained snapshot');
    assert.equal(added.coverage.collectionComplete,false);

    mode='results-500-same-decisions';
    bind({retainedBytes:Buffer.byteLength(calendarBody)+Buffer.byteLength(body)-1});
    const liveOverBudget=await (await fetch(week)).json();
    assert.deepEqual(liveOverBudget.coverage.failedSittingIds,[],'decode budget exhaustion on fallback preserves usable live sitting');
    assert.equal(liveOverBudget.pagination.recordedTotal,2);

    mode='jan-busy';
    const janClock=()=>Date.parse('2027-01-05T12:00:00Z');
    const jan2027={nodes:[],coverage:{...catalogue.coverage,year:2027,rows:0}};
    retain('calendar',SITTING_CALENDAR_VERSION,'2027',JSON.stringify(jan2027),clock());
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,janClock()+86400_000);
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body,janClock()+86400_000);
    const janSnapshots=new SittingSnapshotReader({db,clock:janClock,hints});
    const janService=new MemberVotes({clock:janClock,snapshots:janSnapshots,limits:{cacheMs:0},readChairs:async()=>null,request:async()=>{throw busy;}});
    memberVotes.query=janService.query.bind(janService);
    const janLatest=await (await fetch(route+'?v='+API_VERSION+'&week=latest')).json();
    assert.equal(janLatest.period.week,'2026-10-05','early January latest week continues past complete stale empty current-year calendar');
    assert.equal(janLatest.coverage.catalogue.state,'partial');
    assert.equal(janLatest.pagination.recordedTotal,2);

    // A live partial stale current-year calendar (not a complete retained fallback) must NOT skip to the prior year.
    db.prepare("DELETE FROM sitting_snapshots WHERE kind='calendar' AND id='2027'").run();
    const marClock=()=>Date.parse('2027-03-20T12:00:00Z');
    const marSnapshots=new SittingSnapshotReader({db,clock:marClock,hints});
    const stalePartialMeetings={year:async yr=>yr===2027?{nodes:[],bytes:10,coverage:{year:2027,state:'partial',pages:1,rows:0,stopReason:'error',error:{code:'odp_unavailable',message:'page 2 failed'},sources:[{url:'https://data.europarl.europa.eu/api/v2/meetings?year=2027',fetchedAt:'2027-03-19T00:00:00Z',contentHash:'a'.repeat(64),stale:true}]}}:calendar};
    const marService=new MemberVotes({clock:marClock,snapshots:marSnapshots,meetings:stalePartialMeetings,limits:{cacheMs:0},readChairs:async()=>null,request:async()=>{throw originError;}});
    memberVotes.query=marService.query.bind(marService);
    const marLatest=await (await fetch(route+'?v='+API_VERSION+'&week=latest')).json();
    assert.equal(marLatest.period.week,null,'live partial stale year does not fall through to prior year');
    assert.equal(marLatest.coverage.status,'unavailable');

    // Changed /vote-results finishing before a sibling throws upstream_busy must NOT fall back to old votes.
    retain('calendar',SITTING_CALENDAR_VERSION,'2026',calendarBody,clock()+1);
    retain('votes',MEMBER_VOTE_SNAPSHOT_VERSION,sittingId,body);
    let resultsResolved;
    const resultsDone=new Promise(resolve=>{resultsResolved=resolve;});
    const busyAfterChangedResults=new MemberVotes({clock,snapshots,limits:{cacheMs:0},readChairs:async()=>null,request:async(endpoint,params)=>{
      if(endpoint.endsWith('/vote-results')){
        const record=structuredClone(await fixture.service.request(endpoint,params));
        record.payload.data[0].consists_of=[];
        resultsResolved();
        return record;
      }
      if(params['vote-method']){await resultsDone;throw busy;}
      return fixture.service.request(endpoint,params);
    }});
    memberVotes.query=busyAfterChangedResults.query.bind(busyAfterChangedResults);
    const rejectedFallback=await fetch(week);
    assert.equal(rejectedFallback.status,503,'changed results observed before sibling upstream_busy prevent stale fallback');

    // Changed page 1 followed by page 2 upstream_busy on the same stream must also prevent stale fallback.
    for(const target of ['results','decisions']){
      const paged=new MemberVotes({clock,snapshots,limits:{cacheMs:0,pageSize:1,decisionPageSize:1},readChairs:async()=>null,request:async(endpoint,params)=>{
        const record=structuredClone(await fixture.service.request(endpoint,{...params,limit:50,offset:0}));
        if(target==='results'&&endpoint.endsWith('/vote-results')){
          if(params.offset>0)throw busy;
          record.payload.data=[{...record.payload.data[0],consists_of:[]}];
          return record;
        }
        if(target==='decisions'&&endpoint.endsWith('/decisions')&&params['vote-method']){
          if(params.offset>0)throw busy;
          record.payload.data=[{...record.payload.data[0],number_of_votes_favor:999}];
          return record;
        }
        return record;
      }});
      memberVotes.query=paged.query.bind(paged);
      const res=await fetch(week);
      assert.equal(res.status,503,'changed page 1 before page 2 upstream_busy prevents stale fallback: '+target);
    }

    // Changed page 1 on a stream whose page 2 is still pending when a sibling throws upstream_busy must not fall back.
    let resultsPage2Started;
    const page2InFlight=new Promise(resolve=>{resultsPage2Started=resolve;});
    const inFlightSibling=new MemberVotes({clock,snapshots,limits:{cacheMs:0,pageSize:1,decisionPageSize:1},readChairs:async()=>null,request:async(endpoint,params,opts)=>{
      const record=structuredClone(await fixture.service.request(endpoint,{...params,limit:50,offset:0}));
      if(endpoint.endsWith('/vote-results')){
        if(params.offset===0){record.payload.data=[{...record.payload.data[0],consists_of:[]}];return record;}
        resultsPage2Started();
        await new Promise((_,reject)=>opts?.signal?.addEventListener('abort',()=>setTimeout(()=>reject(opts.signal.reason),10),{once:true}));
      }
      if(params['vote-method']&&params.offset>0){await page2InFlight;throw busy;}
      return record;
    }});
    memberVotes.query=inFlightSibling.query.bind(inFlightSibling);
    assert.equal((await fetch(week)).status,503,'changed page 1 with in-flight page 2 still prevents stale fallback on sibling busy');
  });
});
