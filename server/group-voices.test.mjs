import officialSubjects from './oeil-subjects.json' with {type:'json'};
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {periodAvailability} from './source-availability.mjs';
import {groupVoiceProjection,groupVoicesQuery} from './group-voices-model.mjs';
import {groupVoicesPage,initializeGroupVoices,nextGroupVoiceTask,groupVoicesCopy,enqueueGroupVoice} from './group-voices-store.mjs';
const now=()=>Date.parse('2026-10-17T12:00Z'),stamp=new Date(now()).toISOString();
const participation=(person,group)=>({id:'participation/'+person,participation_role:'def/ep-roles/SPEAKER',had_participant_person:['person/'+person],participation_in_name_of:'org/'+group});
const speech=(id='1',date='2026-10-06',ps=[participation('42','S_D')])=>({activity_id:`MTG-PL-${date}-OTH-${id}`,activity_date:date,had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:ps});
function setup(t){const dir=mkdtempSync(path.join(os.tmpdir(),'group-voices-')),store=new ActivityStore(dir,{clock:now});store.acquire();t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});return store;}
const query=(text='')=>{const params=new URLSearchParams(text);if(!params.has('group'))params.set('group','S_D');return groupVoicesQuery(params,{now:now()});};
test('optional group jobs preserve failed intervals below the source frontier',t=>{
 const store=setup(t),{generation}=store.beginCycle(),worker=new ActivityWorker(store,{clock:now});
 const newest=speech('1','2026-10-16');worker.saveSpeech(generation,newest,stamp);
 store.db.prepare('INSERT INTO group_voice_state VALUES (?,?)').run(generation,groupVoiceProjection(newest).version);
 const period={start:'2026-09-01',end:'2026-09-30'};
 const older=groupVoicesPage(store,query('period=2026-09'));
 assert.equal(older.availability.latestObservedDate,'2026-10-16');
 assert.equal(periodAvailability(period,older.availability,0).observedCount,0);
 assert.equal(periodAvailability(period,groupVoicesPage(store,query()).availability,0).state,'observed');
 enqueueGroupVoice(store,generation,'failed-month',{params:{'sitting-date':period.start,'sitting-date-end':period.end}});
 store.failTask(nextGroupVoiceTask(store,generation),new Error('optional catalogue failed'));
 const response=groupVoicesPage(store,query());
 assert.equal(response.coverage.pending,1);assert.equal(response.availability.limited,true);
 assert.equal(response.availability.latestObservedDate,'2026-10-16');
 assert.equal(periodAvailability(period,response.availability,0).observedCount,null);
 assert.equal(periodAvailability(period,response.availability,1).state,'partial');
});
test('designation and person belong to the same exact speaking participation; duplicates count once',()=>{
 const a=speech('1','2026-10-06',[participation('42','S_D'),participation('42','S_D'),{had_participant_person:'person/43'}, {participation_in_name_of:'org/PPE'},participation('44','NI'),{...participation('45','PPE'),participation_role:'def/ep-roles/PRESIDING'}]);
 const p=groupVoiceProjection(a,{fetchedAt:stamp});assert.deepEqual(p.designations,[{person:'42',group:'S_D',participationIds:['participation/42']}]);
 assert.equal(groupVoiceProjection({...a,had_activity_type:'def/ep-activities/PLENARY_DEBATE_WRITTEN_STATEMENT'}),null);
 assert.equal(groupVoiceProjection({...a,activity_date:'2026-02-31'}),null);
 assert.equal(groupVoiceProjection({...a,had_participation:[]}).designations.length,0);
 assert.equal(groupVoiceProjection({...a,had_participation:participation('42','S_D'),inverse_consists_of:['eli/dl/event/MTG-PL-2026-10-06-PVCRE-ITM-18']}).subject,'unclassified');
});
test('retained public fixture has exact structured group designations without parsing translated headers',()=>{
 const fixture=JSON.parse(readFileSync(new URL('./fixtures/speech-interventions-live-20261015.json',import.meta.url)));
 const nodes=[];const visit=v=>{if(Array.isArray(v))v.forEach(visit);else if(v&&typeof v==='object'){if(v.activity_id)nodes.push(v);else Object.values(v).forEach(visit);}};visit(fixture);
 const projections=nodes.map(n=>groupVoiceProjection(n)).filter(Boolean),designations=projections.flatMap(p=>p.designations);
 assert(designations.some(p=>p.group==='S_D'&&p.person==='197591'));assert(designations.every(p=>p.participationIds.length));
});
test('indexed summaries, subject/person intersections and evidence pages use saved metadata only',t=>{
 const store=setup(t),cycle=store.beginCycle(),worker=new ActivityWorker(store,{clock:now});
 initializeGroupVoices(worker,cycle.generation,[]);store.setMembers([{id:'42',name:'Éva Example'},{id:'43',name:'Other Example'}]);
 for(const a of [speech('1','2026-09-01'),speech('2','2026-10-06'),speech('3','2026-10-06',[participation('43','S_D')]),speech('4','2026-10-06',[participation('42','PPE')])])worker.saveSpeech(cycle.generation,a,stamp,false,'https://data.europarl.europa.eu/api/v2/speeches');
 worker.saveSpeech(cycle.generation,speech('2','2026-10-06'),stamp); // idempotent
 const summary=groupVoicesPage(store,query());assert.equal(summary.people.length,2);assert.equal(summary.people[0].total,2);assert.equal(summary.people[0].name,'Éva Example');assert.deepEqual(summary.months,['2026-10','2026-09']);
 assert.deepEqual(summary.people[0].days,{'2026-09-01':1,'2026-10-06':1});assert.deepEqual(summary.people[1].days,{'2026-10-06':1});
 assert.deepEqual(summary.groupSubjects.find(g=>g.id==='S_D'),{id:'S_D',total:3,speakerTotal:2,subjects:{},unresolvedContributions:3,truncated:false});assert.deepEqual(summary.groupSubjects.find(g=>g.id==='PPE'),{id:'PPE',total:1,speakerTotal:1,subjects:{},unresolvedContributions:1,truncated:false});assert.equal(summary.groupSubjects.find(g=>g.id==='ECR').total,0);assert.equal(groupVoicesQuery(new URLSearchParams(),{now:now()}).group,'PPE');
 const page=groupVoicesPage(store,query('part=contributions&person=42&limit=1'));assert.equal(page.total,2);assert.equal(page.nextOffset,1);assert.equal(page.contributions[0].designation.group,'S_D');assert(page.contributions[0].source.fetchedAt);
 assert.equal(groupVoicesPage(store,query('period=2026-08')).coverage.authoritativeComplete,false);
 const plan=store.db.prepare('EXPLAIN QUERY PLAN SELECT speech,person,date,subject FROM group_voice_designations WHERE generation=? AND group_id=? AND date>=? AND date<=? ORDER BY date DESC,speech,person LIMIT 20001').all(cycle.generation,'S_D','2024-07-16','2026-10-17');assert(plan.some(p=>/COVERING INDEX group_voice_group_date/.test(p.detail)));
});
test('projection writes roll back atomically with speech sources',t=>{
 const store=setup(t),gen=store.beginCycle().generation,p=groupVoiceProjection(speech());
 store.db.exec("CREATE TEMP TRIGGER projection_failure BEFORE INSERT ON group_voice_designations BEGIN SELECT RAISE(ABORT,'projection failure'); END;");
 assert.throws(()=>store.putSource(gen,'/speeches/'+p.id,'speech',{groupVoices:p},stamp),/projection failure/);
 assert.equal(store.source(gen,'/speeches/'+p.id),undefined);assert.equal(store.db.prepare('SELECT COUNT(*) n FROM group_voice_observations').get().n,0);
});
test('upgrade cursors survive core publication, restart and an old-image generation advance',t=>{
 const directory=mkdtempSync(path.join(os.tmpdir(),'group-voices-restart-'));let store=new ActivityStore(directory,{clock:now});
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});assert.equal(store.acquire(),true);
 const gen=store.beginCycle().generation;let worker=new ActivityWorker(store,{clock:now});
 store.enqueue(gen,'existing','speeches',{offset:750},100);store.finishTask(store.nextTask(gen));
 initializeGroupVoices(worker,gen,[{start:'2026-09-01',end:'2026-09-30'}]);let task=nextGroupVoiceTask(store,gen);store.taskProgress(task,{...task.body,offset:250});
 store.putSource(gen,'/speeches/test','speech',{groupVoices:groupVoiceProjection(speech(),{fetchedAt:stamp})},stamp);store.publish(gen); // optional queue cannot block publication
 store.release();store.close();
 store=new ActivityStore(directory,{clock:now});assert.equal(store.acquire(),true);worker=new ActivityWorker(store,{clock:now});
 const second=store.beginCycle().generation;task=nextGroupVoiceTask(store,second);assert.equal(task.body.offset,250);initializeGroupVoices(worker,second,[{start:'2026-09-01',end:'2026-09-30'}]);assert.equal(nextGroupVoiceTask(store,second).body.offset,250);
 store.publish(second);
 // Legacy code copies core sources/items, not these additive tables.
 store.set('active',second+1);store.set('sequence',second+1);store.transaction(()=>groupVoicesCopy(store.db,second+1,second+1));
 assert.equal(nextGroupVoiceTask(store,second+1).body.offset,250);assert.equal(groupVoicesPage(store,query()).people[0].total,1);
 assert.equal(store.db.prepare('SELECT COUNT(*) n FROM group_voice_jobs WHERE generation=?').get(second+1).n,1);
});
test('optional split/recovery jobs keep their own cursors and cannot reset core tasks',async t=>{
 const store=setup(t),gen=store.beginCycle().generation;initializeGroupVoices({store,clock:now},gen,[]);
 store.enqueue(gen,'catalog:/speeches:2026-10-01:2026-10-04','speeches',{offset:500},100);
 enqueueGroupVoice(store,gen,'large',{params:{'sitting-date':'2026-10-01','sitting-date-end':'2026-10-04'},offset:0});
 const worker=new ActivityWorker(store,{clock:now,fetchRecord:async()=>({payload:{data:[],meta:{total:10000}},fetchedAt:stamp})});await worker.task(nextGroupVoiceTask(store,gen));
 const split=store.db.prepare('SELECT body FROM group_voice_jobs WHERE generation=? AND done=0 ORDER BY key').all(gen).map(r=>JSON.parse(r.body));assert.equal(split.length,2);assert.deepEqual(split.map(p=>p.params['sitting-date']),['2026-10-01','2026-10-03']);
 assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE generation=?').get(gen).body).offset,500);
 const a=speech('77');const hit='eli/dl/event/'+a.activity_id;worker.fetchRecord=async()=>({payload:{data:[],searchResults:{hits:[{id:hit}]}},fetchedAt:stamp});const parent=nextGroupVoiceTask(store,gen);await worker.task(parent);
 const recovery=store.db.prepare("SELECT * FROM group_voice_jobs WHERE generation=? AND key LIKE 'group-voices:%:recovery:%'").get(gen);assert.equal(JSON.parse(recovery.body).recoveryId,a.activity_id);assert.equal(store.db.prepare("SELECT COUNT(*) n FROM tasks WHERE key LIKE 'recovery:%'").get().n,0);
});
test('API validates every filter, bounds and duplicates while keeping empty months partial',()=>{
 for(const raw of ['group=NI','person=one','subject=unknown','period=2026-13','period=2023-01','limit=0','offset=20001','lang=en&lang=de','unknown=x'])assert.throws(()=>query(raw));
 assert.equal(query('period=2026-07').from,'2026-07-01');assert.equal(query('period=2024-07').from,'2024-07-16');assert.equal(query('period=12m').from,'2025-10-17');
});

