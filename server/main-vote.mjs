import {englishVoteLabel} from './vote-labels.mjs';
// Exact English labels of the vote that settles an item. Every Term-10 roll
// call under the consent, consultation, budget and recommendation labels below
// is its item's last vote.
const labels=new Set([
  'Commission proposal','Commission proposal and amendments','Commission proposal and amendment','Commission proposal to the Council',
  'Motion for a resolution','Motion for a resolution (as a whole)','Proposal for a decision','Proposal for a decision (as a whole)',
  'Draft legislative act','Provisional agreement','Provisional agreement (Commission proposal – unamended)',
  // Consent and consultation: the text Parliament approves is the Council's.
  'Draft Council decision','Proposal for a Council decision','Draft Council regulation','Council draft','Consent procedure',
  // Budget conciliation and third reading.
  'Joint text',
  'Draft recommendation (as a whole)','Draft recommendation to the Council',
]);
// Deliberately absent: 'Decision to enter into interinstitutional negotiations'
// (a Rule 72 mandate that sends the file to talks) and 'Proposal for rejection'.
const notHeld=new Set(['LAPSED','WITHDRAWN','CANCELLED','CANCELED','NOT_HELD']);
const eligible=decision=>decision&&decision.ballotStatus!=='not-conducted'&&!notHeld.has(decision.outcome);

/** Select from the supplied source order, without changing scope or inferring
 * from titles or tallies. Fallback decisions must belong to this exact subject.
 */
export function mainVote(decisions=[],subject) {
  if(!subject)return null;
  const whole=(subject.wholeTextDecisions||[]).filter(eligible).at(-1);
  if(whole)return decisions.find(decision=>decision.id===whole.id)??whole;
  return decisions.filter(decision=>subject.id&&decision.subjectId===subject.id&&eligible(decision)&&decision.ballotStatus==='conducted'&&labels.has(englishVoteLabel(decision.referenceTexts)?.trim())).at(-1)??null;
}
