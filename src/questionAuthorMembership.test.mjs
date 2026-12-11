import test from 'node:test';
import assert from 'node:assert/strict';
import {act,createElement} from 'react';
import {Window} from 'happy-dom';
import {freshLoader} from './test-support/viteRunner.mjs';
import {sourceTitle} from '../server/source-titles.mjs';

const stats=()=>({uniquePeople:3,uniqueCurrentMeps:1,peopleOutsideCurrentRoster:2,denominator:1,referenceDate:'2026-10-17',basis:'current roster',metadataSourceDates:{from:null,to:null},
  dimensions:{country:[{label:'HU',count:1}],group:[{label:'PPE',count:1}],gender:[{label:'Female',count:1}],age:[]}});
const person=(id,name,currentMep,extra={})=>({id,name,currentMep,personUri:'https://data.europarl.europa.eu/person/'+id,...extra});
const authors=()=>[
  person('1001','Current author',true,{country:'HU',group:'PPE'}),
  person('1002','Former author',false,{profileUrl:'https://www.europarl.europa.eu/meps/en/1002'}),
  person('1003','Second former author',false),
];
const questions=(selectedStats=stats(),people=authors())=>({window:{start:'2026-07-01',end:'2026-10-17'},counts:{selectedQuestions:1},selection:{},clusters:[],words:[],stats:selectedStats,selectedStats,
  analysis:{language:'en',unassignedQuestions:0,missingEnglishTitles:0},coverage:{indexComplete:true,truncated:false},
  questions:[{id:'E-10-2026-000001',date:'2026-10-01',kind:'QUESTION_WRITTEN',title:'Fixture question',titleLanguage:'en',authors:people,answers:[]}],offset:0,nextOffset:null});

