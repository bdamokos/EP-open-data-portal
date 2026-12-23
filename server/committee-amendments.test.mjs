import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {deflateRawSync} from 'node:zlib';
import {ActivityStore} from './activity-index-store.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {unthrottledUpstream} from './test-support/upstream.mjs';
import {projectProcedure,projectDocument} from './activity-index-model.mjs';
import {committeeAmendmentReference,committeeDiscoveryReferences,committeeTargetRelationship,committeeProcedureIds} from './committee-amendments.mjs';
import {prepareCommitteeList,scheduleCommitteeDiscovery,prepareCommitteeAmendments,committeePreparationDue} from './committee-amendments-worker.mjs';
import {amendmentTask,rebuildAmendmentTarget,prepareAmendmentParserUpgrade,amendmentParserUpgradeDue} from './amendments-worker.mjs';
import {amendmentById,amendmentsPage,amendmentContributors,amendmentProcedureTargets,saveAmendmentRows,nextAmendmentTask,enqueueAmendment,amendmentReadVersion,committeeAmendmentIndexVersion,amendmentGeneration} from './amendments-store.mjs';
import {amendmentReference,amendmentQuery,currentDocxDescriptor,amendmentProposerDate} from './amendments.mjs';
import {extractAmendments,AMENDMENT_EXTRACTION_VERSION} from './amendment-documents.mjs';
import {topicAmendments} from './topic-involvement.mjs';
import {DossierActivity,dossierActivityQuery} from './dossier-activity.mjs';
import {DocumentContext,documentContextQuery} from './document-context.mjs';
import {AmendmentFinalText} from './amendment-final-text.mjs';
import {humanSourceUrl} from './source-links.mjs';
import {documentDetailEndpoint,documentRouteOwned,documentRouteDeferredOwners} from './document-detail-routing.mjs';
import {prepareIndexes} from './migrate-indexes.mjs';
import {createInsights} from './insights.mjs';
import {yearCatalogue} from './test-support/catalogue-fixture.mjs';
import {alternateAuthorDescriptor} from './amendment-author-names.mjs';

const fixture=JSON.parse(readFileSync(new URL('./fixtures/committee-amendments.json',import.meta.url)));
const at='2026-10-30T08:40:00.000Z',day='2025-05-20';
const doc=id=>structuredClone(fixture.documents.find(item=>item.work.identifier===id).work);
const proc=id=>structuredClone(fixture.procedures.find(item=>item.process_id===id));
// ZIP only the attributable first-block excerpts, never download a corpus.
function archive(entry) {
  const locals=[],directory=[];let offset=0;
  for(const [filename,xml] of [['word/document.xml',entry.documentXml],['word/styles.xml',entry.stylesXml]]) {
    const name=Buffer.from(filename),body=Buffer.from(xml),compressed=deflateRawSync(body),local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(8,8);local.writeUInt32LE(compressed.length,18);local.writeUInt32LE(body.length,22);local.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(8,10);central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(body.length,24);central.writeUInt16LE(name.length,28);central.writeUInt32LE(offset,42);
    locals.push(local,name,compressed);directory.push(central,name);offset+=local.length+name.length+compressed.length;
  }
  const central=Buffer.concat(directory),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(2,8);end.writeUInt16LE(2,10);end.writeUInt32LE(central.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,central,end]);
}
const endpointOf=id=>(id.includes('-AM-')?'/documents/':'/committee-documents/')+id;
function setup(t) {
  const directory=mkdtempSync(path.join(tmpdir(),'committee-amendments-')),store=new ActivityStore(directory,{clock:()=>Date.parse(at)});
  assert(store.acquire());const {generation}=store.beginCycle();const calls=[];
  const worker=new ActivityWorker(store,{clock:()=>Date.parse(at),runUpstream:unthrottledUpstream,fetchRecord:async(endpoint,params)=>{
    calls.push([endpoint,params]);const work=endpoint.startsWith('/procedures/')?proc(endpoint.split('/').at(-1)):doc(endpoint.split('/').at(-1));
    assert(work,'Unexpected public source '+endpoint);return {payload:{data:[work]},fetchedAt:at};
  },downloadAmendmentDocx:async url=>{const entry=fixture.documents.find(entry=>entry.docxUrl===url);assert(entry,'Unrequested distribution');return {buffer:archive(entry),resolvedSourceUrl:url};},extractAmendmentList:async(buffer,options)=>({...extractAmendments(buffer,options),parserVersion:AMENDMENT_EXTRACTION_VERSION,...options})});
  t.after(()=>{store.db.exec('PRAGMA query_only=OFF');store.close();rmSync(directory,{recursive:true,force:true});});
  return {store,worker,generation,calls,directory};
}
function roster(x,date=day,members=[{id:'100',givenName:'Martin',familyName:'Häusling'},{id:'200',givenName:'David',familyName:'Cormand'}]) {
  x.store.putSource(x.generation,'amendment:roster:'+date,'amendment-roster',{members,sources:[{url:'https://data.europarl.europa.eu/api/v2/meps/show-current?mandate-date='+date,fetchedAt:at}]},at);
}
function seed(x,id='AGRI-AM-773343',{authors=['Martin Häusling'],date=day,number=51,procedures=['2024-0318']}={}) {
  const work=doc(id);work.document_date=date;
  work.inverse_created_a_realization_of=procedures.map(id=>'eli/dl/proc/'+id);
  x.store.putSource(x.generation,'/documents/'+id,'document',projectDocument(work),at);
  prepareCommitteeList(x.worker,x.generation,work,at,'/documents/'+id,{rebuild:rebuildAmendmentTarget});
  const saved=x.store.source(x.generation,'amendment:list:'+id).work;
  saved.extraction={amendments:[{number,authors,date,documentDate:date,dateBasis:'amendment-list-document',targetLabel:'Recital 1',originalText:'Existing wording',proposedText:'New wording',language:'en',gaps:[]}],gaps:[],language:'en',sourceUrl:currentDocxDescriptor(saved).url,sourceDescriptor:currentDocxDescriptor(saved),fetchedAt:at,parserVersion:AMENDMENT_EXTRACTION_VERSION};
  x.store.putSource(x.generation,'amendment:list:'+id,'amendment-list',saved,at);
  rebuildAmendmentTarget(x.worker,x.generation,saved.scopeKey);
  return saved;
}

test('public AGRI/IMCO native list excerpts keep cover dates, bylines and the Commission baseline; drafts have no individual bylines',()=>{
  for(const entry of fixture.documents.filter(entry=>entry.documentXml)) {
    const id=entry.work.identifier,isList=id.includes('-AM-');
    const parsed=extractAmendments(archive(entry),{scope:'committee',sourceKind:isList?'amendment-list':id.includes('-PR-')?'draft-report':'draft-opinion',listId:id,targetDocumentId:entry.work.foresees_change_of?.split('/').at(-1)||null,language:'en',sourceUrl:entry.docxUrl,fetchedAt:at});
    assert.equal(parsed.amendments.length,1,id);
    const amendment=parsed.amendments[0];assert.equal(amendment.date,entry.work.document_date,id);assert.equal(amendment.baseline,'commission-proposal',id);
    assert.equal(amendment.authors.length,isList?1:0,id);
    assert.equal(amendment.number,id==='AGRI-AM-773343'?51:id==='IMCO-AM-772127'?40:1,id);
    assert.equal(typeof amendment.originalText,'string');assert.equal(typeof amendment.proposedText,'string');
  }
  const entry=structuredClone(fixture.documents.find(entry=>entry.work.identifier==='AGRI-AM-773343'));
  entry.documentXml=entry.documentXml.replace('&lt;NumAm&gt;','&lt;Date&gt;20.5.2025&lt;/Date&gt;&lt;Date&gt;21.5.2025&lt;/Date&gt;&lt;NumAm&gt;');
  const [conflicting]=extractAmendments(archive(entry),{scope:'committee',sourceKind:'amendment-list',listId:entry.work.identifier,language:'en'}).amendments;
  assert.equal(conflicting.proposerDateConflict,true);assert.equal(amendmentProposerDate({...conflicting,listDocumentDate:day}),null,'A conflicting explicit date cannot fall back to the metadata date');
});

