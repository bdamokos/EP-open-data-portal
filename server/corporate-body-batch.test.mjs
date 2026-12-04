import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

test('a cold profile reads its bodies in one batch and later views read locally',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-batch-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  const committee=id=>({id:'org/'+id,identifier:id,isVersionOf:'org/C'+id,classification:'def/ep-entities/COMMITTEE_PARLIAMENTARY_STANDING',label:'C'+id,prefLabel:{en:'Committee '+id}});
  const bodies=new Map([['6363',committee('6363')],['6364',committee('6364')],['5177',{id:'org/5177',identifier:'5177',classification:'def/ep-entities/NATIONAL_POLITICAL_GROUP',prefLabel:{fr:'Parti'}}],['ep-9',{id:'org/ep-9',identifier:'ep-9',classification:'def/ep-entities/EU_INSTITUTION',prefLabel:{en:'Parliament'}}]]);
  const row=(organization,membershipClassification,startDate,endDate)=>({id:'membership/'+organization,organization:'org/'+organization,role:'def/ep-roles/MEMBER',membershipClassification:'def/ep-entities/'+membershipClassification,memberDuring:{startDate,...(endDate?{endDate}:{})}});
  // 9999 is absent upstream: the batch omits it and its single read still decides.
  const person={identifier:'124936',givenName:'Maria',familyName:'Arena',hasMembership:[row('6363','COMMITTEE_PARLIAMENTARY_STANDING','2024-07-16'),row('6364','COMMITTEE_PARLIAMENTARY_STANDING','2019-07-02','2024-07-15'),row('9999','COMMITTEE_PARLIAMENTARY_STANDING','2014-07-01','2019-07-01'),row('5177','NATIONAL_POLITICAL_GROUP','2019-07-02','2024-07-15')]};
  const requests=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);requests.push(url.pathname);
    if(url.pathname==='/api/v2/meps/124936')return Response.json({data:[person]});
    if(url.pathname==='/api/v2/meps/show-current')return Response.json({data:[]});
    const ids=url.pathname.match(/^\/api\/v2\/corporate-bodies\/([\w,-]+)$/)?.[1].split(',');
    if(ids){const data=ids.flatMap(id=>bodies.get(id)||[]);return data.length?Response.json({data,'@context':['ctx']}):Response.json({error:'Not found'},{status:404});}
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {odpProfileWithMemberships,odp}=await import('./odp.mjs');
  const first=await odpProfileWithMemberships('124936');
  const bodyReads=requests.filter(url=>url.startsWith('/api/v2/corporate-bodies/'));
  assert.deepEqual(bodyReads,['/api/v2/corporate-bodies/5177,6363,6364,9999','/api/v2/corporate-bodies/9999']);
  assert.deepEqual(first.committeeMemberships.items.map(card=>card.code),['C6363']);
  assert.equal(first.committeeMemberships.complete,false,'the unavailable body still reports incomplete history');
  assert.equal(first.membershipHistory.items.find(item=>item.bodyId==='org/5177').body.prefLabel.fr,'Parti');
  // Seeded records keep the exact single-read URL and payload shape.
  const seeded=await odp('/corporate-bodies/6363',{},{cachedOnly:true});
  assert.equal(seeded.url,'https://data.europarl.europa.eu/api/v2/corporate-bodies/6363?format=application%2Fld%2Bjson');
  assert.deepEqual(seeded.payload,{data:[bodies.get('6363')],'@context':['ctx']});
  assert.equal(seeded.stale,false);
  assert.equal(seeded.retrievedFrom,'https://data.europarl.europa.eu/api/v2/corporate-bodies/5177,6363,6364,9999?format=application%2Fld%2Bjson');
  const committeeSource=first.committeeMemberships.sources.find(source=>source.url===seeded.url);
  assert.equal(committeeSource.retrievedFrom,seeded.retrievedFrom,'readers name the request that returned the body');
  assert.equal(first.membershipHistory.items.find(item=>item.bodyId==='org/5177').body.source.retrievedFrom,seeded.retrievedFrom);
  requests.length=0;
  await odpProfileWithMemberships('124936');
  assert.deepEqual(requests.filter(url=>url.startsWith('/api/v2/corporate-bodies/')).filter(url=>!url.endsWith('/9999')),[],'retained bodies are never read again');
});

