import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Window} from 'happy-dom';
import {freshLoader} from './test-support/viteRunner.mjs';
import {transcriptLanguage as serverReader} from '../server/transcript-language.mjs';

// The browser reads the annotation natively; it must agree with the server reader.
test('browser transcript language matches the server reader',async t=>{
  const window=new Window({url:'http://localhost/'});
  const original=Object.getOwnPropertyDescriptor(globalThis,'DOMParser');
  Object.defineProperty(globalThis,'DOMParser',{value:window.DOMParser,configurable:true,writable:true});
  const load=await freshLoader({configFile:false,server:{middlewareMode:true,hmr:false,ws:false,watch:null},optimizeDeps:{noDiscovery:true}});
  t.after(async()=>{await load.close();await window.happyDOM.close();if(original)Object.defineProperty(globalThis,'DOMParser',original);else delete globalThis.DOMParser;});
  const {transcriptLanguage}=await load('/src/transcriptLanguage.ts');
  const samples=[
    null,'',
    '<speech><p>Plain.</p></speech>',
    '<speech xml:lang="FR"><p xml:lang="fr-t-en-t0-mtec">Texte</p></speech>',
    '<a xml:lang="en"><b xml:lang="de-t-hu"/><b xml:lang="de-t-hu"/><c xml:lang=""/></a>',
    '<speech><p>unclosed</speech>',
    '<!DOCTYPE x [<!ENTITY a "b">]><x xml:lang="en"/>',
    '<x xmlns:xml="http://www.w3.org/XML/1998/namespace"><y xml:lang="el-mtec"/></x>',
  ];
  for(const xml of samples)assert.deepEqual(transcriptLanguage(xml),serverReader(xml),String(xml));
});
