import test from 'node:test';
import assert from 'node:assert/strict';
import server from '../server/topic-country-iso2.json' with {type:'json'};
import browser from './topicCountryIso2.mjs';

test('the browser ISO2 projection matches the server notations',()=>{
 assert.deepEqual(browser.notations,server.notations);
 assert.deepEqual(Object.keys(browser),['notations']);
});
