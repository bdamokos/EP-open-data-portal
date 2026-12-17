import test,{beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {execFileAsync,registerSubprocesses} from './test-support/subprocess.mjs';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

beforeEach(registerSubprocesses);

const moduleUrl=JSON.stringify(new URL('./odp.mjs',import.meta.url).href);
const queueUrl=JSON.stringify(new URL('./upstream-queue.mjs',import.meta.url).href);
async function run(t,script) {
  const directory=await mkdtemp(path.join(tmpdir(),'directory-loading-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  await writeFile(path.join(directory,'sync-state.json'),JSON.stringify({lastSuccess:new Date().toISOString(),lastAttempt:new Date(Date.now()+86400_000).toISOString()}));
  return JSON.parse((await execFileAsync(t,process.execPath,['--input-type=module','-e',`
    // Exercise projection and recovery independently of upstream admission; the
    // source queue has its own rolling-limit and concurrency regression suite.
    const {UpstreamQueue}=await import(${queueUrl});
    UpstreamQueue.prototype.acquire=async()=>()=>{};
    UpstreamQueue.prototype.run=async operation=>operation();
    UpstreamQueue.prototype.runHeld=async operation=>operation(()=>{});
    const classification='def/ep-entities/COMMITTEE_PARLIAMENTARY_STANDING';
    const body={identifier:'6572',label:'EMPL',classification,temporal:{startDate:'2024-07-16'}};
    const person=id=>({identifier:String(id),givenName:'Public',familyName:'Member '+id,hasMembership:[{organization:'org/6572',role:'def/ep-roles/MEMBER',membershipClassification:classification,memberDuring:{startDate:'2024-07-16'}}]});
    const save=async(endpoint,params,data,age=0)=>{
      const {writeFile}=await import('node:fs/promises'),{createHash}=await import('node:crypto');
      const url=new URL('https://data.europarl.europa.eu/api/v2'+endpoint);
      for(const [key,value] of Object.entries({...params,format:'application/ld+json'}))url.searchParams.set(key,String(value));
      await writeFile(process.env.ODP_CACHE_DIR+'/'+createHash('sha256').update(url.href).digest('hex')+'.json',JSON.stringify({url:url.href,fetchedAt:Date.now()-age,payload:{data}}));
    };
    const until=async predicate=>{for(let i=0;i<100;i++){const value=await predicate();if(value)return value;await new Promise(resolve=>setTimeout(resolve,5));}throw Error('Fixture did not settle');};
    ${script}
  `],{env:{...process.env,ODP_CACHE_DIR:directory},encoding:'utf8'})).stdout);
}

test('a cold directory yields roster and exact committee IDs before optional details or profiles finish',async t=>{
  const out=await run(t,`
    let finishDetail,finishProfile,detailCalls=0,profileCalls=0;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[body]});
      if(endpoint.endsWith('/corporate-bodies/6572')){detailCalls++;return new Promise(resolve=>finishDetail=()=>resolve(Response.json({data:[{...body,prefLabel:{fr:'Emploi'}}]})));}
      if(endpoint.endsWith('/meps/43')){profileCalls++;return new Promise(resolve=>finishProfile=()=>resolve(Response.json({data:[person(43)]})));}
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory}=await import(${moduleUrl});
    // Optional sources stay unresolved until after the directory returns. The
    // child-process timeout detects blocking without a host-speed threshold.
    const first=await odpDirectory();
    await until(()=>finishDetail&&finishProfile);
    const pending=await odpDirectory();
    finishDetail();finishProfile();
    const complete=await until(async()=>{const value=await odpDirectory();return value.committeeDetails.complete&&value.index.complete&&value;});
    console.log(JSON.stringify({first,pending,complete,detailCalls,profileCalls}));process.exit(0);
  `);
  assert.equal(out.first.members[0].id,43);
  assert.equal(out.first.members[0].committees,null,'unknown memberships stay unavailable, not empty');
  assert.equal(out.first.committees[0].id,'6572');assert.equal(out.first.committees[0].code,'EMPL');
  assert.deepEqual(out.first.committees[0].names,{});assert.equal(out.first.committeeDetails.complete,false);
  assert.equal(out.pending.directoryCache.refreshInProgress,true);
  assert.deepEqual(out.complete.committees[0].names,{fr:'Emploi'});
  assert.equal(out.complete.index.complete,true);assert.deepEqual(out.complete.members[0].committees,[['6572','MEMBER','2024-07-16']]);
  assert.equal(out.detailCalls,1);assert.equal(out.profileCalls,1,'polling must join the existing owners');
});

test('unavailable and mismatched committee details keep exact catalogue codes and recover on retry',async t=>{
  const out=await run(t,`
    let calls=0,allowRecovery=false;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[body]});
      if(endpoint.endsWith('/corporate-bodies/6572')){
        calls++;if(calls===1)return new Response('{}',{status:500});
        if(!allowRecovery)return Response.json({data:[{...body,identifier:'9999',prefLabel:{en:'Unrelated'}}]});
        return Response.json({data:[{...body,prefLabel:{en:'Employment'}}]});
      }
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory}=await import(${moduleUrl});
    const first=await odpDirectory();
    const failed=await until(async()=>{const value=await odpDirectory();return value.committeeDetails.error&&value;});
    // A mismatched cached ID must remain unavailable and be refreshable by
    // another directory read through the same background source writer.
    await until(async()=>{await odpDirectory({retryCommitteeDetails:true});return calls>=2;});
    await new Promise(resolve=>setTimeout(resolve,20));
    const mismatch=await odpDirectory();allowRecovery=true;
    const recovered=await until(async()=>{const value=await odpDirectory({retryCommitteeDetails:true});return value.committeeDetails.complete&&value;});
    console.log(JSON.stringify({first,failed,mismatch,recovered}));process.exit(0);
  `);
  for(const value of [out.first,out.failed,out.mismatch]) {
    assert.equal(value.committees[0].id,'6572');assert.equal(value.committees[0].code,'EMPL');
    assert.deepEqual(value.committees[0].names,{});assert.equal(value.committeeDetails.complete,false);
  }
  assert.match(out.failed.committeeDetails.error,/unavailable/);assert.equal(out.failed.committeeDetails.failed,1);
  assert.equal(out.recovered.committeeDetails.complete,true);assert.equal(out.recovered.committeeDetails.error,null);
  assert.deepEqual(out.recovered.committees[0].names,{en:'Employment'});
});

test('a partial membership retry retains successful profiles and requests only missing IDs',async t=>{
  const out=await run(t,`
    const calls={};let recover=false;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43),person(44)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      const id=endpoint.split('/').at(-1);calls[id]=(calls[id]||0)+1;
      if(id==='44'&&!recover)return new Response('{}',{status:500});
      if(id==='43'||id==='44')return Response.json({data:[person(id)]});
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory}=await import(${moduleUrl});await odpDirectory();
    const partial=await until(async()=>{const value=await odpDirectory();return value.index.error&&value;});
    const before={...calls};recover=true;
    const now=Date.now();Date.now=()=>now+60_000;
    const complete=await until(async()=>{const value=await odpDirectory();return value.index.complete&&value;});
    console.log(JSON.stringify({partial,before,complete,calls}));process.exit(0);
  `);
  assert.equal(out.partial.index.loaded,1);assert.equal(out.partial.index.complete,false);
  assert.equal(out.partial.members[0].committees[0][0],'6572');assert.equal(out.partial.members[1].committees,null);
  assert.equal(out.complete.index.complete,true);assert.equal(out.complete.index.loaded,2);
  assert.equal(out.complete.index.error,null);assert.equal(out.complete.index.failed,0);
  assert.equal(out.calls['43'],1,'a failed peer must not restart successful profile reads');
  assert(out.calls['44']>out.before['44']);
});


test('automatic directory polling respects failed detail refresh deadlines while explicit retry recovers',async t=>{
  const out=await run(t,`
    await save('/meps/show-current',{limit:1000,offset:0},[]);
    await save('/corporate-bodies/show-current',{limit:1000,offset:0},[body]);
    await save('/corporate-bodies/6572',{},[{...body,prefLabel:{fr:'Nom retenu'}}],8*24*3600_000);
    let calls=0,recover=false;
    globalThis.fetch=async url=>{
      if(!new URL(url).pathname.endsWith('/corporate-bodies/6572'))throw Error('Unexpected fixture source '+url);
      calls++;return recover?Response.json({data:[{...body,prefLabel:{fr:'Nom actualisé'}}]}):new Response('{}',{status:500});
    };
    const {odpDirectory}=await import(${moduleUrl});const first=await odpDirectory();
    const failed=await until(async()=>{const value=await odpDirectory();return value.committeeDetails.error&&value;});
    for(let i=0;i<5;i++){await odpDirectory();await new Promise(resolve=>setTimeout(resolve,5));}
    const automaticCalls=calls;recover=true;await odpDirectory({retryCommitteeDetails:true});
    const complete=await until(async()=>{const value=await odpDirectory();return !value.committeeDetails.error&&!value.directoryCache.stale&&value;});
    console.log(JSON.stringify({first,failed,automaticCalls,calls,complete}));process.exit(0);
  `);
  assert.deepEqual(out.first.committees[0].names,{fr:'Nom retenu'});assert.equal(out.first.directoryCache.stale,true);
  assert.deepEqual(out.failed.committees[0].names,{fr:'Nom retenu'});assert.equal(out.automaticCalls,1);
  assert.equal(out.calls,2);assert.deepEqual(out.complete.committees[0].names,{fr:'Nom actualisé'});
  assert.equal(out.complete.committeeDetails.error,null);assert.equal(out.complete.committeeDetails.complete,true);
});

test('completion of another committee detail cannot revert a newer exact-ID feed update',async t=>{
  const out=await run(t,`
    const other={...body,identifier:'6573',label:'ENVI'};
    await save('/meps/show-current',{limit:1000,offset:0},[]);
    await save('/corporate-bodies/show-current',{limit:1000,offset:0},[body,other]);
    await save('/corporate-bodies/6572',{},[{...body,prefLabel:{en:'Old A'}}],60_000);
    let finishOther;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/corporate-bodies/6573'))return new Promise(resolve=>finishOther=()=>resolve(Response.json({data:[{...other,prefLabel:{en:'Committee B'}}]})));
      if(endpoint.endsWith('/corporate-bodies/6572'))return Response.json({data:[{...body,prefLabel:{en:'New A'}}]});
      if(endpoint.endsWith('/meps/feed'))return new Response('<feed/>');
      if(endpoint.endsWith('/corporate-bodies/feed'))return new Response('<feed><entry><id>https://data.europarl.europa.eu/org/6572</id><updated>'+new Date(Date.now()+1000).toISOString()+'</updated></entry></feed>');
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory,syncOdpFeeds}=await import(${moduleUrl});await odpDirectory();await until(()=>finishOther);
    const sync=await syncOdpFeeds({force:true});const updated=await odpDirectory();finishOther();
    const complete=await until(async()=>{const value=await odpDirectory();return value.committeeDetails.complete&&value;});
    console.log(JSON.stringify({sync,updated,complete}));process.exit(0);
  `);
  assert.equal(out.sync.error,null);assert.equal(out.sync.changedCommittees,1);
  assert.deepEqual(out.updated.committees.find(body=>body.id==='6572').names,{en:'New A'});
  assert.deepEqual(out.complete.committees.find(body=>body.id==='6572').names,{en:'New A'});
  assert.deepEqual(out.complete.committees.find(body=>body.id==='6573').names,{en:'Committee B'});
});

test('a profile body observation applies exact ended bounds to the existing directory without extra reads',async t=>{
 const out=await run(t,`
  const party={id:'org/6831',identifier:'6831',classification:'def/ep-entities/NATIONAL_POLITICAL_GROUP',prefLabel:{en:'Example party'},temporal:{startDate:'2024-07-16',endDate:'2025-01-01'}};
  const p={...person(43),hasMembership:[{id:'membership/43',organization:{id:'org/6831'},role:'def/ep-roles/MEMBER',membershipClassification:party.classification,memberDuring:{startDate:'2024-09-01'}}]};
  let reads=0;
  globalThis.fetch=async url=>{
   reads++;const endpoint=new URL(url).pathname;
   if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[p]});
   if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
   if(endpoint.endsWith('/meps/43'))return Response.json({data:[p]});
   if(endpoint.endsWith('/corporate-bodies/6831'))return Response.json({data:[party]});
   throw Error('Unexpected fixture '+url);
  };
  const {odpDirectory,odpProfileWithMemberships}=await import(${moduleUrl});
  await odpDirectory();const before=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d;});
  await odpProfileWithMemberships(43);const readCount=reads;
  const after=await odpDirectory();console.log(JSON.stringify({before,after,readCount,reads}));process.exit(0);
 `);
 assert.deepEqual(out.before.members[0].orgIds,['6831']);
 assert.equal(out.before.members[0].partyId,'6831');
 assert.deepEqual(out.after.members[0].orgIds,[]);
 assert.equal(out.after.members[0].partyId,undefined);
 assert.equal(out.reads,out.readCount,'directory applies known metadata without fetching bodies');
});

test('the directory labels current national parties from retained body records only',async t=>{
 const out=await run(t,`
  const partyClass='def/ep-entities/NATIONAL_POLITICAL_GROUP';
  const party=(id,extra)=>({id:'org/'+id,identifier:String(id),classification:partyClass,temporal:{startDate:'2024-07-16'},...extra});
  const parties=[party(6831,{label:' PL '}),party(6832,{label:'PN',temporal:{startDate:'2024-07-16',endDate:'2025-01-01'}}),party(6833,{}),party(6834,{label:'Not retained'})];
  const row=party=>({id:'membership/'+party.identifier,organization:{id:party.id},role:'def/ep-roles/MEMBER',membershipClassification:partyClass,memberDuring:{startDate:'2024-09-01'}});
  const people=[...parties.map((p,index)=>({...person(43+index),hasMembership:[row(p)]})),{...person(50),hasMembership:[row(parties[1]),row(parties[0])]}];
  for(const p of parties.slice(0,3))await save('/corporate-bodies/'+p.identifier,{},[p]);
  let bodyReads=0;
  globalThis.fetch=async url=>{
   const endpoint=new URL(url).pathname;
   if(endpoint.endsWith('/meps/show-current'))return Response.json({data:people});
   if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
   if(endpoint.includes('/meps/'))return Response.json({data:[people.find(p=>p.identifier===endpoint.split('/').at(-1))]});
   bodyReads++;throw Error('Unexpected fixture '+url);
  };
  const {odpDirectory}=await import(${moduleUrl});
  await odpDirectory();const first=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d;});
  const member50=first.members.find(m=>m.id===50);
  await save('/corporate-bodies/6831',{},[party(6831,{label:'PL2'})]);
  await save('/corporate-bodies/6834',{},[parties[3]]);
  const same=(await odpDirectory()).parties;
  const realNow=Date.now;Date.now=()=>realNow()+11*60*1000;
  const later=(await odpDirectory()).parties;
  console.log(JSON.stringify({parties:first.parties,orgIds:member50.orgIds,partyId:member50.partyId,same,later,bodyReads}));process.exit(0);
 `);
 assert.deepEqual(out.parties,{6831:'PL'},'ended, unlabelled and unretained bodies are left out');
 assert.deepEqual(out.orgIds,['6831'],'retained bounds end the predecessor membership');
 assert.equal(out.partyId,'6831');
 assert.equal(out.same[6831],'PL','labels are not reread within ten minutes');
 assert.equal(out.later[6831],'PL2','a changed retained record is picked up later');
 assert.equal(out.same[6834],undefined,'an unretained body is not probed again within ten minutes');
 assert.equal(out.later[6834],'Not retained');
 assert.equal(out.bodyReads,0,'labels never fetch a body');
});

test('directory completeness follows newly uncertain body bounds and preserves missing observations',async t=>{
 const out=await run(t,`
  const party={id:'org/6831',identifier:'6831',classification:'def/ep-entities/NATIONAL_POLITICAL_GROUP',temporal:{startDate:'2026-02-30'}};
  const p={...person(43),hasMembership:[{organization:'org/6831',memberDuring:{startDate:'2024-09-01'}}]};
  globalThis.fetch=async url=>{
   const endpoint=new URL(url).pathname;
   if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[p,{...person(44),hasMembership:[null]}]});
   if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
   if(endpoint.endsWith('/meps/43'))return Response.json({data:[p]});
   if(endpoint.endsWith('/meps/44'))return Response.json({data:[{...person(44),hasMembership:[null]}]});
   if(endpoint.endsWith('/corporate-bodies/6831'))return Response.json({data:[party]});
   throw Error('Unexpected fixture '+url);
  };
  const {odpDirectory,odp}=await import(${moduleUrl});
  await odpDirectory();const before=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d;});
  await odp('/corporate-bodies/6831');
  const after=await odpDirectory();console.log(JSON.stringify({before,after}));process.exit(0);
 `);
 const original=out.before.members.find(m=>m.id===43),updated=out.after.members.find(m=>m.id===43);
 assert.deepEqual(original.orgIds,['6831']);assert.equal(original.unknownOrgIds,undefined);assert.equal(original.organizationMembershipsComplete,undefined);
 assert.deepEqual(updated.orgIds,[]);assert.deepEqual(updated.unknownOrgIds,['6831']);
 assert.equal(updated.organizationMembershipsComplete,false,'new uncertainty changes aggregate completeness');
 const {organizationCoverageComplete,committeeCoverageComplete}=await import('../src/memberFilters.mjs');
 assert.equal(organizationCoverageComplete(original,'6831'),true);
 assert.equal(committeeCoverageComplete(updated,'6831'),false);
 assert.equal(committeeCoverageComplete(updated,'9999'),true);
 assert.equal(organizationCoverageComplete(updated,'9999'),false,'another organisation filter cannot report definitive coverage');
 assert.equal(out.after.members.find(m=>m.id===44).organizationMembershipsComplete,false,'malformed original observations remain incomplete');
});

test('cold profiles project membership status and completeness after body enrichment',async t=>{
 const out=await run(t,`
  const partyClass='def/ep-entities/NATIONAL_POLITICAL_GROUP';
  const bodies=['6831','6832'].map((id,i)=>({id:'org/'+id,identifier:id,classification:partyClass,prefLabel:{en:'Example party '+id},temporal:{startDate:'2024-07-16',endDate:i?'2026-02-30':'2025-01-01'}}));
  const persons=bodies.map((b,i)=>({...person(43+i),hasMembership:[{organization:b.id,role:'def/ep-roles/MEMBER',membershipClassification:partyClass,memberDuring:{startDate:'2024-09-01'}}]}));
  globalThis.fetch=async url=>{
   const endpoint=new URL(url).pathname;
   if(endpoint.endsWith('/meps/show-current'))return Response.json({data:persons});
   const p=persons.find(p=>endpoint.endsWith('/meps/'+p.identifier));if(p)return Response.json({data:[p]});
   const b=bodies.find(b=>endpoint.endsWith('/corporate-bodies/'+b.identifier));if(b)return Response.json({data:[b]});
   throw Error('Unexpected fixture '+url);
  };
  const {odpProfileWithMemberships}=await import(${moduleUrl});
  const ended=await odpProfileWithMemberships(43),uncertain=await odpProfileWithMemberships(44);
  console.log(JSON.stringify({ended,uncertain}));process.exit(0);
 `);
 assert.equal(out.ended.membershipHistory.items[0].body.temporal.endDate,'2025-01-01');
 assert.equal('organizationMemberships' in out.ended||'organizationMemberships' in out.uncertain,false,'the profile payload omits the unread organisation rows');
 assert.equal(out.uncertain.membershipHistory.items[0].body.temporal.endDate,'2026-02-30');
});

test('slim directory strips historical rows, omits ambiguous partyId, and trims committee names when lang is requested',async t=>{
 const out=await run(t,`
  const partyClass='def/ep-entities/NATIONAL_POLITICAL_GROUP';
  const multiBody={...body,prefLabel:{en:'Employment',fr:'Emploi',de:'Beschäftigung',hu:'Foglalkoztatás'}};
  const p={...person(43),hasMembership:[
    {organization:'org/6572',role:'def/ep-roles/MEMBER',membershipClassification:classification,memberDuring:{startDate:'2024-07-16'}},
    {organization:'org/6573',role:'def/ep-roles/MEMBER',membershipClassification:classification,memberDuring:{startDate:'2019-07-02',endDate:'2024-07-15'}},
    {organization:'org/6831',role:'def/ep-roles/MEMBER',membershipClassification:partyClass,memberDuring:{startDate:'2024-07-16'}},
    {organization:'org/6832',role:'def/ep-roles/MEMBER',membershipClassification:partyClass,memberDuring:{startDate:'2024-07-16'}},
  ]};
  await save('/meps/show-current',{limit:1000,offset:0},[p]);
  await save('/corporate-bodies/show-current',{limit:1000,offset:0},[body]);
  await save('/corporate-bodies/6572',{},[multiBody]);
  await save('/meps/43',{},[p]);
  globalThis.fetch=async url=>{throw Error('Cached sources must suffice: '+url);};
  const {odpDirectory}=await import(${moduleUrl});
  await odpDirectory();
  const full=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d.committeeDetails.complete&&d;});
  const localized=await odpDirectory({lang:'hu'});
  console.log(JSON.stringify({full,localized}));process.exit(0);
 `);
 assert.deepEqual(out.full.members[0].committees,[['6572','MEMBER','2024-07-16']],'historical committees are omitted');
 assert.deepEqual(out.full.members[0].orgIds,['6572','6831','6832'],'historical organizations are omitted');
 assert.equal(out.full.members[0].partyId,undefined,'two open national parties withhold partyId');
 assert.deepEqual(Object.keys(out.full.committees[0].names).sort(),['de','en','fr','hu']);
 assert.deepEqual(out.localized.committees[0].names,{hu:'Foglalkoztatás',en:'Employment'});
 assert.equal(out.localized.committees[0].start,undefined);
 assert.equal(out.localized.committees[0].end,undefined);
 assert.equal(out.full.listedAt,undefined);
});

test('an unavailable member does not block automatic feed updates for another member',async t=>{
  const out=await run(t,`
    const {unlink}=await import('node:fs/promises');
    await unlink(process.env.ODP_CACHE_DIR+'/sync-state.json');
    await save('/meps/43',{},[person(43)],3600_000);
    const updated=new Date(Date.now()-60_000).toISOString();
    const entry=id=>'<entry><id>https://data.europarl.europa.eu/person/'+id+'</id><updated>'+updated+'</updated></entry>';
    let feeds=0;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43),person(44)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      if(endpoint.endsWith('/meps/feed')){feeds++;return new Response('<feed>'+entry(44)+entry(43)+'</feed>');}
      if(endpoint.endsWith('/corporate-bodies/feed'))return new Response('<feed/>');
      if(endpoint.endsWith('/meps/44'))return new Response('{}',{status:500});
      if(endpoint.endsWith('/meps/43'))return Response.json({data:[{...person(43),hasMembership:[]}]});
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory}=await import(${moduleUrl});
    const result=await until(async()=>{const d=await odpDirectory();return d.sync.error&&d.members.find(m=>m.id===43).committees?.length===0&&d;});
    console.log(JSON.stringify({result,feeds}));process.exit(0);
  `);
  assert.equal(out.feeds,1);
  assert.equal(out.result.index.complete,false);
  assert.equal(out.result.sync.lastSuccess,null);
  assert.equal(out.result.members.find(m=>m.id===44).committees,null);
});

test('expired membership projections refresh without a feed entry or a profile page visit',async t=>{
  const out=await run(t,`
    let reads=0;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      if(endpoint.endsWith('/meps/43'))return Response.json({data:[++reads===1?person(43):{...person(43),hasMembership:[]}]});
      if(endpoint.endsWith('/feed'))return new Response('<feed/>');
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory,profileFreshness}=await import(${moduleUrl});
    const first=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d;});
    const now=Date.now();Date.now=()=>now+8*86400_000;
    const expired=profileFreshness();
    const after=await until(async()=>{const d=await odpDirectory();return d.members[0].committees?.length===0&&d;});
    console.log(JSON.stringify({first,after,reads,expired,fresh:profileFreshness()}));process.exit(0);
  `);
  assert.equal(out.first.members[0].committees[0][0],'6572');
  assert.equal(out.expired.overdue,1);assert.equal(out.fresh.overdue,0);
  assert(out.expired.oldest<out.fresh.oldest);
  assert.equal(out.after.index.complete,true);assert.equal(out.reads,2);
});

test('directory stays uncacheable across renewal batches and settles after the last profile',async t=>{
  const out=await run(t,`
    // Keep renewal independent of the Brussels midnight roster refresh.
    const noon=Math.floor(Date.now()/86400000)*86400000+12*3600000;
    Date.now=()=>noon;
    const {apiCachePolicy}=await import(${JSON.stringify(new URL('./response-cache.mjs',import.meta.url).href)});
    const policy=d=>apiCachePolicy({method:'GET'},new URL('https://example.test/api/directory'),d).cdnCacheControl;
    const people=Array.from({length:9},(_,i)=>person(41+i));
    for(const p of people)await save('/meps/'+p.identifier,{},[p],7*86400_000-60000);
    let release,finishLast,reads=0;
    const last=new Promise(resolve=>finishLast=resolve);
    const gate=new Promise(resolve=>release=resolve);
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:people});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      const id=endpoint.split('/').at(-1);
      if(!people.some(p=>p.identifier===id))throw Error('Unexpected fixture source '+url);
      reads++;
      await (reads===9?last:gate);
      return Response.json({data:[{...person(id),hasMembership:[]}]});
    };
    const {odpDirectory,profileFreshness}=await import(${moduleUrl});
    const first=await until(async()=>{const d=await odpDirectory();return d.index.complete&&d;});
    const now=Date.now();Date.now=()=>now+120000;
    const pending=await odpDirectory();
    await until(()=>reads===1);
    release();
    await until(()=>profileFreshness().overdue===1);
    const second=await odpDirectory();
    finishLast();
    const done=await until(async()=>{const d=await odpDirectory();return !d.directoryCache.refreshInProgress&&d;});
    console.log(JSON.stringify({policies:[first,pending,second,done].map(policy),reads,old:pending.members[0].committees,newRows:done.members.map(m=>m.committees)}));process.exit(0);
  `);
  assert.match(out.policies[0],/^public/);
  assert.deepEqual(out.policies.slice(1,3),['no-store','no-store']);
  assert.match(out.policies[3],/^public/);
  assert.equal(out.reads,9);assert.equal(out.old[0][0],'6572');
  assert(out.newRows.every(rows=>rows.length===0));
});

test('failed renewal keeps the directory transient until a successful retry',async t=>{
  const out=await run(t,`
    // Keep renewal independent of the Brussels midnight roster refresh.
    const noon=Math.floor(Date.now()/86400000)*86400000+12*3600000;
    Date.now=()=>noon;
    const {apiCachePolicy}=await import(${JSON.stringify(new URL('./response-cache.mjs',import.meta.url).href)});
    const policy=d=>apiCachePolicy({method:'GET'},new URL('https://example.test/api/directory'),d).cdnCacheControl;
    await save('/meps/43',{},[person(43)],7*86400_000-60000);
    let reads=0;
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      if(endpoint.endsWith('/meps/43'))return ++reads===1?new Response('{}',{status:500}):Response.json({data:[person(43)]});
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory,profileFreshness}=await import(${moduleUrl});
    await until(async()=>(await odpDirectory()).index.complete);
    let now=Date.now()+120000;Date.now=()=>now;
    await odpDirectory();
    await until(()=>profileFreshness().overdue===1&&!profileFreshness().due.length);
    const failed=await odpDirectory(),during=reads;
    now+=3600001;
    const settled=await until(async()=>{const d=await odpDirectory();return !d.directoryCache.refreshInProgress&&d;});
    console.log(JSON.stringify({during,reads,failed:policy(failed),settled:policy(settled)}));process.exit(0);
  `);
  assert.equal(out.during,1);assert.equal(out.failed,'no-store');
  assert.equal(out.reads,2);assert.match(out.settled,/^public/);
});

test('a mixed feed applies exact updates but keeps the last successful checkpoint',async t=>{
  const out=await run(t,`
    const {readFile}=await import('node:fs/promises');
    const saved=async()=>JSON.parse(await readFile(process.env.ODP_CACHE_DIR+'/sync-state.json','utf8'));
    const before=await saved();
    await save('/meps/43',{},[person(43)],3600_000);
    const entry=id=>'<entry><id>https://data.europarl.europa.eu/person/'+id+'</id><updated>'+new Date().toISOString()+'</updated></entry>';
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname;
      if(endpoint.endsWith('/meps/show-current'))return Response.json({data:[person(43)]});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      if(endpoint.endsWith('/meps/feed'))return new Response('<feed>'+entry('unknown-format')+entry('43')+'</feed>');
      if(endpoint.endsWith('/corporate-bodies/feed'))return new Response('<feed/>');
      if(endpoint.endsWith('/meps/43'))return Response.json({data:[{...person(43),hasMembership:[]}]});
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory,syncOdpFeeds}=await import(${moduleUrl});
    const sync=await syncOdpFeeds({force:true});
    console.log(JSON.stringify({before,sync,after:await saved(),member:(await odpDirectory()).members[0]}));process.exit(0);
  `);
  assert.match(out.sync.error,/entries/);
  assert.equal(out.sync.lastSuccess,out.before.lastSuccess);assert.deepEqual(out.after,out.before);
  assert.deepEqual(out.member.committees,[]);
});

test('built members are shared until their day, roster, profile or organization dates change',async t=>{
  const out=await run(t,`
    // Noon, so only the test moves the Brussels day.
    let clock=Date.parse(new Date().toISOString().slice(0,10)+'T11:00:00Z');Date.now=()=>clock;
    const today=new Date(clock).toISOString().slice(0,10),delegation='def/ep-entities/DELEGATION_PARLIAMENTARY';
    const row=(id,endDate)=>({organization:'org/'+id,role:'def/ep-roles/MEMBER',membershipClassification:delegation,memberDuring:{startDate:'2024-07-16',...(endDate?{endDate}:{})}});
    const member=(id,...rows)=>({identifier:String(id),givenName:'Public',familyName:'Member '+id,hasMembership:rows});
    const organization=(id,temporal={startDate:'2024-07-16'})=>({id:'org/'+id,identifier:String(id),label:'B'+id,classification:delegation,temporal});
    let names='Public',failing=false;
    const profiles={43:member(43,row(7001),row(7002,today)),44:member(44,row(7003))},bodies={7001:organization(7001),7003:organization(7003)};
    globalThis.fetch=async url=>{
      const endpoint=new URL(url).pathname,id=endpoint.split('/').at(-1);
      if(endpoint.endsWith('/meps/show-current'))return failing?new Response('{}',{status:500}):Response.json({data:[43,44].map(id=>({...member(id),givenName:names}))});
      if(endpoint.endsWith('/corporate-bodies/show-current'))return Response.json({data:[]});
      if(endpoint.includes('/corporate-bodies/'))return Response.json({data:decodeURIComponent(id).split(',').map(id=>bodies[id]||organization(id))});
      if(profiles[id])return Response.json({data:[profiles[id]]});
      throw Error('Unexpected fixture source '+url);
    };
    const {odpDirectory,odpProfile,odp,prefetchCorporateBodies}=await import(${moduleUrl});
    const orgs=value=>value.members.map(member=>member.orgIds),shared=(a,b)=>a.members.map((member,index)=>member===b.members[index]);
    const steps={},reread=async id=>{clock+=1000;await odp('/corporate-bodies/'+id,{},{force:true});return odpDirectory();};
    const first=await odpDirectory();
    const loaded=await until(async()=>{const value=await odpDirectory();return value.index.complete&&value;});
    steps.loading={before:orgs(first),after:orgs(loaded)};
    const warm=await odpDirectory({lang:'fr'});
    steps.warm={same:warm.members===loaded.members,frozen:Object.isFrozen(warm.members)&&warm.members.every(Object.isFrozen),status:warm.index!==loaded.index};

    profiles[43]=member(43,row(7001),row(7002,today),row(7004));clock+=1000;await odpProfile(43,true);
    const profile=await odpDirectory();
    steps.profile={orgs:orgs(profile),shared:shared(profile,warm),earlier:orgs(warm)};

    steps.openDates=(await reread(7001)).members===profile.members;
    bodies[7001]=organization(7001,{startDate:'2024-07-16',endDate:'unknown'});
    const unknown=await reread(7001);
    steps.unknown=unknown.members[0].unknownOrgIds;
    bodies[7001]=organization(7001,{startDate:'2024-07-16',endDate:'2025-01-01'});
    const ended=await reread(7001);
    steps.ended=orgs(ended);
    // Filling the bounded body index drops the end date it held.
    await prefetchCorporateBodies(Array.from({length:1800},(_,index)=>String(20000+index)),{memory:false});
    const evicted=await odpDirectory();
    steps.evicted=orgs(evicted);
    steps.restored=orgs(await reread(7001));

    // A failing roster refresh changes the live status, not the members.
    const held=await odpDirectory();failing=true;clock+=7*3600_000;
    const pending=await odpDirectory();
    const failed=await until(async()=>{const value=await odpDirectory();return value.directoryCache.refreshError&&!value.directoryCache.refreshInProgress&&value;});
    steps.refresh={pending:pending.directoryCache.stale&&pending.directoryCache.refreshInProgress,error:failed.directoryCache.refreshError,before:held.directoryCache.refreshError,sameDay:pending.members===held.members,orgs:orgs(failed)};

    clock+=86400_000;
    const tomorrow=await odpDirectory();
    steps.tomorrow={rosterDay:tomorrow.day===today,orgs:orgs(tomorrow)};
    failing=false;names='Updated';clock+=86400_000;
    const roster=await until(async()=>{const value=await odpDirectory();clock+=61_000;return value.members[0].firstName==='Updated'&&value;});
    steps.roster={names:roster.members.map(member=>member.firstName),orgs:orgs(roster)};
    console.log(JSON.stringify(steps));process.exit(0);
  `);
  assert.deepEqual(out.loading,{before:[null,null],after:[['7001','7002'],['7003']]});
  assert.deepEqual(out.warm,{same:true,frozen:true,status:true});
  assert.deepEqual(out.profile,{orgs:[['7001','7002','7004'],['7003']],shared:[false,true],earlier:[['7001','7002'],['7003']]},'only the updated member is rebuilt and earlier responses keep theirs');
  assert.equal(out.openDates,true,'a body whose dates leave the membership open changes no member');
  assert.deepEqual(out.unknown,['7001']);
  assert.deepEqual(out.ended,[['7002','7004'],['7003']]);
  assert.deepEqual(out.evicted,[['7001','7002','7004'],['7003']]);
  assert.deepEqual(out.restored,out.ended);
  assert.equal(out.refresh.pending,true);assert.equal(out.refresh.before,null);assert.match(out.refresh.error,/500/);
  assert.equal(out.refresh.sameDay,true);assert.deepEqual(out.refresh.orgs,out.ended);
  assert.deepEqual(out.tomorrow,{rosterDay:true,orgs:[['7004'],['7003']]},'a membership ending today leaves with the Brussels day, before the roster is replaced');
  assert.deepEqual(out.roster,{names:['Updated','Updated'],orgs:out.tomorrow.orgs});
});
