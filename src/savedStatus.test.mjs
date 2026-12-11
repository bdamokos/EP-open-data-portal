import {automaticRecovery,installRetryClock} from './test-support/automaticRecovery.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import {createElement,act,StrictMode,Fragment} from 'react';import {Window} from 'happy-dom';import {freshLoader} from './test-support/viteRunner.mjs';
const baseline={activityVersion:3,activityIdsComplete:true,revision:'old',answerIds:[],latestIds:['old']};
const member=(extra={})=>({kind:'mep',id:'42',title:'Fixture member',savedAt:1,...extra});
const settle=()=>act(async()=>{});
async function harness(t,items=[member()],v2=false,dossiers=[]) {
 const window=new Window({url:'http://localhost/'}),globals={window,document:window.document,Event:window.Event,IntersectionObserver:window.IntersectionObserver,HTMLElement:window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true};
 const originals=new Map(Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));for(const [key,value] of Object.entries(globals))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
 window.localStorage.setItem(v2?'ep.following.v2':'ep.bookmarks.v1',JSON.stringify({version:v2?2:1,items}));
 window.localStorage.setItem('ep.following.dossiers.v1',JSON.stringify({version:1,items:dossiers}));
 const requests=[],opened=[],waiting=[];let root,loadModule,fail='',failureStatus=503,routeFailures={},delayedFailure='',rawFailure=null,conflict=0,defer=false,inflight=0,maxInflight=0,memberGate=null,statusGate=null,manifestGate=null;
 let status={epoch:'one',generation:5,marksReady:true,indexComplete:true,publishedAt:null};
 let ids=[['old',0,5]],entries=[],memberDetail=null,questionAnswers=[],followups={ready:true,records:[]},membershipLists={incoming:{status:'fresh'},outgoing:{status:'fresh'}},invalidMembership=false;
 t.after(async()=>{if(root)await act(async()=>root.unmount());for(const finish of waiting.splice(0))finish();t.mock.timers.reset();if(loadModule)await loadModule.close();await window.happyDOM.close();for(const [key,value] of originals)value?Object.defineProperty(globalThis,key,value):delete globalThis[key];});
 t.mock.method(globalThis,'fetch',async(input,options)=>{
  const url=new URL(input,window.location.href),route=url.pathname.split('/').at(-1);requests.push({url,route,options});
  if(rawFailure?.route===route)return new Response(rawFailure.error?new ReadableStream({start(controller){controller.error(rawFailure.error);}}):rawFailure.body,{status:rawFailure.status,headers:rawFailure.headers});
  if(routeFailures[route]){if(delayedFailure===route)await new Promise(resolve=>setImmediate(resolve));return Response.json({error:{message:'Independent failure'}},{status:routeFailures[route]});}
  if(fail===route)return Response.json({error:{code:'fixture_failure',message:'Fixture unavailable'}},{status:failureStatus,headers:failureStatus===429?{'Retry-After':'300'}:{}});
  if(conflict&&route==='following-manifest'){conflict--;return Response.json({error:{code:'generation_changed',message:'Changed'}},{status:409});}
  if(route==='following-status'){
   const response=Response.json(status),gate=statusGate;statusGate=null;
   if(gate){gate.started();await gate.wait;}return response;
  }
  if(route==='following-groups')return Response.json({epoch:status.epoch,generation:status.generation,members:{'42':{coverage:'complete',stale:false}},events:status.generation>=6?[{id:'42:group:2026-06-17:7035',mep:'42',type:'group-changed',date:'2026-06-17',mark:6,from:{org:'org/7038',groupId:'org/SD',code:'S&D'},to:{org:'org/7035',groupId:'org/RENEW',code:'Renew'}}]:[]});
  if(route==='following-dossiers')return Response.json({epoch:status.epoch,generation:status.generation,indexComplete:true,items:[]});
  if(route==='following-membership')return Response.json({epoch:invalidMembership?'invalid':status.epoch,generation:status.generation,lists:membershipLists,members:{'42':{status:'former',roster:'absent',endDate:'2026-04-13'}},events:status.generation>=6?[{id:'42-m-1:end',mep:'42',type:'mandate-ended',subtype:null,date:'2026-04-13',mark:6}]:[]});
  if(route==='following-manifest'){const gate=manifestGate;manifestGate=null;if(gate){gate.started();await gate.wait;}return Response.json({epoch:status.epoch,generation:status.generation,rosterBasis:'publication',indexComplete:true,members:Object.fromEntries([...items.filter(x=>x.kind==='mep'),member()].map(x=>[x.id,[status.generation,3,1,0]]))});}
  if(route==='following-member'){
   const response=Response.json({epoch:status.epoch,generation:status.generation,member:url.searchParams.get('member'),status:'available',rosterBasis:'publication',ids,entries,...memberDetail?.(url.searchParams.get('member')),truncated:0});
   const gate=memberGate;memberGate=null;if(gate){gate.started();await gate.wait;}
   inflight++;maxInflight=Math.max(maxInflight,inflight);
   if(defer)await new Promise(resolve=>waiting.push(resolve));inflight--;
   return response;
  }
  if(route==='saved')return Response.json({followups,questions:(JSON.parse(options.body).questions||[]).map(id=>({id,status:'available',title:'Question',revision:'one',answers:questionAnswers})),coverage:{indexComplete:true}});
  assert.fail('Unexpected route '+url);
 });
 loadModule=await freshLoader({configFile:false,server:{middlewareMode:true,hmr:false,ws:false,watch:null},optimizeDeps:{noDiscovery:true},oxc:{jsx:{runtime:'automatic'}}});
 const {Saved}=await loadModule('/src/Saved.tsx'),controls=await loadModule('/src/SavedControls.tsx'),{createRoot}=await import('react-dom/client');
 // Control notification expiry and background-check deadlines after module loading.
 t.mock.timers.enable({apis:['setTimeout']});
 const tick=ms=>act(async()=>{t.mock.timers.tick(ms);});
 const container=document.createElement('div');document.body.append(container);installRetryClock(t);root=createRoot(container);
 function Checks({language,following}){controls.useSavedChecks(language,following);return null;}
 const render=(language='en',strict=false,following=true,members)=>act(async()=>root.render(createElement(strict?StrictMode:Fragment,null,(harness.focusChecks||!following)&&createElement(Checks,{language,following}),createElement(controls.SavedNav,{onClick(){}}),following&&createElement(Saved,{members,language,onBack(){},onMember:(...args)=>opened.push(args),renderActivity:({member,sourceId,profileHref,onOpenProfile})=>createElement('div',null,'Inline '+member+' '+sourceId,createElement('a',{href:profileHref,onClick:event=>{event.preventDefault();onOpenProfile();}},'Open in profile'))}))));
 const click=async(text,scope=container)=>{await act(async()=>{const button=[...scope.querySelectorAll('button')].find(x=>x.textContent===text);assert(button,'Missing '+text+' in '+scope.textContent);button.click();});await settle();};
 const check=async()=>{await background(true);await settle();};
 const background=(force=false,lang='en')=>act(async()=>{await controls.checkSaved(lang,force).catch(()=>{});});
 const holdNextDetail=()=>{let started,release;const ready=new Promise(resolve=>started=resolve),wait=new Promise(resolve=>release=resolve);memberGate={started,wait};return {ready,release};};
 const holdNextStatus=()=>{let started,release;const ready=new Promise(resolve=>started=resolve),wait=new Promise(resolve=>release=resolve);statusGate={started,wait};return {ready,release};};
 const holdNextManifest=()=>{let started,release;const ready=new Promise(resolve=>started=resolve),wait=new Promise(resolve=>release=resolve);manifestGate={started,wait};return {ready,release};};
 return {mount:node=>act(async()=>root.render(node)),load:path=>loadModule(path),setRawFailure:value=>rawFailure=value,setFailures:(errors,delayed='')=>{routeFailures=errors;delayedFailure=delayed;},holdNextManifest,tick,setMembershipLists:lists=>membershipLists=lists,invalidMembership:value=>invalidMembership=value,window,container,controls,requests,opened,holdNextDetail,holdNextStatus,setFollowups:value=>followups=value,setQuestionAnswers:answers=>questionAnswers=answers,render,click,check,background,setStatus:extra=>Object.assign(status,extra),setDetail:(next,rich=[])=>{ids=next;entries=rich;},setMemberDetail:value=>memberDetail=value,fail:(route,status=503)=>{fail=route;failureStatus=status;},conflict:()=>conflict++,item:()=>controls.savedStore.snapshot().items[0],clear:()=>act(async()=>root.render(null)),defer:()=>defer=true,finish:()=>act(async()=>{for(const finish of waiting.splice(0))finish();}),max:()=>maxInflight};
}
const cards=h=>[...h.container.querySelectorAll('.explorer-saved-items>article')];
const rows=card=>[...card.querySelectorAll('.explorer-saved-disclosure')];
const dispatch=async(h,node,extra={},type='click')=>{const event=new h.window.MouseEvent(type,{bubbles:true,cancelable:true,button:0,...extra});await act(async()=>node.dispatchEvent(event));return event;};
const speech={id:'late',title:'Late speech',titleLanguage:'fr',date:'2026-01-01',kind:'activity',recordKind:'speech',category:'plenary-contributions',mark:6};
async function newSpeech(h){await h.render('en',true);await h.check();h.setStatus({generation:6});h.setDetail([['old',0,5],['late',0,6]],[speech]);await h.check();await settle();}

