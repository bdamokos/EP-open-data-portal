import {periodAvailability} from './source-availability.mjs';
import {loopback} from './test-support/loopback.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {withTermList} from './test-support/term-list.mjs';
import {outsideSpeech,outsideAgenda,outsidePerson,outsideCapacity} from './outside-model.mjs';
import {nextHeaderCheck,recordOutside,outsideDirectory,outsideSpeaker,outsideQuery,outsideCoverage,initializeOutsideAgendaUpgrade,outsideAgendaUpgradeDue} from './outside-store.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/outside-speakers-20261016.json',import.meta.url),'utf8'));
const conflict=JSON.parse(readFileSync(new URL('./fixtures/outside-agenda-conflict.json',import.meta.url),'utf8'));
const sample=(id)=>fixture.contributions.find(row=>row.activity.activity_id===id);
const project=row=>outsideSpeech(row.activity,row.retrievedAt,row.sourceUrl);
const saved={url:'https://data.europarl.europa.eu/api/v2/meps/show-current?mandate-date=2025-03-11',fetchedAt:'2026-10-16T06:00:00.000Z'};
function withStore(fn) {return async()=>{const dir=mkdtempSync(path.join(os.tmpdir(),'outside-voices-')),store=new ActivityStore(dir);try{store.acquire();await fn(store,store.beginCycle().generation);}finally{store.close();rmSync(dir,{recursive:true,force:true});}};}
function roster(store,generation,date,ids=[]) {store.putSource(generation,'outside:roster:'+date,'outside-roster',{date,ids,sources:[{...saved,url:saved.url.replace('2025-03-11',date)}]},saved.fetchedAt);}
function seed(store,generation,contributions=fixture.contributions) {
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  for(const row of contributions) {const speech=project(row);roster(store,generation,speech.date);store.putSource(generation,'/speeches/'+speech.id,speech.term===9?'outside-speech':'speech',{id:speech.id,outside:speech},row.retrievedAt);recordOutside(store,generation,speech);}
  for(const row of fixture.agendas)store.putSource(generation,'outside:agenda:'+row.activity.activity_id,'outside-agenda',outsideAgenda(row.activity,row.retrievedAt,row.sourceUrl),row.retrievedAt);
}

test('validated indexed agenda contradictions resolve consistently on read without writes',withStore((store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  for(const row of conflict.contributions) {
    const speech=project(row);
    // Retain complete document evidence alongside the original API links.
    speech.parentIds=speech.reportedParentIds;delete speech.reportedParentIds;
    roster(store,generation,speech.date);recordOutside(store,generation,speech);
  }
  for(const row of conflict.agendas)store.putSource(generation,'outside:agenda:'+row.activity.activity_id,'outside-agenda',outsideAgenda(row.activity,row.retrievedAt,row.sourceUrl),row.retrievedAt);
  const first=project(conflict.contributions[0]),wrong=conflict.agendas[0].activity.activity_id,right=conflict.agendas[1].activity.activity_id;
  // A person speaking only in the resumption must not leak into the discharge.
  recordOutside(store,generation,{...first,id:'MTG-PL-2026-04-28-OTH-999999',participants:['999999'],headers:[{personId:'999999',name:'Procedural guest',role:'Guest speaker'}],parentIds:[wrong],reportedParentIds:undefined,parentDocumentId:'CRE-10-2026-04-28-ITM-011',parentDocumentIds:['CRE-10-2026-04-28-ITM-011']});
  const before=store.db.prepare('SELECT body FROM outside_contributions ORDER BY speech,person').all();
  store.db.exec('PRAGMA query_only=ON');
  const directory=outsideDirectory(store,{term:'10',language:'en'}),person=directory.people.find(p=>p.id==='238669');
  assert.equal(person.appearances,1);assert.equal(person.contributions,2);assert.equal(person.days[0].formal,false);
  assert.deepEqual(person.days[0].itemIds,[right]);
  const detail=outsideSpeaker(store,'238669',{term:'10',language:'en'});
  assert.equal(detail.agendas.length,1);assert.equal(detail.agendas[0].id,right);
  assert.equal(detail.contributions.length,2);assert.equal(detail.coSpeakers.length,0);
  for(const c of detail.contributions){assert.deepEqual(c.parentIds,[right]);assert.deepEqual(c.reportedParentIds,[wrong,right]);}
  assert.deepEqual(store.db.prepare('SELECT body FROM outside_contributions ORDER BY speech,person').all(),before);
  store.db.exec('PRAGMA query_only=OFF');
}));

test('ambiguous legacy rows retain their links until the existing source writer verifies all documents',withStore(async(store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  for(const row of conflict.contributions) {
    const speech=project(row);speech.parentIds=speech.reportedParentIds;delete speech.reportedParentIds;delete speech.parentDocumentIds;
    roster(store,generation,speech.date);recordOutside(store,generation,speech);
  }
  const query={term:'10',language:'en'};
  assert.equal(outsideSpeaker(store,'238669',query).person.appearances,2);
  // Recreate a legacy queue that predates the new enqueue hook.
  store.db.prepare("DELETE FROM tasks WHERE key LIKE 'outside:agenda-membership:%'").run();
  assert(outsideAgendaUpgradeDue(store,generation));
  initializeOutsideAgendaUpgrade(store,generation,saved.fetchedAt);
  const tasks=()=>store.db.prepare("SELECT * FROM tasks WHERE generation=? AND key LIKE 'outside:agenda-membership:%'").all(generation).map(t=>({...t,body:JSON.parse(t.body)}));
  assert.equal(tasks().length,2);initializeOutsideAgendaUpgrade(store,generation,saved.fetchedAt);assert.equal(tasks().length,2);
  assert.equal(outsideAgendaUpgradeDue(store,generation),false);
  const calls=[];
  const worker=new ActivityWorker(store,{fetchRecord:async endpoint=>{
    calls.push(endpoint);const row=conflict.contributions.find(r=>endpoint==='/speeches/'+r.activity.activity_id);assert(row,'no catalogue or corpus download');
    return {fetchedAt:row.retrievedAt,payload:{data:[row.activity]}};
  }});
  for(const task of tasks())await worker.outsideTask(task);
  assert.equal(calls.length,2);assert.equal(outsideSpeaker(store,'238669',query).person.appearances,1);
  assert(outsideSpeaker(store,'238669',query).contributions.every(c=>c.reportedParentIds.length===2));
  for(const task of tasks())assert.equal(task.done,1);
}));

test('failed legacy verification preserves source rows and leaves a durable retry gap',withStore(async(store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  const speech=project(conflict.contributions[0]);speech.parentIds=speech.reportedParentIds;delete speech.reportedParentIds;delete speech.parentDocumentIds;
  roster(store,generation,speech.date);recordOutside(store,generation,speech);
  initializeOutsideAgendaUpgrade(store,generation,saved.fetchedAt);
  const row=store.db.prepare("SELECT * FROM tasks WHERE key LIKE 'outside:agenda-membership:%'").get(),task={...row,body:JSON.parse(row.body)};
  const before=store.db.prepare('SELECT body FROM outside_contributions').all();
  const worker=new ActivityWorker(store,{fetchRecord:async()=>{throw new Error('unavailable verification');}});
  await assert.rejects(worker.outsideTask(task),/unavailable verification/);
  assert.deepEqual(store.db.prepare('SELECT body FROM outside_contributions').all(),before);
  assert(worker.failOutside({...task,attempts:2},new Error('unavailable verification')));
  assert.equal(outsideDirectory(store,{term:'10',language:'en'}).coverage.gaps,1);
  assert.equal(outsideSpeaker(store,'238669',{term:'10',language:'en'}).person.appearances,2);
}));

