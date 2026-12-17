import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {RecordTopics,writeTopicProjection} from './topics-store.mjs';
import {storyTables,stageStoryInput} from './story-facts-storage.mjs';

const key='place:GRC',keyword='eurovoc:100',date='2026-07-09';
const concept=(key,role)=>({key,role,labels:{en:key}});
const record=(id,fields={})=>({id,kind:'document',date,titles:{en:id,fr:'FR '+id},assignments:[{key,role:'place',paths:[]}],...fields});

function fixture(t,records,concepts=[concept(key,'place')]){
 const directory=mkdtempSync(path.join(tmpdir(),'topic-detail-cache-'));
 const store=new ActivityStore(directory,{clock:()=>Date.parse('2026-11-01T10:00:00Z')});
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 assert(store.acquire());
 store.set('active',1);
 writeTopicProjection(store,{records,concepts});
 const reader=new RecordTopics(store),prepare=t.mock.method(store.db,'prepare');
 const read=(query={},service=reader)=>service.query(new URLSearchParams({key,...query}),'detail');
 const reads=()=>prepare.mock.calls.reduce((counts,{arguments:[sql]})=>{
  if(sql.startsWith('SELECT COUNT(*) records,'))counts.totals++;
  if(sql.startsWith('SELECT f.key,COUNT(*) n'))counts.facets++;
  return counts;
 },{totals:0,facets:0});
 return {store,read,reads};
}

test('detail reuses aggregates and facets across equivalent filters, offset and language',t=>{
 const records=Array.from({length:22},(_,i)=>record('document-'+i,{assignments:[
  {key,role:'place',paths:[]},{key:keyword,role:'keyword',paths:[]},
 ]}));
 const {store,read,reads}=fixture(t,records,[concept(key,'place'),concept(keyword,'keyword')]);
 const first=read();
 assert.equal(first.nextOffset,20);
 const second=read({from:'2024-01-01',to:'2027-01-01',askers:'all',kind:'',place:'',keyword:'',lang:'fr',offset:'20'});
 assert.deepEqual(reads(),{totals:1,facets:1});
 assert.deepEqual(second.groups.map(g=>g.key),['document-8','document-9']);
 assert.equal(second.series[0].top.title,'FR '+first.series[0].top.title);
 assert.equal(second.peaks.document[0].groups[0].language,'fr');
 assert.equal(second.chart.total,22);

 const filtered={kind:'document',from:'2026-01-01',keyword,place:key,askers:'home'};
 read(filtered);
 assert.deepEqual(reads(),{totals:3,facets:2},'a filtered request has a separate whole-term chart');
 read({...filtered,lang:'fr',offset:'20'});
 assert.deepEqual(reads(),{totals:3,facets:2});
 read({keyword,place:key});
 assert.deepEqual(reads(),{totals:3,facets:3},'a prior chart supplies the aggregates for an unfiltered page');

 const unmodified=JSON.stringify(read({},new RecordTopics(store)));
 first.series[0].top.title='edited';
 first.peaks.document[0].groups[0].title='edited';
 first.facets.places[0].n=-1;
 assert.equal(JSON.stringify(read()),unmodified);
});

test('detail evicts the least recently used window at the entry limit',t=>{
 const {read,reads}=fixture(t,[record('document')]);
 const window=i=>read({from:'2025-01-'+String(i).padStart(2,'0')});
 // The chart uses one window alongside the eleven filtered windows.
 for(let i=1;i<=11;i++)window(i);
 assert.deepEqual(reads(),{totals:12,facets:11});
 window(1);
 window(12);
 window(1);
 assert.deepEqual(reads(),{totals:13,facets:12});
 window(2);
 assert.deepEqual(reads(),{totals:14,facets:13});
});

test('detail evicts by estimated bytes and skips windows larger than the cache',t=>{
 const {read,reads}=fixture(t,[
  record('large',{titles:{en:'x'.repeat(440_000)}}),
  record('oversized',{date:'2026-08-01',titles:{en:'y'.repeat(1_500_000)}}),
 ]);
 const window=i=>read({from:'2025-01-0'+i,to:date});
 for(let i=1;i<=3;i++)window(i);
 window(1);
 assert.deepEqual(reads(),{totals:7,facets:3},'three large filtered windows fit; the full chart is oversized');
 window(4);
 window(1);
 window(2);
 assert.deepEqual(reads(),{totals:12,facets:5},'the fourth window displaces the least recently used by bytes');
 read();
 read();
 assert.deepEqual(reads(),{totals:14,facets:7},'an oversized window is never retained');
 window(1);
 assert.deepEqual(reads(),{totals:15,facets:7},'the oversized window leaves smaller entries cached');
});

test('a warm detail keeps live roster, story inputs and coverage fresh',t=>{
 const vote='MTG-PL-'+date+'-PVCRE-ITM-9-1',agenda='MTG-PL-'+date+'-OJ-ITM-V-1';
 const {store,read,reads}=fixture(t,[
  record(vote,{kind:'event',activityType:'def/ep-activities/PLENARY_VOTE_RESULTS',agendaIds:[agenda]}),
  record('speech',{kind:'speech',parentIds:[vote],members:['42']}),
 ]);
 storyTables(store.db);
 store.setMembers([{id:'42',name:'Original'}]);
 const first=read();
 assert.equal(first.groups[0].speakers[0].name,'Original');
 assert.equal(first.groups[0].agendaId,undefined);
 store.setMembers([{id:'42',name:'Updated'}]);
 stageStoryInput(store,{activity_id:agenda,activity_date:date,had_activity_type:'def/ep-activities/PLENARY_VOTE'},
  {url:'https://data.europarl.europa.eu/api/v2/meetings/MTG-PL-'+date+'/foreseen-activities',fetchedAt:'2026-07-10T00:00:00Z'});
 store.set('recordTopicCoverage',{generation:1,referenced:1,read:1,unavailable:0});
 const next=read();
 assert.deepEqual(reads(),{totals:1,facets:1});
 assert.equal(next.groups[0].speakers[0].name,'Updated');
 assert.equal(next.groups[0].agendaId,agenda);
 assert.equal(next.coverage.referenced,1);
 assert.deepEqual(next.chart,first.chart);
});

test('a same-generation publication invalidates detail only after the reader snapshot changes',t=>{
 const concepts=[concept(key,'place')],{store}=fixture(t,[record('original')],concepts);
 const readStore=new ActivityStore(path.dirname(store.filename),{readOnly:true});
 t.after(()=>readStore.close());
 const reader=new RecordTopics(readStore),params=new URLSearchParams({key});
 const read=()=>reader.query(params,'detail');
 const initial=store.get('recordTopicProjection');
 const first=read();
 readStore.readSnapshot(()=>{
  assert.equal(readStore.get('recordTopicProjection').builtAt,initial.builtAt);
  writeTopicProjection(store,{concepts,records:[record('replacement'),record('addition')]});
  store.set('recordTopicProjection',{...initial,builtAt:new Date(Date.parse(initial.builtAt)+1000).toISOString()});
  assert.deepEqual(read(),first);
 });
 assert.equal(read().total,2);
 assert.deepEqual(read().peaks.document[0].groups.map(group=>group.key),['addition','replacement']);
});