test('optional pagination resumes within the shared request budget without modifying core sources',async t=>{
 const store=setup(t),gen=store.beginCycle().generation;
 initializeGroupVoices({store,clock:now},gen,[{start:'2026-09-01',end:'2026-09-30'}]);store.publish(gen);store.release();
 let calls=0;const offsets=[];
 const fetchRecord=async(endpoint,params)=>{assert.equal(endpoint,'/speeches');calls++;offsets.push(params.offset);return {payload:{data:params.offset===0?[speech('88','2026-09-01')]:[]},fetchedAt:stamp};};
 const worker=new ActivityWorker(store,{clock:now,budget:1,fetchRecord});await worker.run();assert.equal(calls,1);assert.equal(nextGroupVoiceTask(store,gen).body.offset,1);assert.equal(store.get('working'),null);
 assert.equal(store.source(gen,'/speeches/MTG-PL-2026-09-01-OTH-88'),undefined);assert.equal(store.db.prepare('SELECT COUNT(*) n FROM tasks WHERE done<>1').get().n,0);
 const resumed=new ActivityWorker(store,{clock:now,budget:1,fetchRecord});await resumed.run();assert.deepEqual(offsets,[0,1]);assert.equal(nextGroupVoiceTask(store,gen),null);assert.equal(groupVoicesPage(store,query()).people[0].total,1);
});
test('a disk pause after core publication cannot recreate a generation-less working cycle',async t=>{
 const store=setup(t),gen=store.beginCycle().generation;initializeGroupVoices({store,clock:now},gen,[{start:'2026-09-01',end:'2026-09-30'}]);store.release();
 const worker=new ActivityWorker(store,{clock:now,budget:5,fetchRecord:async()=>({payload:{data:[]},fetchedAt:stamp})});
 worker.initialize=async()=>store.updateCycle({initialized:true,reportJoinsReady:true,procedureTitlesQueued:true,motionOutcomesDay:'2026-10-17'});
 worker.initializeOutside=()=>{};worker.prepareMotionOutcomes=()=>{};
 const task=worker.task.bind(worker);worker.task=async job=>{if(job.groupVoiceJob)await task(job);else store.finishTask(job);};
 const finalize=worker.finalize.bind(worker);worker.finalize=generation=>{finalize(generation);worker.diskLimit=1;};
 await worker.run();assert.equal(store.get('active'),gen,JSON.stringify({working:store.get('working'),tasks:store.db.prepare('SELECT key,kind,done,error FROM tasks').all()}));assert.equal(store.get('working'),null);assert.equal(store.status().refreshInProgress,false);
 assert(store.acquire());assert.equal(store.beginCycle().generation,gen+1);
});

