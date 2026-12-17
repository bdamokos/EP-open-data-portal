import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {projectDocument} from './activity-index-model.mjs';
import {ParliamentSearch,parliamentSearchQuery} from './parliament-search.mjs';
import {sittingSnapshots,SittingSnapshotWriter} from './sitting-snapshot-store.mjs';
import {yearCatalogue} from './test-support/catalogue-fixture.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/insights-live-20261014.json',import.meta.url)));
const activity=JSON.parse(readFileSync(new URL('./fixtures/activity-index-live-20261013.json',import.meta.url)));
const clock=()=>Date.parse('2026-10-15T12:00:00Z');
const query=value=>parliamentSearchQuery(new URLSearchParams(value));
function setup(t,{missing=false,agenda}={}) {
  const directory=mkdtempSync(path.join(os.tmpdir(),'parliament-search-')),store=new ActivityStore(directory);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  store.acquire();const {generation}=store.beginCycle();
  store.setMembers([{id:'43',name:'Éva Example',nameVariants:[{value:'Eva Alternate'}]}]);
  const work=activity.documents.find(d=>d.endpoint.startsWith('/parliamentary-questions')).work;
  store.putSource(generation,'/parliamentary-questions/'+work.identifier,'document',projectDocument(work),activity.verifiedAt);
  store.publish(generation);while(store.backfillFastReads(generation)){}store.release();
  const calls=[],request=yearCatalogue(async(endpoint,params)=>{
    calls.push([endpoint,params]);
    if(missing)throw Object.assign(new Error('Not retained'),{code:'odp_cache_miss'});
    if(endpoint!=='/meetings'&&agenda)return agenda(endpoint,params);
    return endpoint==='/meetings'?{...fixture.meetings,fetchedAt:clock()}: {...fixture.foreseen,fetchedAt:clock()};
  });
  return {store,generation,calls,service:new ParliamentSearch(store,{request,clock}),work};
}
test('names and exact question metadata are searchable without a text corpus',async t=>{
  const {service,calls,work}=setup(t);
  const names=await service.query(query('q=eva&type=mep'));
  assert.deepEqual(names.sections[0].results.map(r=>r.id),['43']);assert.equal(calls.length,0);
  assert.equal((await service.query(query('q=alternate&type=mep'))).sections[0].total,1,'retained name variants are searched');
  const question=(await service.query(query('q=Blue+Flag&type=question'))).sections[0];
  assert.equal(question.total,1);assert.equal(question.results[0].id,work.identifier);
  assert.equal(question.results[0].source.fetchedAt,activity.verifiedAt);
  assert.equal((await service.query(query('q='+work.identifier+'&type=question'))).sections[0].total,1);
  assert.equal((await service.query(query('q=Blue&type=question&from=2026-08-01'))).sections[0].total,0);
  assert.equal(calls.length,0,'question/name selection never reads agenda sources');
});
test('a search takes generation and roster facts without the full status census',async t=>{
  const {service,store}=setup(t),{rosterFetchedAt}=store.status();
  const status=t.mock.method(store,'status',()=>{throw new Error('full status census');});
  const {sections}=await service.query(query('q=eva'));
  assert.deepEqual(sections.map(section=>section.type),['mep','topic','question']);
  assert.ok(rosterFetchedAt);assert.equal(sections[0].results[0].source.fetchedAt,rosterFetchedAt);
  assert.equal(sections[0].coverage.complete,true);
  assert.equal(status.mock.callCount(),0);
});
test('a store offering only status() gives the same search',async t=>{
  const {service,store}=setup(t);
  const minimal=new ParliamentSearch({db:store.db,status:()=>store.status()},{request:service.request,clock});
  assert.deepEqual(await minimal.query(query('q=eva&type=mep')),await service.query(query('q=eva&type=mep')));
});
test('a generation published during a search rejects its mixed result',async t=>{
  let publish=()=>{};
  const {service,store,generation}=setup(t,{agenda:()=>{publish();return {...fixture.foreseen,fetchedAt:clock()};}});
  publish=()=>store.set('active',generation+1);
  await assert.rejects(()=>service.query(query('q=energy&type=topic')),{status:409,code:'generation_changed'});
  assert.equal(store.servingGeneration(),generation+1);
});
test('an empty roster and a missing roster date keep their status() meaning',async t=>{
  const {service,store}=setup(t),read=async()=>(await service.query(query('q=eva&type=mep'))).sections[0];
  const same=()=>{const {servingGeneration,currentMeps,rosterFetchedAt}=store.status(),state=service.servingState();
    assert.deepEqual({...state,currentMeps:Boolean(state.currentMeps)},{servingGeneration,currentMeps:Boolean(currentMeps),rosterFetchedAt});};
  same();
  store.db.prepare("DELETE FROM meta WHERE key='rosterFetchedAt'").run();
  assert.equal((await read()).results[0].source.fetchedAt,null);same();
  store.db.prepare('DELETE FROM members').run();
  const empty=await read();
  assert.equal(empty.total,0);assert.equal(empty.coverage.complete,false);same();
});
test('question search names its own failed records instead of inheriting unrelated archive failures',async t=>{
  const {service,store,generation}=setup(t);store.acquire();
  const put=store.db.prepare("INSERT INTO refresh_gaps(generation,key,kind,body) VALUES (?,?,'document','{}')");
  put.run(generation,'/plenary-documents/A-10-2026-0001');
  const read=async()=>(await service.query(query('q=Blue&type=question'))).sections[0];
  assert.equal((await read()).coverage.complete,true);
  const missing='/parliamentary-questions/E-10-2026-001715';put.run(generation,missing);
  const section=await read();assert.equal(section.coverage.complete,false);
  assert.deepEqual(section.coverage.availability.gaps.map(gap=>gap.sourceId),[missing]);
  assert.equal(section.total,1,'a failed other record does not erase retained matches');
});
test('dated question failures qualify only the matching search interval',async t=>{
  const {service,store,generation}=setup(t);store.acquire();
  const put=store.db.prepare("INSERT INTO refresh_gaps(generation,key,kind,body) VALUES (?,?,'document',?)");
  put.run(generation,'/parliamentary-questions/E-10-2024-000999',JSON.stringify({start:'2024-10-01',end:'2024-10-01'}));
  const read=async period=>(await service.query(query('q=nonexistent&type=question'+period))).sections[0];
  assert.equal((await read('&from=2026-01-01&to=2026-10-15')).coverage.complete,true);
  assert.equal((await read('&from=2024-07-16&to=2026-10-15')).coverage.complete,false);
  put.run(generation,'/parliamentary-questions/E-10-2026-000999',JSON.stringify({start:'2026-10-14',end:'2026-10-14'}));
  assert.equal((await read('&from=2026-01-01&to=2026-10-15')).coverage.complete,false);
});

