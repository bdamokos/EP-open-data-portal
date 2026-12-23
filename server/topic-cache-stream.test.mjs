import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {topicCachedWorks} from './topic-cache-stream.mjs';
import {topicWorkFields} from './topic-work-fields.mjs';
test('streamed cache works preserve escaped text and chunk boundaries while dropping transcript bodies',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'topic-cache-stream-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'page.json'),title='Greece " { } \\ '+ 'é'.repeat(40000),works=[{id:'first',title_dcterms:{en:title},is_realized_by:[{title:{en:'Original'},xml_fragment:'x'.repeat(100000)}],recorded_in_a_realization_of:[{identifier:'CRE-10-2025-05-06-ITM-001',is_part_of:['eli/dl/doc/CRE-10-2025-05-06-ITM-001'],'api:xmlFragment':{en:'x'.repeat(100000)}}],had_participation:[{had_participant_person:['person/123']}],is_about:[],consists_of:[]},{id:'second',inverse_consists_of:null}];
 await writeFile(file,JSON.stringify({url:'https://data.europarl.europa.eu/api/v2/speeches',fetchedAt:123,payload:{'@context':{data:'a nested field'},data:works}}));
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());const compact=topicWorkFields(db),rows=[];
 for await(const row of topicCachedWorks(file)){assert.equal(row.source.fetchedAt,123);rows.push(compact(row.json));}
 assert.equal(rows.length,2);assert.equal(rows[0].title_dcterms.en,title);assert.deepEqual(rows[0].is_realized_by,[{title:{en:'Original'}}]);assert.deepEqual(rows[0].is_about,[]);assert.deepEqual(rows[0].recorded_in_a_realization_of[0].is_part_of,['eli/dl/doc/CRE-10-2025-05-06-ITM-001']);assert(!JSON.stringify(rows[0]).includes('xmlFragment'));assert.deepEqual(rows[0].had_participation,[{had_participant_person:['person/123']}]);assert.equal(rows[1].inverse_consists_of,null);assert(!Object.hasOwn(rows[1],'executed'));
 await writeFile(file,JSON.stringify({url:'https://data.europarl.europa.eu/api/v2/speeches',fetchedAt:123,payload:{data:works}}).slice(0,-1));
 await assert.rejects(async()=>{for await(const row of topicCachedWorks(file))void row;},SyntaxError);
});
test('works survive a chunk boundary at any character, and a cut file is never complete',async t=>{
 let chunks;t.mock.method(fs,'createReadStream',()=>chunks);syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
 const read=async parts=>{chunks=parts;const found=[];for await(const {json} of topicCachedWorks('file'))found.push(json);return found;};
 const works=[String.raw`{"a":"\\","b\"]}":"\\\"{[","c":["\u005c\u0022",{"d":[]}],"é😀":""}`,'{}',String.raw`{ "e" : -1.5e3 , "f":"\\\\" }`];
 const head='{"url":"https://data.europarl.europa.eu/api/v2/x","fetchedAt":1,"payload":{"data":[',text=head+works.join(' ,\n')+' ]},"z":"]"}';
 for(const work of works)JSON.parse(work);
 assert.deepEqual(await read([...text]),works,'one character at a time');
 for(let i=head.length;i<=text.length;i++){
  assert.deepEqual(await read([text.slice(0,i),text.slice(i)]),works,'split at '+i);
  if(i<text.length)await assert.rejects(read([text.slice(0,i)]),undefined,'cut at '+i);
 }
 await assert.rejects(read([head+works[0]+',7]}}']),/Invalid cached work/);
});