test('a corrected written record removes a previously observed oral designation without implying complete coverage',t=>{
 const store=setup(t),gen=store.beginCycle().generation,worker=new ActivityWorker(store,{clock:now});initializeGroupVoices(worker,gen,[]);
 worker.saveSpeech(gen,speech(),stamp);assert.equal(groupVoicesPage(store,query()).people[0].total,1);
 worker.saveSpeech(gen,{...speech(),had_activity_type:'def/ep-activities/PLENARY_DEBATE_WRITTEN_STATEMENT'},stamp);
 const page=groupVoicesPage(store,query());assert.equal(page.people.length,0);assert.equal(page.coverage.authoritativeComplete,false);
});

test('resuming a working generation cannot resurrect changed or removed group designations',t=>{
 const store=setup(t),first=store.beginCycle().generation,worker=new ActivityWorker(store,{clock:now});initializeGroupVoices(worker,first,[]);
 store.putSource(first,'outside:roster:2026-10-06','outside-roster',{date:'2026-10-06',ids:['42','43'],sources:[]},stamp);
 worker.saveSpeech(first,speech(),stamp);store.publish(first);
 const second=store.beginCycle().generation;
 worker.saveSpeech(second,speech('1','2026-10-06',[participation('43','PPE')]),stamp);
 assert.equal(store.beginCycle().generation,second);
 assert.deepEqual(store.db.prepare('SELECT person,group_id FROM group_voice_designations WHERE generation=?').all(second).map(r=>[r.person,r.group_id]),[['43','PPE']]);
 store.publish(second);assert.equal(groupVoicesPage(store,query()).people.length,0);assert.equal(groupVoicesPage(store,query('group=PPE')).people[0].id,'43');
 const third=store.beginCycle().generation;worker.saveSpeech(third,{...speech(),had_activity_type:'def/ep-activities/PLENARY_DEBATE_WRITTEN_STATEMENT'},stamp);
 assert.equal(store.beginCycle().generation,third);assert.equal(store.db.prepare('SELECT COUNT(*) n FROM group_voice_observations WHERE generation=?').get(third).n,0);
 store.publish(third);assert.equal(groupVoicesPage(store,query('group=PPE')).people.length,0);
});
test('version upgrades discard only superseded pending jobs and retain current cursors',t=>{
 const store=setup(t),gen=store.beginCycle().generation,worker={store,clock:now};initializeGroupVoices(worker,gen,[]);
 const body={params:{'sitting-date':'2026-09-01','sitting-date-end':'2026-09-30'},offset:750};
 enqueueGroupVoice(store,gen,'group-voices:0:catalog:old',body);enqueueGroupVoice(store,gen,'group-voices:0:catalog:complete',body);store.finishTask({...nextGroupVoiceTask(store,gen),key:'group-voices:0:catalog:complete'});
 enqueueGroupVoice(store,gen,'group-voices:1:catalog:2026-09-01:2026-09-30',body);store.db.prepare('UPDATE group_voice_state SET version=0 WHERE generation=?').run(gen);
 initializeGroupVoices(worker,gen,[{start:'2026-09-01',end:'2026-09-30'}]);
 assert.equal(store.db.prepare("SELECT COUNT(*) n FROM group_voice_jobs WHERE generation=? AND done=0 AND key LIKE 'group-voices:0:%'").get(gen).n,0);
 assert.equal(nextGroupVoiceTask(store,gen).body.offset,750);assert.equal(store.db.prepare("SELECT done FROM group_voice_jobs WHERE generation=? AND key='group-voices:0:catalog:complete'").get(gen).done,1);
});
test('only a genuinely fresh core load can skip the historical designation upgrade',async t=>{
 for(const legacy of [false,true]){
  const store=setup(t),gen=store.beginCycle().generation;
  if(legacy){store.updateCycle({initialized:true});store.putSource(gen,'/speeches/legacy','speech',{id:'MTG-PL-2026-09-01-OTH-1'},stamp);store.enqueue(gen,'catalog:/speeches:2026-09-01:2026-09-30','speeches',{offset:750,params:{'sitting-date':'2026-09-01','sitting-date-end':'2026-09-30'}},100);}
  store.release();const worker=new ActivityWorker(store,{clock:now,budget:1,fetchRecord:async()=>({payload:{data:[]},fetchedAt:stamp})});await worker.run();
  const queued=store.db.prepare('SELECT COUNT(*) n FROM group_voice_jobs WHERE generation=?').get(gen).n;assert.equal(queued>0,legacy);
  if(legacy)assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE generation=? AND key=?').get(gen,'catalog:/speeches:2026-09-01:2026-09-30').body).offset,750);
 }
});
test('title selection ignores inherited keys even when a caller bypasses HTTP language validation',t=>{
 const store=setup(t),gen=store.beginCycle().generation,worker={store,clock:now};initializeGroupVoices(worker,gen,[]);const p=groupVoiceProjection(speech(),{fetchedAt:stamp});
 store.putSource(gen,'/speeches/'+p.id,'speech',{id:p.id,groupVoices:p,outside:{titles:{en:'Published heading'}}},stamp);
 const row=groupVoicesPage(store,query('lang=__proto__&part=contributions')).contributions[0];assert.equal(row.title,'Published heading');assert.equal(row.titleLanguage,'en');
});
test('cross-group subject counts use the same most-recent row cap as people and contributions',t=>{
 const store=setup(t),cycle=store.beginCycle(),worker=new ActivityWorker(store,{clock:now});initializeGroupVoices(worker,cycle.generation,[]);
 const put=store.db.prepare('INSERT INTO group_voice_designations VALUES (?,?,?,?,?,?)');
 store.transaction(()=>{for(let i=0;i<20000;i++)put.run(cycle.generation,'MTG-PL-2026-10-06-OTH-'+i,'42','PPE','2026-10-06','foreign');put.run(cycle.generation,'MTG-PL-2025-01-20-OTH-1','43','PPE','2025-01-20','climate');put.run(cycle.generation,'MTG-PL-2025-01-20-OTH-2','44','ECR','2025-01-20','climate');});
 const summary=groupVoicesPage(store,query('group=PPE')),ppe=summary.groupSubjects.find(g=>g.id==='PPE'),ecr=summary.groupSubjects.find(g=>g.id==='ECR');
 assert.deepEqual(ppe,{id:'PPE',total:20000,speakerTotal:1,subjects:{},unresolvedContributions:20000,truncated:true});assert.equal(summary.coverage.truncated,true);
 assert.equal(groupVoicesPage(store,query('group=PPE&subject=climate&part=contributions')).total,0,'The capped page and the comparison agree.');
 assert.deepEqual(ecr,{id:'ECR',total:1,speakerTotal:1,subjects:{},unresolvedContributions:1,truncated:false});
});

