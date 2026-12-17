import {loopback} from './test-support/loopback.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activitySourceId } from './activity-links.mjs';
import { ActivityStore } from './activity-index-store.mjs';
import {amendmentRowWriter} from './amendment-storage.mjs';
import { ActivityWorker, feedDocuments } from './activity-index-worker.mjs';
import { CATEGORY_GROUPS, CATEGORIES, localize, documentRows, projectDocument, projectProcedure, speechRows } from './activity-index-model.mjs';

const person='person/257043';
const date='2026-03-10';
const participant=(role,id=person,stage='RDG1',term=10)=>({id:'participation/test',had_participant_person:[id],participation_role:'def/ep-roles/'+role,occured_at_stage:'http://publications.europa.eu/resource/authority/procedure-phase/'+stage,parliamentary_term:'org/ep-'+term});
const report={id:'eli/dl/doc/A-10-2026-0049',identifier:'A-10-2026-0049',work_type:'def/ep-document-types/REPORT_PLENARY',parliamentary_term:'org/ep-10',document_date:date,title_dcterms:{en:'Report'},workHadParticipation:[participant('RAPPORTEUR','person/42')],inverse_created_a_realization_of:['eli/dl/proc/2025-0233']};
const procedure={id:'eli/dl/proc/2025-0233',had_participation:[participant('RAPPORTEUR_SHADOW'),participant('RAPPORTEUR_SHADOW','person/43','RDG2'),participant('RAPPORTEUR_SHADOW','person/44','RDG1',9)],consists_of:[{id:'event/tabling',had_activity_type:'def/ep-activities/TABLING_PLENARY',based_on_a_realization_of:[report.id],occured_at_stage:'http://publications.europa.eu/resource/authority/procedure-phase/RDG1'}]};
const question={id:'eli/dl/doc/E-10-2026-003031',identifier:'E-10-2026-003031',parliamentary_term:'org/ep-10',work_type:'def/ep-document-types/QUESTION_WRITTEN',document_date:'2026-06-10',title_dcterms:{es:'Pregunta'},workHadParticipation:[participant('AUTHOR')],inverse_answers_to:[{id:'eli/dl/doc/E-10-2026-003031-ASW',identifier:'E-10-2026-003031-ASW',document_date:'2026-09-18',creator:['org/COM'],is_realized_by:[{language:'http://publications.europa.eu/resource/authority/language/SPA',is_embodied_by:[{format:'authority/PDF',byteSize:123,is_exemplified_by:'distribution/doc/answer.pdf'}]}]}]};
const instant=()=>Date.parse('2026-10-13T14:00:00Z');
const fetchedAt=new Date(instant()).toISOString();
function temp(){return mkdtempSync(path.join(os.tmpdir(),'activity-index-test-'));}

