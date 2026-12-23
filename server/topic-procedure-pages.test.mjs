import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ActivityStore} from './activity-index-store.mjs';
import {buildTopics,topicCollectorTables} from './topics-project.mjs';
import {pageParserDigest,topicProcedurePages} from './topic-procedure-pages.mjs';

const reference='2025/2110(INI)',fetchedAt='2026-11-01T12:00:00.000Z';
const html=subject=>`<main><h2 class="es_title-h1">${reference}</h2><p>Subject</p><p>${subject}</p></main>`;
const pageUrl=(language='en')=>`https://oeil.europarl.europa.eu/oeil/${language}/procedure-file?`+new URLSearchParams({reference});
const record=value=>JSON.stringify({key:'k',at:1,value:{fetchedAt,...value}});
const page=(subject,language)=>record({url:pageUrl(language),html:html(subject)});
const summary=record({url:'https://oeil.europarl.europa.eu/oeil/en/document-summary?id=1',html:'<main>Summary</main>'});

async function fixture(t){
 const root=await fs.mkdtemp(path.join(tmpdir(),'topic-pages-')),cache=path.join(root,'cache'),directory=path.join(cache,'official-context-v1');
 await fs.mkdir(directory,{recursive:true});
 const store=new ActivityStore(path.join(root,'index'),{initializeIndexes:true});assert(store.acquire());topicCollectorTables(store.db);
 t.after(async()=>{store.close();await fs.rm(root,{recursive:true,force:true});});
 // As the cache does: a new file renamed over the old one.
 const save=async(file,body)=>{const target=path.join(directory,file);await fs.writeFile(target+'.tmp',body);await fs.rename(target+'.tmp',target);};
 const pages=async options=>{const found=[];for await(const p of topicProcedurePages(store,directory,options))found.push(p);return found;};
 const labels=async options=>(await pages(options)).map(p=>p.subjects[0].label);
 const files=()=>store.db.prepare('SELECT file FROM topic_page_memo ORDER BY file').all().map(r=>r.file);
 // A label that is only in the table shows that a build used the row, not the file.
 const mark=()=>store.db.prepare(`UPDATE topic_page_memo SET body=json_set(body,'$.subjects[0].label','Remembered') WHERE body<>'null'`).run();
 return {store,cache,directory,save,pages,labels,files,mark};
}

test('unchanged files are not read again, and a new parser reads them all',async t=>{
 const {store,save,pages,labels,files,mark}=await fixture(t);
 await save('page.json',page('8.20 Enlargement'));await save('summary.json',summary);
 const cold=await pages();
 assert.deepEqual(cold,[{reference,url:pageUrl(),fetchedAt,language:'en',subjects:[{code:'8.20',label:'Enlargement'}]}]);
 assert.deepEqual(await pages(),cold);assert.deepEqual(files(),['page.json','summary.json']);
 mark();assert.deepEqual(await labels(),['Remembered']);
 assert.deepEqual(await labels({parser:'next'}),['Enlargement']);
 // Rows that cannot be used are read from the file again.
 for(const body of ['{','{}','{"reference":"r","url":"u","language":"en","subjects":[null]}','"text"']){
  store.db.prepare("UPDATE topic_page_memo SET body=? WHERE file='page.json'").run(body);
  assert.deepEqual(await pages({parser:'next'}),cold);assert.deepEqual(await pages({parser:'next'}),cold);
 }
});

test('the parser digest follows its files and never matches when one is unreadable',async t=>{
 const {directory,save}=await fixture(t),files=[pathToFileURL(path.join(directory,'parser.mjs'))];
 await save('parser.mjs','one');const one=pageParserDigest(files);assert.equal(pageParserDigest(files),one);
 await save('parser.mjs','two');assert.notEqual(pageParserDigest(files),one);
 await fs.unlink(files[0]);assert.notEqual(pageParserDigest(files),pageParserDigest(files));
 assert.equal(pageParserDigest(),pageParserDigest(),'the parser files listed in the module exist');
});

test('replaced and deleted files are picked up',async t=>{
 const {directory,save,labels,files,mark}=await fixture(t),file=path.join(directory,'page.json');
 const saveAt=async subject=>{await save('page.json',page(subject));await fs.utimes(file,1e9,1e9);};
 await saveAt('8.20 Enlargement');await save('other.json',summary);
 assert.deepEqual(await labels(),['Enlargement']);
 // Same size and modification time.
 await saveAt('8.20 enlargemenT');
 assert.deepEqual(await labels(),['enlargemenT']);
 await save('page.json',summary);assert.deepEqual(await labels(),[]);
 await save('page.json',page('8.20 Back'));assert.deepEqual(await labels(),['Back']);
 mark();await fs.unlink(file);assert.deepEqual(await labels(),[]);assert.deepEqual(files(),['other.json']);
 // A directory that cannot be listed says nothing about its files.
 await fs.rename(directory,directory+'-away');assert.deepEqual(await labels(),[]);assert.deepEqual(files(),['other.json']);
});

