import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ActivityStore} from './activity-index-store.mjs';
import {projectProcedure,speechRows} from './activity-index-model.mjs';
import {activityIndex} from './activity-index-worker.mjs';
import {DossierActivity} from './dossier-activity.mjs';
import {DossierStatus} from './dossier-status.mjs';
import {decisionVotesContext} from './decision-votes.mjs';
import {parseEurovoc} from './eurovoc.mjs';
import {SpeechWordInsights,speechWordsQuery} from './insights-speech-words.mjs';
import {speechMedia} from './mmc.mjs';
import {SpeechCloudInsights,speechCloudQuery} from './speech-cloud.mjs';
import {voteFixture} from './test-support/decision-votes.mjs';
import {TopicTrends,legacyProcedureEvents,topicTrendsQuery} from './topic-trends.mjs';
import {weekItem} from './week-item.mjs';
import {weekStandouts} from './week-standouts.mjs';
import {projectWeekVoteFacts} from './week-story-votes.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/plenary-context-live-20261015.json',import.meta.url)));
const now=()=>Date.parse('2026-10-15T08:00:00Z'),speech=fixture.speeches.payload.data[0],member='125065';
const procedure={id:'eli/dl/proc/2025-2139',label:'2025/2139(INI)',process_type:'def/ep-procedure-types/INI',process_title:{en:'Title'},consists_of:[],had_participation:[
  {participation_role:'def/ep-roles/COMMITTEE_LEAD',had_participant_organization:['org/SANT']},
  {participation_role:'def/ep-roles/RAPPORTEUR',had_participant_person:['person/'+member],participation_in_name_of:'org/SANT',parliamentary_term:'org/ep-10'}]};

function fill(store,{published=true}={}) {
  store.acquire();const {generation}=store.beginCycle();
  store.setMembers([{id:member,name:'Elissavet VOZEMBERG-VRIONIDI',countryCode:'GR',groupCode:'PPE'}]);
  store.putSource(generation,'/procedures/2025-0407','procedure',projectProcedure(fixture.procedure.payload.data[0]),fixture.procedure.fetchedAt,[]);
  store.putSource(generation,'/procedures/2025-2139','procedure',procedure,fixture.procedure.fetchedAt,[]);
  store.putSource(generation,'/speeches/'+speech.activity_id,'speech',{id:speech.activity_id},'2026-10-01',speechRows(speech,'2026-10-01'));
  if(published){store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);store.publish(generation);}
  return generation;
}
function open(t,options) {
  const directory=mkdtempSync(path.join(os.tmpdir(),'serving-generation-')),store=new ActivityStore(directory,{clock:now});
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,generation:fill(store,options)};
}
// The same saved rows behind a store whose only serving-state read is status().
function statusOnly(store) {
  const status=store.status(),hidden=new Set(['servingGeneration','questionCoverage']);
  return new Proxy(store,{get(target,key) {
    if(hidden.has(key))return undefined;
    if(key==='status')return ()=>status;
    const value=target[key];return typeof value==='function'?value.bind(target):value;
  }});
}
const forbidStatus=store=>{store.status=()=>assert.fail('Unexpected full status read');return store;};

