import test from 'node:test';
import assert from 'node:assert/strict';
import {followupReferences} from './question-followup-match.mjs';

const ids=body=>followupReferences(body).map(r=>r.id);
const answer='https://www.europarl.europa.eu/doceo/document/E-10-2024-001234-ASW_EN.html';

test('links the cited reply, never the heading or an unrelated mention',()=>{
  const body='Question for written answer E-000001/2026\nSubject: Housing\nIn its reply of 17 September\u00a02025 to Written Question E-003122/2025, the Commission cited P-000222/2025.';
  const [hit]=followupReferences(body);
  assert.deepEqual(ids(body),['E-10-2025-003122']);
  assert.match(hit.excerpt,/reply of 17 September 2025 to Written Question E-003122\/2025/);
  assert.deepEqual(ids('Question for written answer E-000001/2026\nIn my previous question P-000002/2025 I asked for an answer.'),[]);
  assert.deepEqual(ids('Please answer all three points. See also parliamentary question E-000222/2025.'),[]);
  assert.deepEqual(ids('The Commission answered a different question. P-000222/2025 is still pending.'),[]);
  assert.deepEqual(ids('Follow-up on air quality. See E-000222/2025.'),[]);
  assert.deepEqual(ids(null),[]);
});

test('deduplicates title, list, reply and URL references and preserves first evidence',()=>{
  const body='Subject: Follow-up question to questions P-000101/25 and E-000102/2025\nIn its replies to P-000101/2025 and E-000102/2025 the Commission stated…\nhttps://www.europarl.europa.eu/doceo/document/P-10-2025-000101-ASW_EN.html';
  assert.deepEqual(ids(body),['P-10-2025-000101','E-10-2025-000102']);
  assert.match(followupReferences(body)[0].excerpt,/Follow-up question to/);
  assert.deepEqual(ids('In answers to previous Written Questions (E-000718/2024, E-002303/2024, E-003004/2026), see also P-000001/2026.'),['E-10-2026-003004']);
});

test('respects explicit term identifiers and rejects ambiguous short years',()=>{
  assert.deepEqual(ids('In its reply to written question E-001234/2024…'),[]);
  assert.deepEqual(ids('Follow-up to E-001234/24'),[]);
  assert.deepEqual(ids('Follow-up to E-10-2024-001234'),['E-10-2024-001234']);
  assert.deepEqual(ids('Footnote 2: '+answer+'.'),['E-10-2024-001234']);
  assert.deepEqual(ids(answer.replace('-10-','-9-')),[]);
  assert.deepEqual(ids(answer.replace('-ASW','')),[]);
  assert.deepEqual(ids('In response to '+answer.replace('-ASW','')),['E-10-2024-001234']);
  assert.deepEqual(ids(answer.replace('www.europarl.europa.eu','example.org')),[]);
  assert.deepEqual(ids(answer+'/revision'),[]);
  assert.deepEqual(ids('Follow-up to P-000222/2025x'),[]);
  assert.deepEqual(ids('In its reply to E-10-2025-000222-REV1'),[]);
  assert.deepEqual(ids('Reply to E-000103/2023'),[]);
});

test('recognises documented English wording and explicit answer suffixes',()=>{
  for(const reference of [
    'In its answer to the question for written answer P-000222/2025',
    'In its response to priority parliamentary question P-000222/2025',
    'In its reply to my written question (P-000222/2025)',
    'The answer was given to question P-000222/2025',
    'Follow-up on P-000222/2025',
    'Follow‑up to P‑000222/2025',
    'Following up on question P-000222/2025',
    'The Commission confirmed this (P-000222/2025 (ASW)).',
    'See P-10-2025-000222-ASW_EN.'
  ])assert.deepEqual(ids(reference),['P-10-2025-000222'],reference);
  assert.equal(followupReferences('Follow‑up to P‑000222/2025')[0].excerpt,'Follow‑up to P‑000222/2025');
});

test('excerpt stays bounded even for long question lists',()=>{
  const matches=followupReferences('In its replies to '+Array.from({length:50},(_,i)=>'E-'+String(100000+i)+'/2025').join(', ')+' …'.repeat(200));
  assert.equal(matches.length,50);
  assert.ok(matches.every(m=>m.excerpt.length<300));
  assert.match(matches.at(-1).excerpt,/E-100049\/2025/);
});