test('the profile uses batch-retained delegation names beyond the 16-body network budget',async t=>{
  const {readFile}=await import('node:fs/promises');
  const fixture=JSON.parse(await readFile(new URL('./fixtures/profile-membership-names.json',import.meta.url),'utf8'));
  const dir=await mkdtemp(path.join(tmpdir(),'profile-delegation-names-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  const requests=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);requests.push(url.pathname);
    if(url.pathname==='/api/v2/meps/197679')return Response.json({data:[fixture.person]});
    if(url.pathname==='/api/v2/meps/show-current')return Response.json({data:[]});
    const ids=url.pathname.match(/^\/api\/v2\/corporate-bodies\/([\d,]+)$/)?.[1].split(',');
    if(ids)return Response.json({data:fixture.bodies.filter(body=>ids.includes(body.identifier))});
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {odpProfileWithMemberships}=await import('./odp.mjs?delegation-names');
  const profile=await odpProfileWithMemberships('197679');
  assert.equal(profile.membershipHistory.items.length,26);
  assert.equal(profile.membershipHistory.labelsComplete,true);
  const delegations=profile.membershipHistory.items.filter(row=>row.section==='delegations');
  assert.equal(delegations.length,6);
  for(const row of delegations){
    const expected=fixture.bodies.find(body=>body.id===row.bodyId);
    assert.equal(row.body.prefLabel.en,expected.prefLabel.en);
    assert.equal(row.body.classification,row.classification);
    assert.match(row.body.source.retrievedFrom,/corporate-bodies\/.*,/);
  }
  const bodyReads=requests.filter(url=>url.startsWith('/api/v2/corporate-bodies/'));
  assert.equal(bodyReads.length,1,'all names use the initial batch, with no extra upstream reads');
  requests.length=0;
  assert.equal((await odpProfileWithMemberships('197679')).membershipHistory.labelsComplete,true);
  assert.deepEqual(requests,[],'a repeat profile uses the retained observations');
});

test('a batch never replaces a single read of the same body that is still in flight',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-race-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  const body=label=>({id:'org/6363',identifier:'6363',classification:'def/ep-entities/COMMITTEE_PARLIAMENTARY_STANDING',label});
  let releaseSingle,singleStarted;const started=new Promise(resolve=>singleStarted=resolve);
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname==='/api/v2/corporate-bodies/6363'){singleStarted();await new Promise(resolve=>releaseSingle=resolve);return Response.json({data:[body('single')]});}
    if(url.pathname==='/api/v2/corporate-bodies/6363,6364')return Response.json({data:[body('batch'),{...body('other'),id:'org/6364',identifier:'6364'}]});
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {odp,prefetchCorporateBodies}=await import('./odp.mjs?race');
  const single=odp('/corporate-bodies/6363',{},{priority:'background'});
  await started;
  await prefetchCorporateBodies(['6363','6364'],{signal:undefined});
  assert.equal((await odp('/corporate-bodies/6364',{},{cachedOnly:true})).payload.data[0].label,'other');
  releaseSingle();await single;
  const kept=await odp('/corporate-bodies/6363',{},{cachedOnly:true});
  assert.equal(kept.payload.data[0].label,'single');assert.equal(kept.retrievedFrom,undefined);
  const {readFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');
  const onDisk=JSON.parse(await readFile(path.join(dir,createHash('sha256').update(kept.url).digest('hex')+'.json'),'utf8'));
  assert.equal(onDisk.payload.data[0].label,'single');
});

test('retained bodies stay fresh for days and refresh when the feed republishes them',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-feed-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  let label='first';const requests=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);requests.push(url.pathname);
    const ids=url.pathname.match(/^\/api\/v2\/corporate-bodies\/([\d,]+)$/)?.[1].split(',');
    if(ids)return Response.json({data:ids.map(id=>({id:'org/'+id,identifier:id,label}))});
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {odp,prefetchCorporateBodies}=await import('./odp.mjs?feed');
  await prefetchCorporateBodies(['1','2'],{signal:undefined});
  const fetchedAt=(await odp('/corporate-bodies/1',{},{cachedOnly:true})).fetchedAt;
  label='early';requests.length=0;
  t.mock.timers.enable({apis:['Date'],now:fetchedAt+60*60*1000});
  await prefetchCorporateBodies(['1'],{signal:undefined,updates:new Map([['1',fetchedAt+1000]])});
  assert.deepEqual(requests,['/api/v2/corporate-bodies/1'],'a single republished body is read again within the general source age');
  assert.equal((await odp('/corporate-bodies/1',{},{cachedOnly:true})).payload.data[0].label,'early');
  t.mock.timers.reset();
  const refreshedAt=(await odp('/corporate-bodies/1',{},{cachedOnly:true})).fetchedAt;
  label='second';requests.length=0;
  t.mock.timers.enable({apis:['Date'],now:fetchedAt+3*24*60*60*1000});
  await prefetchCorporateBodies(['1','2'],{signal:undefined});
  assert.deepEqual(requests,[],'a three-day-old body is still fresh');
  await prefetchCorporateBodies(['1','2'],{signal:undefined,updates:new Map([['1',refreshedAt+1000],['2',fetchedAt-1000]])});
  assert.deepEqual(requests,['/api/v2/corporate-bodies/1'],'only the body republished after its read is refreshed');
  assert.equal((await odp('/corporate-bodies/1',{},{cachedOnly:true})).payload.data[0].label,'second');
  t.mock.timers.setTime(fetchedAt+8*24*60*60*1000);requests.length=0;
  await prefetchCorporateBodies(['2'],{signal:undefined});
  assert.deepEqual(requests,['/api/v2/corporate-bodies/2'],'the age limit is a backstop');
});