test('group contribution display titles use preference order and retain unknown language text',t=>{
  const store=setup(t),gen=store.beginCycle().generation,worker={store,clock:now};initializeGroupVoices(worker,gen,[]);const p=groupVoiceProjection(speech(),{fetchedAt:stamp});
  for(const [titles,title,titleLanguage] of [
    [{bg:'Bulgarian title',fr:'Titre français'},'Titre français','fr'],
    [{bg:'Bulgarian title',fr:'   '},'Bulgarian title','bg'],
    [{'':'Unknown-language title'},'Unknown-language title',null],
  ]) {
    store.putSource(gen,'/speeches/'+p.id,'speech',{id:p.id,groupVoices:p,outside:{titles}},stamp);
    const row=groupVoicesPage(store,query('lang=ga&part=contributions')).contributions[0];
    assert.equal(row.title,title);assert.equal(row.titleLanguage,titleLanguage);
  }
});

test('official topics overlap without inflating distinct group contributions',async t=>{
 const {writeTopicProjection}=await import('./topics-store.mjs');
 const store=setup(t),cycle=store.beginCycle();initializeGroupVoices({store,clock:now},cycle.generation,[]);
 const p=groupVoiceProjection(speech(),{fetchedAt:stamp});store.putSource(cycle.generation,'/speeches/'+p.id,'speech',{id:p.id,groupVoices:p,outside:{titles:{en:'Heading'}}},stamp);store.publish(cycle.generation);
 const concepts=['oeil:7.30.30.06','oeil:3.10.01'].map(key=>({key,role:'topic',labels:{en:key},uri:'https://oeil.europarl.europa.eu/oeil/en'}));
 writeTopicProjection(store,{records:[{id:p.id,kind:'speech',date:p.date,titles:{en:'Heading'},members:['42'],status:'classified',assignments:concepts.map(c=>({key:c.key,role:'topic',paths:[{basis:'debate',steps:[],sources:[]}]}))}],concepts});
 const result=groupVoicesPage(store,query());const group=result.groupSubjects.find(g=>g.id==='S_D');assert.equal(group.total,1);assert.equal(group.speakerTotal,1);assert.equal(group.subjects['oeil:7.30.30.06'],1);assert.equal(group.subjects['oeil:3.10.01'],1);assert.equal(result.total,1);assert.equal(groupVoicesPage(store,query('subject=foreign')).retiredSubject,true);
});
test('group topic counts use indexed joins and stay exact across statuses without reading records per contribution',async t=>{
 const {writeTopicProjection}=await import('./topics-store.mjs');
 const store=setup(t),cycle=store.beginCycle();initializeGroupVoices({store,clock:now},cycle.generation,[]);
 const voices=[speech('1','2026-10-06'),speech('2','2026-10-06',[participation('43','S_D')]),speech('3','2026-10-07'),speech('4','2026-10-07',[participation('44','PPE')])].map(a=>groupVoiceProjection(a,{fetchedAt:stamp}));
 for(const p of voices)store.putSource(cycle.generation,'/speeches/'+p.id,'speech',{id:p.id,groupVoices:p,outside:{titles:{en:'Heading'}}},stamp);store.publish(cycle.generation);
 const concepts=['oeil:3.10.01','oeil:7.30.30.06'].map(key=>({key,role:'topic',labels:{en:'Label '+key},uri:'https://oeil.europarl.europa.eu/oeil/en'})),keyword={key:'eurovoc:245',role:'keyword',labels:{en:'Keyword'}};
 const assign=keys=>keys.map(key=>({key,role:key.startsWith('oeil:')?'topic':'keyword',paths:[{basis:'debate',steps:[],sources:[]}]}));
 writeTopicProjection(store,{records:[{id:voices[0].id,kind:'speech',date:voices[0].date,members:['42'],status:'classified',assignments:assign([...concepts.map(c=>c.key),keyword.key])},{id:voices[1].id,kind:'speech',date:voices[1].date,members:['43'],status:'pending',assignments:[]},{id:voices[3].id,kind:'speech',date:voices[3].date,members:['44'],status:'classified',assignments:assign([concepts[0].key])}],concepts:[...concepts,keyword]});
 const prepare=store.db.prepare.bind(store.db),statements=[];store.db.prepare=sql=>{statements.push(sql);return prepare(sql);};
 const summary=groupVoicesPage(store,query());store.db.prepare=prepare;
 assert(!statements.some(sql=>/SELECT body FROM record_topic_records WHERE generation=\? AND id=\?/.test(sql)),'no per-contribution record reads');
 assert.deepEqual(summary.groupSubjects.find(g=>g.id==='S_D'),{id:'S_D',total:3,speakerTotal:2,subjects:{'oeil:3.10.01':1,'oeil:7.30.30.06':1},unresolvedContributions:2,truncated:false});
 assert.deepEqual(summary.groupSubjects.find(g=>g.id==='PPE'),{id:'PPE',total:1,speakerTotal:1,subjects:{'oeil:3.10.01':1},unresolvedContributions:0,truncated:false});
 assert.deepEqual(summary.topicAvailability,{state:'partial',unresolvedContributions:2});assert.deepEqual(summary.subjects,concepts.map(c=>({id:c.key,label:officialSubjects.subjects[c.key.slice(5)].labels.en.trim().replace(/\s+/g,' '),labelLanguage:'en'})));
 assert.deepEqual(summary.people.find(p=>p.id==='42').subjects,{'oeil:3.10.01':1,'oeil:7.30.30.06':1});
 const french=groupVoicesPage(store,query('lang=fr'));assert(french.subjects.every(c=>c.labelLanguage==='fr'&&!('source' in c)));assert.equal(french.subjects[0].label,officialSubjects.subjects[french.subjects[0].id.slice(5)].labels.fr.trim().replace(/\s+/g,' '));
 const page=groupVoicesPage(store,query('part=contributions&subject=oeil:7.30.30.06'));assert.equal(page.knownTotal,1);assert.equal(page.total,null);assert.deepEqual(page.contributions.map(c=>[c.id,c.topics]),[[voices[0].id,['oeil:3.10.01','oeil:7.30.30.06']]]);
 const plan=store.db.prepare("EXPLAIN QUERY PLAN SELECT json_extract(r.body,'$.status') FROM record_topic_records r INDEXED BY topic_record_status WHERE r.generation=? AND r.id=?").all(1,'x');assert(plan.some(p=>/COVERING INDEX topic_record_status/.test(p.detail)));
});