test('procedure and inverse draft discovery include opinion lists and targetless joint lists through the single bounded queue',async t=>{
  const x=setup(t);
  for(const id of ['2024-0318','2025-0176']) {
    const work=projectProcedure(proc(id));x.store.putSource(x.generation,'/procedures/'+id,'procedure',work,at);
    scheduleCommitteeDiscovery(x.worker,x.generation,work,at,'/procedures/'+id);
  }
  assert(!committeeDiscoveryReferences(proc('2024-0318')).some(ref=>ref.id==='IMCO-AM-772127'));
  for(let n=0;n<100;n++) {
    const row=x.store.db.prepare("SELECT * FROM amendment_jobs WHERE generation=? AND done=0 AND kind NOT IN ('amendment-extract','amendment-roster') ORDER BY priority DESC,key DESC LIMIT 1").get(x.generation);
    if(!row)break;
    await x.worker.task({...row,body:JSON.parse(row.body),amendmentJob:true});
    assert(n<99,'Discovery must settle without a relationship loop');
  }
  const targets=amendmentProcedureTargets(x.store,'2024-0318',{scope:'committee'});
  assert.deepEqual(targets.map(target=>target.listId).sort(),['AGRI-AM-773343','IMCO-AM-772127']);
  assert.equal(targets.find(target=>target.listId==='IMCO-AM-772127').committeeDocumentKind,'draft-opinion');
  for(const target of amendmentProcedureTargets(x.store,'2025-0176',{scope:'committee'})) {
    assert.equal(target.targetDocumentId,null);assert.equal(target.targetRelationship.status,'unavailable');
    assert.deepEqual(target.committees,[{code:'CJ61'}]);
  }
  assert.equal(x.calls.filter(([url])=>url==='/documents/IMCO-AM-772127').length,1);
  assert(!x.calls.some(([url])=>url==='/committee-documents/IMCO-AM-772127'));
  assert(!x.store.db.prepare("SELECT 1 FROM amendment_jobs WHERE kind='amendment-extract' AND json_extract(body,'$.listId') LIKE '%-P_-%'").get());
});

test('committee identity and selection stay list scoped across stages and leave plenary validators narrow',t=>{
  const x=setup(t);roster(x);seed(x);
  seed(x,'IMCO-AM-772127',{authors:['Martin Häusling'],number:51});
  const target={id:'A-10-2025-0153',procedureIds:['2024-0318']};
  saveAmendmentRows(x.store,x.generation,target,[{id:target.id+'-AM-51',targetDocumentId:target.id,number:51,documentDate:day,authors:[{personId:'100',status:'resolved'}],procedureIds:['2024-0318'],gaps:[]}],{complete:false});
  assert.equal(amendmentsPage(x.store).total,1);
  const page=amendmentsPage(x.store,{scope:'committee',procedure:'2024-0318',member:'100'});assert.equal(page.total,2);
  assert.equal(amendmentsPage(x.store,amendmentQuery(new URLSearchParams({scope:'committee',list:'AGRI-AM-773343',document:'AGRI-PR-773115',procedure:'2024-0318',committee:'AGRI',member:'100'}))).total,1);
  assert.equal(new Set(page.items.map(item=>item.id)).size,2);assert(page.items.every(item=>item.officialIds.length===0));
  assert.equal(amendmentById(x.store,{document:'AGRI-PR-773115',id:'committee:AGRI-AM-773343:51'}).listId,'AGRI-AM-773343');
  assert.equal(amendmentById(x.store,{document:'IMCO-PA-770204',id:'committee:AGRI-AM-773343:51'}),null);
  assert.equal(amendmentReference('eli/dl/doc/committee:AGRI-AM-773343:51'),null);
  assert.equal(committeeAmendmentReference('committee:AGRI-AM-773343:051'),null);
  assert.equal(amendmentQuery(new URLSearchParams('scope=committee&list=CJ61-AM-778402')).scope,'committee');
  assert.throws(()=>amendmentQuery(new URLSearchParams('list=CJ61-AM-778402')),error=>error.status===400);
  assert.deepEqual(committeeProcedureIds({inverse_created_a_realization_of:['https://unrelated.example/2024-0318','eli/dl/proc/2024-0318']}),['2024-0318']);
});

test('dated attribution excludes a mandate boundary and checks a conflicting tabling date independently',t=>{
  const x=setup(t);roster(x);const list=seed(x);
  const key='amendment:list:'+list.identifier;
  list.procedureEvidence=[{activityType:'COMMITTEE_TABLING_AMENDMENT',date:'2025-05-21'}];
  x.store.putSource(x.generation,key,'amendment-list',list,at);rebuildAmendmentTarget(x.worker,x.generation,list.scopeKey);
  assert.equal(amendmentsPage(x.store,{scope:'committee',member:'100'}).total,0);
  roster(x,'2025-05-21',[{id:'999',givenName:'Other',familyName:'Person'}]);rebuildAmendmentTarget(x.worker,x.generation,list.scopeKey);
  assert.equal(amendmentsPage(x.store,{scope:'committee',member:'100'}).total,0);
  roster(x,'2025-05-21');rebuildAmendmentTarget(x.worker,x.generation,list.scopeKey);
  assert.equal(amendmentsPage(x.store,{scope:'committee',member:'100'}).total,1);
  assert.equal(amendmentContributors(x.store,{procedures:['2024-0318'],asOf:day}).items.length,0,'Later tabling is outside a historical sitting');
  list.procedureEvidence.push({activityType:'COMMITTEE_TABLING_AMENDMENT',date:'2025-05-22'});
  x.store.putSource(x.generation,key,'amendment-list',list,at);rebuildAmendmentTarget(x.worker,x.generation,list.scopeKey);
  assert.equal(amendmentsPage(x.store,{scope:'committee',member:'100'}).total,0);
});

test('exact dossier contributors are discovered before agenda people, respect historical cutoffs and remain read only',async t=>{
  const x=setup(t);roster(x);seed(x);roster(x,'2025-04-11');seed(x,'IMCO-AM-772127',{authors:['Martin Häusling'],date:'2025-04-11',number:40});
  const before=x.store.get('amendmentMutationRevision');
  x.store.db.exec('PRAGMA query_only=ON');
  const earlier=topicAmendments(x.store,[],[],{procedureIds:['2024-0318'],asOf:'2025-04-30'});
  assert.deepEqual(earlier.authorIds,['100']);assert.equal(earlier.countsByStage['100'].committee,1);assert.equal(earlier.countsByStage['100'].plenary,null);assert.equal(earlier.authorDates['100'],'2025-04-11');
  assert.equal(topicAmendments(x.store,[],[],{procedureIds:['2025-0176'],asOf:day}).authorIds.length,0);
  const work=proc('2024-0318'),reader={record:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[work]}})};
  const result=await new DossierActivity(x.store,{reader}).query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'roles'})));
  const person=result.participants.find(person=>person.id==='100');assert(person);assert.equal(person.amendmentCounts.committee,2);assert.equal(person.amendments.length,2);assert.equal(person.roles.length,0);
  const selected=await new DossierActivity(x.store,{reader}).query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'amendments',member:'100',stage:'committee',committee:'IMCO'})));
  assert.equal(selected.items.length,1);assert.equal(selected.items[0].amendment.listId,'IMCO-AM-772127');
  assert.equal(x.store.get('amendmentMutationRevision'),before);
});