test('reviewed source roles distinguish institutions, national leaders and invited guests',()=>{
  const cases={
    eu:['President of the European Council','presidente del Consejo Europeo','President of the European Central Bank','Vice-President of the EIB','President of the Court of Auditors','European Ombudsman'],
    council:['President-in-Office of the Council','President-in-office in the Council','Uachtarán-in-oifig sa Chomhairle'],
    commission:['Member of the Commission','Executive Vice-President of the Commission','Vice-President of the Commission / High Representative of the Union for Foreign Affairs and Security Policy','membre de la Commission','Membru tal-Kummissjoni','Vice-président exécutif de la Commission'],
    leaders:['King of Spain','Presidente da República de Portugal','Premier Ministre du Canada','Prime Minister of Portugal','Prime Minister of Armenia','President of Montenegro','President of Ukraine','President of Ghana','President of The Gambia','President of the Netherlands','président de l’Ukraine',"président de l'Ukraine"],
    international:['President of the UN General Assembly','Secretary-General of the United Nations','Secretary General of the Council of Europe','NATO Secretary General'],
    parliaments:['Speaker of the Verkhovna Rada of Ukraine','President of the National Assembly'],
    other:['2025 Sakharov Prize laureate','representative of 2025 Sakharov laureate Mzia Amaglobeli','daughter and representative of 2025 Sakharov laureate Andrzej Poczobut','Holocaust survivors','leader of the democratic forces of Belarus','President of a foundation','Guest speaker','Senator','coordinator of a civil-society network'],
  };
  for(const [expected,roles] of Object.entries(cases))for(const role of roles)assert.equal(outsideCapacity(role),expected,role);
  assert.equal(outsideCapacity(null),null);
});
test('updated rules reclassify persisted headers in directory, detail and co-speakers without rewriting sources',withStore((store,generation)=>{
  seed(store,generation);
  const id='227855';
  store.db.prepare("UPDATE outside_contributions SET body=json_set(body,'$.header.role','King of Spain','$.header.capacity','other') WHERE person=?").run(id);
  const before=store.db.prepare('SELECT body FROM outside_contributions WHERE person=? ORDER BY speech').all(id);
  store.db.exec('PRAGMA query_only=ON');
  assert.equal(outsideDirectory(store,{term:'10',language:'en'}).people.find(p=>p.id===id).capacity,'leaders');
  const detail=outsideSpeaker(store,id,{term:'10',language:'en'});
  assert.equal(detail.person.capacity,'leaders');assert(detail.contributions.every(c=>c.header.capacity==='leaders'));
  assert(outsideSpeaker(store,'266640',{term:'10',language:'en'}).coSpeakers.some(c=>c.personId===id&&c.header.capacity==='leaders'));
  assert.deepEqual(store.db.prepare('SELECT body FROM outside_contributions WHERE person=? ORDER BY speech').all(id),before);
  store.db.exec('PRAGMA query_only=OFF');
}));

