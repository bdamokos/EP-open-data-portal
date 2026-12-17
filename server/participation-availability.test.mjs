import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ActivityStore} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {participation,participationQuery} from './insights-participation.mjs';

const clock=()=>Date.parse('2026-10-17T12:00:00Z'),day='2026-10-16',sitting='MTG-PL-'+day,topic=sitting+'-OJ-ITM-D-1',event=sitting+'-PVCRE-ITM-1';
const speech=(date,id)=>({activity_id:`MTG-PL-${date}-OTH-${id}`,activity_date:date,had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:{had_participant_person:['person/42'],participation_role:'def/ep-roles/SPEAKER'}});
for(const [failVotes,singleton] of [[false,false],[true,false],[false,true],[false,'empty']])test(`exact debate coverage ignores vote-only rows, foreign speech gaps and voting failures (${failVotes}, singleton=${singleton})`,async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'participation-selected-')),store=new ActivityStore(dir,{clock});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.acquire();const {generation}=store.beginCycle();store.setMembers([{id:'42',name:'Test member',countryCode:'HU'}]);
  const saved=speech(day,'2'),worker=new ActivityWorker(store,{clock});worker.saveSpeech(generation,saved,clock());
  store.db.prepare("INSERT INTO refresh_gaps(generation,key,kind,body) VALUES (?,?,'speeches',?)").run(generation,'recovery:/speeches/MTG-PL-'+day+'-OTH-999',JSON.stringify({start:day,end:day}));
  const voteTopic=sitting+'-OJ-ITM-V-2',resultId='eli/dl/event/'+sitting+'-VOT-ITM-2';
  const source=data=>({url:'https://data.europarl.europa.eu/api/v2/events/'+event,fetchedAt:clock(),payload:{data}});
  const legislation={cache:new Map(),catalogue:async()=>({complete:true,sittings:[{activity_id:sitting,activity_date:day,consists_of:['eli/dl/event/'+event]}]}),loadMetadata:async()=>new Map(),
    record:async endpoint=>{if(failVotes)throw new Error('Voting record failed');return endpoint.endsWith('vote-results')?source([{id:resultId,had_activity_type:'def/ep-activities/PLENARY_VOTE_RESULTS',executed:['eli/dl/event/'+voteTopic]}]):source([{id:'eli/dl/event/'+sitting+'-DEC-2',activity_date:day,inverse_consists_of:[resultId],had_voter_favor:['person/42']}]);},
    query:async()=>({topics:[{id:topic,uri:'eli/dl/event/'+topic,date:day,kind:'PLENARY_DEBATE',title:'Saved debate'},{id:voteTopic,uri:'eli/dl/event/'+voteTopic,date:day,kind:'PLENARY_VOTE',title:'Saved vote'}],coverage:{sources:[]}})};
  if(singleton==='empty')store.db.prepare("DELETE FROM items WHERE category='plenary-contributions'").run();
  const response=await participation(legislation,store,participationQuery(new URLSearchParams({sitting})),{clock,readEvent:async()=>source([{id:'eli/dl/event/'+event,activity_date:day,had_activity_type:'def/ep-activities/PLENARY_DEBATE',executed:['eli/dl/event/'+topic],consists_of:singleton?'eli/dl/event/'+saved.activity_id:['eli/dl/event/'+saved.activity_id,'eli/dl/event/'+sitting+'-OTH-91',{id:'eli/dl/event/'+sitting+'-OTH-92',had_activity_type:'def/ep-activities/PLENARY_PROCEEDING'},{id:'eli/dl/event/'+sitting+'-OTH-93',had_activity_type:'def/ep-activities/PLENARY_DEBATE_WRITTEN_STATEMENT',had_participation:[{had_participant_person:['person/42']}]}]}])});
  assert.equal(response.series[0].speakers,singleton==='empty'?null:1);assert.equal(response.series[0].availability.speakers,singleton==='empty'?'unavailable':'observed');
  assert.equal(response.topics.find(row=>row.id===topic).availability.speakers,singleton==='empty'?'unavailable':'observed');
  assert.equal(response.availability.speakers.gaps.length,1,'the unrelated archive failure is still disclosed separately');
  assert.equal(response.series[0].availability.voters,failVotes?'unavailable':'observed');
});
for(const [frontier,retained] of [['2026-10-09',false],['2026-10-17',false],['2026-10-17',true]])test(`participation topic and country values preserve projection gaps (${frontier}, retained=${retained})`,async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'participation-availability-')),store=new ActivityStore(dir,{clock});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});store.acquire();const {generation}=store.beginCycle();store.setMembers([{id:'42',name:'Test member',countryCode:'HU'}]);
  const worker=new ActivityWorker(store,{clock});worker.saveSpeech(generation,speech(frontier,'1'),clock());
  const saved=speech(day,'2');if(retained)worker.saveSpeech(generation,saved,clock());
  const source=data=>({url:'https://data.europarl.europa.eu/api/v2/events/'+event,fetchedAt:clock(),payload:{data}});
  const legislation={cache:new Map(),catalogue:async()=>({complete:true,sittings:[{activity_id:sitting,activity_date:day,consists_of:['eli/dl/event/'+event]}]}),loadMetadata:async()=>new Map(),record:async()=>source([]),query:async()=>({topics:[{id:topic,uri:'eli/dl/event/'+topic,date:day,kind:'PLENARY_DEBATE',title:'Saved debate'}],coverage:{sources:[]}})};
  const missing=sitting+'-OTH-999';
  const response=await participation(legislation,store,participationQuery(new URLSearchParams({sitting})),{clock,readEvent:async()=>source([{id:'eli/dl/event/'+event,activity_date:day,had_activity_type:'def/ep-activities/PLENARY_DEBATE',executed:['eli/dl/event/'+topic],consists_of:['eli/dl/event/'+saved.activity_id,{id:'eli/dl/event/'+missing,had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:[{had_participant_person:['person/42']}]}]}])});
  const row=response.topics[0],country=response.countries.find(row=>row.code==='HU').topics[0];
  assert.equal(response.series[0].speakers,retained?1:null);
  assert.equal(row.speakers,retained?1:null);assert.equal(row.allSpeakers,retained?1:null);
  if(retained){assert.equal(row.groupContributions.speakers.availability,row.availability.speakers);assert.notEqual(row.groupContributions.speakers.availability,'available');assert.equal(row.groupContributions.speakers.total,1);assert.equal(row.groupContributions.speakers.unavailable,1);}
  else assert.equal(row.groupContributions.speakers,null);
  assert.equal(row.groupContributions.voters,null);
  assert.equal(row.availability.speakers,retained?'partial':'unavailable');
  assert.equal(country.speakers,retained?1:null);assert.equal(country.speakingShare,retained?100:null);
  assert.equal(country.availability.speakers,retained?'partial':'unavailable');
});

