import https from 'node:https';
import {createBrotliDecompress,createGunzip,createInflate} from 'node:zlib';
import {createHash} from 'node:crypto';
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {boundedUpstream,upstreamResponseError} from './odp.mjs';
import {interventionMetadata} from './speech-interventions.mjs';
import {requestSignal,runWithRequestSignal} from './request-budget.mjs';
import {sourceEvidence} from './vote-source-reader.mjs';
import {userAgent} from './user-agent.mjs';

const MAX_BYTES=2*1024*1024;
const MINUTES_CACHE_TTL_MS=15*60_000;
const relative=value=>String(value?.id||value||'').replace(/^https?:\/\/data\.europarl\.europa\.eu\//,'');
const normalized=value=>value.normalize('NFC').replace(/\s+/gu,' ').trim().toLocaleUpperCase('und');
const parser=new XMLParser({preserveOrder:true,ignoreAttributes:false,parseTagValue:false,trimValues:false});
const text=nodes=>(nodes||[]).map(node=>Object.entries(node).filter(([key])=>key!==':@').map(([key,value])=>key==='#text'?String(value):Array.isArray(value)?text(value):'').join('')).join('');
const walk=function*(nodes){for(const node of nodes||[])for(const [key,value] of Object.entries(node))if(key!==':@'&&key!=='#text'){yield {tag:key,children:value,attributes:node[':@']||{}};if(Array.isArray(value))yield* walk(value);}};

// Bounded in-memory cache for unchanged Minutes XML editions (no disk writes).
export function createMinutesXmlCache({maxEntries=16,maxBytes=12*1024*1024,ttlMs=MINUTES_CACHE_TTL_MS}={}) {
  const entries=new Map();
  let totalBytes=0;
  return {
    get(key,now) {
      const entry=entries.get(key);
      if(!entry)return null;
      if(now-entry.at>=ttlMs){entries.delete(key);totalBytes-=entry.bytes;return null;}
      entries.delete(key);entries.set(key,entry);
      return entry;
    },
    set(key,xml,fetchedAt,now) {
      const bytes=Buffer.byteLength(xml);
      if(bytes>maxBytes)return;
      const previous=entries.get(key);
      if(previous){entries.delete(key);totalBytes-=previous.bytes;}
      entries.set(key,{xml,fetchedAt,at:now,bytes});totalBytes+=bytes;
      while(entries.size>maxEntries||totalBytes>maxBytes){
        const oldest=entries.keys().next().value;
        totalBytes-=entries.get(oldest).bytes;
        entries.delete(oldest);
      }
    },
    clear(){entries.clear();totalBytes=0;},
    get size(){return entries.size;},
  };
}
const defaultMinutesCache=createMinutesXmlCache();

function distribution(payload,date){
  const id='PV-10-'+date,rows=payload?.data;
  if(!Array.isArray(rows)||rows.length!==1||relative(rows[0].id)!=='eli/dl/doc/'+id||rows[0].document_date!==date)return null;
  const manifests=(rows[0].is_realized_by||[]).filter(e=>relative(e.id)==='eli/dl/doc/'+id+'/en').flatMap(e=>e.is_embodied_by||[]).filter(m=>relative(m.id)==='eli/dl/doc/'+id+'/en/xml');
  if(manifests.length!==1||typeof manifests[0].is_exemplified_by!=='string')return null;
  try{
    const url=new URL(manifests[0].is_exemplified_by,'https://data.europarl.europa.eu/');
    if(url.protocol!=='https:'||url.hostname!=='data.europarl.europa.eu'||url.port||url.username||url.password||url.search||url.hash||!/^\/distribution\/.+\.xml$/.test(url.pathname))return null;
    return {url:url.href,edition:JSON.stringify([url.href,manifests[0].issued??null,manifests[0].byteSize??null])};
  }catch{return null;}
}

export async function downloadMinutesXml(url,{priority='interactive'}={}){
  const signal=requestSignal();
  return boundedUpstream(async admitted=>{
    const response=await new Promise((resolve,reject)=>https.get(url,{headers:{Accept:'application/xml','Accept-Encoding':'br, gzip, deflate','User-Agent':userAgent('voting chairs')},signal:AbortSignal.any([AbortSignal.timeout(15_000),...(admitted?[admitted]:[])])},resolve).on('error',reject));
    const failure=upstreamResponseError(response,{source:'documents'});
    if(failure){response.resume();throw failure;}
    if(response.statusCode!==200||!/(?:xml|octet-stream)/i.test(response.headers['content-type']||'')){response.resume();throw new Error('Minutes XML unavailable.');}
    const encoding=String(response.headers?.['content-encoding']||'').trim().toLowerCase();
    let decoder=null;
    if(encoding&&encoding!=='identity'){
      if(encoding==='br')decoder=createBrotliDecompress();
      else if(encoding==='gzip'||encoding==='x-gzip')decoder=createGunzip();
      else if(encoding==='deflate')decoder=createInflate();
      else {response.resume();throw new Error(`Unsupported Minutes XML encoding (${encoding}).`);}
    }
    const chunks=[];let bytes=0,wireBytes=0;
    let stream=response;
    if(decoder){
      response.on('data',chunk=>{wireBytes+=chunk.length;});
      response.on('error',error=>decoder.destroy(error));
      response.pipe(decoder);
      stream=decoder;
    }
    try{
      for await(const chunk of stream){
        bytes+=chunk.length;
        if(bytes>MAX_BYTES){if(decoder){response.unpipe(decoder);decoder.destroy();}response.destroy();throw new Error('Minutes XML exceeds the supported size.');}
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    }catch(error){
      if(decoder){response.unpipe(decoder);decoder.destroy();}
      response.destroy();
      throw Object.assign(new Error(error.message,{cause:error}),{downloadedBytes:Math.max(wireBytes,bytes)});
    }
  },{source:'documents',priority,signal});
}

// Minutes' explicit AnnexVote numbers bind to the result's exact PV VOT-ITM
// document reference. Neither clock offsets nor matching subject titles join them.
export function extractVoteChairs(xml,chairPayload,date){
  if(typeof xml!=='string'||Buffer.byteLength(xml)>MAX_BYTES)return null;
  // The official export declares this external DTD. Strip that one declaration;
  // never retrieve it or accept an internal subset or other entity declarations.
  xml=xml.replace('<!DOCTYPE PV SYSTEM "http://www.pv.ep.parl.union.eu/pv1/dtd/PV.dtd">','');
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)return null;
  const rows=chairPayload?.data,total=chairPayload?.meta?.total,hits=chairPayload?.searchResults?.hits;
  if(!Array.isArray(rows)||!Number.isSafeInteger(total)||total!==rows.length||total>100||!Array.isArray(hits)||hits.length!==total||new Set(rows.map(r=>r.activity_id)).size!==total)return null;
  const identities=new Map();
  for(const row of rows){
    if(row.activity_date!==date||!new RegExp('^MTG-PL-'+date+'-PVCRE-CHA-\\d+$').test(row.activity_id)||relative(row.id)!=='eli/dl/event/'+row.activity_id||!hits.some(hit=>relative(hit.id)===relative(row.id))||relative(row.had_activity_type)!=='def/ep-activities/MEETING_NAME_CHAIR')return null;
    const chair=interventionMetadata(row).chair;
    if(!chair)return null;
    const key=normalized(chair.name),old=identities.get(key);
    if(old&&old!==chair.id)return null;
    identities.set(key,chair.id);
  }
  const document=parser.parse(xml),roots=document.filter(n=>Object.hasOwn(n,'PV'));
  if(roots.length!==1||roots[0][':@']?.['@_Sitting.Date']!==date||roots[0][':@']?.['@_Document.Language']!=='EN')return null;
  const result=new Map();let current=null;
  function change(node){
    const name=normalized(text(node.children).replace(/^\s*IN THE CHAIR:\s*/,'').replace(/\s*(?:Vice-President|President)\s*$/,''));
    current=identities.get(name)||null;
  }
  for(const node of walk(roots[0].PV)){
    if(node.tag==='Orator.ChangeOfPresident.Text')change(node);
    if(node.tag!=='PV.Vote.Text')continue;
    const descendants=[...walk(node.children)];
    // A handover within a voting block cannot establish who chaired each
    // ballot. Preserve every decision there until finer evidence is available.
    const owner=current&&!descendants.some(n=>n.tag==='Orator.ChangeOfPresident.Text')?current:null;
    for(const ref of descendants.filter(n=>n.tag==='Pv.Reference.Text')){
      const number=ref.attributes['@_Pv.AnnexVote'];
      if(!/^[1-9]\d{0,3}$/.test(String(number||'')))continue;
      const id='PV-10-'+date+'-VOT-ITM-'+String(number).padStart(3,'0');
      // Unknown occurrences are tombstones too: a later known occurrence
      // cannot revive a reference already seen with ambiguous chair evidence.
      result.set(id,!owner||result.has(id)&&result.get(id)!==owner?null:owner);
    }
  }
  return Object.fromEntries([...result].filter(([,id])=>id));
}

export async function collectVoteChairs(request,sittingId,{download=downloadMinutesXml,clock=Date.now,maxBytes=6*MAX_BYTES,priority='interactive',cache=download===downloadMinutesXml?defaultMinutesCache:null}={}){
  const date=sittingId.slice(7);let bytes=0;
  const unavailable=()=>({status:'unavailable',byResultDocument:{},sources:[],bytes});
  const parent=requestSignal(),signal=AbortSignal.any([AbortSignal.timeout(10_000),...(parent?[parent]:[])]);
  try{return await runWithRequestSignal(signal,async()=>{
    if(maxBytes<=0)return unavailable();
    const options={priority,staleWhileRevalidate:true,ttl:MINUTES_CACHE_TTL_MS};
    const metadata=await request('/plenary-session-documents/PV-10-'+date,{},options);
    bytes+=Buffer.byteLength(JSON.stringify(metadata.payload));
    if(metadata.refreshError||bytes>Math.min(MAX_BYTES,maxBytes))return unavailable();
    const dist=distribution(metadata.payload,date);if(!dist)return unavailable();
    const {url,edition}=dist;
    const chairs=await request('/speeches',{'sitting-date':date,'activity-type':'MEETING_NAME_CHAIR','include-output':'xml_fragment',language:'en','sort-by':'numbering:asc',limit:100,offset:0},options);
    const chairBytes=Buffer.byteLength(JSON.stringify(chairs.payload));bytes+=chairBytes;
    if(chairs.refreshError||chairBytes>MAX_BYTES||bytes>=maxBytes)return unavailable();
    const cached=cache?.get(edition,clock());
    let xml,fetchedAt;
    if(cached){
      xml=cached.xml;fetchedAt=cached.fetchedAt;
    }else{
      try{xml=await download(url,{priority});}catch(error){if(Number.isSafeInteger(error.downloadedBytes)&&error.downloadedBytes>0)bytes+=error.downloadedBytes;throw error;}
      fetchedAt=new Date(clock()).toISOString();
    }
    bytes+=Buffer.byteLength(xml);
    if(bytes>maxBytes)return unavailable();
    const byResultDocument=extractVoteChairs(xml,chairs.payload,date);
    if(!byResultDocument)return unavailable();
    if(!cached)cache?.set(edition,xml,fetchedAt,clock());
    const source={url,fetchedAt,contentHash:createHash('sha256').update(xml).digest('hex'),stale:false,refreshInProgress:false,refreshError:null};
    return {status:'observed',byResultDocument,sources:[sourceEvidence(metadata,metadata.payload),sourceEvidence(chairs,chairs.payload),source],bytes};
  });}catch(error){if(parent?.aborted)throw error;return unavailable();}
}