test('a fully read saved agenda is complete for search, while a full last page keeps its real limit',async t=>{
  const sitting=fixture.meetings.payload.data.find(node=>node.activity_id==='MTG-PL-2026-10-07');
  const topics=fixture.foreseen.payload.data.slice(0,5);
  const {service}=setup(t,{agenda:()=>({...fixture.foreseen,payload:{data:topics},fetchedAt:clock()})});
  service.meetings.catalogue=async()=>({nodes:[sitting],coverage:{status:'complete'}});
  const section=(await service.query(query('q=energy&type=topic&from=2026-10-07&to=2026-10-07'))).sections[0];
  assert.equal(section.coverage.missingAgendas,0);assert.equal(section.coverage.limited,false);assert.equal(section.coverage.complete,true);
  const full=Array.from({length:50},(_,i)=>({id:'eli/dl/event/'+sitting.activity_id+'-UNRELATED-'+i,activity_id:sitting.activity_id+'-UNRELATED-'+i}));
  const limited=setup(t,{agenda:()=>({...fixture.foreseen,payload:{data:full},fetchedAt:clock()})});
  limited.service.meetings.catalogue=async()=>({nodes:[sitting],coverage:{status:'complete'}});
  const result=(await limited.service.query(query('q=energy&type=topic&from=2026-10-07&to=2026-10-07'))).sections[0];
  assert.equal(result.coverage.pageLimitedAgendas,1);assert.equal(result.coverage.limited,true);assert.equal(result.coverage.complete,false);
});
test('plenary topics use exact calendar-to-agenda relationships and retain dates and provenance',async t=>{
  const {service}=setup(t);
  const result=await service.query(query('q='+encodeURIComponent('energy')+'&type=topic'));
  const section=result.sections[0];assert(section.total>0);
  for(const row of section.results){assert(row.id.startsWith(row.sittingId+'-'));assert.match(row.title,/energy/i);assert(row.source.url);assert.equal(row.source.fetchedAt,new Date(clock()).toISOString());}
  assert.equal(section.coverage.complete,false,'retained agendas are never a whole-archive claim');
  assert.equal((await service.query(query('q=energy&type=topic&from=2026-11-01'))).sections[0].total,0);
});
test('a failed old calendar stays disclosed only when its year is in the selected search period',async t=>{
  const sitting=fixture.meetings.payload.data.find(node=>node.activity_id==='MTG-PL-2026-10-07');
  const {service}=setup(t,{agenda:()=>({...fixture.foreseen,payload:{data:fixture.foreseen.payload.data.slice(0,5)},fetchedAt:clock()})});
  service.meetings.catalogue=async()=>({nodes:[sitting],coverage:{status:'partial',years:[{year:2024,state:'partial'},{year:2026,state:'complete'}]}});
  const broad=(await service.query(query('q=energy&type=topic'))).sections[0].coverage;
  assert.deepEqual(broad.incompleteCalendarYears,[2024]);assert.equal(broad.complete,false);
  const current=(await service.query(query('q=energy&type=topic&from=2026-10-07&to=2026-10-07'))).sections[0].coverage;
  assert.deepEqual(current.incompleteCalendarYears,[]);assert.equal(current.complete,true);
});
test('a missing second agenda page retains the first page but cannot establish a complete search',async t=>{
  const sitting=fixture.meetings.payload.data.find(node=>node.activity_id==='MTG-PL-2026-10-07');
  const first=[...fixture.foreseen.payload.data.slice(0,5),...Array.from({length:45},(_,i)=>({id:'eli/dl/event/'+sitting.activity_id+'-X-'+i,activity_id:sitting.activity_id+'-X-'+i}))];
  const {service}=setup(t,{agenda:(_endpoint,params)=>{if(params.offset)throw Object.assign(new Error('Not retained'),{code:'odp_cache_miss'});return {...fixture.foreseen,payload:{data:first},fetchedAt:clock()};}});
  service.meetings.catalogue=async()=>({nodes:[sitting],coverage:{status:'complete'}});
  const section=(await service.query(query('q=energy&type=topic'))).sections[0];
  assert.equal(section.coverage.complete,false);assert.equal(section.coverage.agendasRead,1);
  assert.deepEqual(section.coverage.missingAgendaPages,[{sittingId:sitting.activity_id,offset:50}]);
});
test('missing calendar observations remain unavailable while MEP and question results survive',async t=>{
  const {service}=setup(t,{missing:true});
  const response=await service.query(query('q=eva'));
  assert.equal(response.sections.find(s=>s.type==='mep').total,1);
  assert.equal(response.sections.find(s=>s.type==='topic').coverage.available,false);
});
test('conflicting agenda topics and containers are withheld while identical repeats keep exact first-page provenance',async t=>{
  const sitting=fixture.meetings.payload.data.find(node=>node.activity_id==='MTG-PL-2026-10-07');
  const topic=fixture.foreseen.payload.data.find(node=>node.activity_id===sitting.activity_id+'-OJ-ITM-D-63');
  const container=fixture.foreseen.payload.data.find(node=>JSON.stringify(node.consists_of||[]).includes(topic.id));
  assert(topic&&container);
  for(const conflict of ['none','title','container'])await t.test(conflict,async t=>{
    const first={...topic,activity_label:{en:'Old energy title'}},second=conflict==='title'?{...first,activity_label:{en:'Revised climate title'}}:structuredClone(first);
    const page0=[container,first,...Array.from({length:48},(_,i)=>({id:'eli/dl/event/'+sitting.activity_id+'-UNRELATED-'+i,activity_id:sitting.activity_id+'-UNRELATED-'+i}))];
    const page1=conflict==='container'?[second,{...container,consists_of:[]}]:[second];
    const url=offset=>'https://data.europarl.europa.eu/api/v2/meetings/'+sitting.activity_id+'/foreseen-activities?limit=50&offset='+offset;
    const {service}=setup(t,{agenda:(endpoint,params)=>({url:url(params.offset),fetchedAt:clock()+params.offset,payload:{data:params.offset===0?page0:page1}})});
    const section=(await service.query(query('q=old&type=topic'))).sections[0];
    if(conflict==='none') {
      assert.equal(section.total,1);assert.equal(section.results[0].title,'Old energy title');assert.equal(section.results[0].source.url,url(0));assert.equal(section.results[0].source.fetchedAt,new Date(clock()).toISOString());assert.deepEqual(section.coverage.conflicts,[]);
    } else {
      assert.equal(section.total,0);assert(section.coverage.conflicts.length>0);
      assert.deepEqual(section.coverage.conflicts[0].sources.map(source=>source.url),[url(0),url(50)]);
      assert.equal((await service.query(query('q=revised&type=topic'))).sections[0].total,0,'a disputed replacement cannot become a result');
    }
  });
});
test('question title pages retain exact totals, newest ordering and expression-only titles',async t=>{
  const {service,store,generation,work}=setup(t);
  store.acquire();
  for(let i=1;i<=13;i++){
    const id='E-10-2026-'+String(i).padStart(6,'0');
    store.putSource(generation,'/parliamentary-questions/'+id,'document',projectDocument({...work,id:'eli/dl/doc/'+id,identifier:id,document_date:'2026-10-'+String(i).padStart(2,'0'),title_dcterms:{},is_realized_by:[{language:'http://publications.europa.eu/resource/authority/language/ENG',title:{en:'Expression title for paging'},is_embodied_by:[]}]}),activity.verifiedAt);
  }
  store.release();
  const first=(await service.query(query('q=expression&type=question'))).sections[0],second=(await service.query(query('q=expression&type=question&offset=10'))).sections[0];
  assert.equal(first.total,13);assert.equal(first.results.length,10);assert.equal(first.nextOffset,10);assert.equal(first.results[0].id,'E-10-2026-000013');
  assert.equal(second.total,13);assert.equal(second.results.length,3);assert.equal(second.nextOffset,null);assert.equal(second.results.at(-1).id,'E-10-2026-000001');
  assert.equal(new Set([...first.results,...second.results].map(row=>row.id)).size,13);
});
test('query validation bounds types, dates, offsets and repeated parameters',()=>{
  assert.deepEqual(query('q=%22blue+flag%22+beach').terms,['blue flag','beach']);
  for(const value of ['q=','q=a&type=wrong','q=a&offset=-1','q=a&offset=1001','q=a&offset=1.5','q=a&from=2026-02-30','q=a&from=2026-10-01&to=2026-09-01','q=a&q=b','q=a&other=x'])assert.throws(()=>query(value),error=>error.status===400,value);
});

