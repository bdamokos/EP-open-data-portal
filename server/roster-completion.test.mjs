import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ActivityStore} from './activity-index-store.mjs';
import {demographicMetadata} from './demographic-metadata.mjs';
import {ActivityWorker} from './activity-index-worker.mjs';
import {RosterEvidence,completeRoster,scheduleRosterRepair,rosterRepairDue,serviceMemberships} from './roster-completion.mjs';
import {recordRosterGap,rosterGapStatus} from './roster-gap-log.mjs';
import {parliamentaryService} from './parliamentary-service.mjs';
import {projectGroupHistory} from './group-history.mjs';
import {enqueueAmendment} from './amendments-store.mjs';

const at='2026-12-10T02:14:00.000Z',today='2026-12-10';
const during=(startDate,endDate)=>({startDate,...(endDate?{endDate}:{})});
const row=(id,letter,number,role,classification,organization,start,end,extra={})=>({id:`membership/${id}-${letter}-${number}`,identifier:`${id}-${letter}-${number}`,role:'def/ep-roles/'+role,membershipClassification:'def/ep-entities/'+classification,organization,memberDuring:during(start,end),...extra});
const mandate=(id,start,end,org='org/ep-10',country='DEU')=>({...row(id,'m',id+'1','MEMBER_PARLIAMENT','EU_INSTITUTION',org,start,end),represents:['http://publications.europa.eu/resource/authority/country/'+country]});
const term=(id,start,end,role='MEMBER',number=id+'2')=>row(id,'f',number,role,'EU_INSTITUTION','org/ep-10',start,end);
const group=(id,org,start,end)=>row(id,'f',id+'3','MEMBER','EU_POLITICAL_GROUP',org,start,end);
const person=(id,memberships,label='Person '+id)=>({id:'person/'+id,type:'Person',identifier:String(id),label,givenName:'Person',familyName:String(id),sortLabel:String(id),hasMembership:memberships});
const listed=id=>({id:'person/'+id,type:'Person',identifier:String(id),label:'Person '+id,givenName:'Person',familyName:String(id),'api:country-of-representation':'FR','api:political-group':'PPE'});

// 1 is listed. 2 lost the mandate row. 3 has it but is not listed. 4 left.
// 5 has no row for the term. 6 was president until the term's second period.
const people=new Map([
  person(1,[mandate(1,'2024-07-16'),term(1,'2024-07-16')]),
  person(2,[mandate(2,'2019-07-02','2024-07-15','org/ep-9','GRC'),term(2,'2024-07-16'),group(2,'org/7018','2024-07-16')],'Lost ROW'),
  person(3,[mandate(3,'2024-07-16',null,'org/ep-10','FRA'),group(3,'org/7028','2024-07-16','2025-01-31')]),
  person(4,[mandate(4,'2024-07-16','2026-12-03'),term(4,'2024-07-16','2026-12-03')]),
  person(5,[mandate(5,'2019-07-02','2024-07-15','org/ep-9')]),
  person(6,[term(6,'2024-07-16','2025-01-21'),term(6,'2025-01-22',null,'PRESIDENT_VICE','64')]),
].map(value=>[value.identifier,value]));
const upstream=(calls=[],{list=[1],termList=[...people.keys()]}={})=>async(endpoint,params={})=>{
  calls.push(endpoint+(params['mandate-date']?'@'+params['mandate-date']:''));
  const data=endpoint==='/meps/show-current'?list.map(listed):endpoint==='/meps'?termList.map(id=>({identifier:id,label:'Term '+id})):endpoint.slice(6).split(',').map(id=>people.get(id)).filter(Boolean);
  return {url:'https://data.europarl.europa.eu/api/v2'+endpoint,fetchedAt:at,payload:{data}};
};
// One call spends at most one request, so a check takes several.
async function complete(records,options) {for(;;){const result=await completeRoster(records,options);if(result)return result;}}
async function finish(worker,store,key) {
  for(;;){const row=store.db.prepare('SELECT * FROM tasks WHERE key=?').get(key);if(row.done===1)return;await worker.task({...row,body:JSON.parse(row.body)});}
}
const evidence=(calls,options)=>new RosterEvidence({request:upstream(calls,options),clock:()=>Date.parse(at)});
function withStore(fn) {return async()=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'roster-completion-')),store=new ActivityStore(dir,{clock:()=>Date.parse(at)});
  try {store.acquire();await fn(store,store.beginCycle().generation);}finally {store.close();rmSync(dir,{recursive:true,force:true});}
};}