test('month discovery seeks across gaps, respects the term boundary and keeps only the newest 100 months',t=>{
 const store=setup(t),{generation}=store.beginCycle(),{db}=store;
 const put=db.prepare("INSERT INTO group_voice_observations VALUES (?,?,?,'{}')");
 const expected=db.prepare("SELECT DISTINCT substr(date,1,7) month FROM group_voice_observations WHERE generation=? AND date>='2024-07-16' ORDER BY month DESC LIMIT 100");
 const prepare=db.prepare.bind(db);let plan;
 t.mock.method(db,'prepare',sql=>{
  if(sql.includes('WITH RECURSIVE months'))plan=prepare('EXPLAIN QUERY PLAN '+sql).all(generation).map(r=>r.detail).join('\n');
  return prepare(sql);
 });
 const compare=()=>assert.deepEqual(groupVoicesPage(store,query()).months,expected.all(generation).map(r=>r.month));
 compare();
 put.run(generation+1,'other','2026-03-01');
 for(const day of ['2024-07-15','2024-07-16','2024-07-31','2024-12-01','2025-01-31','2026-10-01'])put.run(generation,day,day);
 compare();
 assert.match(plan,/SEARCH group_voice_observations USING COVERING INDEX group_voice_observation_date \(generation=\? AND date>\? AND date<\?\)/);
 assert.doesNotMatch(plan,/SCAN group_voice_observations/);
 store.transaction(()=>{for(let i=0;i<105;i++)put.run(generation,'later'+i,new Date(Date.UTC(2027,i,1)).toISOString().slice(0,10));});
 compare();
});