test('ended bodies stay fresh for 90 days while open-ended bodies use the 7-day limit',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-ended-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  const requests=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);requests.push(url.pathname);
    const ids=url.pathname.match(/^\/api\/v2\/corporate-bodies\/([\d,]+)$/)?.[1].split(',');
    if(ids)return Response.json({data:ids.map(id=>({id:'org/'+id,identifier:id,label:'x',temporal:id==='1'?{startDate:'2004-07-20',endDate:'2009-07-13'}:{startDate:'2024-07-16'}}))});
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {odp,prefetchCorporateBodies}=await import('./odp.mjs?ended');
  await prefetchCorporateBodies(['1','2'],{signal:undefined});
  const fetchedAt=(await odp('/corporate-bodies/1',{},{cachedOnly:true})).fetchedAt;
  requests.length=0;
  t.mock.timers.enable({apis:['Date'],now:fetchedAt+30*24*60*60*1000});
  await prefetchCorporateBodies(['1','2'],{signal:undefined});
  assert.deepEqual(requests,['/api/v2/corporate-bodies/2'],'only the open-ended body is read again');
  assert.equal((await odp('/corporate-bodies/1',{},{cachedOnly:true,ttl:7*24*60*60*1000})).stale,false);
  requests.length=0;t.mock.timers.setTime(fetchedAt+91*24*60*60*1000);
  await prefetchCorporateBodies(['1'],{signal:undefined});
  assert.deepEqual(requests,['/api/v2/corporate-bodies/1'],'the longer limit is still a backstop');
});