test('public headers resolve exact person IDs and mixed-language originals without speech body storage',()=>{
  const speech=project(sample('MTG-PL-2025-10-22-OTH-2017044754053'));
  assert.equal(speech.headers.find(p=>p.personId==='227855').name,'Sviatlana Tsikhanouskaya');
  assert.equal(speech.headers[0].languageTag,'en');assert.equal(speech.headers[0].original,true);
  assert.equal(speech.parentIds[0],'MTG-PL-2025-10-22-PVCRE-ITM-7');
  assert(!JSON.stringify(speech).includes('blockContainer'));
  const bad=structuredClone(sample('MTG-PL-2025-10-22-OTH-2017044754053').activity);
  bad.had_participation.had_participant_person=['person/999999'];
  assert.equal(outsideSpeech(bad,saved.fetchedAt).headers[0].name,null);
  bad.activity_date='2025-10-23';assert.equal(outsideSpeech(bad,saved.fetchedAt),null);
  const foreign=structuredClone(fixture.contributions[0].activity);foreign.inverse_consists_of=['https://elsewhere.example/eli/dl/event/MTG-PL-2025-10-22-PVCRE-ITM-7'];
  assert.deepEqual(outsideSpeech(foreign,saved.fetchedAt).parentIds,[]);
});
test('legacy website URLs use published hyphenated references; repeated guests retain one cross-term identity',()=>{
  const rows=fixture.contributions.map(project).filter(s=>s.participants.includes('227855')).map(s=>({...s,personId:'227855',header:s.headers.find(h=>h.personId==='227855')}));
  const person=outsidePerson(rows);assert.equal(person.sittingDays,4);assert.equal(person.appearances,4);assert.deepEqual(person.terms,[9,10]);
  assert.match(rows.find(row=>row.date==='2021-11-24').websiteUrl,/INT-3-103-0000_EN\.html$/);
  assert.match(rows.find(row=>row.date==='2023-09-13').websiteUrl,/INT-3-110-0000_EN\.html$/);
  assert.match(rows.find(row=>row.date==='2025-10-22').websiteUrl,/INT-2017044754053_EN\.html$/);
});
test('three speeches in one exact Council-presidency item count as one appearance and one day',()=>{
  const rows=fixture.contributions.map(project).filter(s=>s.participants.includes('105800')).map(s=>({...s,personId:'105800',header:s.headers.find(h=>h.personId==='105800')}));
  const person=outsidePerson(rows);assert.equal(person.contributions,3);assert.equal(person.appearances,1);assert.equal(person.sittingDays,1);assert.equal(person.capacity,'council');
});
test('actual agenda items follow their exact procedure membership instead of a matching title',()=>{
  const source=fixture.agendas.find(row=>row.activity.activity_id==='MTG-PL-2025-11-12-PVCRE-ITM-23');assert(source);
  const agenda=outsideAgenda(source.activity,source.retrievedAt,source.sourceUrl);assert.deepEqual(agenda.procedureIds,['2023-0163']);
  const unrelated={...source.activity,inverse_consists_of:['eli/dl/event/MTG-PL-2025-11-12'],inverse_was_scheduled_in:[]};
  assert.deepEqual(outsideAgenda(unrelated,source.retrievedAt,source.sourceUrl).procedureIds,[]);
});
test('an original-language capacity error stays visible alongside the date-specific majority',()=>{
  const bad=project(sample('MTG-PL-2025-02-11-OTH-2017014866369'));
  const row={...bad,personId:'264609',header:bad.headers.find(h=>h.personId==='264609')};
  assert.equal(row.header.role,'President of the Commission');assert.equal(row.header.original,true);
  const good=[1,2].map(n=>({...row,id:row.id+'-'+n,header:{...row.header,role:'President-in-Office of the Council',capacity:'council'}}));
  const person=outsidePerson([row,...good]);assert.equal(person.capacity,'council');assert.deepEqual(person.roleConflicts,[bad.id]);
});
test('a dated mandate excludes historical MEPs even when the current roster no longer contains them',withStore((store,generation)=>{
  const old=fixture.rosters.find(r=>r.date==='2024-10-09'),current=new Set(fixture.rosters.find(r=>r.date==='2026-10-15').ids);
  const former=old.ids.find(id=>!current.has(id));assert(former);
  roster(store,generation,'2024-10-09',old.ids);store.setMembers([...current].map(id=>({id})));
  const speech={...project(fixture.contributions.find(r=>r.activity.activity_date==='2024-10-09')),participants:[former],headers:[{personId:former,name:'Historical MEP',role:null}]};
  recordOutside(store,generation,speech);assert.equal(outsideDirectory(store,{term:'all',language:'en'}).people.length,0);
}));
test('absent roster evidence creates pending work and never classifies everyone as outside',withStore((store,generation)=>{
  recordOutside(store,generation,project(fixture.contributions[0]));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM outside_contributions').get().n,0);
  assert.equal(store.nextTask(generation).kind,'outside-roster');
  assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.complete,false);
}));
test('read-only queries preserve special events, co-speakers and distinct query scope without network work',withStore((store,generation)=>{
  seed(store,generation);const before=store.taskCounts(generation);store.db.exec('PRAGMA query_only=ON');
  const all=outsideDirectory(store,{term:'all',language:'en'}),term10=outsideDirectory(store,{term:'10',language:'en'});
  assert.equal(all.people.find(p=>p.id==='227855').sittingDays,4);assert.equal(term10.people.find(p=>p.id==='227855').sittingDays,2);
  const detail=outsideSpeaker(store,'227855',{language:'en'});
  assert(detail.agendas.some(a=>a.kind==='PLENARY_ACTIVITY'));
  assert(detail.coSpeakers.some(c=>c.personId==='266640'));
  assert.equal(detail.person.appearances,4);assert(detail.contributions.every(c=>c.source.url&&c.rosterSource.sources.length));
  assert(!Object.hasOwn(detail.contributions[0],'headers'));assert.deepEqual(store.taskCounts(generation),before);
  store.db.exec('PRAGMA query_only=OFF');
}));
test('metadata refresh retains the checked header and its original retrieval date',withStore((store,generation)=>{
  const source=fixture.contributions.find(row=>row.activity.activity_id==='MTG-PL-2025-10-22-OTH-2017044754053');
  roster(store,generation,source.activity.activity_date);const worker=new ActivityWorker(store);
  worker.saveSpeech(generation,source.activity,source.retrievedAt);
  const metadata=structuredClone(source.activity);for(const doc of metadata.recorded_in_a_realization_of)delete doc['api:xmlFragment'];
  worker.saveSpeech(generation,metadata,'2026-10-17T06:00:00Z');
  const row=outsideSpeaker(store,'227855',{language:'en'}).contributions[0];assert.equal(row.header.name,'Sviatlana Tsikhanouskaya');assert.equal(row.headerSource.fetchedAt,source.retrievedAt);
}));
test('term-9 contributions stay out of the current-term MEP activity list',withStore((store,generation)=>{
  const source=fixture.contributions.find(row=>row.activity.activity_date==='2021-11-24');roster(store,generation,'2021-11-24');
  new ActivityWorker(store).saveSpeech(generation,source.activity,source.retrievedAt,true);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM items').get().n,0);
  assert.equal(outsideSpeaker(store,'227855',{language:'en'}).person.contributions,1);
}));
test('language-filtered detail keeps catalogue titles while retaining the separate header source',withStore((store,generation)=>{
  const row=fixture.contributions.find(row=>row.activity.activity_date==='2025-03-11'&&row.activity.had_participation.had_participant_person.includes('person/227855'));
  const catalogue=structuredClone(row.activity);for(const doc of catalogue.recorded_in_a_realization_of)delete doc['api:xmlFragment'];
  roster(store,generation,row.activity.activity_date);const worker=new ActivityWorker(store);
  worker.saveSpeech(generation,catalogue,row.retrievedAt,false,'https://data.europarl.europa.eu/api/v2/speeches?parliamentary-term=10');
  const filtered=structuredClone(row.activity);filtered.activity_label={};
  worker.saveSpeech(generation,filtered,'2026-10-16T07:00:00Z',false,'https://data.europarl.europa.eu/api/v2/speeches/'+filtered.activity_id+'?language=mul&include-output=xml_fragment');
  const result=outsideSpeaker(store,'227855',{language:'en'}).contributions[0];
  assert.equal(result.titles.en,'International Women’s Day');assert.match(result.source.url,/parliamentary-term=10/);assert.match(result.headerSource.url,/language=mul/);
}));
test('publication and generation copying retain the accepted speaker view during refresh',withStore((store,generation)=>{
  seed(store,generation);store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);store.publish(generation);
  const accepted=outsideDirectory(store,{term:'all',language:'en'});
  const next=store.beginCycle();assert.equal(next.generation,generation+1);
  store.db.prepare('DELETE FROM outside_contributions WHERE generation=? AND person=?').run(next.generation,'227855');
  assert.deepEqual(outsideDirectory(store,{term:'all',language:'en'}).people,accepted.people);
  store.publish(next.generation);assert(!outsideDirectory(store,{term:'all',language:'en'}).people.some(p=>p.id==='227855'));
}));
test('dated-roster work validates paging and an empty source remains a retryable error',withStore(async(store,generation)=>{
  const worker=new ActivityWorker(store,{fetchRecord:async()=>({payload:{data:[]},fetchedAt:saved.fetchedAt})});
  store.enqueue(generation,'roster-test','outside-roster',{date:'2025-03-11',offset:0,ids:[],sources:[]},102);
  const task=store.nextTask(generation);await assert.rejects(worker.task(task),/unavailable/);
  assert.equal(store.source(generation,'outside:roster:2025-03-11'),undefined);
  assert.equal(store.taskCounts(generation).completed,0);
}));
test('a short dated roster completes without requesting its repeated boundary member and classifies retained speeches',withStore(async(store,generation)=>{
  const row=fixture.contributions.find(row=>row.activity.had_participation.had_participant_person.includes('person/227855'));
  const speech=project(row),members=speech.participants.filter(id=>id!=='227855');
  if(!members.length)members.push('999999');
  store.putSource(generation,'/speeches/'+speech.id,'speech',{id:speech.id,outside:speech},row.retrievedAt);
  recordOutside(store,generation,speech);
  const calls=[];
  const worker=new ActivityWorker(store,{fetchRecord:withTermList(async(endpoint,params)=>{
    calls.push(params);assert.equal(endpoint,'/meps/show-current');assert.equal(params.offset,0);
    return {payload:{data:members.map(identifier=>({identifier}))},fetchedAt:saved.fetchedAt};
  })});
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  assert.equal(calls.length,1);
  assert.deepEqual(store.source(generation,'outside:roster:'+speech.date).work.ids,members);
  assert.equal(outsideSpeaker(store,'227855',{language:'en'}).contributions[0].id,speech.id);
  assert.equal(store.db.prepare('SELECT done FROM tasks WHERE key=?').get('outside:roster:'+speech.date).done,1);
}));
test('legacy short-page cursors restart with fresh roster evidence instead of accepting old membership',withStore(async(store,generation)=>{
  const retained={...project(fixture.contributions[0]),id:'MTG-PL-2025-11-12-OTH-123',date:'2025-11-12',participants:['123'],headers:[]};
  store.putSource(generation,'/speeches/'+retained.id,'speech',{id:retained.id,outside:retained},saved.fetchedAt);
  store.enqueue(generation,'roster-test','outside-roster',{date:'2025-11-12',offset:718,ids:['123'],sources:[saved]},102);
  const worker=new ActivityWorker(store,{fetchRecord:withTermList(async(endpoint,params)=>{
    assert.equal(params.offset,0);
    return {payload:{data:[{identifier:'456'}]},fetchedAt:'2026-11-02T18:00:00Z'};
  })});
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  const roster=store.source(generation,'outside:roster:2025-11-12').work;
  assert.deepEqual(roster.ids,['456']);assert.equal(roster.sources.length,2);
  assert.match(roster.sources[0].url,/offset=0/);assert.equal(roster.sources[0].fetchedAt,'2026-11-02T18:00:00Z');
  assert.deepEqual(store.db.prepare('SELECT person FROM outside_contributions WHERE generation=? AND speech=?').all(generation,retained.id).map(row=>row.person),['123']);
}));
test('a term first-day roster checks each speaker mandate instead of the dated roster',withStore(async(store,generation)=>{
  const speech={...project(fixture.contributions[0]),id:'MTG-PL-2024-07-16-OTH-1',date:'2024-07-16',term:10,participants:['245770','100','124726'],headers:[]};
  store.putSource(generation,'/speeches/'+speech.id,'speech',{id:speech.id,outside:speech},saved.fetchedAt);
  recordOutside(store,generation,speech);
  const mandate=(start,end)=>({role:'def/ep-roles/MEMBER_PARLIAMENT',organization:'org/ep-'+(start<'2024-07-16'?9:10),memberDuring:{startDate:start,...(end?{endDate:end}:{})}});
  const records={
    '245770':[mandate('2024-07-16')],
    // A member whose mandate ended the day before the term began.
    '100':[mandate('2019-07-02','2024-07-15')],
  };
  const calls=[];
  const worker=new ActivityWorker(store,{fetchRecord:async(endpoint)=>{
    calls.push(endpoint);
    const id=endpoint.match(/^\/meps\/(\d+)$/)?.[1];
    if(!records[id])throw Object.assign(new Error('Parliament data is unavailable (404).'),{code:'odp_unavailable',upstreamStatus:404,source:{url:endpoint,fetchedAt:1,httpStatus:404}});
    return {payload:{data:[{identifier:id,hasMembership:records[id]}]},fetchedAt:saved.fetchedAt};
  }});
  for(let i=0;i<5&&!store.source(generation,'outside:roster:2024-07-16');i++)await worker.task(store.nextTask(generation));
  assert.deepEqual(calls.sort(),['/meps/100','/meps/124726','/meps/245770']);
  const roster=store.source(generation,'outside:roster:2024-07-16').work;
  assert.equal(roster.basis,'member-mandates');
  assert.deepEqual(roster.ids,['245770']);assert.deepEqual(roster.checked,['100','124726','245770']);
  assert.deepEqual(roster.sources.map(source=>source.fetchedAt),[new Date(saved.fetchedAt).toISOString(),new Date(1).toISOString(),new Date(saved.fetchedAt).toISOString()]);
  assert.deepEqual(store.db.prepare('SELECT person FROM outside_contributions WHERE generation=? AND speech=? ORDER BY person').all(generation,speech.id).map(row=>row.person),['100','124726']);
  // A later speech with an unchecked speaker resumes the roster instead of classifying them.
  const later={...speech,id:'MTG-PL-2024-07-16-OTH-2',participants:['200']};
  store.putSource(generation,'/speeches/'+later.id,'speech',{id:later.id,outside:later},saved.fetchedAt);
  recordOutside(store,generation,later);
  assert.equal(store.db.prepare('SELECT 1 FROM outside_contributions WHERE generation=? AND speech=?').get(generation,later.id),undefined);
  assert.equal(store.db.prepare('SELECT done FROM tasks WHERE generation=? AND key=?').get(generation,'outside:roster:2024-07-16').done,-1);
  records['200']=[mandate('2024-07-16')];
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  assert.deepEqual(store.source(generation,'outside:roster:2024-07-16').work.ids,['245770','200']);
  assert.equal(store.db.prepare('SELECT 1 FROM outside_contributions WHERE generation=? AND speech=?').get(generation,later.id),undefined);
}));
test('a recovered dated-roster body cannot keep members whose mandate does not cover the term first day',withStore(async(store,generation)=>{
  const speech={...project(fixture.contributions[0]),id:'MTG-PL-2024-07-16-OTH-1',date:'2024-07-16',term:10,participants:['100'],headers:[]};
  store.putSource(generation,'/speeches/'+speech.id,'speech',{id:speech.id,outside:speech},saved.fetchedAt);
  // The pre-fix reader's body after a partial dated-roster read.
  store.enqueue(generation,'outside:roster:2024-07-16','outside-roster',{date:'2024-07-16',offset:0,ids:['100'],sources:[saved]},102);
  const worker=new ActivityWorker(store,{fetchRecord:async(endpoint)=>{
    assert.equal(endpoint,'/meps/100');
    return {payload:{data:[{identifier:'100',hasMembership:[{role:'def/ep-roles/MEMBER_PARLIAMENT',organization:'org/ep-9',memberDuring:{startDate:'2019-07-02',endDate:'2024-07-15'}}]}]},fetchedAt:saved.fetchedAt};
  }});
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  const roster=store.source(generation,'outside:roster:2024-07-16').work;
  assert.deepEqual(roster.ids,[]);assert.deepEqual(roster.checked,['100']);
  assert(roster.sources.every(source=>source.url.includes('/meps/100')));
  assert.equal(store.db.prepare('SELECT person FROM outside_contributions WHERE generation=? AND speech=?').get(generation,speech.id).person,'100');
}));
test('a later historical speech is retained until its unchecked speaker is classified',withStore(async(store,generation)=>{
  store.putSource(generation,'outside:roster:2019-07-02','outside-roster',{date:'2019-07-02',basis:'member-mandates',ids:[],checked:['200'],sources:[]},saved.fetchedAt);
  const activity=JSON.parse(JSON.stringify(fixture.contributions[0].activity).replaceAll('MTG-PL-2024-12-17-OTH-2017008850467','MTG-PL-2019-07-02-OTH-1').replaceAll('2024-12-17','2019-07-02'));
  const calls=[];
  const worker=new ActivityWorker(store,{fetchRecord:async(endpoint)=>{
    calls.push(endpoint);
    throw Object.assign(new Error('Parliament data is unavailable (404).'),{code:'odp_unavailable',upstreamStatus:404,source:{url:endpoint,fetchedAt:1,httpStatus:404}});
  }});
  worker.saveSpeech(generation,activity,saved.fetchedAt,true,fixture.contributions[0].sourceUrl);
  assert(store.source(generation,'/speeches/MTG-PL-2019-07-02-OTH-1'));
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  assert.deepEqual(calls,['/meps/124726']);
  assert.deepEqual(store.source(generation,'outside:roster:2019-07-02').work.checked,['200','124726']);
  assert.equal(store.db.prepare('SELECT person FROM outside_contributions WHERE generation=? AND speech=?').get(generation,'MTG-PL-2019-07-02-OTH-1').person,'124726');
}));
test('a completed dated roster for a term first day is rebuilt from mandates and reclassifies retained speeches',withStore(async(store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  // The pre-fix reader accepted the short HTTP 200 list, so a newly elected speaker became outside.
  store.putSource(generation,'outside:roster:2019-07-02','outside-roster',{date:'2019-07-02',ids:['200'],sources:[saved]},saved.fetchedAt);
  const activity=JSON.parse(JSON.stringify(fixture.contributions[0].activity).replaceAll('MTG-PL-2024-12-17-OTH-2017008850467','MTG-PL-2019-07-02-OTH-1').replaceAll('2024-12-17','2019-07-02'));
  const speech=outsideSpeech(activity,saved.fetchedAt,fixture.contributions[0].sourceUrl);
  store.putSource(generation,'/speeches/'+speech.id,'outside-speech',{id:speech.id,outside:speech},saved.fetchedAt);
  store.db.prepare('INSERT INTO outside_contributions VALUES (?,?,?,?,?)').run(generation,speech.id,'124726',speech.date,JSON.stringify({...speech,personId:'124726'}));
  // A legacy roster is never used to classify, even before the rebuild runs.
  assert.equal(recordOutside(store,generation,speech),false);
  const worker=new ActivityWorker(store,{fetchRecord:async(endpoint)=>{
    assert.equal(endpoint,'/meps/124726');
    return {payload:{data:[{identifier:'124726',hasMembership:[{role:'def/ep-roles/MEMBER_PARLIAMENT',organization:'org/ep-9',memberDuring:{startDate:'2019-07-02',endDate:'2024-07-15'}}]}]},fetchedAt:saved.fetchedAt};
  }});
  worker.initializeOutside({generation});
  assert.equal(store.db.prepare('SELECT done FROM tasks WHERE generation=? AND key=?').get(generation,'outside:roster:2019-07-02').done,-1);
  await worker.task(store.nextTask(generation));await worker.task(store.nextTask(generation));
  const roster=store.source(generation,'outside:roster:2019-07-02').work;
  assert.equal(roster.basis,'member-mandates');assert.deepEqual(roster.ids,['124726']);
  assert.equal(store.db.prepare('SELECT 1 FROM outside_contributions WHERE generation=? AND speech=?').get(generation,speech.id),undefined);
  assert.equal(store.source(generation,'/speeches/'+speech.id),undefined);
  // A rebuilt roster is not scheduled again.
  worker.initializeOutside({generation});
  assert.equal(store.db.prepare('SELECT done FROM tasks WHERE generation=? AND key=?').get(generation,'outside:roster:2019-07-02').done,1);
}));
test('a legacy first-day rebuild deferred into an outside gap is left to gap recovery',withStore(async(store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  store.putSource(generation,'outside:roster:2019-07-02','outside-roster',{date:'2019-07-02',ids:['200'],sources:[saved]},saved.fetchedAt);
  const key='outside:roster:2019-07-02',progress={date:'2019-07-02',basis:'member-mandates',ids:['100'],checked:['100'],sources:[{url:'https://data.europarl.europa.eu/api/v2/meps/100?format=application%2Fld%2Bjson',fetchedAt:saved.fetchedAt}]};
  store.enqueue(generation,key,'outside-roster',progress,102);
  store.putSource(generation,'outside:gap:'+key,'outside-gap',{taskKey:key,taskKind:'outside-roster',taskBody:progress,priority:102,error:'Parliament data is unavailable (500).',attempts:3,failedAt:saved.fetchedAt},saved.fetchedAt);
  store.finishTask(store.nextTask(generation));
  const worker=new ActivityWorker(store,{fetchRecord:async()=>assert.fail('No request while the gap waits for recovery.')});
  worker.initializeOutside({generation});
  const task=store.db.prepare('SELECT done,body FROM tasks WHERE generation=? AND key=?').get(generation,key);
  assert.equal(task.done,1);assert.deepEqual(JSON.parse(task.body).checked,['100']);
  // The legacy roster still cannot classify a speech meanwhile.
  const speech={...project(fixture.contributions[0]),id:'MTG-PL-2019-07-02-OTH-9',date:'2019-07-02',term:9,participants:['300'],headers:[]};
  assert.equal(recordOutside(store,generation,speech),false);
  assert.equal(store.db.prepare('SELECT done FROM tasks WHERE generation=? AND key=?').get(generation,key).done,1);
}));
test('a term first-day roster keeps the gap when a speaker record fails',withStore(async(store,generation)=>{
  const speech={...project(fixture.contributions[0]),id:'MTG-PL-2024-07-16-OTH-1',date:'2024-07-16',term:10,participants:['245770'],headers:[]};
  store.putSource(generation,'/speeches/'+speech.id,'speech',{id:speech.id,outside:speech},saved.fetchedAt);
  recordOutside(store,generation,speech);
  const worker=new ActivityWorker(store,{fetchRecord:async()=>{throw Object.assign(new Error('Parliament data is unavailable (500).'),{code:'odp_unavailable',upstreamStatus:500});}});
  await assert.rejects(worker.task(store.nextTask(generation)),/500/);
  assert.equal(store.source(generation,'outside:roster:2024-07-16'),undefined);
  assert.equal(store.db.prepare('SELECT 1 FROM outside_contributions WHERE generation=?').get(generation),undefined);
}));
test('a full dated-roster page remains pending until a short final page',withStore(async(store,generation)=>{
  store.enqueue(generation,'roster-test','outside-roster',{date:'2025-03-11',offset:0,ids:[],sources:[]},102);
  const worker=new ActivityWorker(store,{fetchRecord:withTermList(async(endpoint,params)=>({payload:{data:(params.offset===0?Array.from({length:1000},(_,i)=>i+1):[1001]).map(identifier=>({identifier}))},fetchedAt:saved.fetchedAt}))});
  for(let step=0;step<3;step++) {
    assert.equal(store.source(generation,'outside:roster:2025-03-11'),undefined);
    await worker.task(store.nextTask(generation));
  }
  const roster=store.source(generation,'outside:roster:2025-03-11').work;
  assert.equal(roster.ids.length,1001);assert.equal(roster.sources.length,3);
}));
for(const data of [[{identifier:'123'},{identifier:'123'}],[{identifier:'invalid'}]])test('invalid or duplicate dated-roster identities cannot publish '+JSON.stringify(data),withStore(async(store,generation)=>{
  store.enqueue(generation,'roster-test','outside-roster',{date:'2025-03-11',offset:0,ids:[],sources:[]},102);
  const worker=new ActivityWorker(store,{fetchRecord:async()=>({payload:{data},fetchedAt:saved.fetchedAt})});
  await assert.rejects(worker.task(store.nextTask(generation)),/repeated a member|invalid identity/);
  assert.equal(store.source(generation,'outside:roster:2025-03-11'),undefined);
}));
test('speaker endpoint query validation rejects duplicate and unsupported terms and parameters',()=>{
  assert.deepEqual(outsideQuery(new URLSearchParams('term=9&lang=hu')),{term:'9',language:'hu'});
  for(const q of ['term=8','term=10&term=9','person=123','limit=100000'])assert.throws(()=>outsideQuery(new URLSearchParams(q)),error=>error.status===400);
});
test('upgrade preserves old speech cursors and queues each historical month only once',withStore((store,generation)=>{
  const old='catalog:/speeches:2025-01-01:2025-01-31';
  store.putSource(generation,'/speeches/old','speech',{id:'old'},saved.fetchedAt);
  store.enqueue(generation,old,'speeches',{offset:250,params:{}},100);
  const worker=new ActivityWorker(store);worker.initializeOutside(store.get('working'));
  assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE generation=? AND key=?').get(generation,old).body).offset,250);
  const count=store.taskCounts(generation).total;worker.initializeOutside(store.get('working'));assert.equal(store.taskCounts(generation).total,count);
  const history=store.db.prepare("SELECT body FROM tasks WHERE generation=? AND key LIKE 'outside:catalog:%'").all(generation).map(row=>JSON.parse(row.body));
  assert.equal(history.length,61);assert(history.some(t=>t.params['sitting-date']==='2019-07-02'));assert(history.some(t=>t.params['sitting-date-end']==='2024-07-15'));
}));
test('older workers cannot consume new outside tasks or publish their unfinished generation',withStore((store,generation)=>{
  store.enqueue(generation,'normal','speeches',{offset:0},100);
  store.enqueue(generation,'outside:detail:test','outside-detail',{id:'test'},102);
  store.enqueue(generation,'outside:catalog:test','speeches',{outsideOnly:true},50);
  store.enqueue(generation,'outside:upgrade:test','speeches',{offset:0},100);
  const legacy=store.db.prepare('SELECT key FROM tasks WHERE generation=? AND (done=0 OR done IS NULL)').all(generation);
  assert.deepEqual(legacy.map(row=>row.key),['normal']);
  assert.equal(store.nextTask(generation).kind,'outside-detail');
  assert.equal(store.taskCounts(generation).completed,0);
  assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.pending,4);
  store.finishTask(store.nextTask(generation));assert.equal(store.taskCounts(generation).completed,1);
}));
test('optional context failures retain gaps, permit publication, and retry on the next generation',withStore((store,generation)=>{
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  store.enqueue(generation,'outside:agenda:missing','outside-agenda',{id:'missing'},101);
  const worker=new ActivityWorker(store),task=store.nextTask(generation),error=new Error('EP API returned 404');
  assert.equal(worker.failOutside(task,error),false);assert.equal(worker.failOutside({...task,attempts:2},error),true);
  assert.equal(store.taskCounts(generation).completed,1);store.publish(generation);
  assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.complete,false);
  assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.gaps,1);
  const next=store.beginCycle();worker.initializeOutside(next);const retry=store.nextTask(next.generation);
  assert.equal(retry.key,task.key);store.finishTask(retry);worker.finishOutsideGap(retry);
  assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.gaps,1); // accepted generation stays visible
  store.publish(next.generation);assert.equal(outsideDirectory(store,{term:'all',language:'en'}).coverage.gaps,0);
}));
test('historical member metadata is discarded after the dated-roster check',withStore((store,generation)=>{
  const row=structuredClone(fixture.contributions.find(r=>r.activity.activity_date==='2021-11-24'));
  row.activity.had_participation.had_participant_person=['person/42'];roster(store,generation,'2021-11-24',['42']);
  new ActivityWorker(store).saveSpeech(generation,row.activity,row.retrievedAt,true);
  assert.equal(store.source(generation,'/speeches/'+row.activity.activity_id),undefined);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM outside_contributions').get().n,0);
}));
// The API's record of 17 December 2026: HTTP 200, a role, and an empty <person>.
const namelessId='MTG-PL-2022-02-14-OTH-11270000';
const namelessHeader=(name='')=>({id:'eli/dl/event/'+namelessId,type:'Activity',activity_date:'2022-02-14',activity_id:namelessId,activity_label:{en:'Activities of the European Ombudsman – annual report 2020 (debate)'},
  had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:{id:'eli/dl/participation/'+namelessId+'_229629',type:'Participation',had_participant_person:['person/229629'],participation_role:'def/ep-roles/SPEAKER'},
  recorded_in_a_realization_of:[{id:'eli/dl/doc/CRE-9-2022-02-14-OTH-11270000',type:'WorkSubdivision',is_part_of:'eli/dl/doc/CRE-9-2022-02-14-ITM-021',number:'1-127-0000',identifier:'CRE-9-2022-02-14-OTH-11270000',originalLanguage:['http://publications.europa.eu/resource/authority/language/GLE'],
    'api:xmlFragment':{en:'<oralStatements><speech><from xml:lang="en" xml:space="preserve"><person refersTo="epdata:person/229629">'+name+'</person><role refersTo="">Petitions Committee</role></from><blockContainer><p xml:space="preserve">Finally, I would like to once again thank the Parliament.</p></blockContainer></speech></oralStatements>'}}],
  inverse_consists_of:[]});