test('Opening a question on one followed MEP reads it on the others and keeps their rows in place',async t=>{
 const now=Date.now(),id='E-10-2026-000001',entry={id,title:'Shared question',date:'2026-10-22',kind:'activity',category:'written-questions',discoveredAt:now,readAt:null};
 const other={...entry,id:'E-10-2026-000002',title:'Other question'};
 const h=await harness(t,[member({title:'First member',entries:[entry]}),member({id:'43',title:'Second member',entries:[entry,other]}),{kind:'question',id,memberId:'42',title:'Shared question',savedAt:2,availability:'available',entries:[],changedAt:now}],true);
 await h.render();
 const card=title=>cards(h).find(x=>x.querySelector('h3').textContent===title),row=(scope,title)=>rows(scope).find(x=>x.textContent.includes(title)),isNew=node=>Boolean(node.querySelector('.explorer-saved-new'));
 const second=card('Second member'),followedQuestion=[...cards(h)].find(x=>x.querySelector('h3').textContent==='Shared question');
 assert(isNew(row(second,'Shared question')));assert.match(followedQuestion.textContent,/Question details changed/);
 await dispatch(h,row(card('First member'),'Shared question'));
 const shared=row(second,'Shared question');
 assert(shared&&!isNew(shared),'the other copy is read and stays listed');assert.equal(shared.getAttribute('aria-expanded'),'false');
 assert(isNew(row(second,'Other question')),'a different question stays new');
 assert.doesNotMatch(followedQuestion.textContent,/Question details changed/);
 await dispatch(h,shared);assert.equal(shared.getAttribute('aria-expanded'),'true');
});
test('Following starts unread-first and keeps cards and expanded rows in place while reading',async t=>{
 const now=Date.now(),fresh={...speech,discoveredAt:now,readAt:null};
 const h=await harness(t,[member({title:'Quiet member'}),member({id:'43',title:'Expired member',entries:[{...fresh,discoveredAt:now-24*3600_000}]}),{kind:'question',id:'E-10-2026-003031',memberId:'42',title:'Unread question',savedAt:2,entries:[{...fresh,kind:'answer'}]},member({id:'44',title:'Unread member',entries:[fresh]})],true,[{kind:'dossier',id:'2025/0407(COD)',title:'Unread dossier',savedAt:3,entries:[{...fresh,eventKind:'stage'}],observations:{},gaps:{},lastAttempt:now}]);
 await h.render();
 const titles=()=>cards(h).map(card=>card.querySelector('h3').textContent);
 assert.deepEqual(titles(),['Unread question','Unread member','Unread dossier','Quiet member','Expired member']);
 const question=cards(h)[0],disclosure=rows(question)[0];
 await dispatch(h,disclosure);
 assert.deepEqual(titles(),['Unread question','Unread member','Unread dossier','Quiet member','Expired member']);
 assert.equal(cards(h)[0],question,'reading preserves the mounted card and its position');
 assert.equal(disclosure.getAttribute('aria-expanded'),'true');
 assert.match(question.textContent,/Inline 42 late/);
 await h.click('Mark all read',cards(h)[1]);
 assert.deepEqual(titles(),['Unread question','Unread member','Unread dossier','Quiet member','Expired member']);
 await h.render('fr');
 assert.equal(cards(h)[0],question,'language changes retain the current reading order');
 await h.clear();await h.render();
 assert.deepEqual(titles(),['Unread dossier','Quiet member','Expired member','Unread question','Unread member'],'a new visit prioritises remaining unread cards');
 const directory=ids=>({members:ids.map(id=>({id,firstName:'Member',lastName:String(id),countryCode:'MT',groupCode:null,memberships:[],imageUrl:'/assets/portrait-placeholder.svg'})),committees:[],index:{complete:true,error:null}});
 await act(async()=>{h.controls.coverageStore.observe(directory([42,43,44]),h.controls.savedStore.snapshot().items);h.controls.coverageStore.observe(directory([42,43,44,45]),h.controls.savedStore.snapshot().items);});
 assert.equal(h.container.querySelector('.explorer-saved-items').nextElementSibling,h.container.querySelector('.explorer-follow-suggestions'));
 assert.match(h.container.querySelector('.explorer-follow-suggestions').textContent,/Member 45/);
});

for(const kind of ['membership','group'])test(`Following keeps order for arriving ${kind} updates and marking them read`,async t=>{
 const h=await harness(t,[member({id:'43',title:'Quiet member'}),member({title:'Updated member'})],true);
 h.setStatus({epoch:membershipEpoch,[kind==='membership'?'membershipReady':'groupsReady']:true});
 await h.render();await h.check();
 assert.equal(cards(h)[0].querySelector('h3').textContent,'Quiet member');
 h.setStatus({generation:6});await h.check();
 assert.equal(cards(h)[0].querySelector('h3').textContent,'Quiet member','updates do not reorder an open page');
 await h.render('en',false,false);await h.render();
 assert.equal(cards(h)[0].querySelector('h3').textContent,'Updated member');
 await h.click('Mark all read',cards(h)[0]);
 assert.equal(cards(h)[0].querySelector('h3').textContent,'Updated member');
});

