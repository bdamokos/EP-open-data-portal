import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {buildTopics,topicStatusSteps} from './topics-project.mjs';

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

// Four full passes that read every linked record, without early exit.
function referenceStatuses(nodes,records,{pendingProcedures,unavailableProcedures}){
 const written=r=>r.kind==='question'&&!r.id.startsWith('O-');
 for(const r of records.values())if(!written(r)){if(r.procedureIds.some(id=>pendingProcedures.has(id)))r.status='pending';else if(r.procedureIds.some(id=>unavailableProcedures.has(id)))r.status='unavailable';}
 for(let pass=0;pass<4;pass++)for(const n of nodes){
  const r=records.get(n.id);if(!r||r.status==='ambiguous'||written(n))continue;
  const states=[...(n.documentIds||[]),...(n.executed||[]),...(n.procedureIds||[]),...(n.procedureEdges||[]).map(e=>e.id),...(n.kind==='question'?r.eventIds||[]:[])].map(id=>records.get(id)?.status);
  const status=r.status==='pending'||states.includes('pending')?'pending':r.status==='unavailable'||states.includes('unavailable')?'unavailable':null;
  if(status)r.status=status;
 }
}
test('statuses follow links exactly as four full passes do',()=>{
 const run=(nodes,records,sets)=>{
  const actual=structuredClone(records),expected=structuredClone(records);
  for(const step of topicStatusSteps(nodes,actual,sets))void step;
  referenceStatuses(nodes,expected,sets);assert.deepEqual(actual,expected);
  return [...actual.values()].map(r=>r.status);
 };
 // Each pass moves a status one link when the links run against the order.
 const chain=Array.from({length:7},(_,i)=>({id:'e'+i,kind:'event',executed:i<6?['e'+(i+1)]:[]}));
 const chained=status=>new Map(chain.map(n=>[n.id,{...n,procedureIds:n.id==='e6'?['p']:[],status}]));
 const sets={pendingProcedures:new Set(['p']),unavailableProcedures:new Set()},open='not-classified';
 assert.deepEqual(run(chain,chained(open),sets),[open,open,...Array(5).fill('pending')]);
 assert.deepEqual(run([...chain].reverse(),chained(open),sets),Array(7).fill('pending'),'one pass sees its own updates');
 let seed=1;const random=n=>(seed=(seed*48271)%2147483647)%n,some=(ids,n)=>Array.from({length:random(n)},()=>ids[random(ids.length)]);
 const seen=new Set();
 for(let graph=0;graph<400;graph++){
  const ids=Array.from({length:2+random(14)},(_,i)=>['A-','O-','E-','MTG-','2025-'][random(5)]+i),links=[...ids,'missing'],procedures=['p1','p2','p3',...ids];
  const nodes=ids.map(id=>({id,kind:{A:'document',O:'question',E:'question',M:'event',2:'procedure'}[id[0]],documentIds:some(links,3),executed:some(links,2),procedureIds:some(links,2),procedureEdges:some(links,2).map(id=>({id}))}));
  // Some nodes have no record, as with identifiers outside the published shape.
  const records=new Map(nodes.filter(()=>random(8)).map(n=>[n.id,{id:n.id,kind:n.kind,procedureIds:some(procedures,2),eventIds:some(links,2),status:['ambiguous','not-linked','classified',open][random(4)]}]));
  for(const status of run(nodes,records,{pendingProcedures:new Set(some(procedures,3)),unavailableProcedures:new Set(some(procedures,4))}))seen.add(status);
 }
 assert.deepEqual([...seen].sort(),['ambiguous','classified','not-classified','not-linked','pending','unavailable']);
});