test('contributor continuation and source mutation revision survive a prepared reopen',t=>{
  const x=setup(t);roster(x);seed(x);
  const revision=x.store.get('amendmentMutationRevision');seed(x,'IMCO-AM-772127',{authors:['Martin Häusling'],number:51});
  assert(x.store.get('amendmentMutationRevision')>revision);
  const first=amendmentContributors(x.store,{procedures:['2024-0318'],limit:1});assert.equal(first.next,1);
  const second=amendmentContributors(x.store,{procedures:['2024-0318'],limit:1,offset:first.next});assert.notEqual(first.items[0].id,second.items[0].id);assert.equal(second.next,null);
  x.store.release();x.store.set('committeeAmendmentIndexVersion',0);x.store.set('amendmentReadVersion','old-parser');
  x.store.db.exec('DELETE FROM amendment_contributors; DELETE FROM amendment_read_flags; DROP TRIGGER amendment_contributor_update;');
  prepareIndexes({activityDirectory:x.directory,clock:()=>Date.parse(at),log:()=>{}});
  const reopened=new ActivityStore(x.directory,{preparedOnly:true,clock:()=>Date.parse(at)});
  try {assert.equal(reopened.get('committeeAmendmentIndexVersion'),committeeAmendmentIndexVersion);assert.equal(reopened.get('amendmentReadVersion'),amendmentReadVersion);assert.equal(amendmentContributors(reopened,{procedures:['2024-0318']}).items.length,2);assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM amendment_read_flags').get().n,2);}finally{reopened.close();}
});

test('dossier contributors are read by procedure, not by scanning the generation',t=>{
  const x=setup(t);roster(x);seed(x);
  const plans=[],prepare=x.store.db.prepare.bind(x.store.db);
  t.mock.method(x.store.db,'prepare',sql=>{
    if(sql.includes('FROM amendment_contributors contributor')){const count=Math.max(...[...sql.matchAll(/\?(\d+)/g)].map(m=>Number(m[1])));plans.push(prepare('EXPLAIN QUERY PLAN '+sql).all(...[x.generation,JSON.stringify(['2024-0318']),2,0,'CJ61'].slice(0,count)).map(row=>row.detail).join('; '));}
    return prepare(sql);
  });
  assert.equal(amendmentContributors(x.store,{procedures:['2024-0318']}).items.length,1);
  amendmentContributors(x.store,{procedures:['2024-0318'],committee:'CJ61'});
  assert.equal(plans.length,2);
  for(const plan of plans){assert.match(plan,/SEARCH contributor USING (?:COVERING )?INDEX \S+ \(generation=\? AND procedure_id=\?/);assert.doesNotMatch(plan,/amendment_contributor_identity/);}
});

test('existing indexes gain the contributor identity index without replaying amendments',t=>{
  const x=setup(t);roster(x);seed(x);
  const plan=store=>store.db.prepare("EXPLAIN QUERY PLAN DELETE FROM amendment_contributors WHERE generation=1 AND amendment_id='x'").all().map(row=>row.detail).join(' ');
  x.store.release();x.store.db.exec("DROP INDEX amendment_contributor_identity; DELETE FROM meta WHERE key='amendmentContributorIdentityIndexVersion';");
  assert.doesNotMatch(plan(x.store),/amendment_contributor_identity/);
  const revision=x.store.get('amendmentMutationRevision'),contributors=x.store.db.prepare('SELECT COUNT(*) n FROM amendment_contributors').get().n;
  prepareIndexes({activityDirectory:x.directory,clock:()=>Date.parse(at),log:()=>{}});
  const reopened=new ActivityStore(x.directory,{preparedOnly:true,clock:()=>Date.parse(at)});
  try {
    assert.match(plan(reopened),/amendment_contributor_identity/);
    assert.equal(reopened.get('amendmentMutationRevision'),revision);
    assert.equal(reopened.db.prepare('SELECT COUNT(*) n FROM amendment_contributors').get().n,contributors);
  } finally {reopened.db.close();}
});

test('a partly built generation is neither adopted nor read as an amendment snapshot',t=>{
  const x=setup(t);roster(x);seed(x);
  const active=amendmentGeneration(x.store),partial=active+7;
  x.store.db.prepare('INSERT INTO amendments SELECT ?,id,target,date,outcome,body FROM amendments WHERE generation=? LIMIT 1').run(partial,active);
  x.store.db.exec('DELETE FROM amendment_targets');
  assert.equal(amendmentGeneration(x.store),partial);
  x.store.set('generationBegin',{generation:partial,active});
  assert.equal(amendmentGeneration(x.store),active);
  // An older image that ignores the marker keeps later generations visible.
  x.store.db.prepare('INSERT INTO amendments SELECT ?,id,target,date,outcome,body FROM amendments WHERE generation=? LIMIT 1').run(partial+1,active);
  assert.equal(amendmentGeneration(x.store),partial+1);
});

test('competing distributions, conflicting targets and exact joint source links stay explicit',t=>{
  const x=setup(t),work=doc('AGRI-AM-773343');
  work.is_realized_by.push(structuredClone(work.is_realized_by[0]));
  prepareCommitteeList(x.worker,x.generation,work,at,'/documents/'+work.identifier,{rebuild:rebuildAmendmentTarget});
  assert.equal(currentDocxDescriptor(x.store.source(x.generation,'amendment:list:'+work.identifier).work),null);
  assert.equal(committeeTargetRelationship(work,['IMCO-PA-770204']).status,'conflicting');
  assert.equal(humanSourceUrl('https://data.europarl.europa.eu/distribution/reds_iCmDoc_Amd/CJ61-AM-778402/CJ61-AM-778402_fr.docx'),'https://www.europarl.europa.eu/doceo/document/CJ61-AM-778402_FR.html');
  assert.equal(humanSourceUrl('https://data.europarl.europa.eu/api/v2/documents/CJ61-AM-778402'),'https://www.europarl.europa.eu/doceo/document/CJ61-AM-778402_EN.html');
  assert.equal(documentDetailEndpoint('/committee-documents/CJ61-AM-778402'),'/documents/CJ61-AM-778402');
  enqueueAmendment(x.store,x.generation,'/documents/CJ61-AM-778402','document',{endpoint:'/documents/CJ61-AM-778402'},105);
  assert(documentRouteOwned(x.store,x.generation,'/committee-documents/CJ61-AM-778402',documentRouteDeferredOwners(x.store,x.generation)));
});

test('committee context selects an exact internal list/number and retains the actual wording baseline',async t=>{
  const x=setup(t);roster(x);const list=seed(x);
  const query=documentContextQuery('AGRI-PR-773115',new URLSearchParams({scope:'committee',amendment:'committee:AGRI-AM-773343:51',list:'AGRI-AM-773343',body:'0'}));
  const reader=new DocumentContext({request:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[doc(endpoint.split('/').at(-1))]}}),download:async()=>assert.fail('Indexed wording must be reused')});
  const result=await reader.query(query,{store:x.store});assert.equal(result.amendment.basis,'index');assert.equal(result.amendment.variants[0].listId,list.identifier);assert.equal(result.target.status,'not-requested');
  const targetless=documentContextQuery('CJ61-AM-778402',new URLSearchParams({amendment:'committee:CJ61-AM-778402:1',list:'CJ61-AM-778402',body:'0'}));assert.equal(targetless.id,'CJ61-AM-778402');
  assert.throws(()=>documentContextQuery('CJ61-AM-778402',new URLSearchParams({amendment:'committee:CJ61-AM-779431:1'})));
  assert.throws(()=>documentContextQuery('AGRI-PR-773115',new URLSearchParams('adopted=1')));
  const wrongTerm=new DocumentContext({request:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[{...doc('AGRI-PR-773115'),parliamentary_term:'org/ep-9'}]}})});
  await assert.rejects(wrongTerm.query(query),error=>error.code==='invalid_document_source');
});

