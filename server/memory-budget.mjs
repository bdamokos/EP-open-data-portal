// One least-recently-used byte budget shared by this thread's disk-backed
// memory caches (ODP source records, assembled insight views). Every entry
// admitted here also lives in a disk cache, so evicting it costs a file read,
// never a different answer. Each cache keeps its own entry and byte limits too.
const MIB=1024*1024;
const configured=Number(process.env.EXPLORER_MEMORY_CACHE_MIB);
let limit=(Number.isFinite(configured)&&configured>0?configured:32)*MIB;
const entries=new Map();
let used=0;

// `drop(key)` removes the entry from its owner's own map; the budget has
// already released its bytes.
export function admit(owner,key,bytes) {
  const ref=owner.budgetRefs.get(key);
  if(ref){used-=ref.bytes;entries.delete(ref);}
  const next={owner,key,bytes};
  owner.budgetRefs.set(key,next);entries.set(next,true);used+=bytes;
  while(used>limit&&entries.size>1) {
    const oldest=entries.keys().next().value;
    if(oldest===next)break;
    release(oldest.owner,oldest.key);
    oldest.owner.drop(oldest.key);
  }
}
export function touch(owner,key) {
  const ref=owner.budgetRefs.get(key);
  if(ref){entries.delete(ref);entries.set(ref,true);}
}
export function release(owner,key) {
  const ref=owner.budgetRefs.get(key);
  if(!ref)return;
  owner.budgetRefs.delete(key);entries.delete(ref);used-=ref.bytes;
}
export const memoryBudgetStatus=()=>({entries:entries.size,bytes:used,limit});
export function setMemoryBudgetForTest(bytes){limit=bytes;}
