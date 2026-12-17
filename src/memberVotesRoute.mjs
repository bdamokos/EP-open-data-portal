// Request validation is also used when restoring a member URL before the vote view loads.
export const MEMBER_VOTES_PAGE_SIZE=50;
export const validAlignment=value=>['all','with','against','abstained'].includes(value);
const positions=new Set(['recorded','all']);
const languages=new Set('bg es cs da de et el en fr ga hr it lv lt hu mt nl pl pt ro sk sl fi sv'.split(' '));
const decision=/^MTG-PL-(\d{4}-\d{2}-\d{2})-DEC-\d+$/;
const sitting=/^MTG-PL-(\d{4}-\d{2}-\d{2})$/;
export const validSnapshot=value=>/^[a-f0-9]{64}$/.test(value);
export const integer=value=>Number.isSafeInteger(value)&&value>=0;
export const date=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T12:00:00Z'))&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)===value;
export const monday=value=>date(value)&&new Date(value+'T12:00:00Z').getUTCDay()===1;
export function decisionDate(value) {
  const day=typeof value==='string'?value.match(decision)?.[1]:null;
  return date(day)?day:null;
}
export const validSitting=value=>typeof value==='string'&&sitting.test(value)&&date(value.match(sitting)[1]);

export function memberVotesRoute(memberId,state={},language='en',{view='page'}={}) {
  if(!/^[1-9]\d*$/.test(String(memberId))||!Number.isSafeInteger(Number(memberId)))throw new RangeError('Invalid member identifier.');
  const {week='latest',sittingId=null,positions:filter='all',alignment='all',offset=0,decisionId=null,snapshotId=null}=state;
  if(!positions.has(filter)||!validAlignment(alignment)||!integer(offset)||offset>10000||!languages.has(language))throw new RangeError('Invalid member-vote request.');
  if(sittingId!==null&&!validSitting(sittingId)||sittingId===null&&week!=='latest'&&!monday(week))throw new RangeError('Invalid vote period.');
  if(decisionId!==null&&!decisionDate(decisionId)||snapshotId!==null&&!validSnapshot(snapshotId))throw new RangeError('Invalid member-vote selection.');
  const params=new URLSearchParams(sittingId?{sitting:sittingId}:{week});
  if(view==='period')params.set('view','period');
  params.set('positions',filter);params.set('lang',language);params.set('offset',String(offset));params.set('limit',String(MEMBER_VOTES_PAGE_SIZE));
  if(alignment!=='all')params.set('alignment',alignment);
  if(decisionId!==null)params.set('decision',decisionId);
  if(snapshotId!==null)params.set('snapshot',snapshotId);
  return 'member-votes/'+memberId+'?'+params;
}
