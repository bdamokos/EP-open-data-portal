import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mainVote} from './main-vote.mjs';
const {votes}=JSON.parse(readFileSync(new URL('./fixtures/reader-first-helpers.json',import.meta.url)));

test('held Erasmus+ main vote is DEC-198405 despite unclassified scope and no whole-text decisions',()=>{
  const subject=votes.subjects[0];assert.equal(subject.wholeTextDecisions.length,0);
  const decision=mainVote(votes.decisions,subject);
  assert.equal(decision.id,'MTG-PL-2026-10-22-DEC-198405');assert.equal(decision.scope.kind,'unclassified');
});
test('held procedural subject and amendment-only excerpt have no main vote',()=>{
  assert.equal(votes.subjects.length,3);
  assert.equal(mainVote(votes.decisions,votes.subjects[1]),null);
  const amendments=votes.decisions.filter(decision=>decision.subjectId===votes.subjects[0].id&&decision.scope.kind==='amendment');
  assert(amendments.length>0);assert.equal(mainVote(amendments,votes.subjects[0]),null);
});
test('last non-lapsed whole-text vote has priority over English fallback',()=>{
  const a={id:'a',outcome:'ADOPTED'},b={id:'b',outcome:'REJECTED'},c={id:'c',outcome:'LAPSED'};
  assert.equal(mainVote([],{id:'s',wholeTextDecisions:[a,b,c]}),b);
});
test('fallback requires exact subject, conducted ballot and exact trimmed English text',()=>{
  const good={id:'a',subjectId:'s',ballotStatus:'conducted',referenceTexts:{en:' Commission proposal '}};
  const subject={id:'s',wholeTextDecisions:[]};
  assert.equal(mainVote([good],subject),good);
  for(const patch of [{subjectId:'other'},{ballotStatus:'unknown'},{outcome:'LAPSED'},{referenceTexts:{en:'Request for referral back to committee'}},{referenceTexts:{en:'Commission proposal (part 1)'}},{referenceTexts:{fr:'Commission proposal'}},{referenceTexts:{en:'commission proposal'}}])assert.equal(mainVote([{...good,...patch}],subject),null);
  const last={...good,id:'b'};assert.equal(mainVote([good,last],subject),last);
  assert.equal(mainVote([good],null),null);
});

test('held exact budget-line decisions do not become a main vote',()=>{
  assert(votes.budgetLines.decisions.length>=3);
  assert.equal(mainVote(votes.budgetLines.decisions,votes.budgetLines.subject),null);
});

test('four held provisional agreements are main votes; amendment-qualified labels are not',()=>{
  assert.equal(votes.provisionalAgreements.length,4);
  for(const decision of votes.provisionalAgreements){
    const subject={id:decision.subjectId,wholeTextDecisions:[]};
    assert.equal(mainVote([decision],subject),decision);
    for(const en of ['Provisional agreement - Am 123','Provisional agreement (part 1)','Provisional agreement and amendments'])assert.equal(mainVote([{...decision,referenceTexts:{en}}],subject),null);
  }
});

// Labels, identifiers and order as published in ODP sitting decisions (Term 10).
const held=(id,subjectId,referenceTexts,outcome='ADOPTED')=>({id,subjectId,ballotStatus:'conducted',outcome,referenceTexts,scope:{kind:'unclassified'}});
const fallback=(decisions)=>mainVote(decisions,{id:decisions[0].subjectId,wholeTextDecisions:[]});

test('consent, consultation and budget final votes are main votes',()=>{
  const cases=[
    // EU/USA Galileo launch agreement, consent (A10-0001/2024).
    held('MTG-PL-2024-09-19-DEC-169401','MTG-PL-2024-09-19-VOT-ITM-959498',{en:'Draft Council decision',fr:'Projet de décision du Conseil'}),
    // EU-Morocco aviation agreement: ODP adds a trailing space.
    held('MTG-PL-2026-07-08-DEC-194919','MTG-PL-2026-07-08-VOT-ITM-992912',{en:'Draft Council decision ',fr:'Projet de décision du Conseil '}),
    held('MTG-PL-2025-11-13-DEC-180624','MTG-PL-2025-11-13-VOT-ITM-975408',{en:'Proposal for a Council decision'}),
    held('MTG-PL-2025-11-26-DEC-181563','MTG-PL-2025-11-26-VOT-ITM-976279',{en:'Draft Council regulation'}),
    held('MTG-PL-2024-11-27-DEC-170621','MTG-PL-2024-11-27-VOT-ITM-964975',{en:'Joint text',fr:'Projet commun'}),
    held('MTG-PL-2025-05-06-DEC-175025','MTG-PL-2025-05-06-VOT-ITM-965508',{en:'Consent procedure',fr:"Procédure d'approbation"}),
    held('MTG-PL-2024-12-18-DEC-171271','MTG-PL-2024-12-18-VOT-ITM-965098',{en:'Proposal for a decision (as a whole)'}),
    held('MTG-PL-2026-03-11-DEC-186064','MTG-PL-2026-03-11-VOT-ITM-986073',{en:'Draft recommendation (as a whole)'}),
    held('MTG-PL-2024-12-19-DEC-171157','MTG-PL-2024-12-19-VOT-ITM-965071',{en:'Draft recommendation to the Council'}),
    held('MTG-PL-2025-11-27-DEC-181561','MTG-PL-2025-11-27-VOT-ITM-976290',{en:'Commission proposal and amendment'}),
    held('MTG-PL-2024-12-17-DEC-171182','MTG-PL-2024-12-17-VOT-ITM-965076',{en:'Provisional agreement (Commission proposal – unamended)'}),
  ];
  for(const decision of cases)assert.equal(fallback([decision]),decision,decision.referenceTexts.en);
});

test('French-only vote-day labels select the same final votes',()=>{
  for(const fr of ['Projet de décision du Conseil','Projet de décision du Conseil ','Proposition de décision du Conseil','Projet de règlement du Conseil','Projet du Conseil','Projet commun',"Procédure d'approbation",'Projet de recommandation au Conseil','Accord provisoire (Proposition de la Commission - non modifiée)']) {
    const decision=held('MTG-PL-2024-09-19-DEC-169401','MTG-PL-2024-09-19-VOT-ITM-959498',{fr});
    assert.equal(fallback([decision]),decision,fr);
  }
});

test('a Council draft follows the votes on its provisions and wins as the last one',()=>{
  // Electoral rights of mobile Union citizens (A10-0090/2025), consultation.
  const provision=held('MTG-PL-2025-06-17-DEC-177033','MTG-PL-2025-06-17-VOT-ITM-965669',{en:'§ 2'}),draft=held('MTG-PL-2025-06-17-DEC-177034','MTG-PL-2025-06-17-VOT-ITM-965669',{en:'Council draft'});
  assert.equal(fallback([provision,draft]),draft);
  assert.equal(fallback([provision]),null);
});

test('a mandate for interinstitutional negotiations is not a final vote',()=>{
  // Safe third country concept (A10-0255/2025), Rule 72 decision.
  const mandate=held('MTG-PL-2025-12-17-DEC-182896','MTG-PL-2025-12-17-VOT-ITM-978933',{en:'Decision to enter into interinstitutional negotiations'});
  assert.equal(fallback([mandate]),null);
  assert.equal(fallback([{...mandate,referenceTexts:{fr:"Décision d'engager des négociations interinstitutionnelles"}}]),null);
  for(const en of ['Proposal for rejection','Draft Council decision – Am 3','Council draft (part 1)'])assert.equal(fallback([{...mandate,referenceTexts:{en}}]),null,en);
});