const states={
  'a first load':{published:false,complete:false},
  'a published generation':{published:true,complete:true},
  'a published generation with gaps':{published:true,complete:false,gap:true},
};
for(const [name,{published,complete,gap}] of Object.entries(states))test('speech and topic views read serving state without a status census during '+name,async t=>{
  const {store,generation}=open(t,{published});
  if(gap)store.db.prepare('INSERT INTO refresh_gaps(generation,key,kind,error,attempts,failed_at) VALUES (?,?,?,?,?,?)').run(generation,'/gap','document','err',1,'2026-10-01T00:00:00Z');
  store.set('availabilityRevision',3);
  const fallback=statusOnly(store);forbidStatus(store);

  const topics=async source=>{
    const service=new TopicTrends(source,{known:async()=>parseEurovoc(fixture.topics,['2025-0407'],'en')},{clock:now}),query=topicTrendsQuery(new URLSearchParams('days=term'),{now:now()});
    const result=await service.query(query);assert.equal(await service.query(query),result);return result;
  };
  const timeline=await topics(store);
  assert.equal(timeline.coverage.indexComplete,complete);assert.equal(timeline.coverage.mapped,1);
  assert.deepEqual(timeline.availability.votes.snapshot,{generation,revision:3});
  assert.deepEqual(timeline,await topics(fallback));
  const window={start:'2024-07-16',end:'2026-10-15'},legacy=legacyProcedureEvents(store,window);
  assert.equal(legacy.procedures.length,1);assert.deepEqual(legacy,legacyProcedureEvents(fallback,window));

  const words=source=>new SpeechWordInsights(source,{clock:now,readCorpusData:async()=>null,readCorpusPage:async()=>null,readTranscript:async()=>({fetchedAt:now(),payload:{data:[speech]}})}).query(speechWordsQuery(new URLSearchParams('member='+member+'&days=365'),{now:now()}));
  const spoken=await words(store);
  assert.equal(spoken.coverage.analyzedTranscripts,1);assert.equal(spoken.coverage.indexComplete,complete);
  assert.deepEqual(spoken,await words(fallback));

  const cloud=source=>new SpeechCloudInsights(source,{clock:now,readCorpusPage:null,request:async()=>fixture.speeches}).query(speechCloudQuery(new URLSearchParams('member='+member+'&days=term'),{now:now()}));
  const result=await cloud(store);
  assert.equal(result.coverage.transcripts,7);assert.deepEqual(result,await cloud(fallback));
});

test('saved speech and topic results still refresh when availability or the generation changes',async t=>{
  const {store}=open(t);forbidStatus(store);
  let cloudReads=0,wordReads=0,topicReads=0;
  const cloud=new SpeechCloudInsights(store,{clock:now,readCorpusPage:null,request:async()=>{cloudReads++;return fixture.speeches;}}),cloudQuery=speechCloudQuery(new URLSearchParams('member='+member+'&days=term'),{now:now()});
  const words=new SpeechWordInsights(store,{clock:now,readCorpusData:async()=>{wordReads++;return null;},readCorpusPage:async()=>null,readTranscript:async()=>null}),wordQuery=speechWordsQuery(new URLSearchParams('member='+member),{now:now()});
  const topics=new TopicTrends(store,{known:async()=>{topicReads++;return parseEurovoc(fixture.topics,['2025-0407'],'en');}},{clock:now}),topicQuery=topicTrendsQuery(new URLSearchParams('days=term'),{now:now()});
  const read=async()=>{await cloud.query(cloudQuery);await words.query(wordQuery);await topics.query(topicQuery);return [cloudReads,wordReads,topicReads];};
  assert.deepEqual(await read(),[1,1,1]);assert.deepEqual(await read(),[1,1,1]);
  store.set('availabilityRevision',1);assert.deepEqual(await read(),[2,2,2]);
  const {generation}=store.beginCycle();assert.deepEqual(await read(),[2,2,2],'an unpublished cycle is not served');
  store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);store.publish(generation);
  assert.deepEqual(await read(),[3,3,3]);
});

test('a week cloud projection keeps generation zero without a status census',async()=>{
  const week='2026-10-05',legislation={catalogue:async()=>({complete:true,sittings:[{activity_id:'MTG-PL-2026-10-08',activity_date:'2026-10-08'}]})},requested=[];
  const db={prepare:()=>({iterate:()=>[]})},query=speechCloudQuery(new URLSearchParams({week}),{now:now()});
  const read=store=>new SpeechCloudInsights(store,{clock:now,legislation,readWeekCloud:async params=>{requested.push(params);return {scope:{},coverage:{}};}}).query(query);
  const direct=await read({db,servingGeneration:()=>0,status:()=>assert.fail('Unexpected full status read')});
  assert.deepEqual(direct,await read({db,status:()=>({servingGeneration:0})}));
  assert.equal(requested[0].generation,0);assert.deepEqual(requested[0],requested[1]);
});

