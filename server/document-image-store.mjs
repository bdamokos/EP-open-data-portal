import {createHash} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import sharp from 'sharp';
import path from 'node:path';
import {documentImages,imageInfo,imageDescriptor,IMAGE_LIMITS} from './docx-images.mjs';
import {CacheDiskBudget} from './cache-disk-budget.mjs';
import {writeCacheFile} from './cache-publication.mjs';
import {requestSignal,waitForRequest} from './request-budget.mjs';
import {HttpError} from './http-utils.mjs';

export const DOCUMENT_IMAGE_STORE_VERSION=1;
// Served bytes are a derived WebP only when strictly smaller; the URL, the
// X-Image-SHA256 header and the stored original keep the source digest.
const TRANSCODABLE=new Set(['image/png','image/jpeg']);
const renditionName=(sourceHash,imageHash)=>sourceHash+'-'+imageHash+'.webp';
export async function transcodeDocumentImage(body,mime){
  if(!TRANSCODABLE.has(mime))return null;
  try{
    // Apply EXIF orientation before encoding; WebP keeps no orientation tag.
    const pipeline=sharp(body,{limitInputPixels:IMAGE_LIMITS.pixels,animated:false}).autoOrient();
    const out=await (mime==='image/jpeg'?pipeline.webp({quality:78,effort:4}):pipeline.webp({lossless:true,effort:4})).timeout({seconds:10}).toBuffer();
    return out.length&&out.length<body.length?out:null;
  }catch{return null;}
}
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
// Image requests never fetch a URL. Only validated bytes extracted from an exact
// source digest may be served. Text JSON carries small descriptors, not base64.
export class DocumentImageStore {
  constructor({maxPending=16,transform=transcodeDocumentImage}={}){this.memory=new Map();this.bytes=0;this.budgets=new Map();this.renditions=new Map();this.queue=Promise.resolve();this.pending=new Map();this.maxPending=maxPending;this.transform=transform;}
  budget(folder){if(!this.budgets.has(folder))this.budgets.set(folder,new CacheDiskBudget(folder,{maxBytes:64*1024*1024,maxEntries:1000,pattern:/^[a-f0-9]{64}-[a-f0-9]{64}\.bin$/}));return this.budgets.get(folder);}
  remember(key,body){this.bytes-=this.memory.get(key)?.length||0;this.memory.delete(key);this.memory.set(key,body);this.bytes+=body.length;while(this.bytes>32*1024*1024||this.memory.size>200){const oldest=this.memory.keys().next().value;this.bytes-=this.memory.get(oldest).length;this.memory.delete(oldest);}}
  async publish(record,{directory=null}={}){
    const descriptors={};if(!hex(record?.sourceHash))return descriptors;
    const folder=directory&&path.join(directory,'document-images-v1');
    for(const [id,asset] of Object.entries(documentImages(record))){
      requestSignal()?.throwIfAborted();
      const body=Buffer.from(asset.data,'base64'),key=record.sourceHash+'-'+id+'.bin';
      this.remember(key,body);
      // A cache failure must not make the source text unavailable. Memory can
      // still serve this request; eviction gives an explicit unavailable image.
      if(folder)try{if(await writeCacheFile(path.join(folder,key),body))await this.budget(folder).saved(key,body.length);}catch{requestSignal()?.throwIfAborted();}
      descriptors[id]=imageDescriptor(asset,record.sourceHash);
    }return descriptors;
  }
  renditionBudget(folder){if(!this.budgets.has(folder))this.budgets.set(folder,new CacheDiskBudget(folder,{maxBytes:64*1024*1024,maxEntries:1000,pattern:/^[a-f0-9]{64}-[a-f0-9]{64}\.webp$/}));return this.budgets.get(folder);}
  // A rendition of verified original bytes, or null when none is smaller. Negative
  // results are remembered in memory so the original is not re-encoded per request.
  async rendition(sourceHash,imageHash,original,directory){
    const key=renditionName(sourceHash,imageHash),folder=directory&&path.join(directory,'document-image-renditions-v2');
    if(this.renditions.has(key)){const hit=this.renditions.get(key);this.renditions.delete(key);this.renditions.set(key,hit);return hit;}
    let body=null;
    if(folder)try{const file=path.join(folder,key),info=await stat(file);if(info.isFile()&&info.size<original.body.length)body=await readFile(file);if(body)this.renditionBudget(folder).used(key);}catch{requestSignal()?.throwIfAborted();}
    if(!body){
      // Concurrent readers of one uncached image share a single conversion. The
      // queue is bounded, and work nobody is still waiting for is never started.
      let entry=this.pending.get(key);
      if(!entry){
        if(this.pending.size>=this.maxPending)throw Object.assign(new HttpError(503,'upstream_busy','Document image unavailable.'),{retryAfter:1});
        entry={waiters:0,skipped:false};
        entry.promise=this.queue.then(async()=>{
          if(entry.waiters<=0){entry.skipped=true;return null;}
          const converted=await this.transform(original.body,original.mime);
          if(converted&&folder)try{if(await writeCacheFile(path.join(folder,key),converted,{signal:null}))await this.renditionBudget(folder).saved(key,converted.length);}catch{/* memory still serves */}
          return converted;
        }).finally(()=>this.pending.delete(key));
        this.queue=entry.promise.catch(()=>{});this.pending.set(key,entry);
      }
      entry.waiters++;
      const signal=requestSignal(),release=()=>{entry.waiters--;};
      signal?.addEventListener('abort',release,{once:true});
      try{body=await waitForRequest(entry.promise);}
      finally{if(!signal?.aborted){signal?.removeEventListener('abort',release);entry.waiters--;}}
      requestSignal()?.throwIfAborted();
      if(entry.skipped)throw new HttpError(503,'upstream_busy','Document image unavailable.');
    }
    this.renditions.set(key,body);let held=0;for(const value of this.renditions.values())held+=value?.length||0;
    for(const name of this.renditions.keys()){if(held<=8*1024*1024&&this.renditions.size<=500)break;held-=this.renditions.get(name)?.length||0;this.renditions.delete(name);}
    return body;
  }
  async read(sourceHash,imageHash,{directory=process.env.ODP_CACHE_DIR}={}){
    if(!hex(sourceHash)||!hex(imageHash))throw new HttpError(400,'invalid_image','Invalid document image.');
    const key=sourceHash+'-'+imageHash+'.bin',folder=directory&&path.join(directory,'document-images-v1');let body=this.memory.get(key);
    if(!body&&folder)try{
      const file=path.join(folder,key),info=await stat(file);if(info.isFile()&&info.size<=IMAGE_LIMITS.bytes)body=await readFile(file);requestSignal()?.throwIfAborted();
    }catch{requestSignal()?.throwIfAborted();}
    if(!body||body.length>IMAGE_LIMITS.bytes||createHash('sha256').update(body).digest('hex')!==imageHash)throw new HttpError(404,'image_unavailable','Document image unavailable.');
    const info=imageInfo(body);if(!info)throw new HttpError(404,'image_unavailable','Document image unavailable.');
    this.remember(key,body);
    const derived=await this.rendition(sourceHash,imageHash,{body,...info},directory);
    if(!derived)return {body,...info};
    // The rendition is upright, so its own dimensions are the served ones.
    const meta=await sharp(derived).metadata().catch(()=>null);
    return {body:derived,mime:'image/webp',width:meta?.width||info.width,height:meta?.height||info.height,rendition:'webp'};
  }
}
const store=new DocumentImageStore();
export const publishDocumentImages=(record,options)=>store.publish(record,options);
export const documentImage=(sourceHash,imageHash,options)=>store.read(sourceHash,imageHash,options);
