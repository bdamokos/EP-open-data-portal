import test from 'node:test';
import assert from 'node:assert/strict';
import {effectiveMemberView,memberCommittees,memberListPageSize,memberParty,queryMemberView,sortMembers} from './memberListPresentation.mjs';

const committees=[{id:'1',code:'PETI'},{id:'2',code:'IMCO'},{id:'3',code:'AGRI'}];

test('committees list members before substitutes and skip unlisted rows',()=>{
  const member={committees:[['3','MEMBER_SUBSTITUTE'],['1','MEMBER'],['2','CHAIR_VICE'],['9','MEMBER']]};
  assert.deepEqual(memberCommittees(member,committees),[{code:'IMCO',substitute:false},{code:'PETI',substitute:false},{code:'AGRI',substitute:true}]);
});
test('a full seat outranks a substitute seat in the same committee',()=>{
  assert.deepEqual(memberCommittees({committees:[['1','MEMBER_SUBSTITUTE'],['1','MEMBER']]},committees),[{code:'PETI',substitute:false}]);
});
test('unknown memberships stay unknown while none is an empty list',()=>{
  assert.equal(memberCommittees({committees:null},committees),null);
  assert.deepEqual(memberCommittees({committees:[]},committees),[]);
});
test('the national party needs a precomputed partyId and a retained label',()=>{
  const parties={10:'PL',11:'PN'};
  assert.equal(memberParty({partyId:'10'},parties),'PL');
  assert.equal(memberParty({partyId:null},parties),null);
  assert.equal(memberParty({},parties),null);
  assert.equal(memberParty({partyId:'12'},parties),null);
  assert.equal(memberParty({partyId:'toString'},parties),null);
  assert.equal(memberParty({partyId:'10'},undefined),null);
});
const people=[{id:1,lastName:'Bay',firstName:'A',g:'S&D',c:'Malta'},{id:2,lastName:'Cox',firstName:'B',g:'EPP',c:''},{id:3,lastName:'Dee',firstName:'C',g:'EPP',c:'Austria'},{id:4,lastName:'Eve',firstName:'D',g:'',c:'Malta'}];
const labels={group:m=>m.g,country:m=>m.c,collate:(a,b)=>a.localeCompare(b,'en')};
test('sorting keeps every member, orders ties by name and puts unknown labels last in both directions',()=>{
  assert.deepEqual(sortMembers(people,{key:'group'},labels).map(m=>m.id),[2,3,1,4]);
  assert.deepEqual(sortMembers(people,{key:'group',descending:true},labels).map(m=>m.id),[1,2,3,4]);
  assert.deepEqual(sortMembers(people,{key:'country'},labels).map(m=>m.id),[3,1,4,2]);
  assert.deepEqual(sortMembers(people,{key:'name',descending:true},labels).map(m=>m.id),[4,3,2,1]);
  assert.equal(sortMembers(people,{key:null},labels),people);
});
test('the home page is cards at every width and an explicit view wins',()=>{
  assert.equal(queryMemberView('list'),'list');assert.equal(queryMemberView('cards'),'cards');assert.equal(queryMemberView('grid'),null);assert.equal(queryMemberView(null),null);
  assert.equal(effectiveMemberView(null),'cards');
  assert.equal(effectiveMemberView('cards'),'cards');assert.equal(effectiveMemberView('list'),'list');
  assert.equal(memberListPageSize,50);
});