for(const boundary of ['2026-10-14','2026-10-15'])test('question scan cap is scoped to the unprocessed ordered boundary '+boundary,async t=>{
 const {service,store}=setup(t),prepare=store.db.prepare.bind(store.db);
 t.mock.method(store.db,'prepare',sql=>sql.includes('FROM question_reads')&&sql.includes('expression_titles')?{iterate:function*(){
   for(let i=0;i<50000;i++)yield {id:'invalid',key:'/invalid',date:'2026-10-15'};
   yield {id:'invalid',key:'/invalid',date:boundary};
 }}:prepare(sql));
 const section=(await service.query(query('q=none&type=question&from=2026-10-15&to=2026-10-15'))).sections[0];
 assert.equal(section.coverage.limited,boundary==='2026-10-15');
 assert.equal(section.coverage.complete,boundary==='2026-10-14');
});

test('indexed title matches do not restrict coverage or let future and malformed dates hide the retained frontier',async t=>{
  const {service,store,generation,work}=setup(t);store.clock=clock;
  const baseline=(await service.query(query('q=unmatched-title&type=question'))).sections[0].coverage.availability.latestObservedDate;
  store.acquire();
  for(const [n,date] of [['999998','9999-01-01'],['999999','invalid']]) {
    const identifier='E-10-2026-'+n;
    store.putSource(generation,'/parliamentary-questions/'+identifier,'document',{...projectDocument(work),identifier,document_date:date},activity.verifiedAt);
  }
  store.release();
  const section=(await service.query(query('q=unmatched-title&type=question'))).sections[0];
  assert.equal(section.total,0);assert.equal(section.coverage.availability.latestObservedDate,baseline);assert(baseline);
});