function namelessSetup(t) {
  let now=Date.parse('2026-12-17T10:00:00Z');
  const dir=mkdtempSync(path.join(os.tmpdir(),'outside-nameless-')),store=new ActivityStore(dir,{clock:()=>now});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.acquire();const {generation}=store.beginCycle();
  store.updateCycle({initialized:true,membershipScheduled:true,groupHistoryScheduled:true});
  roster(store,generation,'2022-02-14');
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  const events=[],requests=[],state={name:'',error:null};
  const worker=new ActivityWorker(store,{clock:()=>now,budget:1,diagnostics:{write:event=>events.push(event),flush(){}},fetchRecord:async(endpoint,params)=>{
    assert.equal(endpoint,'/speeches/'+namelessId);requests.push(params.language);
    if(state.error)throw state.error;
    return {payload:{data:[namelessHeader(state.name)]},fetchedAt:new Date(now).toISOString()};
  }});
  const key='outside:english:'+namelessId;
  return {store,generation,worker,events,requests,state,key,gap:g=>store.source(g,'outside:gap:'+key)?.work,
    pending:g=>store.db.prepare("SELECT key FROM tasks WHERE generation=? AND kind='outside-detail' AND (done<>1 OR done IS NULL)").all(g).map(row=>row.key),
    advance:days=>{store.release();now+=days*86400_000;assert(store.acquire());}};
}
test('a nameless published header is one recorded gap that later generations leave alone until its next check',async t=>{
  const {store,generation,worker,events,requests,state,key,gap,pending,advance}=namelessSetup(t);
  // The speech was saved before; only its English header is outstanding.
  worker.saveSpeech(generation,namelessHeader(),'2026-12-17T10:00:00.000Z',true);
  store.db.prepare("DELETE FROM tasks WHERE kind='outside-detail'").run();
  store.enqueue(generation,key,'outside-detail',{id:namelessId,language:'en'},9999);store.release();
  await worker.run();
  assert.deepEqual(requests,['en']);
  assert.deepEqual(events.map(({code,sourceId,attempt})=>({code,sourceId,attempt})),[{code:'outside_header_unnamed',sourceId:namelessId,attempt:1}]);
  const held=gap(generation);
  assert.equal(held.reason,'outside_header_unnamed');assert.match(held.error,/no usable name for person\/229629/);
  assert.deepEqual(held.source,{url:'https://data.europarl.europa.eu/api/v2/speeches/'+namelessId+'?include-output=xml_fragment&language=en&format=application%2Fld%2Bjson',fetchedAt:'2026-12-17T10:00:00.000Z'});
  assert.equal(held.nextCheck,'2027-06-15T10:00:00.000Z');
  // This run also queued unrelated catalogue work.
  assert(store.acquire());store.db.prepare("DELETE FROM tasks WHERE kind NOT LIKE 'outside-%'").run();
  // Detection also queues one all-language read; it adds neither a failure nor another English read.
  assert.deepEqual(pending(generation),['outside:detail:'+namelessId]);
  const detail=store.nextTask(generation);await worker.task(detail);worker.finishOutsideGap(detail);
  assert.deepEqual(requests,['en','mul']);assert.deepEqual(pending(generation),[]);assert.deepEqual(gap(generation),held);
  store.publish(generation);
  const speaker=()=>outsideSpeaker(store,'229629',{language:'en',term:'all'});
  assert.equal(speaker().person.name,'Speaker 229629','the published role never becomes a name');
  assert.equal(speaker().coverage.gaps,1);assert.equal(speaker().coverage.complete,false);

  for(let day=1;day<=3;day++) {
    advance(1);const next=store.beginCycle();worker.initializeOutside(next);
    // Saving the record again must not reopen the header reads either.
    worker.saveSpeech(next.generation,namelessHeader(),'2026-12-17T10:00:00.000Z',true);
    assert.deepEqual(pending(next.generation),[]);
    // Nor must another task that re-reads the record.
    store.enqueue(next.generation,'outside:agenda-membership:'+namelessId,'outside-detail',{id:namelessId},102);
    const reread=store.nextTask(next.generation);await worker.task(reread);worker.finishOutsideGap(reread);
    assert.deepEqual(pending(next.generation),[]);assert.deepEqual(gap(next.generation),held);store.publish(next.generation);
  }
  assert.equal(speaker().coverage.gaps,1);

  advance(180);const due=store.beginCycle();worker.initializeOutside(due);
  assert.deepEqual(pending(due.generation),[key]);
  state.name='Emily O’Reilly';const retry=store.nextTask(due.generation);
  await worker.task(retry);worker.finishOutsideGap(retry);store.publish(due.generation);
  assert.equal(speaker().person.name,'Emily O’Reilly');assert.equal(speaker().coverage.gaps,0);
});
test('a held header gap reopens once another read supplies the name, and transient failures keep their retries',async t=>{
  const {store,generation,worker,state,key,gap,pending,advance}=namelessSetup(t);
  worker.saveSpeech(generation,namelessHeader(),saved.fetchedAt,true);
  store.db.prepare("DELETE FROM tasks WHERE kind='outside-detail'").run();
  store.enqueue(generation,key,'outside-detail',{id:namelessId,language:'en'},102);
  const task=store.nextTask(generation);
  state.error=Object.assign(new Error('EP API returned 500'),{status:500});
  for(let attempts=0;attempts<3;attempts++)assert.equal(worker.failOutside({...task,attempts},await worker.task(task).then(()=>assert.fail(),error=>error)),attempts===2);
  assert.equal(gap(generation).nextCheck,undefined,'an outage is retried by the next generation');
  store.publish(generation);advance(1);
  const next=store.beginCycle();worker.initializeOutside(next);assert.deepEqual(pending(next.generation),[key]);
  state.error=null;const retry=store.nextTask(next.generation);
  assert(worker.failOutside(retry,await worker.task(retry).then(()=>assert.fail(),error=>error)));
  const held=gap(next.generation);assert(held.nextCheck);
  // The recheck also queues the all-language read, which finds no name either.
  assert.deepEqual(pending(next.generation),['outside:detail:'+namelessId]);
  const detail=store.nextTask(next.generation);await worker.task(detail);worker.finishOutsideGap(detail);
  assert.deepEqual(pending(next.generation),[]);assert.deepEqual(gap(next.generation),held);store.publish(next.generation);advance(1);
  const last=store.beginCycle();worker.saveSpeech(last.generation,namelessHeader('Emily O’Reilly'),saved.fetchedAt,true);
  worker.initializeOutside(last);assert.deepEqual(pending(last.generation),[key]);
  state.name='Emily O’Reilly';const recovered=store.nextTask(last.generation);
  await worker.task(recovered);worker.finishOutsideGap(recovered);
  assert.equal(gap(last.generation),undefined,'a successful recovery removes the held gap');
});
test('missing or unreadable header xml stays on the normal retry path instead of holding a long gap',async t=>{
  for(const [label,fragment] of [['missing',undefined],['empty-object',{}],['malformed',{en:'<oralStatements><speech><from'}]]) {
    const {store,generation,worker,key,gap}=namelessSetup(t);
    const makeRecord=()=>{
      const record=namelessHeader();
      if(fragment===undefined)delete record.recorded_in_a_realization_of[0]['api:xmlFragment'];
      else record.recorded_in_a_realization_of[0]['api:xmlFragment']=fragment;
      return record;
    };
    worker.fetchRecord=async()=>({payload:{data:[makeRecord()]},fetchedAt:'2026-12-17T10:00:00.000Z'});
    worker.saveSpeech(generation,makeRecord(),saved.fetchedAt,true);
    store.db.prepare("DELETE FROM tasks WHERE kind='outside-detail'").run();
    store.enqueue(generation,key,'outside-detail',{id:namelessId,language:'en'},102);
    const task=store.nextTask(generation);
    for(let attempts=0;attempts<3;attempts++) {
      const error=await worker.task(task).then(()=>assert.fail(label),err=>err);
      assert.notEqual(error.code,'outside_header_unnamed',label);
      assert.equal(worker.failOutside({...task,attempts},error),attempts===2,label);
    }
    assert.equal(gap(generation).nextCheck,undefined,label+' must retry on the next generation');
    assert.equal(gap(generation).reason,undefined,label+' must not record outside_header_unnamed');
  }
});
test('header checks follow the age of the sitting',()=>{
  const now=Date.parse('2026-12-17T10:00:00Z'),days=date=>(nextHeaderCheck(date,now)-now)/86400_000;
  assert.deepEqual(['2026-12-15','2026-11-26','2026-05-20','2025-10-20','2022-02-14'].map(days),[1,7,30,90,180]);
});
test('one named participant cannot hide another outside participant with no header',withStore((store,generation)=>{
  const row=fixture.contributions.find(r=>r.activity.activity_date==='2021-11-24');
  const activity=structuredClone(row.activity);activity.had_participation.had_participant_person.push('person/999999');
  roster(store,generation,'2021-11-24');new ActivityWorker(store).saveSpeech(generation,activity,row.retrievedAt,true);
  assert.equal(store.nextTask(generation).kind,'outside-detail');
  assert.equal(outsideSpeaker(store,'227855',{language:'en'}).person.name,'Sviatlana Tsikhanouskaya');
  assert.equal(outsideSpeaker(store,'999999',{language:'en'}).person.name,'Speaker 999999');
}));
test('HTTP outside-speaker routes read the index and enforce query, method and origin rules',loopback,async()=>{
  const directory=mkdtempSync(path.join(os.tmpdir(),'outside-http-'));
  process.env.ACTIVITY_INDEX_ENABLED='true';process.env.ACTIVITY_INDEX_DIR=directory;
  const {activityIndex}=await import('./activity-index-worker.mjs');const {store}=activityIndex();store.acquire();const {generation}=store.beginCycle();seed(store,generation);
  const {server}=await import('./index.mjs');await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    store.db.exec('PRAGMA query_only=ON');
    const response=await fetch(base+'/api/outside/227855?term=all&lang=en');assert.equal(response.status,200);assert.equal((await response.json()).person.sittingDays,4);
    const current=await fetch(base+'/api/outside/227855?term=10');assert.equal((await current.json()).person.sittingDays,2);
    for(const url of ['/api/outside/directory?term=8','/api/outside/directory?term=9&term=10','/api/outside/directory?url=https://example.com','/api/outside/0','/api/outside/directory?lang=bad'])assert.equal((await fetch(base+url)).status,400,url);
    assert.equal((await fetch(base+'/api/outside/999999')).status,404);
    assert.equal((await fetch(base+'/api/outside/directory',{method:'POST'})).status,405);
    assert.equal((await fetch(base+'/api/outside/directory',{headers:{Origin:'https://elsewhere.example'}})).status,403);
    const head=await fetch(base+'/api/outside/directory',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
  }finally{store.db.exec('PRAGMA query_only=OFF');server.closeAllConnections();await new Promise(resolve=>server.close(resolve));store.close();rmSync(directory,{recursive:true,force:true});}
});