test('an exact agenda discovers newly checked amendment-only people in the same generation and keeps their amendment date',async t=>{
  const x=setup(t),sitting='MTG-PL-2025-05-22',topic=sitting+'-OJ-ITM-D-1',container=sitting+'-TF-01';
  x.store.setMembers([{id:'100',firstName:'Martin',lastName:'Häusling'}]);
  const meeting={id:'eli/dl/event/'+sitting,activity_id:sitting,activity_date:'2025-05-22',had_activity_type:'def/ep-activities/PLENARY_SITTING',was_scheduled_in:['eli/dl/event/'+container]};
  const agenda=[{id:'eli/dl/event/'+container,had_activity_type:'def/ep-activities/MEETING_PART',activity_id:container,consists_of:['eli/dl/event/'+topic]},
    {id:'eli/dl/event/'+topic,activity_id:topic,activity_date:'2025-05-22',had_activity_type:'def/ep-activities/PLENARY_DEBATE',activity_label:{en:'Public dossier'},inverse_was_scheduled_in:['eli/dl/proc/2024-0318']}];
  const work=projectProcedure(proc('2024-0318'));x.store.putSource(x.generation,'/procedures/2024-0318','procedure',work,at);
  const calls=[],service=createInsights(x.store,{clock:()=>Date.parse(at),viewCache:{directory:path.join(x.directory,'views')},loadMetadata:async()=>new Map(),request:yearCatalogue(async(endpoint,params)=>{
    calls.push(endpoint);assert(endpoint==='/meetings'||endpoint.endsWith('/foreseen-activities'));
    return {url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:Date.parse(at),payload:{data:endpoint==='/meetings'?params.offset===0?[meeting]:[]:agenda}};
  })});
  const query=new URLSearchParams({sitting,topic});
  const before=await service.query('legislation',query);assert.equal(before.detail.people.length,0);
  roster(x);seed(x);const revision=x.store.get('amendmentMutationRevision');
  x.store.db.exec('PRAGMA query_only=ON');
  const after=await service.query('legislation',query);
  assert.equal(after.coverage.servingGeneration,before.coverage.servingGeneration);
  assert.equal(after.detail.people.length,1);assert.equal(after.detail.people[0].id,'100');
  assert.equal(after.detail.amendments.authorDates['100'],day);assert.equal(after.detail.amendments.countsByStage['100'].committee,1);
  assert.equal(after.detail.speeches.length,0);assert.equal(x.store.get('amendmentMutationRevision'),revision);
  assert(!calls.some(endpoint=>endpoint.includes('/documents/')||endpoint.includes('/meps/')));
});

test('bounded backfill resumes after queue saturation and does not reset another document owner',async t=>{
  const x=setup(t),work=projectProcedure(proc('2024-0318'));delete work.committeeProjectionVersion;
  x.store.putSource(x.generation,'/procedures/2024-0318','procedure',work,at);
  prepareCommitteeAmendments(x.worker,x.generation);
  const row=x.store.db.prepare("SELECT * FROM amendment_jobs WHERE kind='amendment-committee-prepare'").get(),task={...row,body:JSON.parse(row.body),amendmentJob:true};
  for(let n=0;n<199;n++)x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)').run(x.generation,'occupied:'+n,'amendment-extract','{}',1);
  await amendmentTask(x.worker,task);
  assert.equal(JSON.parse(x.store.db.prepare('SELECT body FROM amendment_jobs WHERE key=?').get(task.key).body).afterKey,'');
  x.store.db.prepare('DELETE FROM amendment_jobs WHERE key=?').run('occupied:0');
  await amendmentTask(x.worker,task);
  assert(x.store.db.prepare("SELECT 1 FROM amendment_jobs WHERE key='/procedures/2024-0318'").get());
  assert.equal(x.store.db.prepare('SELECT done FROM amendment_jobs WHERE key=?').get(task.key).done,1);
  x.store.enqueue(x.generation,'/documents/AGRI-AM-773343','document',{endpoint:'/documents/AGRI-AM-773343'},103);
  x.store.db.prepare("UPDATE tasks SET attempts=2,retry_at=12345 WHERE key='/documents/AGRI-AM-773343'").run();
  assert(documentRouteOwned(x.store,x.generation,'/documents/AGRI-AM-773343',documentRouteDeferredOwners(x.store,x.generation)));
  assert.deepEqual({...x.store.db.prepare("SELECT attempts,retry_at FROM tasks WHERE key='/documents/AGRI-AM-773343'").get()},{attempts:2,retry_at:12345});
});

for(const mode of ['preparation','discovery'])for(const phase of ['published','new-cycle']) {
  test(`committee ${mode} yields a full queue to its dependencies in ${phase}`,async t=>{
    const x=setup(t);let now=Date.parse(at);x.store.clock=x.worker.clock=()=>now;
    if(mode==='preparation')for(let n=1;n<=201;n++) {
      const id='2025-'+String(n).padStart(4,'0'),work=projectProcedure({id:'eli/dl/proc/'+id,process_id:id,consists_of:[]});
      delete work.committeeProjectionVersion;
      x.store.putSource(x.generation,'/procedures/'+id,'procedure',work,at);
    }else {
      const work=projectProcedure({id:'eli/dl/proc/2024-0318',process_id:'2024-0318',created_a_realization_of:Array.from({length:201},(_,n)=>'eli/dl/doc/AGRI-PR-'+(900000+n))});
      x.store.putSource(x.generation,'/procedures/2024-0318','procedure',work,at);
    }
    x.store.publish(x.generation);
    if(phase==='new-cycle')x.generation=x.store.beginCycle().generation;
    const fetched=[];
    x.worker.fetchRecord=async endpoint=>{
      fetched.push(endpoint);const id=endpoint.split('/').at(-1);
      const work=endpoint.startsWith('/procedures/')?{id:'eli/dl/proc/'+id,process_id:id,consists_of:[]}:
        {id:'eli/dl/doc/'+id,identifier:id,document_date:day,work_type:'def/ep-document-types/REPORT_PARLIAMENTARY_COMMITTEE_DRAFT',parliamentary_term:'org/ep-10',inverse_foresees_change_of:[]};
      return {payload:{data:[work]},fetchedAt:at};
    };
    prepareCommitteeAmendments(x.worker,x.generation);
    const choose=()=>{
      const core=x.store.nextTask(x.generation),amendment=nextAmendmentTask(x.store,x.generation);
      return amendment&&(!core||amendment.priority>core.priority)?amendment:core;
    };
    const checkpoint=()=>{if(phase==='published'||x.store.source(x.generation,'amendment:continuations'))x.worker.checkpointContinuations(x.generation,{includeCore:phase==='published'});};
    let blocked;
    for(let n=0;n<80;n++) {
      const task=choose();assert(task);
      const before=JSON.stringify(task.body);
      await x.worker.task(task);
      const saved=x.store.db.prepare('SELECT * FROM amendment_jobs WHERE generation=? AND key=?').get(x.generation,task.key);
      const count=x.store.db.prepare('SELECT COUNT(*) n FROM amendment_jobs WHERE generation=?').get(x.generation).n;
      assert(count<=200,'Normal admission must preserve the queue cap');
      if(count===200&&saved?.done===0&&(saved.retry_at>now||saved.body===before)) {blocked=saved;checkpoint();break;}
      checkpoint();
    }
    assert(blocked,'Normal admission must reach capacity');
    assert.equal(blocked.kind,'amendment-committee-'+(mode==='preparation'?'prepare':'discover'));
    assert.equal(blocked.retry_at,now+60_000,'The producer must yield instead of selecting itself again');
    assert.equal(blocked.attempts,0);assert.equal(blocked.error,null);
    assert.equal(fetched.length,0);
    assert(['document','procedure'].includes(choose().kind),'A lower-priority dependency can now run');
    let drained=0;
    // Procedure dependencies also dispatch a local declared-debate check.
    for(let task;(task=choose());) {assert(drained++<500);await x.worker.task(task);checkpoint();}
    assert.equal(fetched.length,199);
    assert.equal(x.store.db.prepare('SELECT body FROM amendment_jobs WHERE generation=? AND key=?').get(x.generation,blocked.key).body,blocked.body,'Draining dependencies must not advance the blocked producer cursor');
    now+=60_000;assert(x.store.renew());
    assert.equal(choose().key,blocked.key);
    for(let n=0,task;(task=choose());n++) {assert(n<30);await x.worker.task(task);checkpoint();}
    assert.equal(fetched.length,201,'All dependencies finish through ordinary dispatch without manual deletion');
    assert(!choose(),'No due dependency or producer remains');
    assert.equal(x.store.source(x.generation,'committee:preparation').work.version,1);
  });
}