test('a sitting member missing from the roster is added from any open term membership; people who left are not',async()=>{
  const calls=[],result=await complete(evidence(calls),{listed:['1'],date:today,groupCodes:new Map([['org/7018','PPE']])});
  assert.deepEqual(result.added.map(({id,reason})=>[id,reason]),[['2','mandate-row-missing'],['3','mandate-not-listed'],['6','mandate-row-missing']]);
  assert.deepEqual(result.departed,['4']);assert.deepEqual(result.unresolved,['5']);
  assert.deepEqual(calls,['/meps','/meps/2,3,4,5,6']);
  assert.equal(result.added[0].node['api:country-of-representation'],'GR');
  assert.equal(result.added[0].node['api:political-group'],'PPE');
  // A group that ended says nothing about today.
  assert.equal(result.added[1].node['api:political-group'],undefined);
  assert.deepEqual(result.sources.map(source=>source.url),['https://data.europarl.europa.eu/api/v2/meps','https://data.europarl.europa.eu/api/v2/meps/2,3,4,5,6']);
});
test('each roster is completed for its own date and shares the same evidence',async()=>{
  const calls=[],shared=evidence(calls);
  assert.deepEqual((await complete(shared,{listed:['1'],date:'2026-12-03'})).added.map(({id})=>id),['2','3','4','6']);
  assert.deepEqual((await complete(shared,{listed:['1'],date:'2026-12-04'})).added.map(({id})=>id),['2','3','6']);
  assert.equal(calls.length,2);
});
test('a known member whose term rows have all vanished stays until an end date appears',async()=>{
  const result=await complete(evidence(),{listed:['1'],date:today,known:new Set(['4','5'])});
  assert.deepEqual(result.added.filter(({id})=>['4','5'].includes(id)).map(({id,reason})=>[id,reason]),[['5','no-term-rows']]);
});
test('known members remain candidates when the term list loses them too',async()=>{
  const result=await complete(evidence([],{termList:['1','4']}),{listed:['1'],date:today,known:new Set(['1','2'])});
  assert.deepEqual(result.added.map(({id})=>id),['2']);
});
test('a known member whose record is left out of the answer or gone is kept, with the last known details',async()=>{
  const prior=id=>id==='8'?{name:'Off LIST',country:'MT',groupCode:'S&D',source:{url:'https://example.test/roster',fetchedAt:at}}:null;
  const {added,departed}=await complete(evidence([],{termList:['1','2','7','9']}),{listed:['1'],date:today,known:new Set(['1','2','7','8']),prior});
  assert.deepEqual(added.map(({id,reason,node})=>[id,reason,node.label]),[['2','mandate-row-missing','Lost ROW'],['7','record-unavailable','Term 7'],['8','record-unavailable','Off LIST']]);
  assert.deepEqual(added[2].fields.group,{basis:'prior-observation',source:prior('8').source});
  assert.deepEqual(added[2].fields.country,added[2].fields.group);
  assert.equal(added[2].node['api:country-of-representation'],'MT');assert.deepEqual(departed,[]);
  const single=new RosterEvidence({clock:()=>Date.parse(at),request:async endpoint=>{if(endpoint==='/meps')return upstream([],{termList:['1','7']})(endpoint);throw Object.assign(new Error('Not found'),{status:404});}});
  assert.deepEqual((await complete(single,{listed:['1'],date:today,known:new Set(['7'])})).added.map(({id})=>id),['7']);
  // A record left out of a batch is asked for on its own before it counts as gone.
  const calls=[],partial=new RosterEvidence({clock:()=>Date.parse(at),request:async(endpoint,params)=>{const answer=await upstream(calls)(endpoint,params);if(endpoint.includes(',')&&endpoint!=='/meps')answer.payload.data=answer.payload.data.filter(({identifier})=>identifier!=='2');return answer;}});
  assert.deepEqual((await complete(partial,{listed:['1'],date:today})).added.map(({id})=>id),['2','3','6']);assert.deepEqual(calls.slice(1),['/meps/2,3,4,5,6','/meps/2']);
  // Sitting today does not place someone on an earlier date.
  assert.deepEqual((await complete(evidence(),{listed:['1'],date:'2025-01-30',known:new Set(['5']),served:()=>false})).added.map(({id})=>id),['2','3','4','6']);
  // So is everyone in a batch that came back empty. Without other evidence they stay out, as unresolved.
  const empty=[],none=await complete(evidence(empty,{termList:['1','7','9']}),{listed:['1'],date:today,known:new Set(['7'])});
  assert.deepEqual(empty,['/meps','/meps/7,9','/meps/7','/meps/9']);assert.deepEqual([none.added.map(({id})=>id),none.unresolved],[['7'],['9']]);
  // Someone who has left since still belongs on the roster of a day they served.
  assert.deepEqual((await complete(evidence([],{termList:['1','9']}),{listed:['1'],date:'2025-01-30',served:id=>id==='9'})).added.map(({id})=>id),['9']);
});
test('the last listed country and group stand in when the record cannot supply them',async()=>{
  const prior=id=>id==='6'?{country:'MT',groupCode:'Renew'}:null;
  const {added}=await complete(evidence(),{listed:['1'],date:today,prior}),node=added.find(({id})=>id==='6').node;
  assert.equal(node['api:country-of-representation'],'MT');assert.equal(node['api:political-group'],'Renew');
});
test('an unreadable or empty term list never counts as a complete roster',async()=>{
  await assert.rejects(complete(evidence([],{termList:[]}),{listed:['1'],date:today}),/Term MEP list is unavailable/);
});

