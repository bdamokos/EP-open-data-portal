import {createHash} from 'node:crypto';
import {limitedCellarBody} from './cellar-documents.mjs';
import {extractCouncilDraftPdf} from './council-draft-pdf.mjs';
import {requestSignal} from './request-budget.mjs';
import {upstreamResponseError} from './odp.mjs';
import {userAgent} from './user-agent.mjs';
const caches=new WeakMap(),inflight=new WeakMap();
// Raw acquisition uses the same official-source fetch/admission interface as
// Cellar. The URL is derived from a validated report reference, never supplied
// by an endpoint caller. Keep at most four editions (32 MB raw) per client.
export async function councilDraftSource(documents,identity){
 let cache=caches.get(documents),pending=inflight.get(documents);if(!cache){cache=new Map();caches.set(documents,cache);}if(!pending){pending=new Map();inflight.set(documents,pending);}
 const old=cache.get(identity.url),now=documents.clock?.()??Date.now();
 if(old&&now-old.time<6*3600_000)return old.value;
 // Concurrent readers of one edition share a single upstream read.
 if(pending.has(identity.url))return pending.get(identity.url);
 const job=read(documents,identity,old,cache);pending.set(identity.url,job);
 try{return await job;}finally{pending.delete(identity.url);}
}
async function read(documents,identity,old,cache){
 const signal=AbortSignal.any([AbortSignal.timeout(25000),...(requestSignal()?[requestSignal()]:[])]);
 const result=await documents.sources.schedule(async()=>{
  const response=await documents.fetchSource(identity.url,{headers:{Accept:'application/pdf','User-Agent':userAgent('Council draft context'),...(old?.etag?{'If-None-Match':old.etag}:{}),...(old?.lastModified?{'If-Modified-Since':old.lastModified}:{})},redirect:'manual',signal});
  const limited=upstreamResponseError(response,{source:new URL(identity.url).origin});
  if(limited){documents.sources.queues?.get(new URL(identity.url).origin)?.backoff(limited.retryAfter);await response.body?.cancel();throw limited;}
  if(response.status===304&&old){await response.body?.cancel();return {revalidated:true};}
  if(response.status!==200||response.headers.get('content-type')?.split(';')[0]!=='application/pdf'){await response.body?.cancel();throw Error('council-draft-pdf-unavailable');}
  const buffer=await limitedCellarBody(response,8*1024*1024),projection=await extractCouncilDraftPdf(buffer,{...identity,sourceUrl:identity.url,signal}),sha256=createHash('sha256').update(buffer).digest('hex');
  const source={url:identity.url,resolvedSourceUrl:identity.url,language:identity.language,format:'PDF',accept:'application/pdf',contentType:'application/pdf',sha256,bytes:buffer.length,fetchedAt:new Date(documents.clock?.()??Date.now()).toISOString(),stale:false};
  await documents.retainResponse?.({url:identity.url,status:200,fetchedAt:source.fetchedAt,request:{accept:'application/pdf'},headers:{'content-type':'application/pdf'}},buffer);
  return {etag:response.headers.get('etag'),lastModified:response.headers.get('last-modified'),value:{status:'available',language:identity.language,celex:null,workId:identity.url.replace(/\/[a-z]{2}\/pdf$/u,''),gaps:[],evidence:[{kind:'report-council-draft',...identity},{kind:'council-draft-source',...source,decorationHash:projection.proof.decoration.hash,decorationTolerance:projection.proof.decoration.tolerance}],items:[{kind:'act',index:1,format:'PDF',itemId:identity.url,expressionId:null,manifestationId:null,buffer,projection,source}]}};
 },{origin:new URL(identity.url).origin,signal});
 const time=documents.clock?.()??Date.now(),value=result.revalidated?old.value:result.value;
 cache.set(identity.url,{time,value,etag:result.revalidated?old.etag:result.etag,lastModified:result.revalidated?old.lastModified:result.lastModified});while(cache.size>4)cache.delete(cache.keys().next().value);return value;
}