for(const kind of ['activity','answer'])test(`Following restores persisted ${kind} priority before a delayed reload manifest`,async t=>{
 const now=Date.now(),seen={activity:5,answer:2};
 const h=await harness(t,[member({id:'43',title:'Quiet member',seen:{activity:5,answer:3}}),member({id:'44',title:'Expired signal',seen,signals:{[kind]:[[kind==='activity'?6:3,now-24*3600_000]]}}),member({title:'Unread member',seen,signals:{[kind]:[[kind==='activity'?6:3,now-1000]]}})],true);
 h.setStatus({generation:6});h.setDetail([['late',kind==='answer'?1:0,kind==='answer'?3:6]],[{...speech,kind}]);
 const gate=h.holdNextManifest();await h.render();
 const titles=()=>cards(h).map(card=>card.querySelector('h3').textContent);
 assert.deepEqual(titles(),['Unread member','Quiet member','Expired signal']);
 const check=h.background();await gate.ready;
 assert.deepEqual(titles(),['Unread member','Quiet member','Expired signal'],'pending manifest keeps the restored order');
 await act(async()=>gate.release());await check;await settle();
 assert.deepEqual(titles(),['Unread member','Quiet member','Expired signal'],'manifest and details keep the restored order');
 assert(rows(cards(h)[0]).length>0,'the persisted signal materialises into a readable update');
 await dispatch(h,rows(cards(h)[0])[0]);
 assert.deepEqual(titles(),['Unread member','Quiet member','Expired signal'],'opening the restored update keeps the card in place');
});

test('Following affiliations use exact roster IDs, retain saved titles and omit former or loading affiliations',async t=>{
 const h=await harness(t,[member({title:'Saved name'}),member({id:'43',title:'Same name'}),{kind:'question',id:'E-10-2026-003031',title:'Saved question',memberId:'42',savedAt:1}],true);
 await h.render();
 assert.equal(h.container.querySelectorAll('.explorer-saved-heading>.portrait img').length,2);
 assert.equal(h.container.querySelector('.member-affiliation'),null);
 await h.render('hu',false,true,[{id:42,firstName:'Roster',lastName:'Name',groupCode:'PPE',countryCode:'HU'},{id:44,firstName:'Same',lastName:'name',groupCode:'Renew',countryCode:'FR'}]);
 const [current,former,question]=cards(h);
 assert.equal(current.querySelector('h3').textContent,'Saved name');
 assert.equal(current.querySelector('.member-affiliation').textContent,'EPP · Magyarország');
 assert.equal(former.querySelector('.member-affiliation'),null,'a matching name at another ID cannot supply an affiliation');
 assert(former.querySelector('.portrait img'));
 assert.equal(question.querySelector('.portrait'),null);assert.equal(question.querySelector('.member-affiliation'),null);
});

test('navigation checks before Following opens, then waits four hours for a prepared snapshot',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}}),member({id:'43',seen:{activity:5,answer:3}}),{kind:'question',id:'E-10-2026-003031',title:'Question',savedAt:1,baseline:{revision:'one',answerIds:[]},current:{revision:'one',answerIds:[]}}],true);const clock=installRetryClock(t);clock.pin(start);
 h.setStatus({epoch:'11111111-1111-1111-1111-111111111111',membershipReady:true,groupsReady:true});
 await h.render('en',true,false);await settle();
 assert.equal(h.container.textContent,'Following','total follows are not a notification');
 assert(h.requests.some(x=>x.route==='following-manifest'));
 assert(!h.requests.some(x=>x.route==='following-member'),'badge checks need no activity details');
 h.setStatus({generation:6});h.setQuestionAnswers([{id:'new-answer'}]);
 const initial=h.requests.filter(x=>x.route==='following-status').length;
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,initial,'prepared data is not polled every minute');
 clock.jump(4*60*60_000-60_000);await h.tick(4*60*60_000-60_000);await settle();
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'3 new');
 assert.equal(h.container.querySelector('.explorer-saved-count').title,'3 followed items have new updates');
 assert(!h.container.querySelector('.explorer-saved-view'));
 assert(!h.requests.some(x=>x.route==='following-member'),'multiple marker kinds still count each MEP once');
 const count=h.requests.filter(x=>x.route==='following-status').length;
 await act(async()=>h.window.dispatchEvent(new h.window.Event('focus')));
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count,'focus shares the polling throttle');
 await h.clear();clock.jump(4*60*60_000);await h.tick(4*60*60_000);
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count,'unmount cleans up polling');
});
test('background polling waits while hidden and refreshes on returning without opening Following',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 await h.render('en',false,false);await settle();
 const count=h.requests.filter(x=>x.route==='following-status').length;
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});
 h.setStatus({generation:6});clock.jump(4*60*60_000);await h.tick(4*60*60_000);
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count);
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});
 await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
 assert.equal(h.container.querySelector('.explorer-saved-count').title,'1 followed item has new updates');
});
test('unprepared data retries until ready and then backs off; a failed manifest retries sooner',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 h.setStatus({marksReady:false});await h.render('en',false,false);await settle();
 assert(!h.requests.some(x=>x.route==='following-manifest'));
 h.setStatus({marksReady:true,generation:6});h.fail('following-manifest');
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(h.controls.savedStore.snapshot().checkState,'error');
 h.fail('');await automaticRecovery(t);await settle();
 assert.equal(h.controls.savedStore.snapshot().checkState,'available');
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
 const count=h.requests.filter(x=>x.route==='following-status').length;
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count);
});
test('a manual failure replaces the prepared deadline with a one-minute retry',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 await h.render('en',false,false);await settle();
 clock.jump(120_000);h.fail('following-status');await h.background(true);
 assert.equal(h.controls.savedStore.snapshot().checkState,'error');
 const count=h.requests.filter(x=>x.route==='following-status').length;
 h.fail('');h.setStatus({generation:6});await automaticRecovery(t);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count+1);
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
});
test('A public question list recovers from a busy reader without navigation and bounds retries',async t=>{
 const h=await harness(t,[],true),id='E-10-2026-003031';
 const {FollowupBatch,FollowupList}=await h.load('/src/QuestionFollowups.tsx');
 const mount=()=>h.mount(createElement(FollowupBatch,{ids:[id],language:'en'},createElement(FollowupList,{id,language:'en',renderQuestion:()=>null})));
 const posts=()=>h.requests.filter(x=>x.route==='saved').length;
 h.setFollowups(null);await mount();assert.equal(posts(),1);
 h.setFollowups({ready:true,records:[{id,followups:[{id:'E-10-2026-004284',title:'Later question',date:'2026-10-01',authors:[],sameAuthor:true}]}]});
 await h.tick(2000);assert.equal(h.container.querySelector('.followup-title').textContent,'Later question');
 await h.tick(10000);assert.equal(posts(),2);
 await h.clear();h.setFollowups(null);await mount();
 await h.tick(2000);await h.tick(6000);await h.tick(60000);assert.equal(posts(),5);
 await h.clear();await mount();await h.clear();await h.tick(60000);assert.equal(posts(),6);
});

test('Saved retries missing follow-ups in the same generation without reprocessing answers',async t=>{
 const id='E-10-2026-003031',h=await harness(t,[{kind:'question',id,title:'Question',savedAt:1}],true);
 const clock=installRetryClock(t);clock.pin(Date.now());
 const posts=()=>h.requests.filter(x=>x.route==='saved').length;
 h.setFollowups(null);
 await h.render('en',false,false);await settle();
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
 await h.background();assert.equal(posts(),1);
 h.setFollowups({ready:true,records:[{id,followups:[]}]});
 h.setQuestionAnswers([{id:'ignored-on-optional-retry'}]);
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(posts(),2);
 assert.equal(h.controls.savedStore.snapshot().followups.records[0].id,id);
 assert.deepEqual(h.item().current.answerIds,[]);
 clock.jump(4*60*60_000);await h.tick(4*60*60_000);await settle();
 assert.equal(posts(),2);
});