test('blocked committee producers cannot outlast their delay and starve the dependencies behind them',async t=>{
  const x=setup(t);let now=Date.parse(at);x.store.clock=x.worker.clock=()=>now;
  const insert=x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)');
  for(let n=0;n<80;n++)insert.run(x.generation,'amendment:committee-discover:'+n,'amendment-committee-discover',JSON.stringify({endpoint:'/procedures/2024-0318',references:[{id:'AGRI-PR-'+(900000+n)}],offset:0,procedureIds:['2024-0318'],source:{}}),105);
  for(let n=0;n<120;n++)insert.run(x.generation,'/procedures/waiting-'+n,'procedure','{}',103);
  // Each turn costs a second, so one round of 80 producers exceeds their 60-second delay.
  for(let n=0;n<200;n++) {
    const task=nextAmendmentTask(x.store,x.generation);assert(task);
    if(task.kind==='procedure')return;
    await x.worker.task(task);now+=1000;assert(x.store.renew());
  }
  assert.fail('No dependency ran in 200 turns');
});

// Repeats what a production run does with the amendment queue, a minute apart,
// until nothing is pending or due.
function steppedClock(x) {
  let now=Date.parse(at),monotonic=0;x.store.clock=x.worker.clock=()=>now;x.worker.monotonic=()=>monotonic;x.worker.runDeadline=Infinity;
  x.advance=ms=>{for(let left=ms;left>0;left-=60_000){const step=Math.min(left,60_000);now+=step;monotonic+=step;assert(x.store.renew());}};
}
async function drain(x) {
  const count=where=>x.store.db.prepare('SELECT COUNT(*) n FROM amendment_jobs WHERE generation=?'+where).get(x.generation).n;
  let rounds=0;
  for(;rounds<60&&(count(' AND done=0')||committeePreparationDue(x.store,x.generation)||amendmentParserUpgradeDue(x.store,x.generation));rounds++) {
    prepareAmendmentParserUpgrade(x.worker,x.generation);prepareCommitteeAmendments(x.worker,x.generation);
    for(let task,turns=0;(task=nextAmendmentTask(x.store,x.generation));) {
      assert(turns++<2000,'A run must not spin on jobs that cannot advance');
      await x.worker.task(task);x.worker.checkpointContinuations(x.generation,{includeCore:false});
      assert(count('')<=216,'The queue stays bounded');
      assert(count(" AND kind LIKE 'amendment-committee-%'")<=200,'Waiting jobs never take follow-up slots');
    }
    x.advance(60_000);
  }
  assert(rounds<60,'Draining ends');assert.equal(count(' AND done=0'),0,'No job is left waiting');
}
const exactDocument=(id,work)=>({id:'eli/dl/doc/'+id,identifier:id,document_date:day,parliamentary_term:'org/ep-10',work_type:'def/ep-document-types/'+(id.startsWith('AGRI-PR-')?'REPORT_PARLIAMENTARY_COMMITTEE_DRAFT':'AMENDMENT_LIST'),...work});

test('a queue already full of waiting committee jobs drains, stays bounded and lets the parser upgrade finish',async t=>{
  const x=setup(t);steppedClock(x);
  roster(x);const list=seed(x),listKey='amendment:list:'+list.identifier;
  x.store.putSource(x.generation,listKey,'amendment-list',{...list,extraction:{...list.extraction,parserVersion:'10'}},at);x.store.db.exec('DELETE FROM amendment_jobs');
  // Forty missing drafts exceed the follow-up slots, and each names a list whose
  // own discovery leads back to the draft.
  const insert=x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)'),drafts=Array.from({length:40},(_,n)=>'AGRI-PR-'+(900000+n));
  for(let n=0;n<200;n++)insert.run(x.generation,'amendment:committee-discover:/procedures/2024-0318:'+n,'amendment-committee-discover',
    JSON.stringify({endpoint:'/procedures/2024-0318',references:[0,1,2].map(part=>({id:drafts[(n+part*13)%40]})),offset:0,procedureIds:['2024-0318'],source:{}}),105);
  // The saved reserve must still find its way into a queue above its usual cap.
  const reserved=Array.from({length:5},(_,n)=>'AGRI-PR-'+(950000+n));
  x.store.putSource(x.generation,'amendment:continuations','amendment-continuations',{tasks:reserved.map(id=>({key:'/committee-documents/'+id,kind:'document',body:JSON.stringify({endpoint:'/committee-documents/'+id}),priority:103,attempts:0,retry_at:0,error:null}))},at);
  const fetched=[];
  x.worker.fetchRecord=async endpoint=>{
    const id=endpoint.split('/').at(-1),number=id.slice(-6);fetched.push(id);
    if(endpoint.startsWith('/procedures/'))return {payload:{data:[{id:'eli/dl/proc/'+id,process_id:id,consists_of:[]}]},fetchedAt:at};
    return {payload:{data:[exactDocument(id,id.startsWith('AGRI-PR-')?{inverse_foresees_change_of:['eli/dl/doc/AGRI-AM-'+number]}:{foresees_change_of:['eli/dl/doc/AGRI-PR-'+number]})]},fetchedAt:at};
  };
  await drain(x);
  for(const id of [...drafts,...reserved].flatMap(id=>[id,id.replace('-PR-','-AM-')]))assert.equal(fetched.filter(value=>value===id).length,1,id);
  assert.equal(committeePreparationDue(x.store,x.generation),false,'Every refused discovery has been repeated');
  assert.equal(x.store.source(x.generation,listKey).work.extraction.parserVersion,AMENDMENT_EXTRACTION_VERSION);
  assert.equal(amendmentParserUpgradeDue(x.store,x.generation),false);
});

