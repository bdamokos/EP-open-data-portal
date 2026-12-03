import test from 'node:test';
import assert from 'node:assert/strict';
import {
  committeeCoverageComplete,
  matchesCommittee,
  matchesOrganization,
  organizationCoverageComplete,
} from './memberFilters.mjs';

test('matchesCommittee checks compact [id, role] tuples for both, member and substitute roles', () => {
  const member = {committees: [['6572', 'CHAIR', '2024-07-19'], ['6581', 'MEMBER_SUBSTITUTE', '2024-07-19']]};
  assert.equal(matchesCommittee(member, ''), true);
  assert.equal(matchesCommittee(member, '6572', 'both'), true);
  assert.equal(matchesCommittee(member, '6572', 'member'), true);
  assert.equal(matchesCommittee(member, '6572', 'substitute'), false);
  assert.equal(matchesCommittee(member, '6581', 'both'), true);
  assert.equal(matchesCommittee(member, '6581', 'member'), false);
  assert.equal(matchesCommittee(member, '6581', 'substitute'), true);
  assert.equal(matchesCommittee(member, '9999', 'both'), false);
  assert.equal(matchesCommittee({committees: null}, '6572', 'both'), false);
});

test('matchesOrganization checks compact current orgIds', () => {
  const member = {orgIds: ['6572', '6831']};
  assert.equal(matchesOrganization(member, ''), true);
  assert.equal(matchesOrganization(member, '6831'), true);
  assert.equal(matchesOrganization(member, '9999'), false);
  assert.equal(matchesOrganization({orgIds: null}, '6831'), false);
});

test('committeeCoverageComplete and organizationCoverageComplete use orgIds, unknownOrgIds and completeness flag', () => {
  const complete = {orgIds: ['6572']};
  const unknownOne = {orgIds: [], unknownOrgIds: ['6831'], organizationMembershipsComplete: false};
  const malformed = {orgIds: [], organizationMembershipsComplete: false};
  const unloaded = {orgIds: null};

  assert.equal(committeeCoverageComplete(complete, '6572'), true);
  assert.equal(committeeCoverageComplete(unknownOne, '6831'), false);
  assert.equal(committeeCoverageComplete(unknownOne, '6572'), true);
  assert.equal(committeeCoverageComplete(unloaded, '6572'), false);

  assert.equal(organizationCoverageComplete(complete, '6572'), true);
  assert.equal(organizationCoverageComplete(unknownOne, '6831'), false);
  assert.equal(organizationCoverageComplete(unknownOne, '6572'), false);
  assert.equal(organizationCoverageComplete(malformed, '6572'), false);
  assert.equal(organizationCoverageComplete(unloaded, '6572'), false);
});