test('A failed optional retry preserves answers and waits for the next regular check',async t=>{
 const id='E-10-2026-003031',h=await harness(t,[{kind:'question',id,title:'Question',savedAt:1}],true);
 const clock=installRetryClock(t);clock.pin(Date.now());
 const posts=()=>h.requests.filter(x=>x.route==='saved').length;
 h.setFollowups(null);
 await h.render('en',false,false);await settle();
 h.fail('saved');
 const gate=h.holdNextStatus();
 clock.jump(60_000);await h.tick(60_000);await gate.ready;
 clock.jump(500);gate.release();await settle();
 assert.equal(posts(),2);
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
 h.fail('');h.setFollowups({ready:true,records:[]});
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(posts(),2);
 const rest=4*60*60_000-60_000-500;
 clock.jump(rest);await h.tick(rest);await settle();
 assert.equal(posts(),3);
 assert.equal(h.controls.savedStore.snapshot().followups.ready,true);
});

test('question-only status failures recover on schedule despite a cached prepared status',async t=>{
 const start=Date.now();
 const h=await harness(t,[{kind:'question',id:'E-10-2026-003031',title:'Question',savedAt:1,baseline:{revision:'one',answerIds:[]},current:{revision:'one',answerIds:[]}}],true);const clock=installRetryClock(t);clock.pin(start);
 await h.render('en',false,false);await settle();h.fail('following-status');
 clock.jump(4*60*60_000);await h.tick(4*60*60_000);await settle();
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
 const count=h.requests.filter(x=>x.route==='following-status').length;
 h.fail('');h.setStatus({generation:6});h.setQuestionAnswers([{id:'new-answer'}]);
 await automaticRecovery(t);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count+1);
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
});
test('membership and group snapshots must be prepared before checks back off',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 h.setStatus({epoch:'11111111-1111-1111-1111-111111111111',membershipReady:false,groupsReady:false});
 await h.render('en',false,false);await settle();
 h.setStatus({membershipReady:true});clock.jump(60_000);await h.tick(60_000);await settle();
 assert(h.requests.some(x=>x.route==='following-membership'));
 assert(!h.requests.some(x=>x.route==='following-groups'));
 h.setStatus({groupsReady:true});clock.jump(60_000);await h.tick(60_000);await settle();
 assert(h.requests.some(x=>x.route==='following-groups'));
 const count=h.requests.filter(x=>x.route==='following-status').length;
 clock.jump(60_000);await h.tick(60_000);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-status').length,count);
});
test('hidden follow and language changes receive their pending initial check on visibility',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 await h.render('en',false,false);await settle();
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});
 const stored=JSON.parse(h.window.localStorage.getItem('ep.following.v2'));
 stored.items.push({kind:'question',id:'E-10-2026-003031',title:'Question',savedAt:2});
 await act(async()=>{
   h.window.localStorage.setItem('ep.following.v2',JSON.stringify(stored));
   h.window.dispatchEvent(new h.window.StorageEvent('storage',{key:'ep.following.v2'}));
 });
 await h.render('fr',false,false);clock.jump(120_000);await h.tick(120_000);
 assert(!h.requests.some(x=>x.route==='saved'),'no hidden request');
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});
 await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();
 const questions=h.requests.filter(x=>x.route==='saved');assert.equal(questions.length,1);
 assert.equal(questions[0].url.searchParams.get('lang'),'fr');
 assert.deepEqual(JSON.parse(questions[0].options.body).questions,['E-10-2026-003031']);
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
});
test('an in-flight check cannot launch the changed selection while the tab is hidden',async t=>{
 const h=await harness(t,[member({seen:{activity:5,answer:3}})],true),gate=h.holdNextStatus();
 await h.render('en',false,false);await gate.ready;
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});
 const stored=JSON.parse(h.window.localStorage.getItem('ep.following.v2'));
 stored.items.push({kind:'question',id:'E-10-2026-003031',title:'Question',savedAt:2});
 await act(async()=>{
   h.window.localStorage.setItem('ep.following.v2',JSON.stringify(stored));
   h.window.dispatchEvent(new h.window.StorageEvent('storage',{key:'ep.following.v2'}));
 });
 await act(async()=>gate.release());await settle();
 assert(!h.requests.some(x=>x.route==='saved'),'in-flight completion must defer the new question');
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});
 await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();
 assert.equal(h.requests.filter(x=>x.route==='saved').length,1);
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
});
test('a visible selection change that joined another check stays pending through hiding',async t=>{
 const question=id=>({kind:'question',id,title:id,savedAt:id.endsWith('1')?1:2});
 const h=await harness(t,[question('E-10-2026-003031')],true),gate=h.holdNextStatus();
 await h.render('en',false,false);await gate.ready;
 await act(async()=>h.controls.savedStore.toggle(question('E-10-2026-003032')));
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});
 await act(async()=>gate.release());await settle();
 const bodies=()=>h.requests.filter(x=>x.route==='saved').map(x=>JSON.parse(x.options.body).questions);
 assert.deepEqual(bodies(),[['E-10-2026-003031']]);
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});
 await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();
 assert.deepEqual(bodies().at(-1),['E-10-2026-003031','E-10-2026-003032']);
 assert.equal(h.controls.savedStore.snapshot().items[1].availability,'available');
});
test('a queued language change waits for visibility before starting its request',async t=>{
 const h=await harness(t,[{kind:'question',id:'E-10-2026-003031',title:'Question',savedAt:1}],true),gate=h.holdNextStatus();
 await h.render('en',false,false);await gate.ready;await h.render('fr',false,false);
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});
 await act(async()=>gate.release());await settle();
 const languages=()=>h.requests.filter(x=>x.route==='saved').map(x=>x.url.searchParams.get('lang'));
 assert.deepEqual(languages(),['en']);
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});
 await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();
 assert.deepEqual(languages(),['en','fr']);
});
test('failed initial checks and follows without a save timestamp retain the normal deadlines',async t=>{
 const start=Date.now();
 const h=await harness(t,[member({savedAt:undefined,seen:{activity:5,answer:3}})],true);const clock=installRetryClock(t);clock.pin(start);
 h.fail('following-status');await h.render('en',false,false);await settle();
 const count=()=>h.requests.filter(x=>x.route==='following-status').length;
 assert.equal(count(),1);clock.jump(1000);await h.tick(1000);await settle();assert.equal(count(),1);
 h.fail('');await automaticRecovery(t);await settle();assert.equal(count(),2);
 const manifests=h.requests.filter(x=>x.route==='following-manifest').length;
 clock.jump(1000);await h.tick(1000);await settle();
 assert.equal(h.requests.filter(x=>x.route==='following-manifest').length,manifests);
});

