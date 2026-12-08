import {groupHistorySnapshot} from './group-history.mjs';
import {createGroupOn} from './group-on.mjs';

export {createGroupOn};

export const GROUP_ATTRIBUTION_VERSION=2;

const unavailable=()=> 'unavailable';
const resolvers=new WeakMap();

export function generationGroupOn(store,generation) {
  if(!store?.db||!generation)return unavailable;
  let cache=resolvers.get(store);
  if(!cache){cache=new Map();resolvers.set(store,cache);}
  if(!cache.has(generation)) {
    const snapshot=groupHistorySnapshot(store,generation);
    // The first serving cycle can be read before its first publication.
    if(!snapshot)return unavailable;
    cache.set(generation,createGroupOn(snapshot));
    // In-flight responses retain their closure even if a later publish prunes it.
    while(cache.size>2)cache.delete(cache.keys().next().value);
  }
  return cache.get(generation);
}

// Keep group as the current-roster dimension for ordering and people demographics.
// An explicit null suppresses affiliation for a known non-serving day.
export function datedPerson(person,date,groupOn) {
  const group=groupOn(person.id,date);
  return {...person,affiliationGroup:typeof group==='object'?group.code:group==='not-serving'?null:person.group??null};
}