test('outside contribution titles follow display order without changing source language evidence',withStore((store,generation)=>{
  seed(store,generation);
  const row=store.db.prepare('SELECT speech,person,body FROM outside_contributions WHERE generation=? LIMIT 1').get(generation),body=JSON.parse(row.body);
  body.titles={bg:'Bulgarian title',fr:'French title'};
  store.db.prepare('UPDATE outside_contributions SET body=? WHERE generation=? AND speech=? AND person=?').run(JSON.stringify(body),generation,row.speech,row.person);
  const selected=outsideSpeaker(store,row.person,{term:'all',language:'ga'}).contributions.find(item=>item.id===body.id);
  assert.deepEqual(selected.titles,{fr:'French title'});assert.deepEqual(selected.originalLanguages,body.originalLanguages);
}));


test('an older failed Outside month stays unavailable beneath newer observations',withStore((store,generation)=>{
  seed(store,generation);
  store.putSource(generation,'outside:gap:month','outside-gap',{taskBody:{params:{'sitting-date':'2025-01-01','sitting-date-end':'2025-01-31'}}},saved.fetchedAt);
  const response=outsideDirectory(store,outsideQuery(new URLSearchParams('term=10')));
  const evidence=response.coverage.availability;
  assert(evidence.latestObservedDate>'2025-01-31');
  assert.equal(periodAvailability({start:'2025-01-01',end:'2025-01-31'},evidence,0).observedCount,null);
  assert.equal(periodAvailability({start:'2025-01-01',end:'2025-01-31'},evidence,2).state,'partial');
}));