test('visible Following auto-resolves; inline read leaves the other MEP\'s different record new and leaving acknowledges nothing',async t=>{
 const h=await harness(t,[member(),member({id:'43',title:'Second member'})]);
 h.setMemberDetail(id=>id==='43'?{ids:[['old',0,5],['late-43',0,6]],entries:[{...speech,id:'late-43'}]}:null);await newSpeech(h);
 assert.equal(h.requests.filter(x=>x.route==='following-member').length,2);assert.doesNotMatch(h.container.textContent,/Open updates|Refresh updates/);
 const [first,second]=cards(h),row=rows(first)[0];assert.equal(row.getAttribute('aria-expanded'),'false');assert.equal(row.querySelector('[lang="fr"]').textContent,'Late speech');assert.match(row.href,/member=42&module=activities&activity=late/);
 await dispatch(h,row);assert.equal(row.getAttribute('aria-expanded'),'true');assert.match(first.textContent,/Inline 42 late/);assert(!row.querySelector('.explorer-saved-new'));assert(second.querySelector('.explorer-saved-new'));assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
 assert.equal(rows(first)[0],row,'read row keeps DOM position');await dispatch(h,first.querySelector('.explorer-saved-detail a'));assert.deepEqual(h.opened,[[42,'late']]);
 await act(async()=>h.window.dispatchEvent(new h.window.Event('pagehide')));await h.clear();assert.equal(h.controls.savedStore.snapshot().items[1].entries[0].readAt,null);
 await h.render();assert.equal(cards(h)[1].querySelector('details summary').textContent,'Earlier updates (1)');assert(cards(h)[0].querySelector('.explorer-saved-new'));
});
test('Profile marks nothing; modified and middle clicks preserve href and mark only that entry',async t=>{
 const h=await harness(t,[member(),member({id:'43',title:'Second member'})]);await newSpeech(h);await h.click('Profile',cards(h)[0]);assert.equal(h.item().entries[0].readAt,null);assert.deepEqual(h.opened,[[42,undefined]]);
 const row=rows(cards(h)[0])[0];const event=await dispatch(h,row,{ctrlKey:true});assert.equal(event.defaultPrevented,false);assert.equal(row.getAttribute('aria-expanded'),'false');assert(Number.isFinite(h.item().entries[0].readAt));
 const other=rows(cards(h)[1])[0];const middle=await dispatch(h,other,{button:1},'auxclick');assert.equal(middle.defaultPrevented,false);assert(Number.isFinite(h.controls.savedStore.snapshot().items[1].entries[0].readAt));
});
test('one expiry timer drops the badge and moves expired entries to Earlier updates without a storage write',async t=>{
 const start=Date.now();
 const entry={...speech,discoveredAt:start-86_400_000+1500,readAt:null};
 const h=await harness(t,[member({seen:{activity:6,answer:3},entries:[entry]})],true);const clock=installRetryClock(t);clock.pin(start);await h.render();assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
 const before=h.window.localStorage.getItem('ep.following.v2');
 clock.jump(1499);await h.tick(1499);assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
 assert.equal(h.window.localStorage.getItem('ep.following.v2'),before);
 clock.jump(1);await h.tick(1);
 assert(!h.container.querySelector('.explorer-saved-count'));assert.equal(cards(h)[0].querySelector('summary').textContent,'Earlier updates (1)');assert(!cards(h)[0].querySelector('.explorer-saved-new'));assert.equal(h.window.localStorage.getItem('ep.following.v2'),before);
});
test('history shows five expandable entries and a full-profile link; Mark all read retains recent history',async t=>{
 const now=Date.now(),entries=Array.from({length:8},(_,i)=>({...speech,id:'old-'+i,discoveredAt:now-i,readAt:now}));
 const h=await harness(t,[member({seen:{activity:6,answer:3},entries})],true);await h.render();const card=cards(h)[0];assert.equal(rows(card).length,5);assert.equal(card.querySelector('summary').textContent,'Earlier updates (8)');assert.equal(card.querySelector('details>a').textContent,'See all activity in the full profile');
 card.querySelector('details').open=true;await dispatch(h,rows(card)[0]);assert.match(card.textContent,/Inline 42 old-0/);assert(!card.querySelector('.explorer-saved-new'));
});
test('above ten fresh entries or any overflow shows a type summary; Mark all read advances and retains five history entries',async t=>{
 const h=await harness(t);await h.render();await h.check();h.setStatus({generation:6});h.setDetail(Array.from({length:202},(_,i)=>['id-'+i,0,6]),Array.from({length:200},(_,i)=>({...speech,id:'id-'+i})));await h.check();await settle();
 const card=cards(h)[0];assert.equal(rows(card).length,0);assert.match(card.textContent,/200 speeches · and 2 more/);assert.match(card.querySelector('a').href,/module=activities/);assert(!card.querySelector('a').href.includes('activity='));assert.match(card.textContent,/Open the profile to read them/);
 await h.click('Mark all read');assert(!h.container.querySelector('.explorer-saved-count'));assert.equal(rows(card).length,5);assert.equal(h.item().unreadOmitted,0);assert.equal(h.item().seen.activity,6);
});
test('auto-resolution is at most four concurrent, dedupes StrictMode and repeated checks, and waits while hidden',async t=>{
 const h=await harness(t,Array.from({length:9},(_,i)=>member({id:String(42+i)})));await h.render('en',true);await h.check();h.defer();h.setStatus({generation:6});h.setDetail([['late',0,6]],[speech]);
 Object.defineProperty(h.window.document,'visibilityState',{value:'hidden',configurable:true});await h.check();assert.equal(h.requests.filter(x=>x.route==='following-member').length,0);
 Object.defineProperty(h.window.document,'visibilityState',{value:'visible',configurable:true});await act(async()=>h.window.document.dispatchEvent(new h.window.Event('visibilitychange')));await settle();assert.equal(h.requests.filter(x=>x.route==='following-member').length,4);assert.equal(h.max(),4);
 await h.check();assert.equal(h.requests.filter(x=>x.route==='following-member').length,4);await h.finish();await settle();assert.equal(h.requests.filter(x=>x.route==='following-member').length,8);await h.finish();await settle();await h.finish();await settle();assert.equal(h.requests.filter(x=>x.route==='following-member').length,9);assert.equal(h.max(),4);
 await h.render('en',true);await h.check();assert.equal(h.requests.filter(x=>x.route==='following-member').length,9);
});
test('failed member resolution uses scheduled recovery without a parallel focus retry',async t=>{
 const h=await harness(t);await h.render();await h.check();h.fail('following-member');h.setStatus({generation:6});h.setDetail([['late',0,6]],[speech]);await h.check();await settle();assert.equal(cards(h)[0].querySelector('[role=alert] button'),null);
 const count=()=>h.requests.filter(x=>x.route==='following-member').length,first=count();await act(async()=>h.window.dispatchEvent(new h.window.Event('focus')));await settle();assert.equal(count(),first);
 await automaticRecovery(t);assert.equal(count(),first+1);h.fail('');await automaticRecovery(t);await settle();assert.equal(count(),first+2);assert.match(cards(h)[0].textContent,/Late speech/);
});
test('marksReady false retains uncertainty; conflicts and failed migration/question tasks retry independently',async t=>{
 const q={kind:'question',id:'E-10-2026-003031',title:'Question'},h=await harness(t,[member({baseline}),q]);h.setStatus({marksReady:false});await h.render();await h.check();assert.equal(h.item().seen,null);assert.match(h.container.textContent,/Update checks unavailable/);assert.doesNotMatch(cards(h)[0].textContent,/No new updates/);
 h.setStatus({marksReady:true});h.conflict();h.fail('following-member');await h.check();assert(h.item().legacy);assert.doesNotMatch(h.container.textContent,/Update check pending/);assert.equal(h.requests.filter(x=>x.route==='saved').length,2);
 h.fail('');h.setDetail([['old',0,5],['late',0,5]]);await automaticRecovery(t);assert(!h.item().legacy);assert.equal(h.item().entries[0].id,'late');assert.equal(h.requests.filter(x=>x.route==='saved').length,2);await h.background(false,'fr');assert.equal(h.requests.filter(x=>x.route==='saved').length,3);
});
test('background storage errors retain entries and failed follow changes revert with alerts',async t=>{
 const h=await harness(t);await h.render();await h.check();const prototype=h.window.localStorage,original=prototype.setItem;
 t.mock.method(prototype,'setItem',function(...args){if(this===h.window.localStorage)throw Object.assign(Error('full'),{name:'QuotaExceededError'});return original.apply(this,args);});
 h.setStatus({generation:6});h.setDetail([['late',0,6]],[speech]);await h.check();await settle();assert.equal(h.item().entries[0].id,'late');assert.match(h.container.querySelector('[role="alert"]').textContent,/will be lost on reload/);
 await act(async()=>cards(h)[0].querySelector('.explorer-save-button').click());assert.equal(h.controls.savedStore.snapshot().items.length,1);assert.match(h.container.textContent,/Could not save in this browser/);t.mock.restoreAll();await act(async()=>h.controls.savedStore.retryStorage());assert.equal(h.controls.savedStore.snapshot().storageError,null);
});
test('empty Following makes no requests; epoch reset keeps readable entries',async t=>{
 const h=await harness(t,[]);await h.render();assert(!h.container.querySelector('.explorer-saved-heading button'),'Following has no manual check');assert.equal(h.requests.length,0);
 await act(async()=>h.controls.savedStore.toggle(member()));await h.background();h.setStatus({generation:6});h.setDetail([['late',0,6]],[speech]);await h.check();await settle();h.setStatus({epoch:'two',generation:1});await h.check();assert.equal(h.item().entries.length,1);assert.doesNotMatch(h.container.textContent,/Update tracking restarted/);
});

