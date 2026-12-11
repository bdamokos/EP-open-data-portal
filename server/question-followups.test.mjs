import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {CorpusStore} from './corpus-store.mjs';
import {CorpusReader} from './corpus-reader.mjs';
import {questionFollowups} from './question-followups.mjs';

const original='E-10-2025-000123';
test('read-only question links use current source dates and exact author IDs, never name similarity',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'question-links-'));
  const index=new ActivityStore(join(dir,'index'));
  const path=join(dir,'corpus'),store=new CorpusStore(path,{indexFile:index.filename});
  t.after(()=>{store.close();index.close();rmSync(dir,{recursive:true,force:true});});
  index.acquire();store.acquire();
  const params={ids:[original,'O-10-2025-000123'],language:'fr'};
  assert.equal(questionFollowups(store,params).ready,false);
  index.db.exec("INSERT INTO meta VALUES ('active','1')");
  for(const id of ['11','22'])index.db.prepare('INSERT INTO members VALUES (?,?)').run(id,JSON.stringify({name:'Same Name'}));
  const fetchedAt='2026-03-01T10:00:00Z';
  function put(id,day,authors,body,kind='question',language='en') {
    const date='2025-10-'+day;
    index.putSource(1,'/parliamentary-questions/'+id,'document',{identifier:id,work_type:'def/QUESTION_WRITTEN',
      creator:authors.map(m=>'person/'+m),document_date:date,title_dcterms:{en:'Title',fr:'Titre'}},fetchedAt);
    store.putDocument({sourceId:id,kind,date,term:10},[{sourceKey:language,language,translationType:'original',sourceFormat:'docx',
      sourceUrl:'https://data.europarl.europa.eu/'+id+'.docx',fetchedAt,body,raw:null}]);
  }
  const cue='In its reply to written question E-000123/2025, the Commission said';
  put(original,'10',['11'],cue);
  put('P-10-2025-000201','12',['22'],cue);
  put('E-10-2025-000202','11',['33','11'],cue+' and its reply to E-000123/2025');
  put('E-10-2025-000203','13',[],'Follow-up to E-10-2025-000123');
  put('E-10-2025-000204','09',['11'],cue);
  put('E-10-2025-000205','10',['11'],cue);
  put('E-10-2025-000206','14',['11'],'See E-000123/2025');
  put('E-10-2025-000207','14',['11'],cue,'answer');
  put('E-10-2025-000208','14',['11'],cue,'question','fr');
  const result=await new CorpusReader(path,{indexFile:index.filename}).query('question-followups',params);
  assert.equal(result.ready,true);
  assert.equal(questionFollowups(store,{...params,expectedGeneration:2}).ready,false);
  assert.deepEqual(result.records.map(r=>r.id),[original]);
  const links=result.records[0].followups;
  assert.deepEqual(links.map(r=>[r.id,r.sameAuthor]),[['E-10-2025-000202',true],['E-10-2025-000203',null],['P-10-2025-000201',false]]);
  assert.equal(links[0].title,'Titre');
  assert.equal(links[0].authors.find(a=>a.id==='11').name,'Same Name');
  assert.equal(links[0].fetchedAt,fetchedAt);
  assert.match(links[0].excerpt,/E-000123/);
  assert.deepEqual(questionFollowups(store,params),result);
});
