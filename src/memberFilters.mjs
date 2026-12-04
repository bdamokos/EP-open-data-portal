import {interfaceLanguageInUrl} from './interfaceLanguage.mjs';
// Shared with the Members list: chairs and vice-chairs count as members.
export function matchesCommittee(member, committee, role='both') {
  return !committee || !!member.committees?.some(([id, memberRole])=>id===committee &&
    (role==='both' || (role==='substitute' ? memberRole==='MEMBER_SUBSTITUTE' : memberRole!=='MEMBER_SUBSTITUTE')));
}

export const organizationId = value => typeof value==='string' && /^(?:org\/|https:\/\/data\.europarl\.europa\.eu\/org\/)?([1-9]\d*|ep-[1-9]\d*)$/.test(value) ? value.split('/').at(-1) : '';
export function matchesOrganization(member, id) {
  return !id || !!member.orgIds?.includes(id);
}
export function membershipHref(id, language='en', name='') {
  const query=new URLSearchParams({organization:organizationId(id)});
  if(name)query.set('organization-name',name.slice(0,512));
  if(interfaceLanguageInUrl(language))query.set('lang',language);
  return '?'+query;
}

// Only observations of this committee qualify its count; a row naming no organization cannot.
export function committeeCoverageComplete(member,id) {
  return member.orgIds!==null && !member.unknownOrgIds?.includes(id);
}

export function organizationCoverageComplete(member,id) {
  return member.orgIds!=null&&member.organizationMembershipsComplete!==false
    && !member.unknownOrgIds?.includes(id);
}