test('dated Outside gaps leave unrelated months observed while overall coverage stays partial',withStore((store,generation)=>{
  seed(store,generation);store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);
  for(const date of ['2023-12-13','2025-01-15'])store.putSource(generation,'outside:gap:'+date,'outside-gap',{taskBody:{date}},saved.fetchedAt);
  const coverage=outsideDirectory(store,{term:'10',language:'en'}).coverage;
  assert.equal(coverage.complete,false);assert.equal(coverage.gaps,2);assert.equal(coverage.availability.limited,false);
  assert.equal(periodAvailability({start:'2025-01-01',end:'2025-01-31'},coverage.availability,2).state,'partial');
  assert.equal(periodAvailability({start:'2025-01-01',end:'2025-01-31'},coverage.availability,0).observedCount,null);
  for(const count of [0,2])assert.equal(periodAvailability({start:'2025-02-01',end:'2025-02-28'},coverage.availability,count).state,'observed');
}));

test('pending and unresolved Outside records retain their own dates without limiting every month',withStore((store,generation)=>{
  seed(store,generation);store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);
  store.enqueue(generation,'outside:roster:2025-01-15','outside-roster',{date:'2025-01-15'},102);
  store.enqueue(generation,'outside:detail:test','outside-detail',{id:'MTG-PL-2025-02-10-OTH-42'},102);
  const row=store.db.prepare('SELECT speech,person,body FROM outside_contributions WHERE generation=? LIMIT 1').get(generation),body=JSON.parse(row.body);
  body.header.name=null;body.parentIds=[];
  store.db.prepare('UPDATE outside_contributions SET date=?,body=? WHERE generation=? AND speech=? AND person=?').run('2025-03-11',JSON.stringify(body),generation,row.speech,row.person);
  const coverage=outsideCoverage(store,generation,false,{term:'10'});
  assert.equal(coverage.pending,2);assert.equal(coverage.unresolved,1);assert.equal(coverage.complete,false);
  assert.equal(coverage.availability.limited,false);
  for(const [start,end] of [['2025-01-01','2025-01-31'],['2025-02-01','2025-02-28'],['2025-03-01','2025-03-31']]) {
    assert.equal(periodAvailability({start,end},coverage.availability,2).state,'partial');
    assert.equal(periodAvailability({start,end},coverage.availability,0).observedCount,null);
  }
  assert.equal(periodAvailability({start:'2025-04-01',end:'2025-04-30'},coverage.availability,2).state,'observed');
}));