function holdReferences(store,generation) {
  store.acquire();
  const put=(key,kind,body)=>store.db.prepare('INSERT INTO sources(generation,key,kind,body,fetched_at) VALUES (?,?,?,?,?)').run(generation,key,kind,JSON.stringify(body),'2026-10-14T00:00:00Z');
  put('/procedures/2025-0222','procedure',{id:'eli/dl/proc/2025-0222',label:'2025/0222(COD)',process_title:{en:'Establishing the Erasmus+ programme'}});
  put('/plenary-documents/A-10-2026-0257','document',{identifier:'A-10-2026-0257',label:'A10-0257/2026',document_date:'2026-10-02',title_dcterms:{en:'REPORT on Erasmus+'}});
  put('/adopted-texts/TA-10-2026-0257','document',{identifier:'TA-10-2026-0257',label:'T10-0257/2026',document_date:'2026-07-08',title_dcterms:{en:'Adopted text'}});
  put('committee:association:CULT-PR-787958','committee-association',{procedureIds:['2025-0222']});
  store.db.prepare('INSERT INTO dossier_documents(generation,procedure,source_key) VALUES (?,?,?)').run(generation,'2025-0222','/plenary-documents/A-10-2026-0257');
  store.db.prepare('INSERT INTO dossier_documents(generation,procedure,source_key) VALUES (?,?,?)').run(generation,'2023-0142','/adopted-texts/TA-10-2026-0257');
  store.db.prepare('INSERT INTO dossier_documents(generation,procedure,source_key) VALUES (?,?,?)').run(generation,'/MTG-PL-2026-07-08-PVCRE-ITM-10-7','/adopted-texts/TA-10-2026-0257');
}
test('a pasted reference opens its held record by exact keys',async t=>{
  const {service,store,generation,calls}=setup(t);holdReferences(store,generation);
  const read=async q=>(await service.query(query('q='+encodeURIComponent(q)+'&type=reference'))).sections[0];
  for(const form of ['A10-0257/2026','A-10-2026-0257','a10-0257/2026']) {
    const section=await read(form);
    assert.equal(section.type,'reference');
    assert.deepEqual(section.results.map(({kind,reference,title,date,dossier})=>({kind,reference,title,date,dossier})),[{kind:'report',reference:'A10-0257/2026',title:'REPORT on Erasmus+',date:'2026-10-02',dossier:'2025/0222(COD)'}],form);
  }
  for(const form of ['2025/0222(COD)','2025-0222'])assert.deepEqual((await read(form)).results.map(({kind,reference,dossier})=>({kind,reference,dossier})),[{kind:'dossier',reference:'2025/0222(COD)',dossier:'2025/0222(COD)'}],form);
  assert.equal((await read('2025/0222(CNS)')).held,false,'the type must match the held file');
  assert.equal((await read('A10-9999/2026')).held,false);
  assert.equal((await read('A10-9999/2026')).total,0);
  assert.deepEqual((await read('CULT-PR-787958')).results.map(({kind,reference,title,dossier})=>({kind,reference,title,dossier})),[{kind:'document',reference:'CULT-PR-787958',title:null,dossier:'2025/0222(COD)'}],'committee documents resolve through their association');
  const text=await read('T10-0257/2026');
  assert.equal(text.results[0].dossier,null,'a procedure that is not held gives no dossier link');
  assert.equal(text.results[0].kind,'document');
  const commission=await read('COM(2025) 0549');
  assert.deepEqual([commission.held,commission.lookup],[null,{key:'com:2025/549',reference:'COM(2025) 549'}]);
  assert.equal(calls.length,0,'reference lookups read nothing upstream');
});
test('person references need an MEP, and all sections carry the reference first', async t=>{
  const {service,store,generation}=setup(t);holdReferences(store,generation);
  const sections=async q=>(await service.query(query('q='+encodeURIComponent(q)))).sections.map(section=>section.type);
  assert.deepEqual(await sections('A10-0257/2026'),['reference','mep','topic','question']);
  assert.deepEqual(await sections('Blue'),['mep','topic','question'],'text queries carry no reference section');
  assert.equal((await service.query(query('q=MEP+999999&type=reference'))).sections[0].held,false);
  assert.deepEqual((await service.query(query('q=999999&type=reference'))).sections,[],'a bare number that is no member is an ordinary search');
  store.db.prepare('INSERT INTO members(id,body) VALUES (?,?)').run('113523',JSON.stringify({id:'113523',name:'Peter AGIUS'}));
  assert.deepEqual((await service.query(query('q=MEP+113523&type=reference'))).sections[0].results.map(r=>[r.kind,r.member,r.title]),[['member','113523','Peter AGIUS']]);
});
test('an exact full-name match sorts first among MEPs', async t=>{
  const {service,store}=setup(t);store.acquire();
  store.db.prepare('INSERT INTO members(id,body) VALUES (?,?)').run('7',JSON.stringify({id:'7',name:'Anna Éva Example',nameVariants:[{value:'Anna Eva Example'}]}));
  const ids=async q=>(await service.query(query('q='+encodeURIComponent(q)+'&type=mep'))).sections[0].results.map(r=>r.id);
  assert.deepEqual(await ids('Example'),['7','43'],'alphabetical without an exact match');
  assert.deepEqual(await ids('eva example'),['43','7'],'the exact full name leads, folded for case and accents');
  assert.deepEqual(await ids('Éva Example'),['43','7']);
});

