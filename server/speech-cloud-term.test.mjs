import test from 'node:test';
import assert from 'node:assert/strict';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {parliamentaryTermOn} from './analysis-period.mjs';
import {HttpError} from './http-utils.mjs';

const now=()=>Date.parse('2026-12-08T12:00:00Z');
const sitting='MTG-PL-2026-11-25',topic=sitting+'-OJ-ITM-V-61',debateDate='2024-04-10',speechId='MTG-PL-2024-04-10-OTH-11460000';
const store={status:()=>({servingGeneration:1}),db:{prepare:()=>({all:()=>[]})}};
const catalogue={sittings:[{activity_id:sitting,activity_date:'2026-11-25'}],complete:true};
const detail={title:'Medicinal products',titleLanguage:'en',people:[],coverage:{speechAssociations:{sources:[{eventDate:debateDate,contributionIds:[speechId]}]}}};
const legislation={catalogue:async()=>catalogue,query:async()=>({detail})};
const query=search=>speechCloudQuery(new URLSearchParams(search),{now:now()});
const source=params=>({url:'https://data.europarl.europa.eu/api/v2/speeches?parliamentary-term='+params['parliamentary-term']+'&sitting-date='+params['sitting-date'],fetchedAt:now()});
const activity={activity_id:speechId,activity_date:debateDate,had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',activity_label:{en:'Medicinal products'},recorded_in_a_realization_of:[{'api:xmlFragment':{en:'<root><p>Medicines patients access medicines.</p></root>'}}]};
const noContent=params=>Object.assign(new HttpError(502,'odp_no_content','Parliament supplied no content for this request.'),{source:{url:source(params).url,fetchedAt:now(),httpStatus:204}});

test('parliamentary terms follow their first sitting days',()=>{
  assert.equal(parliamentaryTermOn('2026-11-25'),10);
  assert.equal(parliamentaryTermOn('2024-07-16'),10);
  assert.equal(parliamentaryTermOn('2024-07-15'),9);
  assert.equal(parliamentaryTermOn('2019-07-02'),9);
  assert.equal(parliamentaryTermOn('2019-07-01'),8);
  assert.equal(parliamentaryTermOn('2009-07-13'),null);
});

test('a topic debated in an earlier term reads that term’s speeches',async()=>{
  const calls=[];
  const cloud=new SpeechCloudInsights(store,{clock:now,legislation,readCorpusPage:null,request:async(endpoint,params)=>{
    calls.push(params);
    // Parliament answers 204 for a sitting date outside the requested term.
    if(params['parliamentary-term']!==9)throw noContent(params);
    return {...source(params),payload:{meta:{total:1},data:[activity]}};
  }});
  const result=await cloud.query(query({lang:'en',sitting,topic}));
  assert.deepEqual(calls.map(params=>[params['parliamentary-term'],params['sitting-date'],params['sitting-date-end']]),[[9,debateDate,debateDate]]);
  assert.equal(result.coverage.transcripts,1);assert.equal(result.coverage.complete,true);
  assert.deepEqual(result.speeches.map(speech=>speech.id),[speechId]);
  assert.equal(result.words[0].word,'medicines');
});

test('a 204 from Parliament is an empty speech page, and other failures still fail',async()=>{
  const cloud=new SpeechCloudInsights(store,{clock:now,legislation,readCorpusPage:null,request:async(endpoint,params)=>{
    assert.equal(params['parliamentary-term'],10);throw noContent(params);
  }});
  const result=await cloud.query(query({lang:'en',sitting}));
  assert.equal(result.coverage.transcripts,0);assert.equal(result.coverage.complete,true);assert.equal(result.nextPage,null);
  assert.deepEqual(result.coverage.sourceRecords,{unique:0,declared:0,duplicates:0,issues:[]});
  assert.deepEqual(result.sources,[{url:source({'parliamentary-term':10,'sitting-date':'2026-11-25'}).url,fetchedAt:new Date(now()).toISOString(),stale:false}]);

  const failing=new SpeechCloudInsights(store,{clock:now,legislation,readCorpusPage:null,request:async()=>{throw new HttpError(502,'odp_unavailable','Parliament data is unavailable (500). Please try again.');}});
  await assert.rejects(failing.query(query({lang:'en',sitting})),error=>error.status===502&&error.code==='odp_unavailable');
});