test('a parser upgrade checks committee lists without a file once, even behind a full queue',async t=>{
  const x=setup(t);steppedClock(x);roster(x);
  // More lists than follow-up slots. The source omits the files of the first
  // half, declares none for the rest, and has refused one list before.
  const lists=Array.from({length:40},(_,n)=>'AGRI-AM-'+(960000+n)),refused=lists[5],work=(id,n)=>exactDocument(id,{foresees_change_of:['eli/dl/doc/'+id.replace('-AM-','-PR-')],...(n<20?{}:{is_realized_by:[]})});
  for(const [n,id] of lists.entries()) {
    prepareCommitteeList(x.worker,x.generation,work(id,n),at,'/documents/'+id);
    const saved=x.store.source(x.generation,'amendment:list:'+id).work;assert(saved,id);
    x.store.putSource(x.generation,'amendment:list:'+id,'amendment-list',{...saved,extraction:{amendments:[],gaps:[],language:'en',fetchedAt:at,parserVersion:'10'}},at);
  }
  x.store.db.prepare('INSERT INTO refresh_gaps(generation,key,kind,body,error) VALUES (?,?,?,?,?)').run(x.generation,'/documents/'+refused,'document','{}','Not found.');
  x.store.db.exec('DELETE FROM amendment_jobs');
  const insert=x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)');
  for(let n=0;n<200;n++)insert.run(x.generation,'amendment:committee-discover:/procedures/2024-0318:'+n,'amendment-committee-discover',JSON.stringify({endpoint:'/procedures/2024-0318',references:[{id:'AGRI-PR-'+(900000+n%40)}],offset:0,procedureIds:['2024-0318'],source:{}}),105);
  let fetched=[];
  x.worker.fetchRecord=async endpoint=>{
    const id=endpoint.split('/').at(-1),n=lists.indexOf(id);if(n>=0)fetched.push(id);
    if(endpoint.startsWith('/procedures/'))return {payload:{data:[{id:'eli/dl/proc/'+id,process_id:id,consists_of:[]}]},fetchedAt:at};
    return {payload:{data:[n<0?exactDocument(id,{}):work(id,n)]},fetchedAt:new Date(x.store.clock()).toISOString()};
  };
  await drain(x);
  const checkable=lists.filter(id=>id!==refused);
  assert.deepEqual(fetched.sort(),checkable);
  assert.equal(x.store.source(x.generation,'amendment:list:'+lists[0]).work.extraction.parserVersion,'10','Retained wording survives the check');
  // The daily preparation rewrites every list from its saved document. Only
  // omitted files are worth asking for again.
  x.advance(86400000);fetched=[];await drain(x);
  assert.deepEqual([...new Set(fetched)].sort(),checkable.filter(id=>lists.indexOf(id)<20));
  assert.equal(fetched.length,19);
});

test('only a fresh answer about the same evidence counts as a check of a committee list',async t=>{
  const x=setup(t);steppedClock(x);roster(x);
  const id='AGRI-AM-980000',key='amendment:list:'+id,work=exactDocument(id,{is_realized_by:[]}),saved=()=>x.store.source(x.generation,key).work;
  let fetched=0;x.worker.fetchRecord=async endpoint=>{assert.equal(endpoint,'/documents/'+id);fetched++;return {payload:{data:[work]},fetchedAt:at};};
  const prepare=fetchedAt=>prepareCommitteeList(x.worker,x.generation,work,fetchedAt,'/documents/'+id);
  prepare(at);x.store.putSource(x.generation,key,'amendment-list',{...saved(),extraction:{amendments:[],gaps:[],language:'en',fetchedAt:at,parserVersion:'10'}},at);
  // Preparing the list from its saved document says nothing new about the source.
  prepare(at);assert.equal(saved().parserMetadataObservation,undefined);
  await drain(x);assert.equal(fetched,1);assert.equal(saved().parserMetadataObservation.retryAt,null);
  prepare(at);await drain(x);assert.equal(fetched,1);
  prepare('2026-10-31T08:40:00.000Z');await drain(x);assert.equal(fetched,2);
});

test('a dossier reaches a list whose repeated discovery had no room',async t=>{
  const x=setup(t);steppedClock(x);roster(x);
  const draft='AGRI-PR-970000',list='AGRI-AM-970000',procedure='2024-0318',works={[draft]:exactDocument(draft,{inverse_foresees_change_of:['eli/dl/doc/'+list]}),[list]:exactDocument(list,{foresees_change_of:['eli/dl/doc/'+draft]})};
  x.worker.fetchRecord=async endpoint=>{const id=endpoint.split('/').at(-1);assert(works[id],endpoint);return {payload:{data:[works[id]]},fetchedAt:at};};
  for(const id of [draft,list])await x.worker.task({generation:x.generation,key:endpointOf(id),kind:'document',body:{endpoint:endpointOf(id)}});
  await drain(x);
  assert.deepEqual(x.store.source(x.generation,'amendment:list:'+list).work.procedureIds,[]);
  // Today's preparation is done, and waiting jobs leave no room for the draft's own discovery.
  x.store.db.exec('DELETE FROM amendment_jobs');
  const insert=x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)');
  for(let n=0;n<200;n++)insert.run(x.generation,'amendment:committee-discover:'+n,'amendment-committee-discover',JSON.stringify({endpoint:'/procedures/'+procedure,references:[{id:draft}],offset:0,procedureIds:[procedure],source:{}}),105);
  await x.worker.task(nextAmendmentTask(x.store,x.generation));
  assert(x.store.get('committeeDiscoveryPending'),'The refused discovery is recorded');
  await drain(x);
  assert.deepEqual(x.store.source(x.generation,'amendment:list:'+list).work.procedureIds,[procedure]);
});

test('jobs waiting for a shared rebuild cannot fill the queue against it',async t=>{
  const x=setup(t);let now=Date.parse(at);x.store.clock=x.worker.clock=()=>now;
  x.store.db.prepare('INSERT OR REPLACE INTO amendment_dependency_bootstrap VALUES (?,?,?,1)').run(x.generation,'lists','');
  const insert=x.store.db.prepare('INSERT INTO amendment_jobs(generation,key,kind,body,priority) VALUES (?,?,?,?,?)');
  for(let n=1;n<=200;n++) {
    x.store.putSource(x.generation,'amendment:member:'+n,'amendment-member',{id:String(n),givenName:'Example',familyName:'Member '+n},at);
    insert.run(x.generation,'amendment:member:'+n,'amendment-member',JSON.stringify({id:String(n),targets:[],profileStored:true}),107);
  }
  for(let round=0;round<3;round++) {
    for(let task,turns=0;(task=nextAmendmentTask(x.store,x.generation));) {assert(turns++<1000);await x.worker.task(task);}
    now+=60_000;assert(x.store.renew());
  }
  assert.equal(x.store.db.prepare('SELECT COUNT(*) n FROM amendment_jobs WHERE done=0').get().n,0);
});

test('a pending parser upgrade is not searched for again on every run',t=>{
  const x=setup(t),list=seed(x);
  x.store.putSource(x.generation,'amendment:list:'+list.identifier,'amendment-list',{...list,extraction:{...list.extraction,parserVersion:'10'}},at);
  prepareAmendmentParserUpgrade(x.worker,x.generation);
  const prepare=x.store.db.prepare,scans=[];
  x.store.db.prepare=function(sql){if(sql.includes('$.extraction.parserVersion'))scans.push(sql);return prepare.call(this,sql);};
  try {prepareAmendmentParserUpgrade(x.worker,x.generation);}finally {delete x.store.db.prepare;}
  assert.deepEqual(scans,[]);assert.equal(amendmentParserUpgradeDue(x.store,x.generation),true);
});

