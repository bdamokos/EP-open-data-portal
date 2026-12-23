import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {characterSimilarity,similarPassage,similarityNormal} from './proposal-similarity.mjs';

// The definitions, without any shortcut: the full edit-distance table, and every
// run of up to 30 rows normalized and scored as one text.
function plainSimilarity(left,right,threshold=.95){
 const a=similarityNormal(left),b=similarityNormal(right),length=Math.max(a.length,b.length);if(!length)return 1;
 let row=Int32Array.from({length:b.length+1},(_,j)=>j),next=row.slice();
 for(let i=1;i<=a.length;i++){next[0]=i;for(let j=1;j<=b.length;j++)next[j]=Math.min(next[j-1]+1,row[j]+1,row[j-1]+(a.charCodeAt(i-1)===b.charCodeAt(j-1)?0:1));[row,next]=[next,row];}
 return row[b.length]<=Math.floor((1-threshold)*length+1e-8)?1-row[b.length]/length:0;
}
function plainPassage(rows,original,{threshold=.95,margin=.02}={}){
 const size=similarityNormal(original).length,floor=threshold-margin,runs=[];if(size<30||size>10000)return null;
 for(let i=0;i<rows.length;i++)for(let j=i;j<Math.min(rows.length,i+30);j++){
  const text=rows.slice(i,j+1).map(row=>row.text).join('\n'),length=similarityNormal(text).length;
  if(length>size/floor)break;
  if(length>=size*floor&&[i,j].every(at=>/[\p{L}\p{N}]/u.test(rows[at].text)))runs.push({start:rows[i].index,end:rows[j].index,similarity:plainSimilarity(text,original,floor)});
 }
 runs.sort((x,y)=>y.similarity-x.similarity);
 return runs[0]?.similarity>=threshold&&runs[0].similarity-(runs[1]?.similarity??0)>=margin?runs[0]:null;
}
let seed=1;const random=n=>{seed=(Math.imul(seed,1103515245)+12345)&0x7fffffff;return Math.floor(seed/0x80000000*n);};
const units=['a','e','\u0301','\u00ad',' ','\t','\n','\u00a0','\ufeff','“','»','‘','é','ά','Й','и','\u0306','가','\u11a8','\ud83d','\ude00','1','—'];
function edit(text,count){for(;count>0;count--){const at=random(text.length+1),kind=random(3);text=text.slice(0,at)+(kind?units[random(units.length)]:'')+text.slice(at+(kind===2?0:1));}return text;}
const {examples}=JSON.parse(readFileSync(new URL('./fixtures/proposal-structure-real-excerpts.json',import.meta.url)));
const documents=examples.map(({paragraphs})=>paragraphs.map((text,index)=>({text,index})));

test('any text normalizes the same way inside the comparison as similarityNormal',()=>{
 // Equal at threshold 1 only when both sides reach the same units.
 const same=text=>assert.equal(characterSimilarity(text,similarityNormal(text),1),1,JSON.stringify(text.slice(0,40)));
 for(let unit=0;unit<0x10000;unit++){const c=String.fromCharCode(unit);same(`a${c}b ${c} e${c}${c}`);}
 // Every pair of Latin, Greek, Cyrillic and common units, in both orders.
 const common=Array.from({length:0x2100},(_,unit)=>String.fromCharCode(unit)).filter(c=>/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}]/u.test(c)&&similarityNormal(c+'a'+c)===c+'a'+c);
 for(const c of common)same(common.join(c));
});

test('a score is one minus the edit distance over the longer length, or zero below the threshold',()=>{
 const texts=documents.flat().map(row=>row.text).filter(text=>text.length>2&&text.length<260);let scored=0;
 for(let round=0;round<1500;round++){
  const text=texts[random(texts.length)],other=random(5)?edit(text,random(1+text.length*.09)):texts[random(texts.length)],threshold=[.95,.93,.88,.5,0,1][random(6)];
  const expected=plainSimilarity(text,other,threshold);if(expected>0&&expected<1)scored++;
  assert.equal(characterSimilarity(text,other,threshold),expected,JSON.stringify([text,other,threshold]));
 }
 assert(scored>300);
 assert.equal(characterSimilarity('',' \u00ad'),1);assert.equal(characterSimilarity('','a'),0);
 // A rejected value leaves nothing behind for the next comparison.
 for(let i=0;i<2;i++)assert.throws(()=>characterSimilarity(null,'abc'));
 assert.equal(characterSimilarity('','abc'),0);
});

test('a passage search returns the run of rows that scoring every run returns',()=>{
 let found=0,long=0;
 for(const rows of documents)for(let i=0;i<rows.length;i+=3){
  const run=rows.slice(i,i+1+random(5)).map(row=>row.text).join('\n'),query=edit(run,random(1+run.length*.05));
  if(run.length>900)continue;
  const expected=plainPassage(rows,query);if(expected){found++;if(run.length>=400)long++;}
  assert.deepEqual(similarPassage(rows,query),expected,JSON.stringify(query));
 }
 assert(found>40&&long>10);
});

test('a passage search keeps ties, near ties, blank rows and row numbers',()=>{
 const text='The provider shall document its assessment before the system is placed on the market.',near=text.replace('market','markets');
 const rows=texts=>texts.map((value,i)=>({text:value,index:10+3*i}));
 const cases=[[text],[text,text],[text,near],['—',text,'***'],['',text,' ','Other wording that is not similar.'],[text.slice(0,40),'\u00ad',text.slice(41)],[text.slice(0,40),'—',text.slice(41)]];
 for(const [i,values] of cases.entries())for(const options of [undefined,{margin:0},{threshold:.8,margin:.1},{threshold:.99,margin:.001}])assert.deepEqual(similarPassage(rows(values),near,options),plainPassage(rows(values),near,options),i+' '+JSON.stringify(options));
 assert.deepEqual(similarPassage(rows(['',text]),text),{start:13,end:13,similarity:1});
 assert.equal(similarPassage(rows([text,text]),text),null);
 // The first of two equal runs wins when no margin is asked for.
 assert.equal(similarPassage(rows([text,text]),text,{margin:0}).start,10);
 // Rows edited in place are read again.
 const edited=rows([text]);assert.equal(similarPassage(edited,text).similarity,1);edited[0].text='Entirely different wording.';assert.equal(similarPassage(edited,text),null);
});

test('a passage search keeps a long run at the edit limit and runs of at most 30 rows',()=>{
 // A hundred separate edits in 400 units remove as many trigrams as edits can.
 const query=Array.from({length:400},(_,i)=>String.fromCharCode(0x4e00+i*37)),run=query.map((unit,i)=>i%4===2?'x':unit);
 assert.deepEqual(similarPassage([{text:run.join(''),index:0}],query.join(''),{threshold:.75,margin:0}),{start:0,end:0,similarity:.75});
 const rows=count=>Array.from({length:count},(_,index)=>({text:`Row ${index} of ${String.fromCharCode(65+index)}`,index})),joined=list=>list.map(row=>row.text).join('\n');
 assert.deepEqual(similarPassage(rows(30),joined(rows(30))),{start:0,end:29,similarity:1});
 assert.equal(similarPassage(rows(31),joined(rows(31)),{margin:0,threshold:.999}),null);
});