test('a file replaced while it is read is not remembered',async t=>{
 const {save,labels,files}=await fixture(t);await save('page.json',page('8.20 Before'));
 const readFile=fs.readFile,restore=()=>{t.mock.restoreAll();syncBuiltinESMExports();};t.after(restore);
 t.mock.method(fs,'readFile',async(...args)=>{const body=await readFile(...args);await save('page.json',page('8.20 After'));return body;});
 syncBuiltinESMExports();
 assert.deepEqual(await labels(),['Before']);assert.deepEqual(files(),[]);restore();
 assert.deepEqual(await labels(),['After']);assert.deepEqual(files(),['page.json']);
});

test('invalid JSON and failed reads stop every build, and rejected pages are retried',async t=>{
 const {directory,save,labels,files}=await fixture(t);
 await save('rejected.json',record({url:pageUrl(),html:'<main>Another page</main>'}));
 assert.deepEqual(await labels(),[]);assert.deepEqual(files(),[]);
 await save('page.json',page('8.20 Enlargement'));assert.deepEqual(await labels(),['Enlargement']);
 for(const body of ['',page('8.20 Enlargement').slice(0,-20),'null']){
  await save('page.json',body);
  for(let build=0;build<2;build++)await assert.rejects(labels(),body==='null'?TypeError:SyntaxError);
 }
 await fs.unlink(path.join(directory,'page.json'));await fs.mkdir(path.join(directory,'page.json'));
 for(let build=0;build<2;build++)await assert.rejects(labels(),{code:'EISDIR'});
});

test('page rows are written in batches under the writer lease',async t=>{
 const {store,save,labels,files}=await fixture(t);
 for(let i=0;i<5;i++)await save(i+'.json',summary);
 const renew=store.renew.bind(store);let renewals=0;store.renew=()=>++renewals<2&&renew();
 await assert.rejects(labels({batch:2}),/lease was lost/);assert.equal(files().length,4);
 store.renew=renew;await labels({batch:2});assert.equal(files().length,5);
 store.db.prepare('UPDATE lease SET owner=?').run('another');await save('0.json',page('8.20 Late'));
 await assert.rejects(labels(),/lease was lost/);
});

test('a build from remembered pages equals a cold build, with the first page in directory order as the source',async t=>{
 const {store,cache,directory,save}=await fixture(t),generation=1;store.set('active',generation);
 store.putSource(generation,'/procedures/2025-2110','procedure',{id:'eli/dl/proc/2025-2110',label:reference},fetchedAt);
 store.putSource(generation,'/plenary-documents/A-10-2025-0001','document',{identifier:'A-10-2025-0001',work_type:'def/ep-document-types/REPORT_PLENARY',document_date:'2025-05-06',inverse_created_a_realization_of:['eli/dl/proc/2025-2110']},fetchedAt);
 await save('a.json',page('8.20 Enlargement of the Union'));await save('b.json',page("8.20 Élargissement de l'Union",'fr'));await save('c.json',summary);
 const projection=()=>['record_topic_records','record_topic_concepts','record_topic_memberships'].map(table=>store.db.prepare(`SELECT * FROM ${table} ORDER BY 1,2,3`).all());
 const first=await buildTopics(store,{cache}),cold=projection();
 const second=await buildTopics(store,{cache});assert.deepEqual(second,first);assert.deepEqual(projection(),cold);
 const names=(await fs.readdir(directory)).filter(name=>name!=='c.json'),source=JSON.parse(await fs.readFile(path.join(directory,names[0]),'utf8')).value.url;
 const concept=JSON.parse(cold[1].find(row=>row.key==='oeil:8.20').body);
 assert.equal(concept.source.url,source);assert.deepEqual(Object.keys(concept.labels).sort(),['en','fr']);
 const procedure=JSON.parse(cold[0].find(row=>row.id==='2025-2110').body);
 assert.deepEqual(procedure.assignments.find(a=>a.key==='oeil:8.20').paths.flatMap(p=>p.sources.map(s=>s.url)).filter(url=>url.includes('procedure-file')),[source]);
});