test('all-group counts are shared across requests but never across mutations or rolled-back snapshots',async t=>{
 const {writeTopicProjection}=await import('./topics-store.mjs');
 const store=setup(t),{generation}=store.beginCycle(),worker=new ActivityWorker(store,{clock:now});
 initializeGroupVoices(worker,generation,[]);
 const a=speech(),key='oeil:3.10.01';
 store.putSource(generation,'/speeches/'+a.activity_id,'speech',{groupVoices:groupVoiceProjection(a,{fetchedAt:stamp})},stamp);store.publish(generation);
 writeTopicProjection(store,{records:[{id:a.activity_id,kind:'speech',date:a.activity_date,members:['42'],status:'classified',assignments:[{key,role:'topic',paths:[]}]}],concepts:[{key,role:'topic',labels:{en:'Topic'}}]});
 const reader=new ActivityStore(path.dirname(store.filename),{clock:now,readOnly:true});t.after(()=>reader.close());
 const {db}=reader,prepare=db.prepare.bind(db);let reads=0;
 t.mock.method(db,'prepare',sql=>{
  const statement=prepare(sql);
  if(sql.includes('COUNT(DISTINCT d.speech)')){
   const method=sql.includes('GROUP BY')?'all':'get',run=statement[method].bind(statement);
   statement[method]=(...args)=>{reads++;return run(...args);};
  }
  return statement;
 });
 // Like the topic reader worker, keep the connection but not the store wrapper.
 const read=params=>reader.readSnapshot(()=>groupVoicesPage({db,clock:now,get:k=>reader.get(k),readSnapshot:fn=>fn()},query(params)));
 const sd=page=>page.groupSubjects.find(g=>g.id==='S_D');
 const first=read(),cold=reads;
 assert(cold>0);assert.equal(sd(first).subjects[key],1);
 sd(first).subjects[key]=55;
 const params='group=PPE&lang=fr&limit=1&offset=1',other=read(params);
 assert.equal(reads,cold);assert.equal(sd(other).subjects[key],1);
 assert.equal(JSON.stringify(other),JSON.stringify(groupVoicesPage(store,query(params))));
 assert.equal(sd(read('period=2026-09')).total,0);assert.equal(reads,2*cold);
 for(let month=1;month<=8;month++)read('period=2026-0'+month);
 const before=reads;read();assert.equal(reads,before+cold,'oldest window was evicted');
 store.db.exec('BEGIN');
 try{
  store.db.exec('DELETE FROM group_voice_designations');
  assert.equal(sd(groupVoicesPage(store,query())).total,0);
  assert.equal(sd(read()).total,1);
 }finally{store.db.exec('ROLLBACK');}
 assert.equal(sd(groupVoicesPage(store,query())).total,1);
 store.db.exec('DELETE FROM record_topic_memberships');
 assert.deepEqual(sd(read()).subjects,{});assert.deepEqual(sd(groupVoicesPage(store,query())).subjects,{});
 store.db.exec('DELETE FROM group_voice_designations');
 assert.equal(sd(read()).total,0);assert.equal(sd(groupVoicesPage(store,query())).total,0);
});
