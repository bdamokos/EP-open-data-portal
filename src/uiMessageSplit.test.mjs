import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build, parseSync} from 'vite';
import {splitUiMessages} from '../scripts/split-ui-messages.mjs';
import {createAppUiI18n} from './uiCatalogues.mjs';
import {createUiI18n, UI_LANGUAGES} from './uiI18n.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const split=splitUiMessages(root);
const raw=Object.fromEntries(UI_LANGUAGES.filter(language=>language!=='en').map(language=>[language,JSON.parse(readFileSync(new URL(`./ui-locales/${language}.json`,import.meta.url),'utf8'))]));
function walk(node,visit) {
  if(!node||typeof node!=='object')return;
  if(Array.isArray(node)){for(const item of node)walk(item,visit);return;}
  if(typeof node.type==='string'&&visit(node)===false)return;
  for(const value of Object.values(node))walk(value,visit);
}
const partsFor=file=>[split.startup,...(split.modules.get(file)??[]).map(name=>split.parts.get(name))];
const shipped=[split.startup,...split.parts.values()];

test('startup and lazy parts together hold every message, unchanged',()=>{
  const messages=new Set(),aliases=new Set();
  for(const part of shipped) {
    for(const [id,message] of Object.entries(part.messages)){assert.deepEqual(message,split.source[id],id);messages.add(id);}
    for(const [id,target] of Object.entries(part.aliases)){assert.equal(target,split.aliases[id],id);aliases.add(id);}
  }
  assert.deepEqual([...messages].sort(),Object.keys(split.source).sort());
  assert.deepEqual([...aliases,...split.unusedAliases].sort(),Object.keys(split.aliases).sort());
});

test('each module finds every message it can ask for in startup or its own parts',()=>{
  for(const [file,ids] of split.references) {
    if(!file.startsWith('src/'))continue;
    const parts=partsFor(file);
    for(const id of ids) {
      const target=parts.find(part=>Object.hasOwn(part.aliases,id))?.aliases[id]??id;
      assert.equal(target,Object.hasOwn(split.aliases,id)?split.aliases[id]:id,`${file}: ${id}`);
      assert(parts.some(part=>Object.hasOwn(part.messages,target)),`${file}: ${id}`);
    }
  }
});

test('message IDs built at run time start with a dotted string the build can see',()=>{
  const problems=[];
  for(const file of split.references.keys()) {
    if(!file.startsWith('src/')||file==='src/uiCataloguesCore.mjs')continue;
    const code=readFileSync(root+file,'utf8'),stems=new Set(),built=[];
    const dotted=node=>{const texts=[];walk(node,item=>{if(item.type==='Literal')texts.push(item.value);});return texts.some(text=>typeof text==='string'&&text.includes('.'));};
    // The first piece of 'topics.kind.'+kind, `topics.kind.${kind}` and (a ? 'x.y' : 'x.z')+kind.
    const first=node=>node.type==='BinaryExpression'&&node.operator==='+'?first(node.left):node;
    walk(parseSync(file,code).program,node=>{
      if(node.type==='VariableDeclarator'&&node.id.type==='Identifier'&&node.init&&dotted(node.init))stems.add(node.id.name);
      const id=node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&['t','rich','messageLocale','pluralCategoryFor'].includes(node.callee.property.name)?node.arguments[0]
        :node.type==='JSXOpeningElement'&&/^Ui(?:Annotated)?Message$/.test(node.name.name)?node.attributes.find(attribute=>attribute.name?.name==='id')?.value:null;
      if(id)walk(id,item=>{if(item.type==='TemplateLiteral'&&item.expressions.length||item.type==='BinaryExpression'&&item.operator==='+')built.push(item);return item.type!=='MemberExpression';});
    });
    for(const node of built) {
      const start=first(node);
      const seen=start.type==='TemplateLiteral'?start.quasis[0].value.cooked.includes('.'):start.type==='Identifier'?stems.has(start.name):dotted(start);
      if(!seen)problems.push(`${file}: ${code.slice(node.start,node.end)}`);
    }
  }
  assert.deepEqual(problems,[]);
});

test('late registration renders the same text as the full catalogue in every language',()=>{
  const full=createAppUiI18n(raw);
  const partial=createUiI18n({source:split.startup.messages,translations:split.locales,partialSource:true});
  const before=partial.forLocale('en'),lazyId=Object.keys([...split.parts.values()][0].messages)[0];
  assert.equal(before.t(lazyId),lazyId);
  for(const part of split.parts.values())partial.extend(part.messages);
  assert.notEqual(before.t(lazyId,new Proxy({},{has:()=>true,get:()=>'x',getOwnPropertyDescriptor:()=>({value:'x',configurable:true})})),lazyId,'existing formatters see registered messages');
  for(const language of UI_LANGUAGES) {
    const expected=full.forLocale(language),actual=partial.forLocale(language);
    for(const [id,message] of Object.entries(split.source)) {
      const templates=typeof message==='string'?[message]:Object.values(message);
      const values=Object.fromEntries(templates.flatMap(text=>[...text.matchAll(/(?<!\{)\{(\w+)\}/g)].map(match=>[match[1],'«'+match[1]+'»'])));
      assert.equal(actual.messageLocale(id),expected.messageLocale(id),`${language}: ${id}`);
      for(const count of message.plural?[0,1,2,3,5,11,21,1000000]:[null]) {
        if(message.plural)values[message.plural]=count;
        assert.equal(actual.t(id,values),expected.t(id,values),`${language}: ${id} @ ${count}`);
      }
    }
  }
});

test('every built chunk loads the messages of its modules before running them',async()=>{
  const result=await build({root,logLevel:'silent',build:{write:false}});
  const chunks=new Map(result.output.filter(file=>file.type==='chunk').map(chunk=>[chunk.fileName,chunk]));
  const closure=start=>{
    const seen=new Set();
    (function visit(name){if(seen.has(name)||!chunks.has(name))return;seen.add(name);chunks.get(name).imports.forEach(visit);})(start);
    return seen;
  };
  const prefix='\0virtual:ui-messages/';
  const partsIn=chunk=>chunk.moduleIds.filter(id=>id.startsWith(prefix)).map(id=>id.slice(prefix.length));
  const emitted=new Set();
  for(const chunk of chunks.values()) {
    const loaded=new Set([...closure(chunk.fileName)].flatMap(name=>partsIn(chunks.get(name))));
    for(const id of chunk.moduleIds) {
      const file=id.split('?')[0].replace(root,'');
      for(const name of split.modules.get(file)??[]){assert(loaded.has(name),`${chunk.fileName}: ${file} needs ${name}`);emitted.add(name);}
    }
  }
  assert(emitted.size>50,'lazy modules carry their own messages');
  const initial=closure([...chunks.values()].find(chunk=>chunk.isEntry).fileName);
  assert.deepEqual([...initial].flatMap(name=>partsIn(chunks.get(name))),[],'lazy messages stay out of the first load');
  // React keeps its file across application releases; no chunk cycle can run a module early.
  const react=[...chunks.values()].filter(chunk=>chunk.moduleIds.some(id=>/node_modules\/(?:react|react-dom|scheduler)\//.test(id)));
  assert.equal(react.length,1);
  assert.equal(react[0].name,'vendor-react');
  assert(react[0].moduleIds.every(id=>/node_modules\/(?:react|react-dom|scheduler)\//.test(id)));
  for(const name of chunks.keys())for(const imported of chunks.get(name).imports)assert(!closure(imported).has(name),`circular chunks: ${name} and ${imported}`);
});