test('a lost mandate row keeps its service dates and group history; a supplied mandate is left alone',()=>{
  const lost=people.get('2'),service=parliamentaryService(lost,today,'matched');
  assert.equal(service.complete,true);assert.equal(service.currentSince,'2019-07-02');assert.equal(service.periods.at(-1).end,null);
  assert.equal(service.periods.at(-1).observations.at(-1).membershipId,'membership/2-f-22');
  const split=parliamentaryService(people.get('6'),today,'matched');
  assert.deepEqual(split.periods.map(({start,end})=>({start,end})),[{start:'2024-07-16',end:null}]);
  assert.equal(serviceMemberships(people.get('1')).length,2);
  assert.equal(serviceMemberships(people.get('4')).filter(membership=>membership.basis).length,0);
  // A mandate that ended is a departure, even when the plain row stays open, and
  // a later spell without its mandate row is not hidden by the earlier one.
  const ended=person(7,[mandate(7,'2024-07-16','2026-12-03'),term(7,'2024-07-16')]),again=person(8,[mandate(8,'2024-07-16','2025-01-31'),term(8,'2024-07-16','2025-01-31'),term(8,'2025-02-01',null,'MEMBER','84')]);
  const spells=value=>serviceMemberships(value).filter(membership=>membership.basis).map(({memberDuring})=>memberDuring);
  assert.deepEqual(spells(ended),[]);assert.deepEqual(spells(again),[{startDate:'2025-02-01'}]);
  const history=projectGroupHistory(lost,{'org/7018':{groupId:'org/EPP',code:'PPE'}});
  assert.equal(history.coverage,'complete');assert.deepEqual(history.mandates,[{id:'2-f-22',start:'2024-07-16',end:null}]);
  assert.deepEqual(history.groups.map(({code,start,end})=>({code,start,end})),[{code:'PPE',start:'2024-07-16',end:null}]);
});