test('vote projections read the served group history without a status census',async t=>{
  const {store,generation}=open(t),f=voteFixture();
  delete f.raw.decided_on_a_realization_of;
  f.raw.referenceText={en:'Motion for a resolution (as a whole)'};
  f.day.agenda.find(node=>node.activity_id==='MTG-PL-2026-10-07-OJ-ITM-V-48').activity_label={en:'Fixture agenda item title'};
  f.day.coverage={state:'complete'};
  // Two more PPE members vote against their colleague, so one member differs from the group.
  for(const id of ['1001','1002'])f.history.members[id]=structuredClone(f.history.members['197481']);
  f.raw.had_voter_favor=['person/197591','person/124846','person/1001','person/1002'];f.raw.number_of_votes_favor=4;
  store.db.prepare('INSERT OR REPLACE INTO group_history_snapshots(generation,body) VALUES (?,?)').run(generation,JSON.stringify(f.history));
  const fallback=statusOnly(store),snapshots={read:()=>({day:f.day,bytes:1})},ids=[f.day.sittingId];forbidStatus(store);
  const context=decisionVotesContext(f.day,store),other=decisionVotesContext(f.day,fallback);
  assert.equal(context.generation,generation);assert.deepEqual(context.history,f.history);
  assert.equal(other.generation,generation);assert.deepEqual(other.history,f.history);
  assert.equal(decisionVotesContext(f.day,null).generation,null);
  const standouts=weekStandouts(ids,{snapshots,store});
  assert.equal(standouts.split.differing,1);assert.deepEqual(standouts,weekStandouts(ids,{snapshots,store:fallback}));
  const facts=await projectWeekVoteFacts(ids,{store,snapshots});
  assert.equal(facts.votes[0].differing,1);assert.deepEqual(facts,await projectWeekVoteFacts(ids,{store:fallback,snapshots}));
});

test('agenda items and dossier rapporteurs read the served generation without a status census',async t=>{
  const {store}=open(t),fallback=statusOnly(store);forbidStatus(store);
  const read=async source=>{
    const activity=new DossierActivity(source,{reader:{record:async()=>assert.fail('Unexpected Parliament request')}}),status=new DossierStatus({activity,votes:{snapshot:async()=>assert.fail('Unexpected vote read')},clock:now});
    const item=await weekItem({procedures:['2025-2139'],documents:[],sittings:[],language:'en'},{store:source,activity,status,clock:now,request:async()=>assert.fail('Unexpected Parliament request'),pressStore:{mentions:()=>({items:[]})}});
    return {item,rapporteurs:status.rapporteurs(procedure,'2026-10-15')};
  };
  const result=await read(store);
  assert.deepEqual(result.item.rapporteurs.map(person=>person.id),[member]);assert.deepEqual(result.rapporteurs.map(person=>person.id),[member]);
  assert.deepEqual(result,await read(fallback));
});

test('speech media finds the saved speech without a status census',async t=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),'serving-generation-media-')),old={ACTIVITY_INDEX_ENABLED:process.env.ACTIVITY_INDEX_ENABLED,ACTIVITY_INDEX_DIR:process.env.ACTIVITY_INDEX_DIR};
  Object.assign(process.env,{ACTIVITY_INDEX_ENABLED:'true',ACTIVITY_INDEX_DIR:directory});
  const {store,press}=activityIndex();
  t.after(()=>{
    for(const [key,value] of Object.entries(old))if(value===undefined)delete process.env[key];else process.env[key]=value;
    press.close?.();store.close();rmSync(directory,{recursive:true,force:true});
  });
  fill(store);forbidStatus(store);
  const dates=[],result=await speechMedia(speech.activity_id,'en','en',{directory,loadCatalogue:async date=>{dates.push(date);throw new Error('No recording catalogue');}});
  assert.equal(result.status,'catalogue-unavailable');assert.deepEqual(dates,[speech.activity_date],'the saved speech names the recording day');
});