test('a known missing contributor qualifies only their own country selection',async t=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),'participation-country-gap-')),store=new ActivityStore(directory,{clock});
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});store.acquire();const {generation}=store.beginCycle();
  store.setMembers([{id:'42',name:'Retained contributor',countryCode:'HU'},{id:'43',name:'Declared contributor',countryCode:'FR'}]);
  const saved=speech(day,'2');new ActivityWorker(store,{clock}).saveSpeech(generation,saved,clock());
  const source=data=>({url:'https://data.europarl.europa.eu/api/v2/events/'+event,fetchedAt:clock(),payload:{data}});
  const legislation={cache:new Map(),catalogue:async()=>({complete:true,sittings:[{activity_id:sitting,activity_date:day,consists_of:['eli/dl/event/'+event]}]}),loadMetadata:async()=>new Map(),record:async()=>source([]),query:async()=>({topics:[{id:topic,uri:'eli/dl/event/'+topic,date:day,kind:'PLENARY_DEBATE',title:'Saved debate'}],coverage:{sources:[]}})};
  const readEvent=async()=>source([{id:'eli/dl/event/'+event,activity_date:day,had_activity_type:'def/ep-activities/PLENARY_DEBATE',executed:['eli/dl/event/'+topic],consists_of:['eli/dl/event/'+saved.activity_id,{id:'eli/dl/event/'+sitting+'-OTH-999',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:[{had_participant_person:['person/43']}]}]}]);
  const response=await participation(legislation,store,participationQuery(new URLSearchParams({sitting,country:'HU'})),{clock,readEvent});
  assert.equal(response.series[0].speakers,1);assert.equal(response.series[0].availability.speakers,'observed');
  assert.equal(response.countries.find(row=>row.code==='HU').topics[0].availability.speakers,'observed');
  assert.equal(response.countries.find(row=>row.code==='FR').topics[0].speakers,null);
});

test('repeated votes attribute people to their group on each sitting date',async t=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),'participation-dated-groups-')),store=new ActivityStore(directory,{clock});
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});store.acquire();const {generation}=store.beginCycle();
  store.setMembers([{id:'42',countryCode:'HU'},{id:'43',countryCode:'FR'},{id:'44',countryCode:'HU'}]);
  const earlier='2026-10-15',mandate={start:'2024-07-16',end:null};
  const group=(code,start,end)=>({code,org:'org/'+code,groupId:'org/group-'+code,start,end});
  const first=group('EPP',mandate.start,earlier),second=group('Renew',day,null);
  const snapshot={members:{
    42:{mandates:[mandate],groups:[first,second]},
    43:{mandates:[mandate],groups:[{...first,end:null}]},
  }};
  store.db.prepare('INSERT INTO group_history_snapshots VALUES (?,?)').run(generation,JSON.stringify(snapshot));
  const sittings=[earlier,day].map(date=>({activity_id:'MTG-PL-'+date,activity_date:date}));
  const legislation={
    cache:new Map(),catalogue:async()=>({complete:true,sittings}),loadMetadata:async()=>new Map(),
    query:async({sitting})=>{
      const id=sitting+'-OJ-ITM-V-1';
      return {topics:[{id,uri:'eli/dl/event/'+id,date:sitting.slice(-10),kind:'PLENARY_VOTE',title:'Saved vote'}],coverage:{sources:[]}};
    },
    record:async endpoint=>{
      const id=endpoint.split('/')[2],resultId='eli/dl/event/'+id+'-VOT-ITM-1';
      const data=endpoint.endsWith('vote-results')
        ? [{id:resultId,had_activity_type:'def/ep-activities/PLENARY_VOTE_RESULTS',executed:['eli/dl/event/'+id+'-OJ-ITM-V-1']}]
        : [1,2,3].map(number=>({id:'eli/dl/event/'+id+'-DEC-'+number,activity_date:id.slice(-10),inverse_consists_of:[resultId],had_voter_favor:['person/42','person/43','person/44']}));
      return {url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:clock(),payload:{data}};
    },
  };
  const response=await participation(legislation,store,participationQuery(new URLSearchParams({week:'2026-10-12'})),{clock,readEvent:async()=>null});
  const groups=response.topics.map(row=>row.groupContributions.voters);
  assert.deepEqual(groups.map(({rows,total,unavailable})=>({rows,total,unavailable})),[
    {rows:[{label:'EPP',count:6}],total:9,unavailable:3},
    {rows:[{label:'EPP',count:3},{label:'Renew',count:3}],total:9,unavailable:3},
  ]);
});
