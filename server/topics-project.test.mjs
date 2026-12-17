import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {buildTopics} from './topics-project.mjs';

test('topic builds seek question categories and preserve the old ordered rows and projection',async t=>{
 const directory=mkdtempSync(path.join(tmpdir(),'topics-project-')),store=new ActivityStore(directory);
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 assert(store.acquire());store.set('active',2);
 const put=store.db.prepare('INSERT INTO items VALUES (?,?,?,?,?,?,?)');
 const insert=([generation,id,member,category,kind,title])=>put.run(generation,'/parliamentary-questions/'+id,id,member,category,'2026-07-10',
  JSON.stringify({recordKind:kind,titles:{en:title},provenance:{apiUrl:'https://data.europarl.europa.eu/api/v2/parliamentary-questions/'+id}}));
 const written='written-questions',oral='oral-questions',first='E-10-2026-000001';
 [
  [1,first,'9',oral,'document','Portugal'],
  [2,first,'42',written,'document','Portugal'],
  [2,first,'42',oral,'document','Greece'],
  [2,first,'2',written,undefined,'Greece'],
  [2,first,'10',written,null,'Greece'],
  [2,first+'-ASW','10',written,'answer','Portugal'],
  [2,'E-10-2026-000002','10',written,'answer','Portugal'],
  [2,'O-10-2026-000003','7',oral,'document','Greece'],
  [2,'SP-10-2026-000001','7','plenary-contributions','document','Greece'],
 ].forEach(insert);
 const prepare=store.db.prepare.bind(store.db);
 const oldSql=`SELECT source_key,source_id,mep,date,body FROM items WHERE generation=?
  AND category IN ('written-questions','oral-questions') ORDER BY source_id,mep,category`;
 const oldRows=generation=>prepare(oldSql).all(generation).filter(row=>JSON.parse(row.body).recordKind!=='answer');
 const projected=()=>prepare("SELECT body FROM record_topic_records WHERE kind='question' AND generation=2 ORDER BY id").all();
 let plan,actualRows,scan=false;
 t.mock.method(store.db,'prepare',sql=>{
  if(!sql.startsWith('SELECT source_key,source_id,mep,date,body FROM items INDEXED BY activity_role_frontier'))return prepare(sql);
  return {iterate(generation){
   if(scan)return oldRows(generation);
   plan=prepare('EXPLAIN QUERY PLAN '+sql).all(generation).map(row=>row.detail).join('\n');
   actualRows=prepare(sql).all(generation);
   return actualRows;
  }};
 });
 await buildTopics(store,{cache:null});
 assert.match(plan,/SEARCH items USING INDEX activity_role_frontier \(generation=\? AND category=\?\)/);
 assert.deepEqual(actualRows,oldRows(2));
 const result=projected(),questions=result.map(({body})=>JSON.parse(body));
 assert.deepEqual(questions.map(q=>q.id),[first,'O-10-2026-000003']);
 assert.deepEqual(questions[0].members,['10','2','42']);
 assert.equal(questions[0].titles.en,'Greece');
 scan=true;
 await buildTopics(store,{cache:null});
 assert.deepEqual(projected(),result);
});