test('an explicit cross-list revision keeps both observations and withholds combined distinct counts',t=>{
  const x=setup(t);roster(x);const first=seed(x);seed(x,'IMCO-AM-772127',{authors:['Martin Häusling'],number:51});
  first.replaces=['eli/dl/doc/IMCO-AM-772127'];x.store.putSource(x.generation,'amendment:list:'+first.identifier,'amendment-list',first,at);
  rebuildAmendmentTarget(x.worker,x.generation,first.scopeKey);
  const rows=amendmentsPage(x.store,{scope:'committee',procedure:'2024-0318'}).items;assert.equal(rows.length,2);
  assert(rows.some(row=>row.countConflict&&row.sourceVersion.revisionRelationships.replaces.length));
  const topic=topicAmendments(x.store,[],[],{procedureIds:['2024-0318'],asOf:day});
  assert.deepEqual(topic.authorIds,['100']);assert.equal(topic.countsByStage['100'].committee,null);assert.equal(topic.counts['100'],null);
  assert.equal(alternateAuthorDescriptor({scope:'committee',distributionEvidence:{descriptors:[{url:'https://data.europarl.europa.eu/distribution/example/one_fr.docx',language:'fr'},{url:'https://data.europarl.europa.eu/distribution/example/two_fr.docx',language:'fr'}]}},{sourceUrl:'https://data.europarl.europa.eu/distribution/example/el.docx',amendments:[{authors:['Δημόσιο όνομα']}]}),null);
});

test('collection reuses the existing extraction path and dated roster rebuild for a public committee list',async t=>{
  const x=setup(t),work=doc('AGRI-AM-773343');work.inverse_created_a_realization_of=['eli/dl/proc/2024-0318'];
  x.store.putSource(x.generation,'/documents/'+work.identifier,'document',work,at);
  prepareCommitteeList(x.worker,x.generation,work,at,'/documents/'+work.identifier,{rebuild:rebuildAmendmentTarget});
  roster(x);
  const task=nextAmendmentTask(x.store,x.generation);
  // Existing roster work remains owned by its ordinary task; choose only the
  // collection job here and rebuild from the retained dated observation.
  const row=x.store.db.prepare("SELECT * FROM amendment_jobs WHERE kind='amendment-extract'").get();assert(row);assert(task);
  await amendmentTask(x.worker,{...row,body:JSON.parse(row.body),amendmentJob:true});
  const [item]=amendmentsPage(x.store,{scope:'committee',list:work.identifier,member:'100'}).items;
  assert(item);assert.equal(item.id,'committee:AGRI-AM-773343:51');assert.equal(item.baseline,'commission-proposal');assert.equal(item.proposerDate,day);assert.equal(item.authors[0].personId,'100');assert.equal(item.sourceVersion.sourceHash.length,64);
  assert.equal(item.outcome,'unavailable');assert.equal(item.decisions.length,0);
  const reader=new DocumentContext({request:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[doc(endpoint.split('/').at(-1))]}}),download:async()=>assert.fail('Reuse indexed wording')});
  const query=documentContextQuery(item.targetDocumentId,new URLSearchParams({amendment:item.id,list:item.listId,'wording-lang':'en',body:'0'}));
  const context=await reader.query(query,{store:x.store}),selected=context.amendment.variants.find(row=>row.language==='en');
  assert.equal(context.amendment.basis,'index');assert.equal(selected.source.contentHash,item.sourceVersion.sourceHash);
  assert.equal(selected.source.url,item.wordingSource.url);assert.equal(selected.source.sourceVersion.byteSize,item.sourceVersion.sourceDescriptor.byteSize);
  for(const mutate of [row=>row.sourceVersion.sourceDescriptor.url+='-other',row=>row.sourceVersion.sourceDescriptor.language='fr',row=>row.sourceFreshness.status='pending',row=>row.sourceVersion.sourceHash='unknown',row=>row.wordingRetained=true,row=>row.recordRetained=true,row=>delete row.sourceVersion.notesComplete]){
    const wrong=structuredClone(item);mutate(wrong);
    const projected=await reader.amendment(query,wrong,{},[],()=>assert.fail('No source read'),null);
    assert.equal(projected.variants[0].source.contentHash,undefined,'an unbound stored hash is never promoted');
  }
  const conflicting=structuredClone(item);conflicting.wordingSource.contentHash='f'.repeat(64);
  assert.equal((await reader.amendment(query,conflicting,{},[],()=>assert.fail('No source read'),null)).variants[0].source.contentHashConflict,true);
  const noted=structuredClone(item);noted.sourceVersion.notesComplete=false;
  assert.equal((await reader.amendment(query,noted,{},[],()=>assert.fail('No source read'),null)).variants[0].source.notesComplete,false);
  let reads=0;
  const comparison=new AmendmentFinalText({context:{query:async()=>context},request:async()=>{reads++;throw Object.assign(new Error('metadata probe'),{code:'metadata-probe'});}});
  assert((await comparison.query(query,{store:x.store})).gaps.includes('metadata-probe'));assert.equal(reads,1,'indexed wording passes the source-proof guard');
  selected.source.contentHashConflict=true;
  assert((await comparison.query(query,{store:x.store})).gaps.includes('selected-wording-source-unverified'));assert.equal(reads,1);
});

test('tabling-day roster completion rebuilds the list and retains mandate proof for dossier reads',async t=>{
  const x=setup(t),tabling='2025-05-21';roster(x);seed(x);
  const key='amendment:list:AGRI-AM-773343',list=x.store.source(x.generation,key).work;
  list.procedureEvidence=[{activityType:'COMMITTEE_TABLING_AMENDMENT',date:tabling}];
  x.store.putSource(x.generation,key,'amendment-list',list,at);rebuildAmendmentTarget(x.worker,x.generation,list.scopeKey);
  assert.equal(amendmentsPage(x.store,{scope:'committee',member:'100'}).total,0);
  const rosterKey='amendment:roster:'+tabling;
  enqueueAmendment(x.store,x.generation,rosterKey,'amendment-roster',{date:tabling,offset:0,members:[],sources:[],listing:{date:tabling,offset:1,listedAt:at,members:[{id:'100',givenName:'Martin',familyName:'Häusling'}],sources:[{url:'https://data.europarl.europa.eu/api/v2/meps/show-current?mandate-date='+tabling,fetchedAt:at}]}},114,true);
  const row=x.store.db.prepare('SELECT * FROM amendment_jobs WHERE generation=? AND key=?').get(x.generation,rosterKey);
  x.worker.fetchRecord=async endpoint=>{assert.equal(endpoint,'/meps');return {payload:{data:[{identifier:'100'}]},fetchedAt:at};};
  await amendmentTask(x.worker,{...row,body:JSON.parse(row.body),amendmentJob:true});
  const item=amendmentsPage(x.store,{scope:'committee',member:'100'}).items[0];assert(item,'ordinary roster completion triggers attribution');
  const periods=item.authors[0].evidence.flatMap(proof=>proof.mandates||[]);
  assert(periods.some(period=>period.start===day&&period.end===day));assert(periods.some(period=>period.start===tabling&&period.end===tabling));
  assert(!periods.some(period=>period.start===day&&period.end===tabling),'separate observations do not create an interval');
  const work=proc('2024-0318');work.had_participation=[];
  work.consists_of=work.consists_of.filter(event=>event.had_activity_type.endsWith('/COMMITTEE_TABLING_AMENDMENT')).map(event=>({...event,activity_date:tabling}));
  const reader={record:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[work]}})};
  const dossier=await new DossierActivity(x.store,{reader}).query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'amendments',member:'100',stage:'committee'})));
  assert.equal(dossier.items.length,1);assert.equal(dossier.items[0].tabling.date,tabling);
});