test('a retained committee record that fails validation is read again by the daily sync',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-invalid-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  const {writeFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');
  const classification='def/ep-entities/COMMITTEE_PARLIAMENTARY_STANDING';
  const body={id:'org/6572',identifier:'6572',label:'EMPL',prefLabel:{en:'Employment'},classification,temporal:{startDate:'2024-07-16'}};
  const save=async(endpoint,params,data,age)=>{
    const url=new URL('https://data.europarl.europa.eu/api/v2'+endpoint);
    for(const [key,value] of Object.entries({...params,format:'application/ld+json'}))url.searchParams.set(key,String(value));
    await writeFile(path.join(dir,createHash('sha256').update(url.href).digest('hex')+'.json'),JSON.stringify({url:url.href,fetchedAt:Date.now()-age,payload:{data}}));
  };
  // Within the body age limit, published long before the feed's last entry, but invalid.
  await save('/corporate-bodies/6572',{},[{...body,classification:undefined}],60*60*1000);
  const feedUpdated=new Date(Date.now()-2*24*60*60*1000).toISOString();
  await writeFile(path.join(dir,'sync-state.json'),JSON.stringify({lastSuccess:feedUpdated,lastAttempt:feedUpdated}));
  let detailReads=0;
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname==='/api/v2/meps/show-current')return Response.json({data:[]});
    if(url.pathname==='/api/v2/corporate-bodies/show-current')return Response.json({data:[body]});
    if(url.pathname==='/api/v2/meps/feed')return new Response('<feed></feed>',{headers:{'content-type':'application/atom+xml'}});
    if(url.pathname==='/api/v2/corporate-bodies/feed')return new Response(`<feed><entry><id>https://data.europarl.europa.eu/org/6572</id><updated>${feedUpdated}</updated></entry></feed>`,{headers:{'content-type':'application/atom+xml'}});
    if(url.pathname==='/api/v2/corporate-bodies/6572'){detailReads++;return Response.json({data:[body]});}
    assert.fail('Unexpected upstream read '+url.pathname);
  });
  const {syncOdpFeeds,odp}=await import('./odp.mjs?invalid');
  const sync=await syncOdpFeeds({force:true});
  assert.equal(sync.error,null);
  assert(detailReads>=1,'the invalid record was read again');
  assert.equal((await odp('/corporate-bodies/6572',{},{cachedOnly:true})).payload.data[0].classification,classification);
});

test('disk-only feed batches update organisation bounds after source-memory eviction',async t=>{
  const {readFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');
  const {UpstreamQueue}=await import('./upstream-queue.mjs');
  t.mock.method(UpstreamQueue.prototype,'runHeld',async operation=>operation(()=>{}));
  const dir=await mkdtemp(path.join(tmpdir(),'corporate-body-bounds-feed-'));
  const previous=process.env.ODP_CACHE_DIR;process.env.ODP_CACHE_DIR=dir;
  t.after(async()=>{if(previous===undefined)delete process.env.ODP_CACHE_DIR;else process.env.ODP_CACHE_DIR=previous;await rm(dir,{recursive:true,force:true});});
  let ended=false;const bodyReads=[];
  t.mock.method(globalThis,'fetch',async input=>{
    const endpoint=new URL(input).pathname;
    if(endpoint.startsWith('/api/v2/test-eviction/'))return Response.json({data:[]});
    const ids=endpoint.match(/^\/api\/v2\/corporate-bodies\/([\d,]+)$/)?.[1].split(',');
    assert(ids,'Unexpected fixture read '+endpoint);bodyReads.push(endpoint);
    return Response.json({data:ids.map(id=>({id:'org/'+id,identifier:id,temporal:{startDate:'2024-07-16',...(ended?{endDate:'2025-01-01'}:{})}}))});
  });
  const {odp,prefetchCorporateBodies,organizationMemberships}=await import('./odp.mjs?bounds-feed-eviction');
  const person={hasMembership:[{organization:'org/1',memberDuring:{startDate:'2024-09-01'}}]};
  await prefetchCorporateBodies(['1','2'],{signal:undefined});
  assert.equal(organizationMemberships(person,'2026-10-31')[0].current,true);
  // Evict the two source records, retaining the small exact-body metadata map.
  for(let i=0;i<1801;i++)await odp('/test-eviction/'+i);
  ended=true;t.mock.timers.enable({apis:['Date'],now:Date.now()+1000});
  await prefetchCorporateBodies(['1','2'],{signal:undefined,memory:false,updates:new Map([['1',Date.now()],['2',Date.now()]])});
  const key='https://data.europarl.europa.eu/api/v2/corporate-bodies/1?format=application%2Fld%2Bjson';
  const saved=JSON.parse(await readFile(path.join(dir,createHash('sha256').update(key).digest('hex')+'.json'),'utf8'));
  assert.equal(saved.payload.data[0].temporal.endDate,'2025-01-01','new bounds were published to disk');
  assert.equal(organizationMemberships(person,'2026-10-31')[0].current,false,'accepted background bounds apply before a single-body read');
  assert.deepEqual(bodyReads,['/api/v2/corporate-bodies/1,2','/api/v2/corporate-bodies/1,2']);
});