const sittingOf=date=>({id:'eli/dl/event/MTG-PL-'+date,activity_id:'MTG-PL-'+date,activity_date:date,was_scheduled_in:['eli/dl/event/MTG-PL-'+date+'-PART']});
const agendaOf=(date,titles)=>{
  const id='eli/dl/event/MTG-PL-'+date,items=titles.map((activity_label,i)=>({id:id+'-OJ-ITM-D-'+i,activity_id:'MTG-PL-'+date+'-OJ-ITM-D-'+i,activity_date:date,activity_order:i,had_activity_type:'def/ep-activities/PLENARY_DEBATE',activity_label}));
  return [{id:id+'-PART',activity_id:'MTG-PL-'+date+'-PART',had_activity_type:'def/ep-activities/MEETING_PART',consists_of:items.map(item=>item.id)},...items];
};
const agendaUrl=(date,offset=0)=>'https://data.europarl.europa.eu/api/v2/meetings/MTG-PL-'+date+'/foreseen-activities?limit=50&offset='+offset;
function retained(t,dates) {
  const {store}=setup(t),sittings=dates.map(sittingOf),writer=new SittingSnapshotWriter(store);
  store.acquire();
  t.mock.property(sittingSnapshots,'db',store.db);
  const save=(date,nodes,{fetchedAt='2026-10-14T00:00:00.000Z',checked=1,next=Number.MAX_SAFE_INTEGER}={})=>{
    const job={kind:'agenda',version:1,id:'MTG-PL-'+date,attempts:0};writer.enqueue(job.kind,job.version,job.id);
    const pages=[];for(let offset=0;offset===0||offset<nodes.length||nodes.length===offset;offset+=50)pages.push({url:agendaUrl(date,offset),fetchedAt,payload:{data:nodes.slice(offset,offset+50)}});
    writer.retain(job,{pages},{complete:true,now:checked,next});return job;
  };
  const create=()=>{const service=new ParliamentSearch(store,{clock});service.meetings.catalogue=async()=>({nodes:sittings,coverage:{status:'complete'}});return service;};
  const read=async(service,text)=>JSON.stringify(await service.query(query(text+'&type=topic')));
  return {store,writer,sittings,save,create,read};
}
test('a held topic index answers exactly like a fresh one for every language, page and period',async t=>{
  const dates=['2026-10-07','2026-10-06','2026-09-16'],x=retained(t,dates);
  for(const [i,date] of dates.entries())x.save(date,agendaOf(date,Array.from({length:i?12:60},(_,n)=>n%7===6?{}:{en:'Energy item '+n,fr:'Énergie '+n,...(n%2?{el:'Ενέργεια '+n}:{})})));
  // A repeated but different record is a conflict; a foreign identifier is an error.
  const nodes=agendaOf('2026-09-16',[{en:'Energy one'},{en:'Energy two'}]);
  x.save('2026-09-16',[...nodes,{...nodes[1],activity_label:{en:'Energy changed'}},{id:'https://example.test/x'}]);
  const held=x.create();await x.read(held,'q=warm');assert.equal(held.agendas.size,3);
  const reads=t.mock.method(sittingSnapshots,'read');
  for(const q of ['energy','énergie','ενεργεια','"item 1"','MTG-PL-2026-10-07','nothing'])for(const lang of ['en','fr','el','bg'])for(const rest of ['','&offset=10','&from=2026-10-01','&to=2026-10-06']) {
    const text='q='+encodeURIComponent(q)+'&lang='+lang+rest,before=reads.mock.callCount(),actual=await x.read(held,text);
    assert.equal(reads.mock.callCount(),before,'a held index decodes no agenda');
    assert.equal(actual,await x.read(x.create(),text),text);
  }
  const section=JSON.parse(await x.read(held,'q=energy')).sections[0];
  assert.equal(section.coverage.conflicts.length,1);assert.equal(section.coverage.error,true);assert(section.total>60);
});
test('any agenda or calendar change reaches the next search and leaves other sittings held',async t=>{
  const x=retained(t,['2026-10-07','2026-10-06']),service=x.create(),total=async text=>JSON.parse(await x.read(service,text)).sections[0];
  x.save('2026-10-06',agendaOf('2026-10-06',[{en:'Fisheries'}]));
  const job=x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  assert.equal((await total('q=energy')).total,1);
  const reads=t.mock.method(sittingSnapshots,'read');
  x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Budget'}]));
  assert.equal((await total('q=energy')).total,0,'a rewrite at the same check time and text length is seen');
  assert.equal((await total('q=budget')).total,1);assert.equal(reads.mock.callCount(),1,'only the changed sitting is decoded');
  x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Budget'}]),{fetchedAt:'2026-10-15T00:00:00.000Z'});
  assert.equal((await total('q=budget')).results[0].source.fetchedAt,'2026-10-15T00:00:00.000Z');
  x.store.db.exec('BEGIN');x.writer.store.db.prepare("UPDATE sitting_snapshots SET error='changed' WHERE id=?").run(job.id);
  assert.equal((await total('q=budget')).total,0,'a withdrawn agenda is missing at once');
  x.store.db.exec('ROLLBACK');
  assert.equal((await total('q=budget')).total,1,'a rolled back change leaves no trace');
  x.sittings[0].was_scheduled_in=[];
  assert.equal((await total('q=budget')).total,0,'the calendar decides which items are scheduled');
  x.sittings.shift();await total('q=budget');assert.deepEqual([...service.agendas.keys()],['MTG-PL-2026-10-06']);
  x.save('2026-10-06',agendaOf('2026-10-06',[{en:'Fisheries'}]),{next:1});
  assert.equal((await total('q=fisheries')).coverage.missingAgendas,1,'an agenda due for a recheck is not served from the index');
});
test('agendas outside snapshots are recognised by payload while their own date and freshness stay live',async t=>{
  const date='2026-10-07';let record={url:agendaUrl(date),fetchedAt:clock(),payload:{data:agendaOf(date,[{en:'Energy'}])}};
  const {service}=setup(t,{agenda:()=>{if(record instanceof Error)throw record;return record;}});
  service.meetings.catalogue=async()=>({nodes:[sittingOf(date)],coverage:{status:'complete'}});
  const read=async()=>(await service.query(query('q=energy&type=topic'))).sections[0];
  assert.equal((await read()).results[0].source.stale,false);const held=service.agendas.get('MTG-PL-'+date);
  record={...record,fetchedAt:clock()+1000,stale:true};
  const {source}=(await read()).results[0];
  assert.deepEqual([source.stale,source.fetchedAt],[true,new Date(clock()+1000).toISOString()]);
  assert.equal(service.agendas.get('MTG-PL-'+date),held,'the same payload is not prepared again');
  assert.throws(()=>{held.prepared.topics[0].titles.en='x';},TypeError);assert.throws(()=>held.prepared.topics.push({}),TypeError);
  record={...record,payload:{data:agendaOf(date,[{en:'Budget'}])}};assert.equal((await read()).total,0);
  record=Object.assign(new Error('Not retained'),{code:'odp_cache_miss'});assert.equal((await read()).coverage.missingAgendas,1);
});
test('a full topic index still answers completely and holds nothing more',async t=>{
  const x=retained(t,['2026-10-07']);x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  const full=x.create(),bytes=full.agendaBytes=32*1024*1024;
  assert.equal(await x.read(full,'q=energy'),await x.read(x.create(),'q=energy'));
  assert.equal(full.agendas.size,0);assert.equal(full.agendaBytes,bytes);
});
test('concurrent snapshot rewrite and restoration cannot pin an intervening stamp',async t=>{
  const x=retained(t,['2026-10-06','2026-10-07']),service=x.create();
  x.save('2026-10-06',agendaOf('2026-10-06',[{en:'Fisheries'}]));
  x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  const origRead=sittingSnapshots.read.bind(sittingSnapshots);
  let flipped=false;
  t.mock.method(sittingSnapshots,'read',(kind,version,id,opts)=>{
    if(kind==='agenda'&&id==='MTG-PL-2026-10-07'&&!flipped){
      flipped=true;
      x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Budget'}]));
    }
    return origRead(kind,version,id,opts);
  });
  assert.equal(JSON.parse(await x.read(service,'q=budget')).sections[0].total,1);
  // Restore original Energy snapshot; stamp must miss the Budget entry and serve Energy.
  x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  assert.equal(JSON.parse(await x.read(service,'q=energy')).sections[0].total,1);
  assert.equal(JSON.parse(await x.read(service,'q=budget')).sections[0].total,0);
});
test('in-place mutation of a fallback agenda payload invalidates the cached preparation',async t=>{
  const date='2026-10-07',record={url:agendaUrl(date),fetchedAt:clock(),payload:{data:agendaOf(date,[{en:'Energy'}])}};
  const {service}=setup(t,{agenda:()=>record});
  service.meetings.catalogue=async()=>({nodes:[sittingOf(date)],coverage:{status:'complete'}});
  assert.equal((await service.query(query('q=energy&type=topic'))).sections[0].total,1);
  record.payload.data[1].activity_label.en='Budget';
  assert.equal((await service.query(query('q=energy&type=topic'))).sections[0].total,0);
  assert.equal((await service.query(query('q=budget&type=topic'))).sections[0].total,1);
});
test('retained schedule strings and metadata count toward the 32 MiB topic index cap',async t=>{
  const heavy=retained(t,['2026-10-07']);
  heavy.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  heavy.sittings[0].was_scheduled_in=Array.from({length:200},(_,i)=>`eli/dl/event/MTG-PL-2026-10-07-ITM-${i}`);
  const capped=heavy.create();
  capped.agendaBytes=32*1024*1024-256;
  await heavy.read(capped,'q=energy');
  assert.equal(capped.agendas.size,0,'oversized schedule is not admitted past the 32 MiB cap');
});
test('aborting during the final sitting yield rejects instead of resolving',async t=>{
  const {runWithRequestSignal}=await import('./request-budget.mjs');
  const x=retained(t,['2026-10-07']);
  x.save('2026-10-07',agendaOf('2026-10-07',[{en:'Energy'}]));
  const controller=new AbortController(),aborting=x.create(),origAgenda=aborting.agenda.bind(aborting);
  aborting.agenda=async(...args)=>{const res=await origAgenda(...args);controller.abort(new DOMException('Cancelled','AbortError'));return res;};
  await assert.rejects(()=>runWithRequestSignal(controller.signal,()=>aborting.query(query('q=energy&type=topic'))),{name:'AbortError'});
});