test('question answers update when MEP marks are unready and remain independent when the manifest fails',async t=>{
 const q={kind:'question',id:'E-10-2026-003031',title:'Question',baseline:{answerIds:[]}},h=await harness(t,[member(),q]);h.setQuestionAnswers([{id:'new-answer'}]);
 h.setStatus({marksReady:false});await h.render();await h.check();
 const snapshot=()=>h.controls.savedStore.snapshot();
 assert.equal(snapshot().checkState,'unavailable');assert.equal(snapshot().questionCheckState,'available');assert.equal(snapshot().items[1].availability,'available');
 assert.match(h.container.textContent,/Update checks unavailable/);assert.match(h.container.textContent,/Answer available/);assert.equal(snapshot().items[1].entries[0].id,'new-answer');
 assert.equal(h.requests.filter(x=>x.route==='saved').length,1);assert(!h.requests.some(x=>x.route==='following-manifest'));
 h.setStatus({marksReady:true});h.fail('following-manifest');await h.check();
 assert.equal(snapshot().checkState,'error');assert.equal(snapshot().questionCheckState,'available');assert.equal(h.requests.filter(x=>x.route==='saved').length,2);
 assert.equal(h.controls.savedStore.snapshot().checkState,'error');assert.equal(h.container.querySelector('.explorer-saved-state [role=alert] button'),null);assert.doesNotMatch(h.container.textContent,/Could not check for question answers/);
 h.fail('');await automaticRecovery(t);assert.equal(snapshot().checkState,'available');assert.equal(h.requests.filter(x=>x.route==='saved').length,2,'successful questions are not repeated on manifest retry');
});
test('question-only selections check answers without ready markers, a manifest or working status',async t=>{
 const h=await harness(t,[{kind:'question',id:'E-10-2026-003031',title:'Question'}]);h.setStatus({marksReady:false});await h.render();await h.check();
 assert.equal(h.item().availability,'available');assert(!h.requests.some(x=>x.route==='following-manifest'));assert.doesNotMatch(h.container.textContent,/Update checks are not available|Could not check/);
 h.fail('following-status');await h.background(true,'fr');assert.equal(h.requests.filter(x=>x.route==='saved').length,2);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
});
test('question failures do not turn successful MEP checks into failures and retry independently',async t=>{
 const h=await harness(t,[member(),{kind:'question',id:'E-10-2026-003031',title:'Question'}]);await h.render();h.fail('saved');await h.check();
 assert.equal(h.controls.savedStore.snapshot().checkState,'available');assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');assert.equal(h.container.querySelector('.explorer-saved-state [role=alert] button'),null);assert.doesNotMatch(h.container.textContent,/Could not check for MEP updates/);
 const count=h.requests.filter(x=>x.route==='following-manifest').length;h.fail('');await automaticRecovery(t);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');assert.equal(h.requests.filter(x=>x.route==='following-manifest').length,count);
});
test('opening updates retries a detail rejected after a concurrent manifest advance',async t=>{
 const h=await harness(t);await h.render();await h.check();await h.clear();h.setStatus({generation:6});h.setDetail([['late',0,6]],[{id:'late',title:'Late speech',kind:'activity'}]);await h.background(true);
 await h.clear();const gate=h.holdNextDetail();const opening=h.controls.openSavedMember(h.item(),'en');await gate.ready;
 h.setStatus({generation:7});h.setDetail([['late',0,6],['latest',0,7]],[{id:'latest',title:'Latest speech',kind:'activity'}]);await h.background(true);
 await act(async()=>{gate.release();await opening;});await h.render();
 assert.equal(h.item().seen.activity,7);assert.match(h.container.textContent,/Latest speech/);
 assert.deepEqual(h.requests.filter(x=>x.route==='following-member').map(x=>x.url.searchParams.get('generation')),['6','7']);
});
test('a second manifest advance surfaces the opening error instead of silently completing',async t=>{
 const h=await harness(t);await h.render();await h.check();await h.clear();h.setStatus({generation:6});h.setDetail([['late',0,6]]);await h.background(true);
 await h.clear();const first=h.holdNextDetail();const opening=h.controls.openSavedMember(h.item(),'en');const rejected=assert.rejects(opening,/Data was updated/);await first.ready;
 h.setStatus({generation:7});await h.background(true);const second=h.holdNextDetail();await act(async()=>first.release());await second.ready;
 h.setStatus({generation:8});await h.background(true);await act(async()=>{second.release();await rejected;});

 assert.equal(h.requests.filter(x=>x.route==='following-member').length,2,'only one retry');assert.equal(h.item().seen.activity,5);
});

test('focus checks stay frugal while failed tasks recover automatically without a generation change',async t=>{
 harness.focusChecks=true;t.after(()=>harness.focusChecks=false);const h=await harness(t,[member({baseline})]);h.fail('following-member');await h.render();await h.background();
 const count=()=>h.requests.filter(x=>x.route==='following-status').length,initial=count();
 await act(async()=>h.window.dispatchEvent(new h.window.Event('focus')));assert.equal(count(),initial);
 h.fail('');await automaticRecovery(t);await settle();assert.equal(count(),initial+1);assert(!h.item().legacy);
 await act(async()=>h.window.dispatchEvent(new h.window.Event('focus')));assert.equal(count(),initial+1,'focus must not duplicate the successful scheduled check');
});

test('opening the first of simultaneous entries keeps its row and reader above the remaining unread entries',async t=>{
 const now=Date.now(),entries=['first','second','third'].map(id=>({...speech,id,title:id,discoveredAt:now,readAt:null}));
 const h=await harness(t,[member({seen:{activity:6,answer:3},entries})],true);await h.render();
 const card=cards(h)[0],first=rows(card)[0];await dispatch(h,first);
 assert.equal(rows(card)[0],first);assert.deepEqual(rows(card).map(row=>row.querySelector('[lang]').textContent),['first','second','third']);
 assert.match(first.parentElement.textContent,/Inline 42 first/);assert.equal(card.querySelectorAll('.explorer-saved-new').length,2);
});

