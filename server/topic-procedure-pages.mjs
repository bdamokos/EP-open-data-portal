import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {readFile,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {parseProcedurePage} from './official-context.mjs';
// The retained source pages are large and rarely change, and few of them are
// procedure pages. This table keeps what each file held, so a topic build
// reads only new and replaced files. It can be emptied at any time.
export function topicPageTable(db){db.exec('CREATE TABLE IF NOT EXISTS topic_page_memo(file TEXT PRIMARY KEY,stamp TEXT NOT NULL,body TEXT NOT NULL) WITHOUT ROWID');}
// Remembered results depend on this code, so its files are part of every stamp:
// an edit to any of them, or a dependency update, reads all pages once more.
// List a module here when parseProcedurePage starts to use it.
const PARSER_FILES=['topic-procedure-pages.mjs','official-context.mjs','press-releases-model.mjs','../package-lock.json'];
export function pageParserDigest(files=PARSER_FILES){
 try{const hash=createHash('sha256');for(const file of files)hash.update(readFileSync(new URL(file,import.meta.url)));return hash.digest('hex').slice(0,16);}
 catch{return randomUUID();} // An unidentified parser matches no earlier result.
}
// Taken when the parser itself is loaded, so an edit while a process runs
// cannot label the old parser's results as the new one's.
const PARSER=pageParserDigest();
// The cache writer renames a new file into place, so a replacement has another
// inode even when its size and times are the same.
const fileStamp=(parser,s)=>[parser,s.size,s.mtimeNs,s.ctimeNs,s.ino].join(':');
// Null means the file is not a procedure page. Undefined means the parser
// rejected the page: that is not remembered, so every build tries it again.
function readPage(v){
 if(!v?.html||!v.url?.includes('/procedure-file?'))return null;
 const url=new URL(v.url),reference=url.searchParams.get('reference');if(!reference)return null;
 try{const {language,subjects}=parseProcedurePage(v.html,reference,url.pathname.includes('/fr/')?'fr':'en');return {reference,url:v.url,fetchedAt:v.fetchedAt,language,subjects};}catch{return undefined;}
}
// Undefined when there is no usable row for this exact file and parser.
function recall(row,stamp){
 if(row?.stamp!==stamp)return undefined;
 try{const page=JSON.parse(row.body);if(page===null||[page.reference,page.url,page.language].every(v=>typeof v==='string')&&page.subjects.every(s=>typeof s.code==='string'&&typeof s.label==='string'))return page;}catch{}
 return undefined;
}
// Yields procedure pages in directory order, which decides the first assignment
// and the first concept source. Unreadable files and invalid JSON throw.
export async function* topicProcedurePages(store,directory,{parser=PARSER,batch=500}={}){
 const names=await readdir(directory).catch(()=>null);if(!names)return;
 const files=names.filter(name=>name.endsWith('.json'));
 const get=store.db.prepare('SELECT stamp,body FROM topic_page_memo WHERE file=?'),put=store.db.prepare('INSERT OR REPLACE INTO topic_page_memo VALUES (?,?,?)'),remove=store.db.prepare('DELETE FROM topic_page_memo WHERE file=?');
 const write=(rows,statement)=>{
  if(rows.length)store.transaction(()=>{store.assertWriter();for(const row of rows)statement.run(...row);});
  if(!store.renew())throw Error('Activity-index writer lease was lost.');
 };
 let read=[],seen=0;
 for(const file of files){
  const name=path.join(directory,file),stamp=fileStamp(parser,await stat(name,{bigint:true}));
  let page=recall(get.get(file),stamp);
  if(page===undefined){
   page=readPage(JSON.parse(await readFile(name,'utf8')).value);
   // A file replaced during the read keeps its old row or none.
   const after=page===undefined?null:await stat(name,{bigint:true}).catch(()=>null);
   if(after&&fileStamp(parser,after)===stamp)read.push([file,stamp,JSON.stringify(page)]);
  }
  if(++seen%batch===0){write(read,put);read=[];}
  if(page)yield page;
 }
 write(read,put);
 const present=new Set(files),gone=[];
 for(const {file} of store.db.prepare('SELECT file FROM topic_page_memo').iterate())if(!present.has(file))gone.push([file]);
 for(let i=0;i<gone.length;i+=batch){write(gone.slice(i,i+batch),remove);await new Promise(setImmediate);}
}