async function harness(t,{response=questions(),language='en',followups={ready:false},documents={}}={}) {
  const window=new Window({url:'http://localhost/?view=questions'});
  const globals={window,document:window.document,location:window.location,history:window.history,Event:window.Event,CSS:window.CSS,
    HTMLElement:window.HTMLElement,HTMLButtonElement:window.HTMLButtonElement,ResizeObserver:class {observe(){} disconnect(){}},
    IntersectionObserver:class {constructor(callback){this.callback=callback;}observe(target){this.callback([{target,isIntersecting:true}]);}disconnect(){}},
    requestAnimationFrame:window.requestAnimationFrame.bind(window),IS_REACT_ACT_ENVIRONMENT:true};
  const originals=new Map(Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  let loadModule,root;
  t.after(async()=>{if(root)await act(async()=>root.unmount());if(loadModule)await loadModule.close();await window.happyDOM.close();for(const [key,descriptor] of originals)descriptor?Object.defineProperty(globalThis,key,descriptor):delete globalThis[key];});
  const calls=[],memberCalls=[];
  t.mock.method(globalThis,'fetch',async (input,options)=>{
    const url=new URL(input,window.location.href);calls.push(url);
    assert.equal(url.origin,'http://localhost','membership tests must never use remote source data');
    if(/^\/api\/portrait\/\d+$/.test(url.pathname))return new Response('',{status:404});
    if(url.pathname==='/api/insights/saved'){
      assert.equal(options.method,'POST');
      assert(!url.searchParams.has('ids'));
      url.posted=JSON.parse(options.body).questions;
      return Response.json({questions:[],followups});
    }
    if(url.pathname==='/api/insights/record-topics')return Response.json({ready:false});
    if(url.pathname.startsWith('/api/document/')){
      const id=url.pathname.split('/').at(-1);assert(Object.hasOwn(documents,id));
      return Response.json(documents[id]);
    }
    assert(url.pathname.endsWith('/insights/questions'),'only the configured question and portrait fixtures are allowed');
    return Response.json(response);
  });
  loadModule=await freshLoader({configFile:false,server:{middlewareMode:true,hmr:false,ws:false,watch:null},optimizeDeps:{noDiscovery:true},oxc:{jsx:{runtime:'automatic'}}});
  const {QuestionTopics}=await loadModule('/src/QuestionTopics.tsx'),shared=await loadModule('/src/InsightShared.tsx'),{createRoot}=await import('react-dom/client');
  const container=document.createElement('div');document.body.append(container);root=createRoot(container);
  const render=element=>act(async()=>root.render(element));
  await render(createElement(QuestionTopics,{language,onBack(){},onMember:(...args)=>memberCalls.push(args)}));
  return {window,container,calls,memberCalls,render,shared,caption:()=>container.querySelector('.insight-demographics > small')};
}

test('Questions counts current and former authors together and labels former MEPs without changing current-roster charts or navigation',async t=>{
  const h=await harness(t);
  assert.equal(h.container.querySelector('.insight-question-results > .insight-section-heading > span').textContent,'1 question · 3 MEP authors · Jul 1, 2026 — Oct 17, 2026');
  assert.equal(h.caption().textContent,'Current MEPs: 1 · former MEPs: 2 · each person counted once');
  assert.doesNotMatch(h.caption().textContent,/other speakers|outside the current roster/);
  assert.equal(h.container.querySelector('.insight-donut-total').textContent,'1','former authors do not inflate the current-roster charts');
  assert.equal(h.container.querySelector('.insight-country-table li strong').textContent,'1');
  assert.equal(h.container.querySelector('.insight-country-table li small').textContent,'100%');
  assert.equal(h.container.querySelector('.insight-gender-strip').getAttribute('aria-label'),'Female: 1');
  const cards=[...h.container.querySelectorAll('.insight-people article')];
  assert.equal(cards.length,3);
  assert.deepEqual(cards.map(card=>card.querySelector('.insight-person-membership')?.textContent||null),[null,'Former MEP','Former MEP']);
  const current=cards[0].querySelector('a'),former=cards[1].querySelector('a');
  assert.equal(new URL(current.href).searchParams.get('member'),'1001');
  assert.equal(new URL(current.href).searchParams.get('module'),'profile');
  assert.equal(former.href,'https://www.europarl.europa.eu/meps/en/1002');
  assert.equal(former.target,'_blank');
  await act(async()=>current.click());
  assert.deepEqual(h.memberCalls,[[1001,undefined]]);
  assert.equal(cards[0].querySelector('img').getAttribute('src'),'/api/portrait/1001?v=3','author portraits render their real URL directly');
});

test('Questions labels former MEPs in English when the selected display language is Hungarian',async t=>{
  const h=await harness(t,{language:'hu'});
  assert.equal(h.caption().closest('[lang]').lang,'en');
  const labels=[...h.container.querySelectorAll('.insight-person-membership')];
  assert.equal(labels.length,2);
  assert(labels.every(node=>node.textContent==='Former MEP'&&node.lang==='en'));
  assert.equal(h.container.querySelector('.insight-country-table li span').lang,'hu','existing localized country labels retain their own boundary');
});

test('Questions suppresses the former-MEP caption when zero and uses singular wording for one former MEP',async t=>{
  for(const formerCount of [0,1])await t.test(String(formerCount),async t=>{
    const selectedStats={...stats(),uniquePeople:1+formerCount,peopleOutsideCurrentRoster:formerCount};
    const h=await harness(t,{response:questions(selectedStats,authors().slice(0,1+formerCount))});
    assert.equal(h.caption().textContent,formerCount?'Current MEPs: 1 · former MEP: 1 · each person counted once':'1 current MEP · each person counted once');
    assert.equal(h.container.querySelectorAll('.insight-person-membership').length,formerCount);
    assert.equal(h.container.querySelector('.insight-question-results > .insight-section-heading > span').textContent,`1 question · ${1+formerCount} MEP author${formerCount?'s':''} · Jul 1, 2026 — Oct 17, 2026`);
  });
});

test('shared plenary demographics and people keep their default captions and do not acquire former-MEP labels',async t=>{
  const h=await harness(t);
  await h.render(createElement('div',null,
    createElement(h.shared.InsightDemographics,{stats:stats()}),
    createElement(h.shared.InsightPeople,{people:authors()})));
  assert.equal(h.caption().textContent,'Current MEPs: 1 · other speakers: 2 · each person counted once');
  assert.equal(h.container.querySelectorAll('.insight-person-membership').length,0,'the question-specific label does not affect plenary or other callers');
  assert.equal(h.container.querySelectorAll('.insight-people article').length,3);
});

test('Questions renders decoded title entities and markup-shaped source text as escaped text',async t=>{
  const response=questions(),literal='DYPA&nbsp; &amp; &lt;img src=x onerror=alert(1)&gt; <b>literal</b> &amp;nbsp;';
  response.questions[0].title=sourceTitle(literal);
  const h=await harness(t,{response}),heading=h.container.querySelector('.insight-question-heading h3');
  assert.equal(heading.textContent,'DYPA\u00a0 & <img src=x onerror=alert(1)> literal &nbsp;');
  assert.equal(heading.getAttribute('lang'),'en');
  assert.equal(heading.children.length,0,'decoded markup never creates elements');
  assert(heading.innerHTML.includes('&lt;img'));assert(!heading.innerHTML.includes('&lt;b&gt;'));
});

test('Questions renders the published CO2 title with a text subscript',async t=>{
  const response=questions();
  response.questions[0].title=sourceTitle('VAT and CO<sub class="chemical"><i>2</i></sub>-related costs in <strong>Cypriot</strong> electricity bills');
  const h=await harness(t,{response}),heading=h.container.querySelector('.insight-question-heading h3');
  assert.equal(heading.textContent,'VAT and CO₂-related costs in Cypriot electricity bills');
  assert.equal(heading.children.length,0);
});

test('political groups count dated contributions while person demographics retain their own denominator',async t=>{
  const selected=stats();selected.groupContributions={rows:[{label:'S&D',count:2},{label:'Renew',count:1}],total:4,unavailable:1,dateBasis:'question document_date'};
  const h=await harness(t,{response:questions(selected)});
  assert.equal(h.container.querySelector('.insight-donut-total').textContent,'3');
  assert.equal(h.container.querySelector('.insight-donut-caption').textContent,'Assigned');
  assert.match(h.container.querySelector('.insight-demographics').textContent,/3 of 4 contributions assigned · Percentages of assigned contributions/);
  assert.equal(h.container.querySelector('.insight-country-table li strong').textContent,'1');
  assert.match(h.caption().textContent,/Country, gender and age: Current MEPs: 1 · former MEPs: 2 · each person counted once/);
});

test('Questions batches follow-ups, prioritises a shared author and reads the new question without the former member scope',async t=>{
  const response=questions(),original=response.questions[0];
  original.answers=[{id:original.id+'-ASW'}];
  response.questions.push({...original,id:'P-10-2026-000009',answers:[]});
  const followup=(id,sameAuthor,name)=>({id,sameAuthor,title:'Follow-up '+id,titleLanguage:'fr',date:'2026-10-16',
    authors:name?[{id:sameAuthor?'1001':'2001',name}]:[],excerpt:'In reply to E-000001/2026…',
    sourceUrl:'https://data.europarl.europa.eu/'+id,fetchedAt:'2026-10-17T00:00:00Z'});
  const other=followup('P-10-2026-000004',false,'Other MEP'),same=followup('E-10-2026-000002',true,'Current author');
  const records=[{id:original.id,followups:[other,followup('E-10-2026-000003',null),same]}];
  const doc=id=>({id,selectedDocumentId:id,files:[],answers:[],selectedText:{status:'available',paragraphs:['Full text '+id],textLanguage:'en',availableTextLanguages:['en']}});
  const {container,calls}=await harness(t,{response,followups:{ready:true,records},documents:{[other.id]:doc(other.id),[original.id]:doc(original.id)}});
  const article=container.querySelector('.insight-question-list article');
  const groups=[...article.querySelectorAll('.question-followups > details')];
  assert.deepEqual(groups.map(g=>g.dataset.sharedAuthor),['true','false','unknown']);
  assert.match(groups[0].querySelector('summary').textContent,/original author \(1\)/);
  assert.match(groups[1].querySelector('summary').textContent,/other authors \(1\)/);
  assert.equal(groups[2].querySelector('summary').textContent,'Follow-up questions (1)');
  assert.equal(container.querySelectorAll('.question-followups').length,1);
  assert.equal(article.querySelector('.explorer-question-status').dataset.answered,'true');
  assert.equal(groups[1].querySelector('.followup-title span').lang,'fr');
  assert.match(groups[1].textContent,/Other MEP/);
  assert(!calls.some(u=>u.pathname.includes('/document/')));
  const button=groups[1].querySelector('button');
  await act(async()=>{groups[1].open=true;button.click();});
  assert.equal(button.getAttribute('aria-expanded'),'true');
  assert.equal(groups[1].querySelector('blockquote').lang,'en');
  assert.equal(groups[1].querySelector('a').href,other.sourceUrl);
  assert.match(groups[1].querySelector('.insight-reader-text').textContent,/Full text P-10-2026-000004/);
  assert(!calls.find(u=>u.pathname.endsWith(other.id)).searchParams.has('member'));
  await act(async()=>button.click());
  assert.equal(groups[1].querySelector('.insight-inline-reader'),null);
  await act(async()=>article.querySelector('.insight-reading-actions button').click());
  assert.equal(article.querySelectorAll('.question-followups').length,1);
  const lookups=calls.filter(u=>u.pathname.endsWith('/saved'));
  assert.equal(lookups.length,1);
  assert.deepEqual(lookups[0].posted,[original.id,'P-10-2026-000009']);
});
