import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createInsights,sourcePaused} from './insights.mjs';
import {HttpError} from './http-utils.mjs';
import {PLENARY_REFRESH_MS} from './plenary-cache-policy.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/insights-live-20261014.json',import.meta.url),'utf8'));
const progressHtml=readFileSync(new URL('./fixtures/oeil-procedure-2026-2937-progress.html',import.meta.url),'utf8');
const clock=()=>Date.parse('2026-10-29T12:00:00Z'),now=new Date(clock()).toISOString();
const limited=retryAfter=>Object.assign(new HttpError(503,'official_source_limited','The official source is temporarily limiting requests.'),{retryAfter,retryAt:clock()+retryAfter*1000,sourceStatus:429});

function harness(fail) {
  const warnings=[],attempts=[],read=new Set(),state={fail};
  const store={clock,get:()=>null,readSnapshot:fn=>fn(),hasRoster:()=>true,servingGeneration:()=>1,status:()=>({currentMeps:1,servingGeneration:1}),db:{prepare:()=>({get:()=>undefined,all:()=>[]})}};
  const request=async(endpoint,{year}={})=>{
    const id=endpoint.split('/').at(-1);
    const data=endpoint==='/meetings'?(year===2026?fixture.meetings.payload.data.filter(node=>node.activity_id==='MTG-PL-2026-10-07'):[])
      :endpoint.endsWith('/foreseen-activities')?fixture.foreseen.payload.data
      :endpoint.startsWith('/procedures/')?[{id:'eli/dl/proc/'+id,label:id.replace('-','/')+'(INI)',process_type:'def/ep-procedure-types/INI',consists_of:[]}]:[];
    return {url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:clock(),payload:{data}};
  };
  const officialSources={get:async(input,options)=>{
    const url=new URL(input),reference=url.searchParams.get('reference');
    if(!reference)return {url:input,fetchedAt:now,data:{results:{bindings:[]}}};
    // Only the timeline reader names its freshness.
    const reader=options.freshMs?'progress':'context',error=state.fail(reference,reader);
    attempts.push(reference);
    if(error)throw error;
    read.add(reader+' '+reference);
    return {url:input,fetchedAt:now,html:progressHtml.replaceAll('2026/2937(RSP)',reference)};
  }};
  const service=createInsights(store,{clock,request,officialSources,eurovocCatalog:{known:async()=>new Map(),load:async ids=>new Map(ids.map(id=>[id,{reference:null,concepts:[]}]))},viewCache:{directory:null},loadMetadata:async()=>new Map(),log:(...args)=>warnings.push(args.join(' '))});
  const finish=async()=>{let delay;for(let i=0;i<50;i++)if((delay=await service.warmPlenary())!==1000)return delay;assert.fail('The warm-up did not finish.');};
  return {service,state,warnings,attempts,read,finish};
}

test('a paused source stops the batch, sets the next attempt and leaves the procedure to be read again',async()=>{
  const x=harness(()=>limited(120));
  assert.equal(await x.service.warmPlenary(),120_000);
  const [first]=x.attempts;assert.deepEqual(new Set(x.attempts),new Set([first]),'no other procedure is asked for');
  assert.equal(x.read.size,0);
  x.state.fail=()=>null;
  assert.equal(await x.finish(),PLENARY_REFRESH_MS);
  assert(x.read.has('context '+first)&&x.read.has('progress '+first),'the failed procedure was not marked as warmed');
  assert(new Set(x.attempts).size>1,'later procedures follow');
});
test('a pause the timeline reports beside its verified part also stops the batch',async()=>{
  const x=harness((reference,reader)=>reader==='progress'?limited(90):null);
  assert.equal(await x.service.warmPlenary(),90_000);
  assert.equal(new Set(x.attempts).size,1);assert.equal(x.warnings.length,1);
});
test('a missing page is an answer about one procedure and does not stop the batch',async()=>{
  const x=harness(()=>Object.assign(new HttpError(404,'official_source_not_found','The official source has no page for this request.'),{sourceStatus:404}));
  assert.equal(await x.finish(),PLENARY_REFRESH_MS);
  assert(new Set(x.attempts).size>1);
  assert.equal(x.attempts.length,2*new Set(x.attempts).size,'each is asked for once per pass by its two readers');
});
test('one procedure that keeps failing cannot hold back the rest of the agenda',async()=>{
  let broken;const x=harness(reference=>{broken??=reference;return reference===broken?Object.assign(new HttpError(502,'official_source_unavailable','Unavailable.'),{sourceStatus:500}):null;});
  const delays=[];for(let i=0;i<50&&delays.at(-1)!==PLENARY_REFRESH_MS;i++)delays.push(await x.service.warmPlenary());
  assert.equal(delays.at(-1),PLENARY_REFRESH_MS);
  const paused=delays.filter(delay=>delay===60_000).length;
  assert(paused>0&&paused%3===0,'each item naming it gives way after three pauses');
  const others=new Set(x.attempts);others.delete(broken);assert(others.size>0);
  for(const reference of others)assert(x.read.has('context '+reference),reference);
  assert(!x.read.has('context '+broken));
});
test('a pause longer than the refresh interval waits for the next refresh',async()=>{
  assert.equal(await harness(()=>limited(6*3600)).service.warmPlenary(),PLENARY_REFRESH_MS);
});
test('source pauses are told apart from findings about one record',()=>{
  const error=(status,code,fields={})=>Object.assign(new HttpError(status,code,code),fields);
  for(const paused of [error(503,'upstream_busy'),error(503,'source_admission_paused',{retryAfter:60}),error(503,'odp_rate_limited'),error(429,'limited'),error(502,'odp_unavailable',{upstreamStatus:500}),error(502,'official_source_unavailable',{sourceStatus:202}),new DOMException('slow','TimeoutError'),new TypeError('fetch failed',{cause:new Error('reset')})])assert.equal(sourcePaused(paused),true,paused.message);
  for(const finding of [error(404,'official_source_not_found',{sourceStatus:404}),error(502,'odp_unavailable',{upstreamStatus:404}),error(502,'summary_identity'),error(409,'corpus_changed'),new TypeError('x is not a function'),undefined])assert.equal(sourcePaused(finding),false,String(finding?.message));
});