function signedRows(x,listId,n=1) {
  const key='committee:'+listId,procedureIds=['2024-0318'],from={url:'https://data.europarl.europa.eu/api/v2/documents/'+listId,fetchedAt:at,language:null};
  saveAmendmentRows(x.store,x.generation,{id:key,listId,scope:'committee',procedureIds,committees:[{code:'AGRI'}],committeeProjectionVersion:1,sources:[from]},Array.from({length:n},(_,i)=>({id:key+':'+(i+1),number:i+1,listId,scope:'committee',procedureIds,targetDocumentId:null,documentDate:day,textParserVersion:AMENDMENT_EXTRACTION_VERSION,authors:[{name:'Published member',personId:'100',status:'resolved'}],proposerSource:from,gaps:[]})),{complete:false,proposerComplete:true});
}
test('participant amendment evidence continues through existing offset/target cursors without dropping list-scoped IDs',async t=>{
  const x=setup(t);for(let i=0;i<5;i++)signedRows(x,'AGRI-AM-'+(900000+i),401);
  const work={...proc('2024-0318'),consists_of:[]},reader={record:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[work]}})},service=new DossierActivity(x.store,{reader});
  x.store.db.exec('PRAGMA query_only=ON');
  const first=await service.query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'roles'})));
  assert.deepEqual(first.pagination.next,{offset:2000,targetOffset:0});assert.equal(first.participants[0].amendments.length,2000);
  assert(first.participantCoverage.uncheckedTargets.every(id=>/^AGRI-AM-\d+$/.test(id)));
  const second=await service.query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'roles',offset:String(first.pagination.next.offset),'target-offset':'0'})));
  assert.equal(second.participants[0].amendments.length,5);assert.equal(second.pagination.next,null);
  assert.equal(new Set([...first.participants[0].amendments,...second.participants[0].amendments].map(item=>item.id)).size,2005);
  assert.equal(second.participantCoverage.retryable,false);
});
test('dossier people carry compact evidence, exact-count flags and exact totals, and a former member keeps their held name',async t=>{
  const x=setup(t);signedRows(x,'AGRI-AM-900000',3);signedRows(x,'AGRI-AM-900001',2);
  x.store.putSource(x.generation,'amendment:member:555',"amendment-member",{id:'555',givenName:'Former',familyName:'Member'},at);
  x.store.putSource(x.generation,'demographic:profile:556',"demographic-profile",{id:'556',kind:'profile',label:'Held PROFILE'},at);
  const person=id=>['person/'+id];
  const work={...proc('2024-0318'),consists_of:[],had_participation:[{id:'p1',had_participant_person:person(555),participation_role:'def/ep-roles/RAPPORTEUR',participation_in_name_of:'org/AGRI',politicalGroup:'org/PPE'},{id:'p2',had_participant_person:person(556),participation_role:'def/ep-roles/RAPPORTEUR_SHADOW'},{id:'p3',had_participant_person:person(557),participation_role:'def/ep-roles/RAPPORTEUR_SHADOW'}]},reader={record:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[work]}})},service=new DossierActivity(x.store,{reader});
  const roles=await service.query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'roles'})));
  const byId=new Map(roles.participants.map(row=>[row.id,row]));
  assert.equal(byId.get('555').name,'Former Member');assert.equal(byId.get('556').name,'Held PROFILE');assert.equal(byId.get('557').name,null);
  assert.equal(byId.get('555').roles[0].group,'PPE');
  for(const item of byId.get('100').amendments)assert.deepEqual(Object.keys(item).sort(),['id','scope']);
  assert.equal(byId.get('100').amendmentCounts.committee,5);
  assert.equal(roles.participantCoverage.sources.length,new Set(roles.participantCoverage.sources.map(row=>JSON.stringify([row.url,row.fetchedAt]))).size);
  assert.equal(roles.amendmentCountComplete.committee,true);assert.equal(roles.amendmentCountComplete.plenary,true);
  const total=extra=>service.query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'amendments',member:'100',...extra})));
  assert.equal((await total({})).coverage.total,5);assert.equal((await total({stage:'committee'})).coverage.total,5);assert.equal((await total({stage:'plenary'})).coverage.total,0);
  saveAmendmentRows(x.store,x.generation,{id:'committee:AGRI-AM-900001',listId:'AGRI-AM-900001',scope:'committee',procedureIds:['2024-0318'],committees:[{code:'AGRI'}],committeeProjectionVersion:1,sources:[{url:'https://data.europarl.europa.eu/api/v2/documents/AGRI-AM-900001',fetchedAt:at,language:null}]},[{id:'committee:AGRI-AM-900001:1',number:1,listId:'AGRI-AM-900001',scope:'committee',procedureIds:['2024-0318'],targetDocumentId:null,documentDate:day,textParserVersion:AMENDMENT_EXTRACTION_VERSION,countConflict:true,authors:[{name:'Published member',personId:'100',status:'resolved'}],proposerDate:day,gaps:[]}],{complete:false,proposerComplete:false});
  const conflicted=await total({});assert.equal(conflicted.coverage.total,null,'a disputed count makes the total unknown');
  const partial=await service.query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'roles'})));assert.equal(partial.amendmentCountComplete.committee,false);
});
test('list-specific dossier continuation reaches a target after the first 24 lists, including missing draft targets',async t=>{
  const x=setup(t);for(let i=0;i<25;i++)signedRows(x,'AGRI-AM-'+(900000+i));
  const work=proc('2024-0318'),reader={record:async endpoint=>({url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data:[work]}})};
  const result=await new DossierActivity(x.store,{reader}).query(dossierActivityQuery(new URLSearchParams({reference:work.label,section:'amendments',member:'100',stage:'committee','target-offset':'24'})));
  assert.equal(result.checkedTarget,'AGRI-AM-900024');assert.equal(result.items.length,1);assert.equal(result.items[0].amendment.targetDocumentId,null);assert.equal(result.pagination.next,null);
});

test('a committee parser upgrade withholds a dropped old amendment without hiding surviving wording',async t=>{
  const x=setup(t),id='AGRI-AM-773343',saved=seed(x,id);roster(x);
  const first={...saved.extraction.amendments[0],originalText:'Old wording 51'},second={...first,number:52,originalText:'Old wording 52'};
  saved.extraction={...saved.extraction,parserVersion:'20',previousParserVersion:'19',amendments:[first,second]};
  x.store.putSource(x.generation,'amendment:list:'+id,'amendment-list',saved,at);
  rebuildAmendmentTarget(x.worker,x.generation,saved.scopeKey);
  const get=number=>amendmentById(x.store,{document:saved.targetDocumentId,id:'committee:'+id+':'+number});
  assert.equal(get(51).originalText,'Old wording 51');assert.equal(get(52).originalText,'Old wording 52');
  const job=x.store.db.prepare("SELECT * FROM amendment_jobs WHERE kind='amendment-extract' AND json_extract(body,'$.listId')=?").get(id);assert(job);
  await amendmentTask(x.worker,{...job,body:JSON.parse(job.body),amendmentJob:true});
  const extraction=x.store.source(x.generation,'amendment:list:'+id).work.extraction;
  assert.equal(extraction.parserVersion,AMENDMENT_EXTRACTION_VERSION);assert.equal(extraction.previousParserVersion,'20');
  assert.deepEqual(extraction.amendments.map(a=>a.number),[51]);
  for(const read of [()=>get(52),()=>amendmentsPage(x.store,{scope:'committee',list:id}).items.find(row=>row.number===52)]) {
    const missing=read();assert.equal(missing.originalText,null);assert.equal(missing.proposedText,null);
    assert.equal(missing.textIntegrity,'incomplete');assert.equal(missing.textParserVersion,'20');assert.equal(missing.wordingRetained,false);
    assert(missing.gaps.some(gap=>gap.includes('Earlier wording has no verified baseline')));
  }
  assert.equal(get(51).textParserVersion,AMENDMENT_EXTRACTION_VERSION);assert.equal(get(51).textIntegrity,'complete');assert.equal(typeof get(51).originalText,'string');
  rebuildAmendmentTarget(x.worker,x.generation,saved.scopeKey);
  assert.equal(get(52).originalText,null);
});