test('undated Outside recovery does not qualify another month while empty or truncated selections remain unavailable',withStore((store,generation)=>{
  seed(store,generation);store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);
  const period={start:'2025-04-01',end:'2025-04-30'};
  const state=truncated=>periodAvailability(period,outsideCoverage(store,generation,truncated,{term:'10'}).availability,2).state;
  assert.equal(state(false),'observed');assert.equal(state(true),'partial');
  store.enqueue(generation,'outside:unknown','outside-detail',{id:'unknown'},102);
  assert.equal(state(false),'observed');
  assert.equal(periodAvailability(period,outsideCoverage(store,generation,false,{term:'10'}).availability,0).observedCount,null);
  store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);
  for(let i=0;i<501;i++)store.enqueue(generation,'outside:cap:'+i,'outside-detail',{id:'MTG-PL-2025-01-15-OTH-'+i},102);
  assert.equal(state(false),'observed');
  store.db.prepare('UPDATE tasks SET done=1 WHERE generation=?').run(generation);
  for(let i=0;i<501;i++)store.putSource(generation,'outside:gap:cap:'+i,'outside-gap',{taskBody:{date:'2025-01-15'}},saved.fetchedAt);
  assert.equal(state(false),'observed');
}));

test('agenda and procedure sources are read in one indexed batch each with unchanged speaker views',withStore((store,generation)=>{
  const query={term:'all',language:'en'},prefixes=['outside:agenda:','outside:procedure:'];
  // The per-key reads the batches replace, answered through the same statement shape.
  const perKey={...store,clock:()=>store.clock(),get:key=>store.get(key),source:(g,key)=>store.source(g,key),db:{prepare(sql){
    const statement=store.db.prepare(sql);
    if(!sql.includes('json_each(?) wanted'))return statement;
    return {iterate:(keys,g)=>JSON.parse(keys).flatMap(key=>{const saved=store.source(g,key);return saved?[{key,body:JSON.stringify(saved.work)}]:[];})};
  }}};
  const observe=read=>{
    const prepare=store.db.prepare,source=store.source,batches=[],single=[];
    store.source=function(g,key){if(prefixes.some(prefix=>key.startsWith(prefix)))single.push(key);return source.call(this,g,key);};
    store.db.prepare=function(sql){
      const statement=prepare.call(this,sql);
      if(!sql.includes('json_each(?) wanted'))return statement;
      return {iterate:(...args)=>{batches.push({keys:JSON.parse(args[0]),plan:prepare.call(this,'EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail)});return statement.iterate(...args);}};
    };
    try{return {result:read(),batches,single};}finally{delete store.source;delete store.db.prepare;}
  };
  store.putSource(generation,'outside:state','outside-state',{version:1},saved.fetchedAt);
  const empty=observe(()=>outsideDirectory(store,query));
  assert.deepEqual(empty.result.people,[]);assert.deepEqual(empty.batches,[]);assert.deepEqual(empty.single,[]);

  seed(store,generation);
  const [agenda]=fixture.agendas,work=outsideAgenda(agenda.activity,agenda.retrievedAt,agenda.sourceUrl);
  const known='2099-0001',unknown='2099-0002',source={url:'https://data.europarl.europa.eu/api/v2/procedures/'+known,fetchedAt:saved.fetchedAt};
  store.putSource(generation,'outside:procedure:'+known,'outside-procedure',{id:known,type:'COD',source},saved.fetchedAt);
  // Same key in another generation: never an answer for this one.
  store.putSource(generation+1,'outside:procedure:'+unknown,'outside-procedure',{id:unknown,type:'INI',source},saved.fetchedAt);
  store.putSource(generation,'outside:agenda:'+work.id,'outside-agenda',{...work,procedureIds:[known,unknown,known]},saved.fetchedAt);
  const speech=project(fixture.contributions.find(row=>project(row).parentIds.includes(work.id))),missing='MTG-PL-2099-01-01-ITM-001';
  recordOutside(store,generation,{...speech,id:speech.id+'-missing',parentIds:[missing],parentDocumentIds:undefined});
  const person=speech.participants[0];

  for(const read of [target=>outsideDirectory(target,query),target=>outsideSpeaker(target,person,query)]) {
    const {result,batches,single}=observe(()=>read(store));
    assert.equal(JSON.stringify(result),JSON.stringify(read(perKey)));
    assert.deepEqual(single,[]);assert.equal(batches.length,2);
    for(const {keys,plan} of batches) {
      assert.equal(new Set(keys).size,keys.length);
      assert.match(plan.join('\n'),/SCAN wanted VIRTUAL TABLE[^\n]*\nSEARCH \S+ USING INDEX sqlite_autoindex_source(s|_rows)_1 \(generation=\? AND key=\?\)/);
      assert.equal(plan.filter(line=>line.startsWith('SCAN')).length,1);
    }
    assert.ok(batches[0].keys.includes('outside:agenda:'+missing));
    assert.ok(batches[1].keys.includes('outside:procedure:'+unknown));
  }
  const detail=outsideSpeaker(store,person,query),saw=detail.agendas.find(item=>item.id===work.id);
  assert.deepEqual(saw.procedures,[{id:known,type:'COD',source},{id:unknown,type:null,source:null},{id:known,type:'COD',source}]);
  assert.equal(detail.agendas.some(item=>item.id===missing),false);

  // Stored JSON null procedure stays distinguishable from an absent procedure.
  store.db.prepare("INSERT OR REPLACE INTO sources(generation,key,kind,body,fetched_at) VALUES (?,?,'outside-procedure','null',?)").run(generation,'outside:procedure:'+unknown,saved.fetchedAt);
  assert.throws(()=>outsideDirectory(store,query),TypeError);

  // Without any procedure the second batch is not issued.
  for(const row of fixture.agendas)store.putSource(generation,'outside:agenda:'+row.activity.activity_id,'outside-agenda',{...outsideAgenda(row.activity,row.retrievedAt,row.sourceUrl),procedureIds:[]},saved.fetchedAt);
  assert.equal(observe(()=>outsideDirectory(store,query)).batches.length,1);
}));