test('the daily roster task saves the completed roster, member details and the gap',withStore(async(store,generation)=>{
  store.enqueue(generation,'roster','roster',{offset:0,nodes:[]},200);
  store.putSource(generation,'group-history:catalogue','group-catalogue',{organizations:[{id:'org/7018',label:'PPE'}]},at);
  const calls=[],worker=new ActivityWorker(store,{fetchRecord:upstream(calls),clock:()=>Date.parse(at)});
  for(let step=1;step<=3;step++){assert.equal(store.db.prepare('SELECT COUNT(*) n FROM members').get().n,0);await worker.task(store.nextTask(generation));assert.equal(calls.length,step,'one request a step');}
  assert.equal(store.db.prepare("SELECT done FROM tasks WHERE key='roster'").get().done,1);
  assert.deepEqual(store.db.prepare('SELECT id FROM members ORDER BY id').all().map(member=>member.id),['1','2','3','6']);
  assert.deepEqual(store.get('rosterCompletion').added,['2','3','6']);
  assert.deepEqual(store.get('rosterSitting').map(node=>[node.identifier,node['api:country-of-representation']]),[['1','FR'],['2','GR'],['3','FR'],['6',undefined]]);
  const audit=store.get('rosterEvidence');
  assert.equal(audit.checkedAt,at);assert.match(audit.listing[0].url,/show-current/);
  const repair=audit.repairs.find(row=>row.id==='2');
  assert.equal(repair.reason,'mandate-row-missing');
  assert.equal(repair.fields.group.organization,'org/7018');
  assert.equal(repair.fields.country.basis,'mandate');
  assert.match(repair.fields.country.source.url,/meps\/2,3,4,5,6/);
  assert.equal(repair.fields.country.source.fetchedAt,at);
  assert(!store.get('rosterSitting').some(row=>'fields' in row||'reason' in row));
  const saved=store.source(generation,'demographic:roster:2').work;
  assert.equal(saved.groupCode,'PPE');assert.deepEqual(saved.fields['api:country-of-representation'],['GR']);assert.match(saved.url,/\/meps\/2,3,4,5,6/);
  const gap=store.status().rosterGap;
  assert.deepEqual([gap.day,gap.listed,gap.sitting,gap.missing,gap.newlyMissing],[today,1,4,3,3]);
  assert.deepEqual(gap.people[0],{id:'2',name:'Lost ROW',reason:'mandate-row-missing'});
}));
test('a check that resumes after a newer one changes nothing, and older workers can restart it',withStore(async(store,generation)=>{
  store.enqueue(generation,'roster','roster',{offset:0,nodes:[]},200);
  const worker=new ActivityWorker(store,{fetchRecord:upstream(),clock:()=>Date.parse(at)});
  await worker.task(store.nextTask(generation));
  const {offset,nodes,listing}=store.nextTask(generation).body;assert.deepEqual([offset,nodes,listing.offset],[0,[],1]);
  const newer={checkedAt:'2026-12-11T02:00:00.000Z',date:'2026-12-11',added:[]};
  store.setMembers([{id:'77'}]);store.set('rosterCompletion',newer);const calls=worker.requests;await finish(worker,store,'roster');assert.equal(worker.requests,calls);
  assert.deepEqual(store.get('rosterCompletion'),newer);assert.deepEqual(store.db.prepare('SELECT id FROM members').all().map(({id})=>id),['77']);
}));
test('a roster is not saved when the missing members cannot be checked',withStore(async(store,generation)=>{
  store.setMembers([{id:'1'},{id:'2'}]);store.enqueue(generation,'roster','roster',{offset:0,nodes:[]},200);
  const read=upstream(),worker=new ActivityWorker(store,{clock:()=>Date.parse(at),fetchRecord:async(endpoint,params)=>{if(endpoint!=='/meps/show-current')throw new Error('offline');return read(endpoint,params);}});
  await worker.task(store.nextTask(generation));await assert.rejects(worker.task(store.nextTask(generation)),/offline/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM members').get().n,2);assert.equal(store.status().rosterGap,null);
}));

test('the one-time repair re-reads only records read since the defect appeared and logs what they had missed',withStore(async(store,generation)=>{
  const roster=(date,read,ids)=>store.putSource(generation,'outside:roster:'+date,'outside-roster',{date,ids,sources:[]},read);
  roster('2026-11-25','2026-11-29T11:00:00.000Z',['1']);roster('2026-12-02','2026-12-03T02:00:00.000Z',['1','3','4']);
  store.putSource(generation,'amendment:roster:2026-12-07','amendment-roster',{date:'2026-12-07',members:[{id:'1'}],sources:[]},'2026-12-09T02:00:00.000Z');
  const author=(id,memberships,read)=>store.putSource(generation,'amendment:member:'+id,'amendment-member',{id,hasMembership:memberships},read);
  author('1',[mandate(1,'2024-07-16')],at);author('2',[mandate(2,'2019-07-02','2024-07-15','org/ep-9')],at);author('5',[],'2026-11-20T02:00:00.000Z');
  store.setMembers([{id:'1'}]);
  assert.equal(rosterRepairDue(store),false,'a new index has nothing to repair');store.set('rosterRepairVersion',null);
  // A job already past its read would finish on the old answer.
  enqueueAmendment(store,generation,'amendment:member:2','amendment-member',{id:'2',profileStored:true},107);
  assert.equal(scheduleRosterRepair(store,generation,enqueueAmendment),true);
  assert.equal(rosterRepairDue(store),false,'the next pass waits');assert.equal(store.get('rosterRepairVersion'),null);
  const queued=store.db.prepare("SELECT key FROM tasks WHERE generation=? AND kind IN ('roster','outside-roster') UNION ALL SELECT key FROM amendment_jobs WHERE generation=? ORDER BY key").all(generation,generation).map(task=>task.key);
  assert.deepEqual(queued,['amendment:member:2','amendment:roster:2026-12-07','outside:roster:2026-12-02','roster:completion']);

  const worker=new ActivityWorker(store,{fetchRecord:upstream([],{termList:['1','2','3','4','6','9']}),clock:()=>Date.parse(at)});
  await finish(worker,store,'outside:roster:2026-12-02');
  const repaired=store.source(generation,'outside:roster:2026-12-02').work;
  assert.deepEqual(repaired.ids,['1','2','3','4','6']);assert.equal(repaired.completion.added.length,4);
  const gap=store.status().rosterGap;
  assert.deepEqual([gap.day,gap.rosterDate,gap.listed,gap.sitting],['2026-12-03','2026-12-02',3,5]);
  assert.deepEqual(gap.people.map(({id})=>id),['2','6']);
  // Reading the completed roster again is not another observation of the defect.
  store.enqueue(generation,'again','outside-roster',{date:'2026-12-02',offset:0,ids:[],sources:[]});await finish(worker,store,'again');
  assert.equal(store.status().rosterGap.history.length,1);

  // The repair ends once nothing unrepaired is left.
  const jobs=async()=>{for(;;){const row=store.db.prepare('SELECT * FROM amendment_jobs WHERE done=0 LIMIT 1').get();if(!row)return;await worker.task({...row,body:JSON.parse(row.body),amendmentJob:true});}};
  const pass=()=>{store.set('rosterRepair',{...store.get('rosterRepair'),nextAt:0});return scheduleRosterRepair(store,generation,enqueueAmendment);};
  await finish(worker,store,'roster:completion');await jobs();
  assert.equal(store.source(generation,'amendment:member:2').work.serviceChecked,undefined);
  assert.equal(pass(),true);await jobs();
  const author2=store.source(generation,'amendment:member:2').work;assert.equal(author2.serviceChecked,true);assert.equal(author2.hasMembership.at(-1).basis,'term-membership');
  assert.deepEqual(store.source(generation,'amendment:roster:2026-12-07').work.members.map(({id})=>id),['1','2','3','6']);
  // Nobody can place 9 yet; saved service dates do once they arrive.
  assert.deepEqual(store.source(generation,'outside:roster:2026-12-02').work.completion.unresolved,['9']);
  store.putSource(generation,'group-history:9','group-history',{mandates:[{id:'9',start:'2024-07-16',end:null}]},at);
  assert.equal(pass(),true);await finish(worker,store,'outside:roster:2026-12-02');await jobs();
  assert.deepEqual(store.source(generation,'outside:roster:2026-12-02').work.ids,['1','2','3','4','6','9']);
  assert.equal(pass(),false);assert.equal(store.get('rosterRepairVersion'),1);assert.equal(rosterRepairDue(store),false);
}));

test('the gap history separates people who return to the roster from people who leave',withStore(store=>{
  const check=(day,ids,departed=[],scope='current')=>recordRosterGap(store,{checkedAt:day+'T02:00:00Z',date:day,scope,listed:720-ids.length,sitting:720,missing:ids.map(id=>({id,name:'',reason:null})),departed});
  check('2026-12-08',['1','2','3']);check('2026-12-09',['3','4'],['2']);check('2026-12-10',[],['2']);
  // A dated roster read the same day does not replace the current check.
  recordRosterGap(store,{checkedAt:'2026-12-10T09:00:00Z',date:'2026-12-01',scope:'dated',listed:1,sitting:2,missing:[{id:'9'}],departed:[]});
  const {history,missing,people}=rosterGapStatus(store.db);
  assert.deepEqual(history.map(({missing,newlyMissing,backOnRoster,leftParliament})=>[missing,newlyMissing,backOnRoster,leftParliament]),[[3,3,0,0],[2,1,1,1],[0,0,2,0]]);
  assert.equal(missing,0);assert.deepEqual(people,[]);
}));

test('successive repairs retain separate country and group observations',withStore(async(store,generation)=>{
  const priorAt='2026-12-09T01:00:00.000Z';
  const original=new ActivityWorker(store,{clock:()=>Date.parse(priorAt),fetchRecord:async()=>({
    fetchedAt:priorAt,payload:{data:[{...listed(2),'api:country-of-representation':'MT','api:political-group':'G0'}]},
  })});
  const prior=await original.request('/meps/show-current',{limit:1000,offset:0});
  store.putSource(generation,'group-history:catalogue','group-catalogue',{organizations:[{id:'org/7018',label:'G1'}]},at);
  for(const [key,when] of [['first',at],['second','2026-12-11T02:14:00.000Z']]) {
    const read=upstream([],{termList:['1','2']});
    const worker=new ActivityWorker(store,{clock:()=>Date.parse(when),fetchRecord:async(endpoint,params)=>{
      const record=await read(endpoint,params);
      if(key==='second'&&endpoint==='/meps/2')record.payload.data=[person(2,[term(2,'2024-07-16')])];
      return {...record,fetchedAt:when};
    }});
    store.enqueue(generation,key,'roster',{offset:0,nodes:[]},200);
    await finish(worker,store,key);
    const repair=store.get('rosterEvidence').repairs.find(row=>row.id==='2');
    assert.deepEqual(repair.fields.country.source,{url:prior.url,fetchedAt:priorAt});
    assert.equal(repair.fields.group.source.fetchedAt,at);
    assert.match(repair.fields.group.source.url,/meps\/2\?/);
    const saved=store.source(generation,'demographic:roster:2').work;
    assert.equal(saved.groupCode,'G1');assert.deepEqual(saved.fields['api:country-of-representation'],['MT']);
    assert.deepEqual(saved.repairFields,repair.fields);
    const country=row=>demographicMetadata('2',[row]).demographicProvenance['api:country-of-representation'];
    assert.deepEqual(country(saved).sources.map(({url,retrievedAt})=>[url,retrievedAt]),[[prior.url,priorAt]]);
    const legacy={...saved};
    delete legacy.repairFields;
    assert.equal(country(legacy).value,'MT');assert.deepEqual(country(legacy).sources,[]);
    const unknown=country({...saved,repairFields:{country:{source:null}}});
    assert.equal(unknown.value,'MT');assert.deepEqual(unknown.sources,[]);
    assert(!JSON.stringify(store.get('rosterSitting')).includes('repairFields'));
  }
}));
