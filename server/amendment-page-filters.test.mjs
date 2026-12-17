import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {amendmentsPage,readAmendmentsPage,bootstrapAmendmentDependencies,saveAmendmentRows} from './amendments-store.mjs';
import {amendmentRowWriter} from './amendment-storage.mjs';

const list='LIBE-AM-123456',draft='LIBE-PR-123456',plenary='A-10-2026-0001',procedure='2026-0001',date='2026-01-02';
const author=(personId,status='resolved')=>({personId,status});
const outcomes=['ADOPTED','REJECTED','LAPSED','WITHDRAWN','mixed','unavailable'];
const committee={id:'committee:'+list,scope:'committee',committeeProjectionVersion:1,listId:list,targetDocumentId:draft,committees:[{code:'LIBE'}]};
function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'amendment-filters-')),store=new ActivityStore(directory);
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  assert(store.acquire());
  const {generation}=store.beginCycle(),{db}=store;
  store.transaction(()=>{
    const put=amendmentRowWriter(db);
    for(const target of [{id:plenary,scope:'plenary',targetDocumentId:plenary,listProjectionVersion:3},committee,
      {...committee,id:'committee:JURI-AM-654321',listId:'JURI-AM-654321',targetDocumentId:null,committees:[{code:'JURI'}]}]) {
      const procedureIds=target.targetDocumentId?[procedure]:[];
      db.prepare('INSERT INTO amendment_targets VALUES (?,?,?)').run(generation,target.id,JSON.stringify({...target,procedureIds,proposerComplete:false,gaps:[]}));
      const rows=[
        {authors:[author('person/42')]},
        {conflicted:true,authors:[author('43')],variants:[{documentDate:date,authors:[author(42)],listId:'alternate'}]},
        {authors:[author('42','unresolved')]},
        {authors:[author('42')],contributionKind:'other'},
        {authors:[author('42')],identityConflict:true},
        {authors:[author('42')],proposerDateConflict:true},
        {authors:[author('43')],decisions:[{partId:'part',outcome:'ADOPTED'}]},
        {authors:[author('42')],documentDate:null},
      ];
      for(const [index,extra] of rows.entries()) {
        const number=index===0?10:index,id=target.id+':'+number,outcome=outcomes[index%outcomes.length];
        const row={...target,id,number,procedureIds,date,documentDate:date,outcome,decisions:[],gaps:[],...extra};
        put(generation,id,target.id,date,outcome,JSON.stringify(row));
      }
    }
  });
  return {store,generation};
}
function project(store,generation) {
  while(store.backfillFastReads(generation)){}
  while(!bootstrapAmendmentDependencies(store,generation)){}
}
function* combinations() {
  for(const scope of ['plenary','committee','all'])
    for(const document of [null,scope==='committee'?draft:plenary])
      for(const selectedList of [null,list])
        for(const code of [null,'LIBE'])
          for(const dossier of [null,procedure])
            for(const outcome of [null,...outcomes])
              for(const member of [null,'42','43'])
                for(const [limit,offset] of [[1,0],[3,2],[5,100]])
                  yield {scope,document,list:selectedList,committee:code,procedure:dossier,outcome,member,limit,offset};
}
test('projected amendment pages preserve complete responses, ordering, counts and coverage across combined filters',t=>{
  const {store,generation}=fixture(t);
  const expected=Array.from(combinations(),query=>JSON.stringify(amendmentsPage(store,query)));
  project(store,generation);
  let i=0;
  for(const query of combinations())assert.equal(JSON.stringify(amendmentsPage(store,query)),expected[i++],JSON.stringify(query));
  assert.equal(amendmentsPage(store,{member:'42'}).total,4);
  assert.equal(amendmentsPage(store,{member:'43'}).total,1);
  assert.equal(amendmentsPage(store,{scope:'all',member:'42'}).total,12);
  assert.equal(amendmentsPage(store,{outcome:'ADOPTED'}).total,1);
  assert.equal(amendmentsPage(store,{outcome:'unavailable'}).total,2);
});

test('partial refresh preserves old links only on the rows retained from the previous target',t=>{
  const {store,generation}=fixture(t);
  const changed={...committee,procedureIds:['2026-9999'],committees:[{code:'ECON'}],targetDocumentId:'ECON-PR-123456'};
  saveAmendmentRows(store,generation,changed,[{...changed,id:committee.id+':1',number:1,date,documentDate:date,authors:[author('42')]}],{complete:false});
  project(store,generation);
  const page=options=>amendmentsPage(store,{scope:'committee',...options});
  assert.equal(page({procedure,committee:'LIBE',document:draft}).total,7);
  assert.equal(page({procedure,committee:'LIBE',document:draft,member:'42'}).total,3);
  assert.equal(page({committee:'ECON',procedure:'2026-9999'}).total,1);
  assert.equal(page({procedure,committee:'ECON'}).total,0);
  assert.equal(page({procedure,committee:'LIBE'}).coverage.indexed,false);
});

test('broad page reads use the same snapshot logic off-thread and honour cancellation',async t=>{
  const {store,generation}=fixture(t);
  project(store,generation);
  const query={member:'42',limit:1,offset:1};
  const expected=JSON.stringify(amendmentsPage(store,query));
  const pending=readAmendmentsPage(store,query);
  const controller=new AbortController(),cancelled=readAmendmentsPage(store,query,controller.signal);
  controller.abort();
  assert.equal(JSON.stringify(await pending),expected);
  await assert.rejects(cancelled,{name:'AbortError'});
  const next={procedure,scope:'committee',language:'fr'};
  assert.equal(JSON.stringify(await readAmendmentsPage(store,next)),JSON.stringify(amendmentsPage(store,next)));
});

test('compact filters fetch only visible bodies and dependencies restrict member probes',t=>{
  const {store,generation}=fixture(t),{db}=store;
  project(store,generation);
  const reads=new Set();
  db.function('observe_body',(id,body)=>{reads.add(id);return body;});
  db.exec('CREATE TEMP VIEW amendments AS SELECT generation,id,target,date,outcome,observe_body(id,body) AS body FROM main.amendments');
  for(const query of [{scope:'committee',committee:'NONE'},{scope:'committee',committee:'LIBE'},{scope:'committee',document:draft},
    {procedure},{outcome:'REJECTED'},{outcome:'unavailable'},{scope:'committee',outcome:'unavailable'},{member:'999'}]) {
    reads.clear();
    const page=amendmentsPage(store,{limit:1,...query});
    assert.deepEqual(reads,new Set(page.items.map(row=>row.id)),JSON.stringify(query));
  }
  reads.clear();
  assert.equal(amendmentsPage(store,{member:'42',limit:1}).total,4);
  assert.equal(reads.size,8);
  assert([...reads].every(id=>id.startsWith(plenary)));
});

test('retained benchmark projections serve filtered amendment pages even when fast-read projections are ready',async t=>{
  const {RetainedProjections}=await import('../scripts/amendment-benchmark-projections.mjs');
  const {store,generation}=fixture(t);
  project(store,generation);
  store.publish(generation);
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const retained=new RetainedProjections(store.filename);
  t.after(()=>retained.close());
  for(const qs of [
    `document=${plenary}`,
    `scope=committee&committee=LIBE`,
    `procedure=${procedure}`,
    'outcome=REJECTED',
    'member=42',
  ]) {
    const obs=await retained.getProjection('http://127.0.0.1/api/amendments?'+qs);
    assert(obs?.ok,qs);
    const parsed=JSON.parse(obs.body.toString('utf8'));
    assert(parsed.total>0,qs);
  }
});