const membershipEpoch='00000000-0000-0000-0000-000000000001';
test('membership updates are independent of activity read actions and open the profile overview',async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,membershipReady:true});await newSpeech(h);
 const card=cards(h)[0];assert.match(card.textContent,/Former MEP · mandate ended 13 April 2026/);
 const membership=()=>[...card.querySelectorAll('a')].find(node=>node.textContent.includes('Left Parliament'));
 assert.match(membership().href,/member=42/);assert.doesNotMatch(membership().href,/module=activities|activity=/);
 assert.equal(membership().querySelector('[lang="en"]').textContent,'13 April 2026');
 await dispatch(h,rows(card)[0]);assert.equal(h.item().entries[0].readAt!==null,true);assert(membership().querySelector('.explorer-saved-new'));
 await dispatch(h,membership());assert.deepEqual(h.opened,[[42]]);assert.equal(h.controls.membershipStore.snapshot().entries[0].readAt!==null,true);
 assert.equal(h.controls.savedStore.snapshot().items.length,1);assert.match(card.textContent,/Earlier membership updates \(1\)/);
 const requests=h.requests.filter(request=>request.route==='following-membership');assert(requests.length);assert(requests.every(request=>!request.url.searchParams.has('member')&&!request.options?.body));
});
test('Mark all read clears activity and membership together',async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,membershipReady:true});await newSpeech(h);await h.click('Mark all read',cards(h)[0]);
 assert.notEqual(h.item().entries[0].readAt,null);assert.notEqual(h.controls.membershipStore.snapshot().entries[0].readAt,null);
});

test('reading a membership entry leaves activity unread',async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,membershipReady:true});await newSpeech(h);
 const link=[...cards(h)[0].querySelectorAll('a')].find(node=>node.textContent.includes('Left Parliament'));await dispatch(h,link);
 assert.equal(h.item().entries[0].readAt,null);assert.notEqual(h.controls.membershipStore.snapshot().entries[0].readAt,null);
 assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');
});

for(const failure of ['fetch','verification'])test(`membership ${failure} failure preserves baselines and later discoveries`,async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,membershipReady:true});await h.render();await h.check();
 const before=h.controls.membershipStore.snapshot();
 if(failure==='fetch')h.fail('following-membership');else h.invalidMembership(true);
 h.setStatus({generation:6});await h.check();
 assert.deepEqual(h.controls.membershipStore.snapshot(),before);
 if(failure==='verification'){assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,1);assert.match(h.container.querySelector('.explorer-membership-status').textContent,/Could not check membership updates/);}else assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,0);
 assert(!h.window.localStorage.getItem('ep.following.membership.v1').includes('error'));
 h.fail('');h.invalidMembership(false);h.setStatus({generation:7});if(failure==='verification')await h.background(true);else await automaticRecovery(t);
 assert.equal(h.controls.membershipStore.snapshot().baselines['42'].generation,5);
 assert.equal(h.controls.membershipStore.snapshot().entries[0].mark,6);
 assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,0);
 assert.match(cards(h)[0].textContent,/Left Parliament/);
});
test('server membership unavailability appears once on Following and never in cards',async t=>{
 const h=await harness(t,[member(),member({id:'43',title:'Second member'})]);
 await h.render();assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,0);
 h.setStatus({epoch:membershipEpoch,membershipReady:false});await h.check();
 assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,1);
 for(const card of cards(h))assert.doesNotMatch(card.textContent,/Membership updates are unavailable/);
 h.setStatus({membershipReady:true});h.setMembershipLists({outgoing:{status:'unavailable'},incoming:{status:'fresh'}});await h.check();
 assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,1);
 assert.deepEqual(h.controls.membershipStore.snapshot().availability,{outgoing:false,incoming:true});
 h.setMembershipLists({outgoing:{status:'fresh'},incoming:{status:'fresh'}});await h.check();
 assert.equal(h.container.querySelectorAll('.explorer-membership-status').length,0);
});


test('group changes baseline separately, show accessible card text and Mark all read clears every update kind',async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,membershipReady:true,groupsReady:true});await newSpeech(h);
 const card=cards(h)[0],change=[...card.querySelectorAll('a')].find(a=>a.textContent.includes('Changed group:'));
 assert(change);assert.match(change.textContent,/Changed group: S&D → Renew · 17 June 2026/);
 assert(card.querySelector('button[aria-label="Mark Changed group: S&D → Renew · 17 June 2026 update read"]'));
 assert.equal(h.controls.groupsStore.snapshot().baselines['42'].generation,5);
 await h.click('Mark all read',card);
 assert.notEqual(h.item().entries[0].readAt,null);assert.notEqual(h.controls.membershipStore.snapshot().entries[0].readAt,null);assert.notEqual(h.controls.groupsStore.snapshot().entries[0].readAt,null);
 assert.match(card.textContent,/Earlier group updates \(1\)/);
 const requests=h.requests.filter(request=>request.route==='following-groups');assert(requests.length);assert(requests.every(request=>!request.url.searchParams.has('member')&&!request.options?.body));
});
test('group transport errors preserve baseline and retry discovers the switch',async t=>{
 const h=await harness(t);h.setStatus({epoch:membershipEpoch,groupsReady:true});await h.render();await h.check();const before=h.controls.groupsStore.snapshot();
 h.fail('following-groups');h.setStatus({generation:6});await h.check();assert.deepEqual(h.controls.groupsStore.snapshot(),before);assert.equal(h.container.querySelector('.explorer-groups-status'),null);
 h.fail('');h.setStatus({generation:7});await automaticRecovery(t);assert.equal(h.controls.groupsStore.snapshot().baselines['42'].generation,5);assert.equal(h.controls.groupsStore.snapshot().entries[0].mark,6);
});

test('failed Following reads keep stored entries and show a terminal notice only after the retry cap',async t=>{
 const h=await harness(t);await h.render();await h.check();const ids=h.controls.savedStore.snapshot().items.map(item=>item.id);
 h.setStatus({generation:6});h.fail('following-manifest');await h.check();
 for(let i=0;i<6;i++){assert.doesNotMatch(h.container.textContent,/Could not check for MEP updates/);await automaticRecovery(t);}
 assert.match(h.container.textContent,/Could not check for MEP updates/);assert.deepEqual(h.controls.savedStore.snapshot().items.map(item=>item.id),ids);
 assert.equal([...h.container.querySelectorAll('button')].some(button=>/Retry|Try again|Reload/.test(button.textContent)),false);
 h.fail('');await act(async()=>h.window.dispatchEvent(new h.window.Event('online')));await settle();assert.equal(h.controls.savedStore.snapshot().checkState,'available');
});

test('a permanent failure cannot block a new Following selection or language',async t=>{
 const first={kind:'question',id:'E-10-2026-000001',title:'First question',savedAt:1};
 const h=await harness(t,[first],true);h.fail('saved',404);await h.render('en',false,false);await settle();
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');assert.equal(installRetryClock(t).timers.size,0);
 const count=h.requests.filter(x=>x.route==='saved').length;h.fail('');
 await act(async()=>{h.controls.savedStore.toggle(first);h.controls.savedStore.toggle({...first,id:'E-10-2026-000002',title:'Second question'});});await settle();
 assert.equal(h.requests.filter(x=>x.route==='saved').length,count+1);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');assert.equal(h.item().id,'E-10-2026-000002');
 h.fail('saved',404);await h.background(true);const before=h.requests.filter(x=>x.route==='saved').length;h.fail('');await h.render('fr',false,false);await settle();
 assert.equal(h.requests.filter(x=>x.route==='saved').length,before+1);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');
});