test('report shadow join follows the specific tabling stage and term, not every appointment in the procedure',()=> {
  const result=documentRows(projectDocument(report),'/plenary-documents/'+report.identifier,fetchedAt,new Map([['2025-0233',{work:projectProcedure(procedure),fetchedAt}]]));
  assert.equal(result.unresolved.length,0);
  assert.deepEqual(result.rows.filter(r=>r.category==='reports-shadow').map(r=>r.mepId),['257043']);
  assert.equal(result.rows.find(r=>r.category==='reports-shadow').provenance.stage,'RDG1');
  assert.equal(result.rows.find(r=>r.category==='reports-shadow').provenance.procedureFetchedAt,fetchedAt);
  assert.equal(result.rows.find(r=>r.category==='reports-rapporteur').mepId,'42');
  assert.equal(documentRows({...report,parliamentary_term:'org/ep-9'},'/test',fetchedAt).rows.length,0);
});
test('missing report-stage evidence remains unresolved instead of creating a false shadow relationship',()=> {
  const result=documentRows(report,'/test',fetchedAt,new Map([['2025-0233',{...procedure,consists_of:[]}]]));
  assert.equal(result.rows.some(r=>r.category==='reports-shadow'),false);
  assert.equal(result.unresolved[0].reason,'No report-specific procedure stage supplied');
});
test('answers inherit the question author, retain answer dates/files, and do not credit the Commission as an MEP',()=> {
  const result=documentRows(projectDocument(question),'/parliamentary-questions/'+question.identifier,fetchedAt);
  const answer=result.rows.find(r=>r.recordKind==='answer');
  assert.equal(answer.mepId,'257043');assert.equal(answer.date,'2026-09-18');assert.equal(answer.relatedQuestionId,question.identifier);
  assert.equal(answer.files[0].byteSize,123);assert.equal(answer.files[0].translationType,'unspecified');
  assert.equal(answer.files[0].humanReviewStatus,'unspecified');
  assert.equal(result.rows.length,2);
});
test('opinion/shadow roles remain distinct and an individual motion is classified by its rule, not author count',()=> {
  const opinion={...report,work_type:'def/ep-document-types/OPINION_LETTER_PARLIAMENTARY_COMMITTEE',workHadParticipation:[participant('RAPPORTEUR_OPINION'),participant('RAPPORTEUR_SHADOW_OPINION','person/42')]};
  assert.deepEqual(documentRows(opinion,'/test',fetchedAt).rows.map(r=>r.category),['opinions-rapporteur','opinions-shadow']);
  const motion={...report,work_type:'def/ep-document-types/RESOLUTION_MOTION',workHadParticipation:[participant('AUTHOR'),participant('AUTHOR','person/42')],based_on:['eli/dl/doc/RULES-10-2025-01-20-ITM-A149']};
  assert(documentRows(motion,'/test',fetchedAt).rows.every(r=>r.motionType==='individual'));
  assert(documentRows({...motion,based_on:[]},'/test',fetchedAt).rows.every(r=>r.motionType==='unspecified'));
});
test('speech summary retains original-language link and excludes non-contribution activity types',()=> {
  const speech={activity_id:'MTG-PL-2026-10-07-OTH-2017097993206',activity_date:'2026-10-07',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:participant('SPEAKER'),recorded_in_a_realization_of:[{identifier:'CRE-10-2026-10-07-OTH-2017097993206',originalLanguage:['http://publications.europa.eu/resource/authority/language/SPA']}]};
  const [row]=speechRows(speech,fetchedAt);assert.equal(row.mepId,'257043');assert.match(row.websiteUrl,/_ES.html$/);
  assert.equal(speechRows({...speech,had_activity_type:'def/ep-activities/VOTE_EXPLANATION_ORAL'},fetchedAt).length,0);
});
test('exclusive writer leases survive overlap: expiry transfers ownership and fences the old process',()=> {
  const dir=temp();let now=instant();const clock=()=>now;
  const a=new ActivityStore(dir,{clock});assert.equal(a.acquire(),true);
  const b=new ActivityStore(dir,{clock});
  try {assert.equal(b.acquire(),false);now+=91_000;assert.equal(b.acquire(),true);assert.equal(a.renew(),false);assert.throws(()=>a.beginCycle(),/lease/);b.beginCycle();assert.equal(b.get('sequence'),1);}
  finally {a.close();b.close();rmSync(dir,{recursive:true,force:true});}
});
test('failed daily updates retain the last published generation; restart resumes the unpublished generation',()=> {
  const dir=temp();let s=new ActivityStore(dir,{clock:instant});
  try {
    assert(s.acquire());const first=s.beginCycle();s.setMembers([{id:'257043',name:'MEP'}]);
    const oldRows=documentRows(question,'/question',fetchedAt).rows;
    s.putSource(first.generation,'/question','document',projectDocument(question),fetchedAt,oldRows);
    s.publish(first.generation);const oldSuccess=s.get('lastSuccess');
    const second=s.beginCycle();s.enqueue(second.generation,'pending','document',{},80);
    s.putSource(second.generation,'/question','document',question,fetchedAt,oldRows.map(r=>({...r,titles:{en:'Unpublished update'}})));
    s.failTask(s.nextTask(second.generation),new Error('Upstream unavailable'));
    assert.equal(s.page('257043').items[0].title,'Pregunta');assert.equal(s.get('lastSuccess'),oldSuccess);
    assert.throws(()=>s.publish(second.generation),/incomplete/);
    s.close();s=new ActivityStore(dir,{clock:instant});assert(s.acquire());
    assert.equal(s.beginCycle().generation,second.generation);assert.equal(s.page('257043').cache.lastError,'Upstream unavailable');
    const task=s.db.prepare('SELECT * FROM tasks WHERE generation=?').get(second.generation);s.finishTask(task);s.publish(second.generation);
    assert.equal(s.page('257043').items[0].title,'Unpublished update');assert.equal(s.page('257043').cache.complete,true);
  } finally {s.close();rmSync(dir,{recursive:true,force:true});}
});
test('cached pagination groups answers under question dates and excludes them from activity counts',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();s.setMembers([{id:'257043',name:'MEP'}]);s.putSource(cycle.generation,'/q','document',question,fetchedAt,documentRows(question,'/q',fetchedAt).rows);s.publish(cycle.generation);
    const p=s.page('257043',{language:'hu',limit:1});assert.equal(p.items[0].recordKind,'document');assert.equal(p.items[0].date,question.document_date);assert.equal(p.indexedTotal,1);assert.equal(p.categoryCoverage['written-questions'].indexedCount,1);assert.equal(p.nextOffset,null);assert.equal(p.items[0].titleLanguage,'es');
    assert.equal(s.page('257043',{offset:1,limit:1}).items.length,0);assert.equal(s.page('257043',{sourceId:question.identifier+'-ASW'}).selectedItems[0].recordKind,'answer');
    assert.equal(s.page('257043',{category:'reports-shadow'}).total,0);assert.equal(s.page('42'),null);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('a recent answer does not move an older question ahead of newer MEP work',()=>{
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {
    s.acquire();const {generation}=s.beginCycle();s.setMembers([{id:'257043',name:'MEP'}]);
    s.putSource(generation,'/q','document',question,fetchedAt,documentRows(question,'/q',fetchedAt).rows);
    const motion={...report,identifier:'B-10-2026-000001',document_date:'2026-08-01',work_type:'def/ep-document-types/RESOLUTION_MOTION',workHadParticipation:[participant('AUTHOR')],based_on:['eli/dl/doc/RULES-10-2025-01-20-ITM-A114']};
    s.putSource(generation,'/motion','document',motion,fetchedAt,documentRows(motion,'/motion',fetchedAt).rows);s.publish(generation);
    const first=s.page('257043',{limit:1});assert.equal(first.items[0].sourceId,motion.identifier);assert.equal(first.nextOffset,1);assert.equal(first.indexedTotal,2);
    const second=s.page('257043',{limit:1,offset:1});assert.equal(second.items[0].sourceId,question.identifier);assert.equal(second.items[0].date,'2026-06-10');assert.equal(second.nextOffset,null);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('default latest activities exclude speeches before counting and pagination, preserving explicit speech reads',()=>{
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {
    s.acquire();const {generation}=s.beginCycle();s.setMembers([{id:'257043',name:'MEP'}]);
    s.putSource(generation,'/q','document',question,fetchedAt,documentRows(question,'/q',fetchedAt).rows);
    const speech={activity_id:'MTG-PL-2026-10-07-OTH-2017097993206',activity_date:'2026-10-07',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:participant('SPEAKER')};
    s.putSource(generation,'/speech','speech',speech,fetchedAt,speechRows(speech,fetchedAt));s.publish(generation);
    const page=s.page('257043',{limit:1});
    assert.equal(page.items[0].sourceId,question.identifier);
    assert.equal(page.indexedTotal,1);assert.equal(page.total,1);assert.equal(page.nextOffset,null);
    assert.deepEqual(s.page('257043',{limit:1,offset:1}).items,[]);
    assert.equal(page.categoryCoverage['plenary-contributions'].indexedCount,1);
    assert.equal(page.availability.some(source=>source.sourceKey==='plenary-contributions'),false);
    const speeches=s.page('257043',{category:'plenary-contributions',limit:1});
    assert.equal(speeches.items[0].sourceId,speech.activity_id);assert.equal(speeches.total,1);
    assert.equal(speeches.availability[0].sourceKey,'plenary-contributions');
    assert.equal(s.page('257043',{sourceId:speech.activity_id}).selectedItems[0].recordKind,'speech');
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('document feeds are identifier inputs, not arbitrary outgoing URLs or HTML descriptions',()=> {
  assert.deepEqual(feedDocuments('<feed><entry><id>https://data.europarl.europa.eu/eli/dl/doc/E-10-2026-003031-ASW</id><updated>2026-10-01</updated></entry><entry><id>https://evil.example/path</id></entry></feed>','/parliamentary-questions'),[{id:'E-10-2026-003031-ASW',updated:'2026-10-01'}]);
  assert.throws(()=>feedDocuments('<!DOCTYPE feed><feed/>','/test'));assert.throws(()=>feedDocuments('<html/>','/test'));
});
test('background job is request-bounded, resumable, and separate from cache reads',async()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});let calls=0;
  const fetchRecord=async(ep,params)=>{calls++;assert.equal(ep,calls===1?'/meps/show-current':'/meps');return {payload:{data:params.offset===0?[{id:'person/257043',label:'MEP'}]:[]},fetchedAt};};
  try {const worker=new ActivityWorker(s,{clock:instant,fetchRecord,budget:1});await worker.run();assert.equal(calls,1);assert.equal(s.get('working').initialized,true);
    await worker.run();assert.equal(calls,2);assert.equal(s.status().currentMeps,1);const before=calls;s.page('257043');assert.equal(calls,before);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});

test('real EP records verify report-to-procedure shadow and question-to-answer joins',async()=> {
  const {readFile}=await import('node:fs/promises');
  const fixture=JSON.parse(await readFile(new URL('./fixtures/activity-index-live-20261013.json',import.meta.url),'utf8'));
  const proc=new Map([['2025-0233',{work:fixture.procedure.work,fetchedAt:fixture.verifiedAt}]]);
  const r=fixture.documents.find(d=>d.endpoint.startsWith('/plenary-documents'));
  const reportRows=documentRows(r.work,r.endpoint,fixture.verifiedAt,proc).rows;
  const shadow=reportRows.find(row=>row.mepId==='257043'&&row.category==='reports-shadow');
  assert(shadow);assert.equal(shadow.date,'2026-03-10');assert.equal(shadow.provenance.stage,'RDG1');
  const q=fixture.documents.find(d=>d.endpoint.startsWith('/parliamentary-questions'));
  const rows=documentRows(q.work,q.endpoint,fixture.verifiedAt).rows.filter(row=>row.mepId==='257043');
  assert.equal(rows.find(row=>row.recordKind==='document').date,'2026-07-16');
  assert.equal(rows.find(row=>row.recordKind==='answer').date,'2026-09-18');
});

test('HTTP joined endpoints read the persistent cache and validate categories, paging, methods and origin',loopback,async t=> {
  const dir=temp();process.env.ACTIVITY_INDEX_ENABLED='1';process.env.ACTIVITY_INDEX_DIR=dir;
  const {activityIndex,latestActivities}=await import('./activity-index-worker.mjs');const {store}=activityIndex();
  assert.throws(()=>latestActivities(257043,{}),error=>error.status===503&&error.code==='activity_index_loading');
  assert(store.acquire());const cycle=store.beginCycle();store.setMembers([{id:'257043',name:'MEP'}]);store.putSource(cycle.generation,'/q','document',projectDocument(question),fetchedAt,documentRows(question,'/q',fetchedAt).rows);
  const early={...question,id:'eli/dl/doc/E-10-2024-000001',identifier:'E-10-2024-000001',document_date:'2024-07-16',inverse_answers_to:[]};store.putSource(cycle.generation,'/parliamentary-questions/'+early.identifier,'document',projectDocument(early),fetchedAt,documentRows(early,'/parliamentary-questions/'+early.identifier,fetchedAt).rows);store.publish(cycle.generation);store.release();
  const {server}=await import('./index.mjs?activity-http-test');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));store.close();rmSync(dir,{recursive:true,force:true});delete process.env.ACTIVITY_INDEX_ENABLED;delete process.env.ACTIVITY_INDEX_DIR;});
  assert.equal((await fetch(base+'/api/activity-index/status')).status,200);
  const fullStatus=store.status.bind(store),before=fullStatus();
  t.mock.method(store,'status',()=>assert.fail('Activity and question reads must not run the diagnostic census'));
  const r=await fetch(base+'/api/latest-activities/257043?lang=es&limit=1');assert.equal(r.status,200);
  assert.deepEqual(await r.json(),store.page('257043',{language:'es',limit:1}));
  for(const suffix of ['?limit=0','?limit=51','?offset=-1','?offset=1e2','?category=unknown','?url=https://evil.example','?limit=1&limit=2'])assert.equal((await fetch(base+'/api/latest-activities/257043'+suffix)).status,400);
  assert.equal((await fetch(base+'/api/latest-activities/257043',{method:'POST'})).status,405);
  assert.equal((await fetch(base+'/api/latest-activities/257043',{headers:{Origin:'https://evil.example'}})).status,403);
  assert.equal((await fetch(base+'/api/latest-activities/42')).status,404);
  const head=await fetch(base+'/api/latest-activities/257043',{method:'HEAD'});assert.equal(head.status,200);assert.equal(await head.text(),'');
  const groupRoute=base+'/api/insights/group-voices';
  const groupResponse=await fetch(groupRoute);assert.equal(groupResponse.status,200);assert.equal((await groupResponse.json()).coverage.authoritativeComplete,false);
  for(const suffix of ['?group=NI','?lang=__proto__','?person=abc','?limit=0','?group=S_D&group=PPE','?url=https://example.com'])assert.equal((await fetch(groupRoute+suffix)).status,400);
  assert.equal((await fetch(groupRoute,{method:'POST'})).status,405);assert.equal((await fetch(groupRoute,{headers:{Origin:'https://evil.example'}})).status,403);
  const groupHead=await fetch(groupRoute,{method:'HEAD'});assert.equal(groupHead.status,200);assert.equal(await groupHead.text(),'');
  const insight='/insights/questions?days=365&end=2026-10-13';
  for(const prefix of ['/api']) {
    const response=await fetch(base+prefix+insight);assert.equal(response.status,200);
    const body=await response.json();assert.equal(body.counts.analyzedQuestions,1);
    assert.equal(body.questions[0].id,question.identifier);
    assert.equal(body.questions[0].authors.length,1);
    assert.equal(body.questions[0].answers[0].date,'2026-09-18');
    assert.equal(body.cache.readOnly,true);
    assert.deepEqual(body.coverage.sourceCounts,before.sourceCounts);
    assert.equal(body.coverage.pendingSpeechRecoveries,before.pendingSpeechRecoveries.count);
    assert.equal(body.coverage.indexComplete,before.complete);
    const h=await fetch(base+prefix+insight,{method:'HEAD'});assert.equal(h.status,200);assert.equal(await h.text(),'');
  }
  for(const days of ['term','366']) {
    const response=await fetch(base+'/api/insights/questions?days='+days+'&end=2026-10-13');assert.equal(response.status,200);
    const body=await response.json();assert.equal(body.counts.analyzedQuestions,days==='term'?2:1);
    if(days==='term'){assert.equal(body.window.start,'2024-07-16');assert(body.questions.some(q=>q.id===early.identifier));}
  }
  for(const suffix of ['?days=0','?days=999999','?days=90&days=90','?url=https://evil.example'])assert.equal((await fetch(base+'/api/insights/questions'+suffix)).status,400);
  assert.equal((await fetch(base+'/api/insights/legislation?url=https://evil.example')).status,400);
  assert.equal((await fetch(base+'/api/insights/unknown')).status,404);
  assert.equal((await fetch(base+ '/api'+insight,{method:'POST'})).status,405);
  assert.equal((await fetch(base+ '/api'+insight,{headers:{Origin:'https://evil.example'}})).status,403);
  assert.deepEqual(fullStatus(),before);
});

test('official 204 pagination/feed endings are empty structured responses, not format failures',async()=> {
  const {apiFetch}=await import('./activity-index-worker.mjs');const old=globalThis.fetch;
  globalThis.fetch=async()=>new Response(null,{status:204});
  try {assert.deepEqual((await apiFetch('/meps/show-current',{offset:719})).payload.data,[]);assert.equal((await apiFetch('/plenary-documents/feed',{},{xml:true})).xml,'<feed/>');}
  finally{globalThis.fetch=old;}
});

test('full-term speech indexing partitions the 10,000-hit search ceiling without date gaps',async()=> {
  const {speechWindows}=await import('./activity-index-worker.mjs');const windows=speechWindows('2026-10-13');
  assert.deepEqual(windows[0],{start:'2024-07-01',end:'2024-07-31'});assert.deepEqual(windows.at(-1),{start:'2026-10-01',end:'2026-10-13'});
  for(let i=1;i<windows.length;i++)assert.equal(Date.parse(windows[i].start)-Date.parse(windows[i-1].end),24*60*60_000);
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();const worker=new ActivityWorker(s,{clock:instant,fetchRecord:async()=>({payload:{data:[],meta:{total:10000}},fetchedAt})});
    const body={params:{'sitting-date':'2026-10-01','sitting-date-end':'2026-10-13'},offset:0};s.enqueue(cycle.generation,'full','speeches',body,100);
    await worker.task(s.nextTask(cycle.generation));
    const ranges=s.db.prepare('SELECT body FROM tasks WHERE generation=? AND done=0 ORDER BY key').all(cycle.generation).map(r=>JSON.parse(r.body).params);
    assert.deepEqual(ranges.map(r=>[r['sitting-date'],r['sitting-date-end']]),[['2026-10-01','2026-10-07'],['2026-10-08','2026-10-13']]);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});

test('daily speech refresh returns to sittings whose speeches were published after the sitting',async()=> {
  const {speechRefreshWindow}=await import('./activity-index-worker.mjs');
  // A 9–12 Nov sitting first appeared in the API after daily reads had moved on.
  const now=Date.parse('2026-12-14T03:00:00Z');
  const daily=speechRefreshWindow('2026-12-13T05:39:51Z',now);
  assert.ok(daily.start<='2026-11-09'&&daily.end==='2026-12-14',JSON.stringify(daily));
  // After a long outage the window still reaches back to the last success.
  assert.equal(speechRefreshWindow('2026-09-01T05:00:00Z',now).start,'2026-08-30');
});

test('accepted activity GUIDs resolve to exact source IDs without inventing categories or roles',()=> {
  for(const value of ['QEREP_E-10-2026-003031-ASW_EN','written-questions:E-10-2026-003031-ASW','E-10-2026-003031-ASW'])assert.equal(activitySourceId(value),'E-10-2026-003031-ASW');
  assert.equal(activitySourceId('QE_E-10-2026-003840_HU'),'E-10-2026-003840');
  assert.equal(activitySourceId('VD-ORAPL_2017097993206_202610071135_EN'),'MTG-PL-2026-10-07-OTH-2017097993206');
  assert.equal(activitySourceId('CRE-10-2026-10-07-INT-2017097993206_ES'),'MTG-PL-2026-10-07-OTH-2017097993206');
  for(const value of ['bad','../../secrets','https://evil.example',null,'x'.repeat(251)])assert.equal(activitySourceId(value),null);
});
test('selected source outside the first page remains accessible; incomplete and unsupported category totals stay unknown',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();s.setMembers([{id:'257043',name:'MEP'}]);s.putSource(cycle.generation,'/q','document',question,fetchedAt,documentRows(question,'/q',fetchedAt).rows);
    const newer={...question,id:'eli/dl/doc/E-10-2026-003032',identifier:'E-10-2026-003032',document_date:'2026-07-10',inverse_answers_to:[]};
    s.putSource(cycle.generation,'/newer','document',newer,fetchedAt,documentRows(newer,'/newer',fetchedAt).rows);
    const p=s.page('257043',{limit:1,sourceId:question.identifier});
    assert.deepEqual(p.items.map(item=>item.sourceId),[newer.identifier]);assert.equal(p.nextOffset,1);
    assert.deepEqual(p.selectedItems.map(item=>item.sourceId),[question.identifier]);
    assert.equal(p.items[0].recordKind,'document');assert.equal(p.selectedItems[0].sourceId,question.identifier);assert.equal(p.selectedItems[0].id,'written-questions:'+question.identifier);assert.equal(p.total,null);
    assert.equal(p.categoryCoverage['reports-shadow'].total,null);
    s.publish(cycle.generation);
    assert.equal(s.page('257043',{category:'written-vote-explanations'}).total,null);
    assert.equal(s.page('257043').categoryCoverage['union-act-proposals'].status,'source-not-verified');
    assert.equal(CATEGORY_GROUPS.flatMap(group=>group.categories).length,11);
    assert.deepEqual(CATEGORY_GROUPS[1].categories,['written-vote-explanations','written-questions','individual-motions','union-act-proposals']);
    assert.equal(CATEGORIES['reports-shadow'],'Reports - as shadow rapporteur');
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('delta publication retains documents absent from the update feed without rewriting their item rows',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();let cycle=s.beginCycle();s.setMembers([{id:'257043'}]);s.putSource(cycle.generation,'/q','document',question,fetchedAt,documentRows(question,'/q',fetchedAt).rows);s.publish(cycle.generation);
    cycle=s.beginCycle();const worker=new ActivityWorker(s,{clock:instant});
    s.replaceRows=()=>{throw new Error('Unchanged rows must not be rewritten at publication.');};
    worker.finalize(cycle.generation);assert.equal(s.page('257043').indexedTotal,1);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('search hit IDs control speech indexing; unmatched graph nodes do not become MEP activities',async()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();
    const activity=id=>({id,activity_id:id,activity_date:'2026-10-08',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:participant('SPEAKER')});
    const found=activity('MTG-PL-2026-10-08-OTH-123'),unrelated=activity('MTG-PL-2026-10-08-OTH-456');
    const worker=new ActivityWorker(s,{clock:instant,fetchRecord:async()=>({payload:{data:[unrelated,found],searchResults:{hits:[{id:found.id}]}},fetchedAt})});
    s.enqueue(cycle.generation,'speeches','speeches',{params:{},offset:0},100);await worker.task(s.nextTask(cycle.generation));
    assert.equal(s.sources(cycle.generation,'speech').length,1);assert.equal(s.sources(cycle.generation,'speech')[0].work.id,found.id);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('long initial loads reconcile records arriving after the starting calendar day before publication',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();const worker=new ActivityWorker(s,{clock:()=>instant()+24*60*60_000});
    assert.equal(worker.catchUp(cycle),true);assert.equal(worker.catchUp(s.get('working')),false);
    const tasks=s.db.prepare('SELECT kind,body FROM tasks WHERE generation=?').all(cycle.generation);
    assert(tasks.some(task=>task.kind==='feed'));assert(tasks.some(task=>task.kind==='roster'));
    assert(tasks.filter(task=>task.kind==='catalog').every(task=>JSON.parse(task.body).deltaOnly===true));
    // A generation carried into a new day still returns to late-published sittings.
    const speeches=JSON.parse(tasks.find(task=>task.kind==='speeches').body).params;
    assert.equal(speeches['sitting-date-end'],'2026-10-14');assert.ok(speeches['sitting-date']<='2026-09-02',speeches['sitting-date']);
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('missing answer dates do not become a false complete written-question count',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();s.setMembers([{id:'257043'}]);
    const incomplete={...question,inverse_answers_to:question.inverse_answers_to.map(answer=>({...answer,document_date:null}))};
    const result=documentRows(incomplete,'/q',fetchedAt);
    s.putSource(cycle.generation,'/q','document',incomplete,fetchedAt,result.rows);s.publish(cycle.generation,result.unresolved);
    const page=s.page('257043',{category:'written-questions'});assert.equal(page.total,null);assert.equal(page.categoryCoverage['written-questions'].status,'incomplete-joins');assert.equal(page.categoryCoverage['reports-shadow'].status,'available');
  } finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('missing EP search graph node stays as a durable detail retry while the available page records advance',async()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {s.acquire();const cycle=s.beginCycle();s.setMembers([{id:'257043'}]);
    const activity=id=>({id:'eli/dl/event/'+id,activity_id:id,activity_date:'2026-05-20',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH',had_participation:participant('SPEAKER')});
    const found=activity('MTG-PL-2026-05-20-OTH-123'),missing=activity('MTG-PL-2026-05-20-OTH-456');let detailFails=true;
    const worker=new ActivityWorker(s,{clock:instant,fetchRecord:async ep=>{
      if(ep==='/speeches')return {payload:{data:[found],searchResults:{hits:[{id:found.id},{id:missing.id}]}},fetchedAt};
      assert.equal(ep,'/speeches/'+missing.activity_id);if(detailFails)throw new Error('EP API returned 500');
      return {payload:{data:[missing]},fetchedAt};
    }});
    s.enqueue(cycle.generation,'list','speeches',{params:{'sitting-date':'2026-05-01','sitting-date-end':'2026-05-31'},offset:500},100);
    await worker.task(s.nextTask(cycle.generation));
    const cursor=JSON.parse(s.db.prepare("SELECT body FROM tasks WHERE key='list'").get().body);assert.equal(cursor.offset,502);
    assert.equal(s.sources(cycle.generation,'speech').length,1);assert.equal(s.status().pendingSpeechRecoveries.count,1);
    const recovery=s.nextTask(cycle.generation);assert.equal(recovery.body.recoveryId,missing.activity_id);
    await assert.rejects(worker.task(recovery),/500/);s.failTask(recovery,new Error('EP API returned 500'));
    assert.equal(s.status().complete,false);assert.throws(()=>s.publish(cycle.generation),/incomplete/);
    detailFails=false;await worker.task(recovery);assert.equal(s.sources(cycle.generation,'speech').length,2);assert.equal(s.status().pendingSpeechRecoveries.count,0);
    assert.equal(s.page('257043',{category:'plenary-contributions'}).indexedTotal,2);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('daily catch-up proceeds while a missing historical speech keeps the generation incomplete',async()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try{s.acquire();const cycle=s.beginCycle();s.updateCycle({initialized:true});
    s.enqueue(cycle.generation,'recovery:/speeches/old','speeches',{recoveryId:'MTG-PL-2026-05-20-OTH-456',params:{},offset:0},103);s.release();
    const worker=new ActivityWorker(s,{clock:()=>instant()+24*60*60_000,budget:1,fetchRecord:async ep=>{assert.equal(ep,'/meps/show-current');return {payload:{data:[{identifier:'257043',label:'MEP'}]},fetchedAt};}});
    await worker.run();assert.equal(s.get('working').catchupDay,'2026-10-14');assert.equal(s.status().complete,false);assert.equal(s.status().pendingSpeechRecoveries.count,1);
    assert(s.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE kind='feed'").get().n>0);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test('explicit feed refresh can rerun a completed source within the same unfinished generation',()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try{s.acquire();const cycle=s.beginCycle();s.enqueue(cycle.generation,'/q','document',{endpoint:'/q'},101);s.finishTask(s.nextTask(cycle.generation));
    s.enqueue(cycle.generation,'/q','document',{endpoint:'/q'},85);assert.equal(s.nextTask(cycle.generation),undefined);
    s.enqueue(cycle.generation,'/q','document',{endpoint:'/q'},85,true);assert.equal(s.nextTask(cycle.generation).key,'/q');
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('real report shadows appear after their procedure arrives even while an unrelated speech remains pending',async()=> {
  const {readFile}=await import('node:fs/promises');const fixture=JSON.parse(await readFile(new URL('./fixtures/activity-index-live-20261013.json',import.meta.url),'utf8'));
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try{s.acquire();const cycle=s.beginCycle();s.setMembers([{id:'257043'}]);
    const report=fixture.documents.find(d=>d.endpoint.startsWith('/plenary-documents'));
    s.putSource(cycle.generation,report.endpoint,'document',report.work,fixture.verifiedAt,documentRows(report.work,report.endpoint,fixture.verifiedAt).rows);
    s.enqueue(cycle.generation,'recovery','speeches',{recoveryId:'MTG-PL-2026-05-20-OTH-456',params:{},offset:0},103);
    s.enqueue(cycle.generation,'/procedures/2025-0233','procedure',{endpoint:'/procedures/2025-0233'},104);
    assert.equal(s.page('257043',{category:'reports-shadow'}).indexedTotal,0);
    const worker=new ActivityWorker(s,{clock:instant,fetchRecord:async ep=>{assert.equal(ep,'/procedures/2025-0233');return {payload:{data:[fixture.procedure.work]},fetchedAt:fixture.verifiedAt};}});
    await worker.task(s.nextTask(cycle.generation));
    const page=s.page('257043',{category:'reports-shadow'});assert.equal(page.indexedTotal,1);assert.equal(page.items[0].sourceId,'A-10-2026-0049');assert.equal(page.items[0].date,'2026-03-10');assert.equal(page.items[0].provenance.stage,'RDG1');
    assert.equal(page.cache.complete,false);assert.equal(page.total,null);assert.equal(s.status().pendingSpeechRecoveries.count,1);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});


test('existing partial reports/procedures are joined locally on upgrade without a source request or cursor reset',async()=> {
  const {readFile}=await import('node:fs/promises');const fixture=JSON.parse(await readFile(new URL('./fixtures/activity-index-live-20261013.json',import.meta.url),'utf8'));
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try{s.acquire();const cycle=s.beginCycle();s.updateCycle({initialized:true});s.setMembers([{id:'257043'}]);
    const report=fixture.documents.find(d=>d.endpoint.startsWith('/plenary-documents'));
    s.putSource(cycle.generation,report.endpoint,'document',report.work,fixture.verifiedAt,documentRows(report.work,report.endpoint,fixture.verifiedAt).rows);
    s.putSource(cycle.generation,'/procedures/2025-0233','procedure',fixture.procedure.work,fixture.verifiedAt);
    s.enqueue(cycle.generation,'recovery','speeches',{recoveryId:'MTG-PL-2026-05-20-OTH-456',params:{},offset:500},103);s.release();
    let requests=0;const worker=new ActivityWorker(s,{clock:instant,budget:0,fetchRecord:async()=>{requests++;throw new Error('No request expected');}});
    await worker.run();assert.equal(requests,0);assert.equal(s.get('working').generation,cycle.generation);assert.equal(s.get('working').reportJoinsReady,true);
    assert.equal(s.page('257043',{category:'reports-shadow'}).indexedTotal,1);assert.equal(s.status().complete,false);
    assert.equal(JSON.parse(s.db.prepare("SELECT body FROM tasks WHERE key='recovery'").get().body).offset,500);
  }finally{s.close();rmSync(dir,{recursive:true,force:true});}
});

test('title projection upgrade queues only legacy procedures, preserves cursors and records absent titles once',async()=> {
  const dir=temp(),s=new ActivityStore(dir,{clock:instant});
  try {
    s.acquire();const {generation}=s.beginCycle();s.updateCycle({initialized:true,reportJoinsReady:true});
    const key='/procedures/2025-0233';
    s.putSource(generation,key,'procedure',procedure,fetchedAt);
    s.enqueue(generation,key,'procedure',{endpoint:key},103);s.finishTask({generation,key});
    s.putSource(generation,'/procedures/2025-0234','procedure',projectProcedure({...procedure,id:'eli/dl/proc/2025-0234',process_title:{en:'Saved title'}}),fetchedAt);
    s.putSource(generation,'/procedures/2025-0235','procedure',projectProcedure({...procedure,id:'eli/dl/proc/2025-0235'}),fetchedAt);
    s.enqueue(generation,'recovery','speeches',{offset:500,recoveryId:'MTG-PL-2026-05-20-OTH-456'},103);s.release();
    let requests=0;
    const worker=new ActivityWorker(s,{clock:instant,budget:0,fetchRecord:async endpoint=>{requests++;assert.equal(endpoint,key);return {payload:{data:[procedure]},fetchedAt};}});
    await worker.run();await worker.run();
    assert.equal(requests,0);assert.equal(s.get('working').procedureTitlesQueued,true);
    const tasks=s.db.prepare("SELECT * FROM tasks WHERE generation=? AND kind='procedure'").all(generation);
    assert.equal(tasks.length,1);assert.equal(tasks[0].done,0);assert.equal(tasks[0].priority,104);
    assert.equal(JSON.parse(s.db.prepare("SELECT body FROM tasks WHERE key='recovery'").get().body).offset,500);
    s.acquire();await worker.task({...tasks[0],body:JSON.parse(tasks[0].body)});
    assert.equal(requests,1);assert.equal(s.source(generation,key).work.process_title,null);
    assert.equal(s.db.prepare("SELECT json_type(body,'$.process_title') type FROM sources WHERE generation=? AND key=?").get(generation,key).type,'null');
  } finally {s.close();rmSync(dir,{recursive:true,force:true});}
});

test('procedure type upgrade refreshes an older titled projection under the existing worker budget',async()=>{
  const directory=temp(),store=new ActivityStore(directory,{clock:instant});
  try {
    store.acquire();const {generation}=store.beginCycle(),key='/procedures/2025-0233';
    store.updateCycle({initialized:true,reportJoinsReady:true,procedureTitlesQueued:true});
    const older=projectProcedure({...procedure,process_title:{en:'Existing title'}});delete older.process_type;
    store.putSource(generation,key,'procedure',older,fetchedAt);store.enqueue(generation,key,'procedure',{endpoint:key},103);store.finishTask({generation,key});store.release();
    let requests=0;
    const worker=new ActivityWorker(store,{clock:instant,budget:0,fetchRecord:async endpoint=>{requests++;assert.equal(endpoint,key);return {payload:{data:[{...procedure,process_title:{en:'Existing title'},process_type:'def/COD'}]},fetchedAt};}});
    await worker.run();assert.equal(requests,0);assert.equal(store.get('working').procedureTypesQueued,true);
    const task=store.db.prepare('SELECT * FROM tasks WHERE generation=? AND key=?').get(generation,key);assert.equal(task.done,0);assert.equal(task.priority,104);
    store.acquire();await worker.task({...task,body:JSON.parse(task.body)});assert.equal(requests,1);assert.equal(store.source(generation,key).work.process_type,'def/COD');
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});

test('a localized activity keeps the titles and file links its reader shows',()=>{
  const codes=['bg','de','en','fr','hu','nl'],titles=Object.fromEntries(codes.map(code=>[code,'Title '+code])),file=(language,format)=>({url:'https://data.europarl.europa.eu/distribution/x_'+language+'.'+format,language,format});
  const row={category:'written-questions',sourceId:'E-10-2026-000001',recordKind:'document',titles,reference:'E-000001/2026',files:codes.flatMap(code=>[file(code,'pdf'),file(code,'docx')])};
  const fr=localize(row,'fr');
  assert.deepEqual(Object.keys(fr.titles).sort(),['en','fr']);
  assert.deepEqual(fr.files.map(f=>f.language),['fr','fr']);
  assert.deepEqual(fr.availableFileLanguages,codes);
  const lt=localize({...row,titles:{de:'Titel',hu:'Cím'},files:[file('hu','pdf'),file('de','pdf'),{...file('de','docx'),language:null}]},'lt');
  assert.deepEqual(Object.keys(lt.titles),['de'],'the resolved fallback language stays with its title');assert.equal(lt.title,'Titel');
  assert.deepEqual(lt.files.map(f=>f.language),['de'],'the language the reader falls back to keeps its files');
  assert.deepEqual(localize({...row,files:[{...file('de','pdf'),language:null}]},'en').files.map(f=>f.language),[null]);
});

test('catalogue 204 needs an earlier page before it can establish availability',async t=>{
  const {recordTaskGap}=await import('./refresh-policy.mjs');
  for(const [kind,endpoint] of [['catalog','/plenary-documents'],['speeches','/speeches']]) {
    const dir=temp(),store=new ActivityStore(dir,{clock:instant});
    t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
    store.acquire();const {generation}=store.beginCycle();
    let mode='missing';
    const worker=new ActivityWorker(store,{clock:instant,fetchRecord:async(path,params,options)=>{
      assert.equal(path,endpoint);assert.equal(options.preserveStatus,true);
      if(mode==='missing'||params.offset)return {status:204,payload:{data:[]},fetchedAt};
      const row=kind==='catalog'?report:{id:'eli/dl/event/MTG-PL-2026-10-07-OTH-1',activity_id:'MTG-PL-2026-10-07-OTH-1',activity_date:'2026-10-07',had_activity_type:'def/ep-activities/PLENARY_DEBATE_SPEECH'};
      return {payload:{data:mode==='empty'?[]:[row]},fetchedAt};
    }});
    const enqueue=key=>store.enqueue(generation,key,kind,{endpoint,params:{},offset:0},200);
    const checks=()=>store.db.prepare('SELECT pages FROM source_checks ORDER BY rowid').all().map(row=>row.pages);
    enqueue('missing');
    const task=store.nextTask(generation);
    await assert.rejects(worker.task(task),error=>{
      assert.equal(error.status,204);
      assert.equal(recordTaskGap(worker,task,error),false);
      assert(recordTaskGap(worker,{...task,attempts:4},error));
      return true;
    });
    assert.deepEqual(checks(),[]);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM refresh_gaps').get().n,1);
    mode='empty';enqueue('empty');await worker.task(store.nextTask(generation));assert.deepEqual(checks(),[1]);
    mode='page';enqueue('page');await worker.task(store.nextTask(generation));
    const next=store.nextTask(generation);assert.equal(next.body.offset,1);
    await worker.task(next);assert.deepEqual(checks(),[1,2]);
  }
});

const sittingDay=date=>({id:'eli/dl/event/MTG-PL-'+date,type:'Activity',activity_date:date,activity_id:'MTG-PL-'+date,had_activity_type:'def/ep-activities/PLENARY_SITTING',parliamentary_term:'org/ep-10'});
const sittingDays=['2026-11-23','2026-11-24','2026-11-25','2026-11-26','2026-12-14','2026-12-15','2026-12-16','2026-12-17'].map(sittingDay);
function speechWindow(t,start,end,calendar) {
  const dir=temp(),now=()=>Date.parse('2026-12-17T16:00:00Z'),store=new ActivityStore(dir,{clock:now});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.acquire();const {generation}=store.beginCycle(),key='catalog:/speeches:'+start+':'+end,calls=[];
  const worker=new ActivityWorker(store,{clock:now,fetchRecord:async(endpoint,params)=>{
    calls.push(endpoint+(params.year?':'+params.year:''));
    if(endpoint==='/speeches')return {status:204,payload:{data:[]},fetchedAt:'2026-12-17T16:00:00.000Z'};
    assert.equal(endpoint,'/meetings');return {payload:{data:calendar(params.year)},fetchedAt:'2026-12-17T16:00:01.000Z'};
  }});
  return {store,generation,worker,key,calls,body:{endpoint:'/speeches',params:{'parliamentary-term':10,'sitting-date':start,'sitting-date-end':end},offset:0}};
}

test('a speech window without sittings closes its saved gap and records the calendar that shows it',async t=>{
  const {scheduleGapRecovery}=await import('./refresh-policy.mjs');
  const {store,generation,worker,key,calls,body}=speechWindow(t,'2026-12-10','2026-12-13',()=>sittingDays);
  // A gap keeps its own fixed window, so a later, wider daily window never replaces it.
  store.db.prepare('INSERT INTO refresh_gaps VALUES (?,?,?,?,?,?,?,?,?,?)').run(generation,key,'speeches',JSON.stringify(body),100,'EP catalogue first page returned no content.',11,fetchedAt,0,null);
  assert.equal(scheduleGapRecovery(worker,generation),1);
  const task=store.nextTask(generation);assert.equal(task.attempts,11);await worker.task(task);
  assert.deepEqual(calls,['/speeches','/meetings:2026']);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM refresh_gaps').get().n,0);
  const check=store.db.prepare('SELECT * FROM source_checks').get();
  assert.equal(check.start,'2026-12-10');assert.equal(check.end,'2026-12-13');
  assert.deepEqual(JSON.parse(check.scope).calendar,[{url:'https://data.europarl.europa.eu/api/v2/meetings?year=2026&limit=100&offset=0&format=application%2Fld%2Bjson',fetchedAt:'2026-12-17T16:00:01.000Z'}]);
});

test('a first-page 204 stays unavailable unless a whole calendar rules out every sitting',async t=>{
  const december=sittingDays,full=Array.from({length:100},()=>sittingDay('2026-11-26'));
  for(const [name,start,end,calendar] of [
    ['first day is a sitting','2026-12-14','2026-12-20',()=>december],
    ['last day is a sitting','2026-12-10','2026-12-14',()=>december],
    ['empty calendar','2026-12-10','2026-12-13',()=>[]],
    ['possibly cut calendar','2026-12-10','2026-12-13',()=>full],
    ['unidentified sitting','2026-12-10','2026-12-13',()=>[...december,{...sittingDay('2026-12-11'),activity_date:'2026-12-18'}]],
    ['untyped sitting record','2026-12-10','2026-12-13',()=>[...december,{id:'eli/dl/event/MTG-PL-2026-12-11',activity_id:'MTG-PL-2026-12-11',activity_date:'2026-12-11'}]],
    ['malformed object type','2026-12-10','2026-12-13',()=>[...december,{id:'eli/dl/event/OTHER-1',activity_id:'OTHER-1',had_activity_type:{}}]],
    ['malformed array type','2026-12-10','2026-12-13',()=>[...december,{id:'eli/dl/event/OTHER-2',activity_id:'OTHER-2',had_activity_type:[]}]],
    ['another year returned','2026-12-10','2026-12-13',()=>[sittingDay('2025-11-26')]],
    ['next year not listed yet','2026-12-18','2027-01-08',year=>year===2026?december:[]],
  ]) {
    const {store,generation,worker,key,body}=speechWindow(t,start,end,calendar);
    store.enqueue(generation,key,'speeches',body,100);
    await assert.rejects(worker.task(store.nextTask(generation)),error=>error.status===204,name);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM source_checks').get().n,0,name);
    assert.notEqual(store.db.prepare('SELECT done FROM tasks WHERE key=?').get(key).done,1,name);
  }
  const failing=speechWindow(t,'2026-12-10','2026-12-13',()=>{throw Object.assign(new Error('EP API returned 503'),{status:503,retryAfter:60});});
  failing.store.enqueue(failing.generation,failing.key,'speeches',failing.body,100);
  await assert.rejects(failing.worker.task(failing.store.nextTask(failing.generation)),error=>error.retryAfter===60);
});

test('cross-year empty speech window verifies both years while respecting a single-request budget',async t=>{
  const {store,generation,worker,key,calls,body}=speechWindow(t,'2025-12-30','2026-01-02',year=>year===2025?[sittingDay('2025-12-18')]:[sittingDay('2026-01-19')]);
  worker.budget=1;
  store.enqueue(generation,key,'speeches',body,100);
  const runOne=async()=>{worker.requests=0;const task=store.nextTask(generation);assert(task);await worker.task(task);assert.equal(worker.requests,1);};
  await runOne();assert.deepEqual(calls,['/speeches']);assert.equal(store.db.prepare('SELECT done FROM tasks WHERE key=?').get(key).done,0);
  await runOne();assert.deepEqual(calls,['/speeches','/meetings:2025']);assert.equal(store.db.prepare('SELECT done FROM tasks WHERE key=?').get(key).done,0);
  await runOne();assert.deepEqual(calls,['/speeches','/meetings:2025','/meetings:2026']);assert.equal(store.db.prepare('SELECT done FROM tasks WHERE key=?').get(key).done,1);
  const check=store.db.prepare('SELECT * FROM source_checks').get();
  assert.deepEqual(JSON.parse(check.scope).calendar.map(c=>c.url),[
    'https://data.europarl.europa.eu/api/v2/meetings?year=2025&limit=100&offset=0&format=application%2Fld%2Bjson',
    'https://data.europarl.europa.eu/api/v2/meetings?year=2026&limit=100&offset=0&format=application%2Fld%2Bjson',
  ]);
});

test('deferred calendar check preserves attempts and clears calendarCheck on failure or thrown error',async t=>{
  for(const mode of ['unavailable','throws']) {
    const {store,generation,worker,key,body}=speechWindow(t,'2025-12-30','2026-01-02',year=>{
      if(year===2025)return [sittingDay('2025-12-18')];
      if(mode==='throws')throw Object.assign(new Error('EP API returned 503'),{status:503});
      return [];
    });
    worker.budget=1;
    store.enqueue(generation,key,'speeches',body,100);
    store.db.prepare('UPDATE tasks SET attempts=4 WHERE generation=? AND key=?').run(generation,key);
    worker.requests=0;await worker.task(store.nextTask(generation));
    assert.equal(store.db.prepare('SELECT attempts FROM tasks WHERE key=?').get(key).attempts,4,mode+' preserves attempts on deferral 1');
    worker.requests=0;await worker.task(store.nextTask(generation));
    assert.equal(store.db.prepare('SELECT attempts FROM tasks WHERE key=?').get(key).attempts,4,mode+' preserves attempts on deferral 2');
    worker.requests=0;const failingTask=store.nextTask(generation);
    await assert.rejects(worker.task(failingTask),mode==='throws'?/503/:error=>error.status===204);
    assert.equal(failingTask.body.calendarCheck,undefined,mode+' clears in-memory calendarCheck');
    assert.equal(JSON.parse(store.db.prepare('SELECT body FROM tasks WHERE key=?').get(key).body).calendarCheck,undefined,mode+' clears persisted calendarCheck');
    assert.equal(store.db.prepare('SELECT attempts FROM tasks WHERE key=?').get(key).attempts,4,mode+' keeps attempts intact for gap threshold');
  }
});

test('group voice empty speech window persists calendarCheck in group_voice_jobs under a one-request budget',async t=>{
  const {enqueueGroupVoice,groupVoiceJobKey,nextGroupVoiceTask}=await import('./group-voices-store.mjs');
  const {store,generation,worker,calls,body}=speechWindow(t,'2025-12-30','2026-01-02',year=>year===2025?[sittingDay('2025-12-18')]:[sittingDay('2026-01-19')]);
  worker.budget=1;
  const gvKey=groupVoiceJobKey('catalog','2025-12-30:2026-01-02');
  enqueueGroupVoice(store,generation,gvKey,body);
  const runOne=async()=>{worker.requests=0;const task=nextGroupVoiceTask(store,generation,null);assert(task?.groupVoiceJob);await worker.task(task);assert.equal(worker.requests,1);};
  await runOne();assert.deepEqual(calls,['/speeches']);
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT body FROM group_voice_jobs WHERE key=?').get(gvKey).body).calendarCheck.verifiedYears,[]);
  await runOne();assert.deepEqual(calls,['/speeches','/meetings:2025']);
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT body FROM group_voice_jobs WHERE key=?').get(gvKey).body).calendarCheck.verifiedYears,[2025]);
  await runOne();assert.deepEqual(calls,['/speeches','/meetings:2025','/meetings:2026']);
  assert.equal(store.db.prepare('SELECT done FROM group_voice_jobs WHERE key=?').get(gvKey).done,1);
});

test('questionCoverage matches status across working, published, gap, recovery and snapshot states',t=>{
  const dir=temp(),store=new ActivityStore(dir,{clock:instant});
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const assertParity=()=>{
    const s=store.status(),c=store.questionCoverage(),slim=store.questionCoverage({includeInputs:false});
    assert.equal(c.servingGeneration,s.servingGeneration);
    assert.equal(c.complete,s.complete);
    assert.equal(c.pendingSpeechRecoveries.count,s.pendingSpeechRecoveries.count);
    assert.equal(c.published,Boolean(store.get('active')));
    assert.equal(c.rosterReady,s.currentMeps>0);
    assert.deepEqual(c.sourceCounts,s.sourceCounts);
    assert.equal(c.availabilityRevision,s.availabilityRevision);
    assert.deepEqual(c.progress,store.get('active')?null:s.progress);
    assert.equal(c.rosterFetchedAt,s.rosterFetchedAt);
    assert.equal(c.lastSuccessfulRefresh,s.lastSuccessfulRefresh);
    assert.deepEqual(slim,{servingGeneration:s.servingGeneration,complete:s.complete,pendingSpeechRecoveries:{count:s.pendingSpeechRecoveries.count}});
  };
  assert.equal(store.servingGeneration(),0);
  assertParity();
  store.acquire();
  const first=store.beginCycle();
  store.enqueue(first.generation,'pending-q','document',{},80);
  assert.equal(store.servingGeneration(),first.generation);
  assertParity();
  store.setMembers([{id:'257043',name:'MEP'}]);
  store.putSource(first.generation,'/q','document',projectDocument(question),fetchedAt,documentRows(question,'/q',fetchedAt).rows);
  store.finishTask(store.nextTask(first.generation));
  store.publish(first.generation);
  assertParity();
  store.db.prepare('INSERT INTO refresh_gaps(generation,key,kind,error,attempts,failed_at) VALUES (?,?,?,?,?,?)').run(first.generation,'/gap','document','err',1,fetchedAt);
  assert.equal(store.questionCoverage().complete,false);
  assertParity();
  store.db.prepare('DELETE FROM refresh_gaps WHERE generation=?').run(first.generation);
  const savedRefresh=store.get('refreshPolicyGeneration');
  store.set('refreshPolicyGeneration',first.generation+99);
  assert.equal(store.questionCoverage().complete,false);
  assertParity();
  store.set('refreshPolicyGeneration',savedRefresh);
  const second=store.beginCycle();
  store.enqueue(second.generation,'speech-rec','speeches',{recoveryId:'MTG-PL-2026-10-07-OTH-1',detectedAt:fetchedAt,searchWindow:{start:'2026-10-07',end:'2026-10-07'}},80);
  assert.equal(store.questionCoverage().pendingSpeechRecoveries.count,1);
  assertParity();
});

function statusStores(t,clock=instant) {
  const dir=temp(),writer=new ActivityStore(dir,{clock});
  assert(writer.acquire());
  const reader=new ActivityStore(dir,{clock,readOnly:true});
  t.after(()=>{reader.close();writer.close();rmSync(dir,{recursive:true,force:true});});
  const parity=()=>{
    const result=reader.status();
    assert.equal(JSON.stringify(result),JSON.stringify(writer.status()));
    return result;
  };
  return {writer,reader,parity};
}

test('read-only status reuses counts but isolates callers and advances recovery, lease and freshness clocks',t=>{
  let now=instant();
  const {writer,reader,parity}=statusStores(t,()=>now);
  writer.publish(writer.beginCycle().generation);
  const {generation}=writer.beginCycle();
  for(const key of ['due','scheduled'])writer.enqueue(generation,key,'speeches',{recoveryId:key,detectedAt:fetchedAt,searchWindow:{start:date,end:date}});
  const scheduled=now+60_000;
  writer.db.prepare("UPDATE tasks SET retry_at=? WHERE key='scheduled'").run(scheduled);
  assert(writer.renew(1_000));
  const counts=t.mock.method(reader,'sourceCounts');
  const first=parity();
  assert.equal(first.exclusiveWriterActive,true);
  first.history.groups.ready=false;
  first.pendingSpeechRecoveries.examples[0].searchWindow.start='changed';
  first.sourceCounts.document=999;
  first.stale=true;
  const hit=parity();
  hit.amendments.failures.total=999;
  hit.pendingSpeechRecoveries.examples.length=0;
  now+=1_000;
  const expired=parity();
  assert.equal(expired.exclusiveWriterActive,false);
  assert.equal(expired.pendingSpeechRecoveries.examples[0].nextRetryAt,new Date(now).toISOString());
  now=instant()+26*60*60_000;
  assert.equal(parity().stale,false);
  now++;
  const stale=parity();
  assert.equal(stale.stale,true);
  assert.equal(stale.pendingSpeechRecoveries.examples[1].nextRetryAt,new Date(scheduled).toISOString());
  assert.equal(counts.mock.callCount(),1);
});

test('read-only status observes each external source, amendment, task, publication and lease commit',t=>{
  const {writer,parity}=statusStores(t);
  const {generation}=writer.beginCycle();
  assert.equal(parity().refreshInProgress,true);
  writer.putSource(generation,'/q','document',projectDocument(question),fetchedAt,[]);
  assert.equal(parity().sourceCounts.document,1);
  writer.transaction(()=>amendmentRowWriter(writer.db)(generation,'AM-1','target',date,'unavailable','{}'));
  assert.equal(parity().amendments.indexed,1);
  writer.enqueue(generation,'recovery','speeches',{recoveryId:'speech'});
  assert.equal(parity().pendingSpeechRecoveries.count,1);
  writer.finishTask(writer.nextTask(generation));
  assert.equal(parity().pendingSpeechRecoveries.count,0);
  writer.publish(generation);
  assert.equal(parity().refreshInProgress,false);
  const second=writer.beginCycle();
  assert.equal(parity().servingGeneration,generation);
  writer.publish(second.generation);
  assert.equal(parity().servingGeneration,second.generation);
  writer.release();
  assert.equal(parity().exclusiveWriterActive,false);
});

test('a commit after the status version read appears on the next snapshot',t=>{
  const {writer,reader,parity}=statusStores(t);
  const prepare=reader.db.prepare.bind(reader.db);
  t.mock.method(reader.db,'prepare',sql=>{
    const statement=prepare(sql);
    if(/PRAGMA data_version/i.test(sql)) {
      const get=statement.get.bind(statement);
      statement.get=()=>{
        const version=get();
        writer.setMembers([{id:'42'}]);
        return version;
      };
    }
    return statement;
  });
  assert.equal(reader.status().currentMeps,0);
  reader.db.prepare.mock.restore();
  assert.equal(parity().currentMeps,1);
});

test('read-only status bypasses cached counts inside a caller snapshot pinned across a commit',t=>{
  const {writer,reader,parity}=statusStores(t);
  const counts=t.mock.method(reader,'sourceCounts');
  const original=parity();
  reader.readSnapshot(()=>{
    assert.equal(reader.hasRoster(),false);
    writer.setMembers([{id:'42'}]);
    assert.deepEqual(reader.status(),original);
    assert.equal(counts.mock.callCount(),2);
    assert(reader.db.isTransaction);
  });
  assert.equal(parity().currentMeps,1);
});

test('writable status reflects local commits and uncommitted changes without leaking a rollback',t=>{
  const {writer}=statusStores(t);
  assert.equal(writer.status().currentMeps,0);
  writer.setMembers([{id:'42'}]);
  assert.equal(writer.status().currentMeps,1);
  assert.throws(()=>writer.transaction(()=>{
    writer.db.exec('DELETE FROM members');
    assert.equal(writer.status().currentMeps,0);
    throw Error('abort roster change');
  }),/abort roster change/);
  assert.equal(writer.status().currentMeps,1);
});