for(const status of [404,429])test('member resolution foreground events honour failure policy '+status,async t=>{
 const h=await harness(t);await h.render();await h.check();h.fail('following-member',status);h.setStatus({generation:6});h.setDetail([['late',0,6]],[speech]);await h.check();await settle();
 const count=()=>h.requests.filter(x=>x.route==='following-member').length,before=count();
 if(status===429){const timer=[...installRetryClock(t).timers.values()][0];assert(timer);}
 // Move the legacy one-minute throttle without firing policy timers. Neither
 // event may bypass a permanent failure or an advertised server deadline.
 installRetryClock(t).jump(60_001);
 await act(async()=>{h.window.dispatchEvent(new h.window.Event('focus'));h.window.document.dispatchEvent(new h.window.Event('visibilitychange'));});await settle();
 assert.equal(count(),before);assert.equal(cards(h)[0].querySelector('[role=alert] button'),null);
});

for(const permanent of ['following-manifest','saved'])test('independent permanent '+permanent+' failure cannot suppress another transient task',async t=>{
 const question={kind:'question',id:'E-10-2026-000001',title:'Question',savedAt:1},transient=permanent==='saved'?'following-manifest':'saved';
 const h=await harness(t,[member({seen:{activity:5,answer:3}}),question],true);h.setFailures({[permanent]:404,[transient]:503},transient);await h.render();await h.check();await settle();
 const count=route=>h.requests.filter(request=>request.route===route).length;assert.equal(count(permanent),1);assert.equal(count(transient),1);
 h.setFailures({[permanent]:404});await automaticRecovery(t);await settle();
 assert.equal(count(permanent),1,'permanent failures cannot be re-requested by another task’s recovery');assert.equal(count(transient),2);
 assert.equal(h.controls.savedStore.snapshot()[transient==='saved'?'questionCheckState':'checkState'],'available');assert.equal(h.controls.savedStore.snapshot()[permanent==='saved'?'questionCheckState':'checkState'],'error');
 assert.equal(cards(h)[0].querySelector('[role=alert] button'),null);assert.equal(installRetryClock(t).timers.size,0);
});

for(const status of [502,429])test('Following POST recovers from non-JSON HTTP '+status+' without losing header deadlines',async t=>{
 const question={kind:'question',id:'E-10-2026-000001',title:'Question',savedAt:1,baseline:{revision:'one',answerIds:[]},current:{revision:'one',answerIds:[]}};
 const h=await harness(t,[question],true);h.setRawFailure({route:'saved',status,body:'<html>Upstream unavailable</html>',headers:status===429?{'Retry-After':'120'}:{}});await h.render('en',false,false);await settle();
 const count=()=>h.requests.filter(request=>request.route==='saved').length;assert.equal(count(),1);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');
 if(status===429){await installRetryClock(t).advance(110_000);assert.equal(count(),1,'the HTTP header survives the non-JSON body');}
 h.setRawFailure(null);h.setQuestionAnswers([{id:'published-answer'}]);await automaticRecovery(t);await settle();
 assert.equal(count(),2);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');assert.equal(h.container.querySelector('.explorer-saved-count').textContent,'1 new');assert.equal(h.item().id,question.id);assert.equal(h.container.querySelector('[role=alert] button'),null);
});
test('a malformed successful Following POST remains terminal',async t=>{
 const h=await harness(t,[{kind:'question',id:'E-10-2026-000001',title:'Question',savedAt:1}],true);h.setRawFailure({route:'saved',status:200,body:'not JSON'});await h.render('en',false,false);await settle();
 assert.equal(h.requests.filter(request=>request.route==='saved').length,1);assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');assert.equal(installRetryClock(t).timers.size,0);
});

for(const name of ['TypeError','TimeoutError'])test('Following POST body '+name+' retains automatic recovery',async t=>{
 const question={kind:'question',id:'E-10-2026-000001',title:'Question',savedAt:1};
 const h=await harness(t,[question],true);h.setRawFailure({route:'saved',status:200,error:name==='TypeError'?new TypeError('Disconnected body'):new DOMException('Body timed out','TimeoutError')});await h.render('en',false,false);await settle();
 assert.equal(h.controls.savedStore.snapshot().questionCheckState,'error');assert.equal(h.requests.filter(request=>request.route==='saved').length,1);
 h.setRawFailure(null);await automaticRecovery(t);await settle();assert.equal(h.controls.savedStore.snapshot().questionCheckState,'available');assert.equal(h.requests.filter(request=>request.route==='saved').length,2);assert.equal(h.item().id,question.id);
});

test('Following with nothing followed shows the empty state and hides vote comparison until a vote is saved',async t=>{
 const h=await harness(t,[],true);await h.render();
 const empty=h.container.querySelector('.explorer-saved-empty');
 assert.deepEqual([...empty.querySelectorAll('p')].map(p=>p.textContent),["Follow MEPs, dossiers, questions and topics to see what's new.",'Kept in this browser. No account needed.']);
 assert.deepEqual([...empty.querySelectorAll('a')].map(a=>[a.textContent,a.getAttribute('href')]),[['Find an MEP','/'],["This week's agenda",'/?view=legislation'],['Find a topic','/?view=legislation&pl-mode=topics']]);
 for(const text of ['Your votes','Compare with an MEP','roll-call votes only'])assert(!h.container.textContent.includes(text),text);
 const {yourVotesStore}=await h.load('/src/YourVotes.tsx');
 await act(async()=>yourVotesStore.toggleStar({id:'MTG-PL-2026-09-15-OJ-ITM-V-29',sittingId:'MTG-PL-2026-09-15',title:'Fixture'}));
 assert(h.container.textContent.includes('Your votes'));assert(h.container.textContent.includes('Compare with an MEP'));
 assert(!h.container.querySelector('.explorer-saved-empty'));
 await act(async()=>yourVotesStore.toggleStar({id:'MTG-PL-2026-09-15-OJ-ITM-V-29',sittingId:'MTG-PL-2026-09-15'}));
 assert(h.container.querySelector('.explorer-saved-empty'));
});
test('Following empty state marks untranslated messages as English in another interface language',async t=>{
 const h=await harness(t,[],true);await h.render('de');
 const empty=h.container.querySelector('.explorer-saved-empty');
 assert(empty);for(const node of empty.querySelectorAll('p,a'))assert.equal(node.getAttribute('lang'),'en',node.textContent);
});
test('Following drops the empty state once an MEP is followed',async t=>{
 const followed=await harness(t,[member()],true);await followed.render();
 assert(!followed.container.querySelector('.explorer-saved-empty'));assert(!followed.container.textContent.includes('Your votes'));
});

test('follow-ups use the existing saved answer check without exposing the selection or persisting excerpts',async t=>{
 const id='E-10-2026-000101',h=await harness(t,[{kind:'question',id,memberId:'42',title:id,savedAt:1,baseline}]);
 await h.render();
 await act(async()=>h.controls.savedStore.observe({questions:[{id,status:'available',answers:[]}],coverage:{indexComplete:true},
   followups:{ready:true,records:[{id,followups:[{id:'P-10-2026-000111',title:'Later question',authors:[],sameAuthor:true,date:'2026-10-21',excerpt:'private selection test'}]}]}}));
 assert.equal(h.container.querySelector('.question-followups .followup-title').textContent,'Later question');
 assert.ok(!h.requests.some(r=>r.url.search.includes(id)));
 assert.doesNotMatch(h.window.localStorage.getItem('ep.following.v2')||'',/private selection test/);
});
