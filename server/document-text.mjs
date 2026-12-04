import {distributionCandidate,requireDistributionIdentity,nativeDistributionText} from './ep-distribution-route.mjs';
import {backfillContext} from './base-source-backfill-context.mjs';
import {retainBaseObservation} from './base-source-store.mjs';
import {documentBodyHints} from './document-body-hints.mjs';
import {publishDocumentImages} from './document-image-store.mjs';
import {docxImages} from './docx-images.mjs';
import {languagePreference} from './language-order.mjs';
import { inflateRawSync } from 'node:zlib';
import {isMainThread} from 'node:worker_threads';
import { createHash } from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {writeCacheFile} from './cache-publication.mjs';
import path from 'node:path';
import https from 'node:https';
import { XMLParser,XMLValidator } from 'fast-xml-parser';
import { boundedUpstream, upstreamResponseError } from './odp.mjs';
import {retryAfterSeconds} from './upstream-queue.mjs';
import { documentFiles,array,tail } from './activity-index-model.mjs';
import { languageCode } from './ep-links.mjs';
import {sharedRequest,waitForRequest,requestSignal,isLocalRequestFailure} from './request-budget.mjs';
import {numberingLabels} from './docx-numbering.mjs';
import {noteNumbering} from './docx-note-numbering.mjs';
import {userAgent} from './user-agent.mjs';
import {CacheDiskBudget} from './cache-disk-budget.mjs';
import {config} from './config.mjs';
import {sourceIndex,OBJECT_REPLACEMENT,symbolText,skippedCounterRisk,documentStructure,DOCX_EXTRACTION_VERSION as EXTRACTION_VERSION} from './docx-source-structure.mjs';
import {styleFormatting,paragraphFormat,tableLayout,documentFormatting,DOCX_FORMATTING_VERSION as FORMATTING_VERSION} from './docx-formatting.mjs';
import {documentAuthorIdentities} from './document-authors.mjs';
import {adoptedTextXmlSources} from './adopted-text-xml.mjs';
import {questionPdf,downloadQuestionPdf} from './question-pdf.mjs';
import {invalidDocx,pdfFallbackEligible} from './document-file-failure.mjs';
import {documentFileEdition} from './document-file-edition.mjs';
export const DOCUMENT_TEXT_VERSION=8;
const failureEvidence=Symbol('document failure');
export {documentStructure} from './docx-source-structure.mjs';
export {documentFormatting} from './docx-formatting.mjs';

// A-10-2026-0105 has an 8,602,381-byte main XML part in a 0.8 MiB archive.
// Bound the aggregate inflated parts independently of the download size.
const MAX_FILE=8*1024*1024,MAX_XML=12*1024*1024,DAY=86400000;
const NOTE_LIMITS=Object.freeze({notes:500,text:4000,links:10,documentLinks:500});
const pending=new Map(),failures=new Map(),reformatted=new Set();
// Published DOCX files carry no HTTP validators. Recent texts are re-read weekly;
// a text retrieved 60 or more days after publication is treated as settled, and a
// changed size or issue time in the API's file listing marks a re-publication.
const RECENT_REFRESH_MS=7*DAY,SETTLED_AFTER_MS=60*DAY;
const budgets=new Map();
function diskBudget(directory){
  const folder=path.join(directory,'document-text-v1');
  if(!budgets.has(folder))budgets.set(folder,new CacheDiskBudget(folder,{maxBytes:config.documentTextMaxDiskBytes,maxEntries:1000000,evict:false,pattern:/^[0-9a-f]{64}\.json$/}));
  return budgets.get(folder);
}
export const DOCUMENT_TEXT_MAX_RECORD_BYTES=32*1024*1024;
export async function documentTextCapacity(directory,{reconcile=false}={}){
  const budget=diskBudget(directory);
  await budget.work;await budget.initialize();
  if(reconcile){
    for(const [name,entry] of budget.entries){
      try{await stat(path.join(budget.directory,name));}
      catch(error){if(error.code==='ENOENT'){budget.entries.delete(name);budget.bytes-=entry.size;}else throw error;}
    }
  }
  return {bytes:budget.bytes,maxBytes:budget.maxBytes,reservationBytes:Math.min(DOCUMENT_TEXT_MAX_RECORD_BYTES,Math.floor(budget.maxBytes*.1)),highWaterBytes:Math.floor(budget.maxBytes*.9)};
}
function fileDescriptor(work,url){
  for(const e of array(work.is_realized_by))for(const m of array(e.is_embodied_by)){
    let href=null;try{href=new URL(m.is_exemplified_by,'https://data.europarl.europa.eu/').href;}catch{}
    if(href===url)return documentFileEdition(m);
  }
  return {byteSize:null,issued:null};
}
export function documentNeedsRefresh(saved,work,descriptor,now){
  if(['byteSize','issued'].some(k=>descriptor[k]!=null&&saved.source?.[k]!=null&&descriptor[k]!==saved.source[k]))return true;
  // Distributions send no validators: a listing that matches the saved size and issue time is the change signal.
  if(['byteSize','issued'].every(k=>descriptor[k]!=null&&saved.source?.[k]!=null&&descriptor[k]===saved.source[k]))return false;
  const published=Date.parse(work.document_date||descriptor.issued||''),fetched=Date.parse(saved.fetchedAt);
  if(Number.isFinite(published)&&fetched-published>=SETTLED_AFTER_MS)return false;
  return now-fetched>=RECENT_REFRESH_MS;
}
// Text the body collector already retained for this exact edition; lets other readers skip the download.
export async function savedDocxParagraphs(url,edition,{directory=process.env.ODP_CACHE_DIR}={}) {
  if(!directory||!allowedDownload(url)||['byteSize','issued'].some(k=>edition?.[k]==null))return null;
  try{
    const record=JSON.parse(await readFile(path.join(directory,'document-text-v1',createHash('sha256').update(url).digest('hex')+'.json'),'utf8'));
    if(record.schemaVersion!==1||record.extractionVersion!==EXTRACTION_VERSION||record.sourceUrl!==url||(record.sourceFormat&&record.sourceFormat!=='DOCX'))return null;
    if(['byteSize','issued'].some(k=>record.source?.[k]!==edition[k])||!Array.isArray(record.paragraphs)||!record.paragraphs.every(p=>typeof p==='string'))return null;
    return record.paragraphs.some(p=>p.trim())?{paragraphs:record.paragraphs,sourceHash:record.sourceHash}:null;
  }catch{return null;}
}
const DOCX_PARTS=['word/document.xml','word/styles.xml','word/numbering.xml','word/settings.xml','word/_rels/document.xml.rels','word/footnotes.xml','word/_rels/footnotes.xml.rels','word/endnotes.xml','word/_rels/endnotes.xml.rels'];
// Read only standard text, style, numbering, note and relationship parts. No archive paths are written to disk.
export function docxParts(buffer,{packageMetadata=false}={}) {
  if(buffer.length>MAX_FILE || buffer.length<22)throw new Error('DOCX size is unsupported.');
  let end=-1;
  for(let i=buffer.length-22;i>=Math.max(0,buffer.length-65557);i--)if(buffer.readUInt32LE(i)===0x06054b50){end=i;break;}
  if(end<0)throw new Error('Invalid DOCX archive.');
  if(buffer.readUInt16LE(end+4)||buffer.readUInt16LE(end+6))throw new Error('Multipart DOCX is unsupported.');
  const count=buffer.readUInt16LE(end+10);let cursor=buffer.readUInt32LE(end+16),total=0;
  const parts=new Map();
  if(count>2000)throw new Error('DOCX contains too many entries.');
  for(let i=0;i<count;i++) {
    if(cursor+46>buffer.length || buffer.readUInt32LE(cursor)!==0x02014b50)throw new Error('Invalid DOCX directory.');
    const flags=buffer.readUInt16LE(cursor+8),method=buffer.readUInt16LE(cursor+10),compressed=buffer.readUInt32LE(cursor+20),size=buffer.readUInt32LE(cursor+24);
    const nameLength=buffer.readUInt16LE(cursor+28),extra=buffer.readUInt16LE(cursor+30),comment=buffer.readUInt16LE(cursor+32),offset=buffer.readUInt32LE(cursor+42);
    const name=buffer.subarray(cursor+46,cursor+46+nameLength).toString('utf8');
    cursor+=46+nameLength+extra+comment;
    if(!DOCX_PARTS.includes(name)&&!(packageMetadata&&['[Content_Types].xml','_rels/.rels'].includes(name)))continue;
    const partLimit=name==='word/document.xml'?MAX_XML:4*1024*1024;
    total+=size;
    if(parts.has(name) || flags&1 || total>MAX_XML || size>partLimit || compressed>MAX_FILE || offset+30>buffer.length || buffer.readUInt32LE(offset)!==0x04034b50)throw new Error('Unsupported DOCX document entry.');
    const start=offset+30+buffer.readUInt16LE(offset+26)+buffer.readUInt16LE(offset+28);
    if(start+compressed>buffer.length)throw new Error('Truncated DOCX entry.');
    const bytes=buffer.subarray(start,start+compressed);
    const decoded=method===0?bytes:method===8?inflateRawSync(bytes,{maxOutputLength:partLimit}):null;
    if(!decoded || decoded.length!==size)throw new Error('Invalid DOCX compression.');
    const xml=decoded.toString('utf8');
    if(!xml || /<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml)!==true)throw new Error('Invalid DOCX document XML.');
    parts.set(name,xml);
  }
  if(!parts.has('word/document.xml'))throw new Error('Invalid DOCX document XML.');
  return parts;
}
const child=(nodes,key)=>nodes?.find(node=>Object.hasOwn(node,key));
const children=(nodes,key)=>child(nodes,key)?.[key];
const attribute=(node,key)=>node?.[':@']?.['@_w:'+key];
const rawAttribute=(node,name)=>node?.[':@']?.['@_'+name];
const property=(nodes,key)=>attribute(child(nodes,key),'val');
export function hiddenValue(properties,key='vanish') {
  const node=child(properties,'w:'+key);
  return node ? !['0','false','off'].includes(String(attribute(node,'val')).toLowerCase()) : undefined;
}
const parser=()=>new XMLParser({preserveOrder:true,ignoreAttributes:false,parseTagValue:false,trimValues:false});
const noteMarks=['w:footnoteReference','w:footnoteRef','w:endnoteReference','w:endnoteRef'];
function externalLinks(xml) {
  const links=new Map();if(!xml)return links;
  for(const node of children(parser().parse(xml),'Relationships')||[])if(node.Relationship) {
    const id=rawAttribute(node,'Id'),target=rawAttribute(node,'Target');
    if(rawAttribute(node,'TargetMode')==='External'&&typeof target==='string'&&target.length<=500&&/^https?:\/\//i.test(target))links.set(id,target);
  }
  return links;
}
export function styleVisibility(stylesXml) {
  const styles=children(stylesXml?parser().parse(stylesXml):[],'w:styles') || [];
  const byId=new Map(styles.filter(node=>node['w:style']).map(node=>[attribute(node,'styleId'),{
    parent:property(node['w:style'],'w:basedOn'),toggle:hiddenValue(children(node['w:style'],'w:rPr'))===true,
    webHidden:hiddenValue(children(node['w:style'],'w:rPr'),'webHidden'),
  }]));
  const defaultStyle=type=>attribute(styles.find(node=>node['w:style'] && attribute(node,'type')===type && ['1','true','on'].includes(String(attribute(node,'default')))),'styleId');
  const defaultParagraph=defaultStyle('paragraph'),defaultCharacter=defaultStyle('character'),styleToggles=new Map();
  const defaultProperties=children(children(children(styles,'w:docDefaults'),'w:rPrDefault'),'w:rPr');
  const defaults={vanish:hiddenValue(defaultProperties)??false,webHidden:hiddenValue(defaultProperties,'webHidden')??false};
  function styledHidden(id,inherited) {
    const apply=style=>({vanish:inherited.vanish!==style.toggle,webHidden:style.webHidden??inherited.webHidden});
    if(styleToggles.has(id))return apply(styleToggles.get(id));
    if(!byId.has(id))return inherited;
    const chain=[],seen=new Set();
    while(byId.has(id) && !styleToggles.has(id)) {
      if(seen.has(id))throw new Error('Cyclic DOCX style inheritance is unsupported.');
      seen.add(id);chain.push(id);id=byId.get(id).parent;
    }
    // In styles, vanish toggles the inherited value. webHidden is ordinary
    // on/off cascading (ECMA-376 17.7.3), and direct run overrides are absolute.
    let resolved=styleToggles.get(id)??{toggle:false,webHidden:undefined};
    for(const styleId of chain.reverse()) {const style=byId.get(styleId);resolved={toggle:resolved.toggle!==style.toggle,webHidden:style.webHidden??resolved.webHidden};styleToggles.set(styleId,resolved);}
    return apply(resolved);
  }
  return {styledHidden,defaultParagraph,defaultCharacter,defaults};
}
// Commission recasts print the codified act's deleted wording with named
// struck-through CR styles and their editorial glyphs and source references
// with CR Marker and CR Reference. Their legal reading omits all three.
export function recastStyles(stylesXml) {
  const styles=children(stylesXml?parser().parse(stylesXml):[],'w:styles') || [],characters=new Set(),paragraphs=new Set();
  for(const node of styles){
    if(!node['w:style'])continue;
    const name=property(node['w:style'],'w:name'),id=attribute(node,'styleId'),type=attribute(node,'type'),rPr=children(node['w:style'],'w:rPr');
    const struck=hiddenValue(rPr,'strike')===true||hiddenValue(rPr,'dstrike')===true;
    if(type==='character'&&(struck&&/^CR (?:Refonte |Minor Change )?Deleted$/u.test(name)||name==='CR Marker'))characters.add(id);
    if(type==='paragraph'&&name==='CR Reference')paragraphs.add(id);
  }
  return [...characters].some(id=>id!=='CRMarker')?{characters,paragraphs}:null;
}
// Footnote markers are recorded at their position instead of gluing their number to the text;
// hyperlinks keep the exact span they cover, so the document itself identifies what a link names.
const inlineContainers=new Set(['w:ins','w:moveTo','w:sdt','w:sdtContent','w:customXml','w:smartTag','w:fldSimple','w:dir','w:bdo']);
const nonText=new Set(['w:del','w:moveFrom','w:instrText','w:delText','w:delInstrText','w:pPr','w:rPr','w:sdtPr','w:sdtEndPr','w:customXmlPr',
  'w:bookmarkStart','w:bookmarkEnd','w:commentRangeStart','w:commentRangeEnd','w:commentReference','w:proofErr','w:permStart','w:permEnd',
  'w:moveFromRangeStart','w:moveFromRangeEnd','w:moveToRangeStart','w:moveToRangeEnd','w:fldChar','w:lastRenderedPageBreak',...noteMarks]);
function counterGap(node,context) {
  const risk=skippedCounterRisk([node]);
  for(const key of ['lists','notes'])context.counterGaps[key] ||= risk[key];
}
// Reuse the wording walker's final-revision/style rules for pictures inside
// compatibility branches. Suppressed branches cannot be revived by a fallback.
function pictureVisibility(nodes,context) {
  const visible={text:'',marks:[],spans:[],objects:[]};
  inline(nodes,{vanish:false,webHidden:false},visible,{...context,images:null,warnings:new Set(),counterGaps:{...context.counterGaps}});
  const paths=new Set(visible.objects.filter(object=>object.kind==='drawing').map(object=>object.path)),pictures=[];
  function visit(entries){for(const entry of entries||[])for(const [key,value] of Object.entries(entry)){
    if(['w:drawing','w:pict'].includes(key))pictures.push(context.sourceIndex.get(entry)?.path);
    else if(key!==':@'&&Array.isArray(value))visit(value);
  }}visit(nodes);
  return !pictures.length?'none':pictures.every(path=>paths.has(path))?'visible':'hidden';
}
function objectText(node,key,out,context) {
  const kind=key==='w:sym'?'symbol':['w:drawing','w:pict'].includes(key)?'drawing':key==='w:object'?'object':key.startsWith('m:')?'math':'unsupported';
  const font=attribute(node,'font'),code=attribute(node,'char');
  const mapped=kind==='symbol'?symbolText(font,code):null,replacement=mapped??OBJECT_REPLACEMENT,status=mapped?'mapped':'unresolved';
  const resolved=kind==='drawing'||key==='mc:AlternateContent'?context.images?.resolve(node,context.sourcePart,nodes=>pictureVisibility(nodes,context)):null,image=resolved?.id?resolved:null;
  out.objects.push({...(image?{image}:{}),...(resolved?.reason?{imageUnavailableReason:resolved.reason}:{}),offset:out.text.length,path:context.sourceIndex.get(node).path,kind,status,replacement,role:mapped&&!out.text.trim()?'leading-marker':'content',
    ...(kind==='symbol'?{font:font??'',code:code??''}:{})});
  out.text+=replacement;
  if(!mapped)counterGap(node,context);
  if(!mapped)context.warnings.add(kind==='symbol'?'An unmapped symbol is shown as an object placeholder; the surrounding text is retained.':'A drawing, equation or other document object is shown as a placeholder; the surrounding text is retained.');
}
function inline(nodes,hidden,out,context) {
  for(const node of nodes || [])for(const [key,value] of Object.entries(node)) {
    if(key===':@')continue;
    if(key==='w:r') {
      const properties=children(value,'w:rPr');
      if(context.recast?.characters.has(property(properties,'w:rStyle')))continue;
      const styled=context.style.styledHidden(property(properties,'w:rStyle') || context.style.defaultCharacter,hidden);
      const visibility={vanish:hiddenValue(properties)??styled.vanish,webHidden:hiddenValue(properties,'webHidden')??styled.webHidden};
      if(visibility.vanish||visibility.webHidden)continue;
      const runStart=out.text.length,format=out.runs&&context.formatting?.run(context.paragraphStyle,properties);
      const recordRun=()=>{if(format&&out.text.length>runStart)out.runs.push({start:runStart,end:out.text.length,...format});};
      if(!value.some(item=>noteMarks.some(mark=>mark in item))){inline(value,visibility,out,context);recordRun();continue;}
      // Children keep their order. Only the text that immediately follows a custom-marked reference is its label.
      let pending=null;
      for(const item of value) {
        const kind=noteMarks.find(name=>name in item);
        if(kind){pending={kind,id:String(attribute(item,'id')??''),label:'',custom:['1','true','on'].includes(String(attribute(item,'customMarkFollows'))),offset:out.text.length,numberingUnknown:context.counterGaps.notes};out.marks.push(pending);if(!pending.custom)pending=null;continue;}
        if(pending&&'w:t' in item){const label={text:'',marks:[],spans:[],objects:[]};inline([item],visibility,label,context);pending.label=label.text.trim();pending=null;continue;}
        inline([item],visibility,out,context);
      }
      recordRun();
    }
    else if(key==='w:t'&&!hidden.vanish&&!hidden.webHidden)out.text+=(value||[]).filter(item=>'#text' in item).map(item=>String(item['#text'])).join('');
    else if(key==='w:tab'||key==='w:ptab')out.text+='\t';
    else if(key==='w:br'||key==='w:cr')out.text+='\n';
    else if(key==='w:noBreakHyphen')out.text+='‑';
    else if(key==='w:softHyphen')out.text+='­';
    else if(key==='w:hyperlink'&&Array.isArray(value)){const target=context.links.get(rawAttribute(node,'r:id')),start=out.text.length;inline(value,hidden,out,context);if(target&&out.text.length>start)out.spans.push({start,end:out.text.length,url:target});}
    else if(inlineContainers.has(key)&&Array.isArray(value))inline(value,hidden,out,context);
    else if(key!=='#text'&&!nonText.has(key)&&!hidden.vanish&&!hidden.webHidden)objectText(node,key,out,context);
  }
}
const blockContainers=new Set(['w:document','w:body','w:tbl','w:tr','w:tc',...inlineContainers]);
const blockProperties=new Set(['w:tblPr','w:tblPrEx','w:tblGrid','w:trPr','w:tcPr','w:sectPr']);
// EP template tags are hidden text. Use them only to locate a byline; the
// names themselves must still come from the ordinary visible extraction.
function templateText(nodes) {
  return (nodes || []).flatMap(node=>Object.entries(node).flatMap(([key,value])=>
    key==='w:t' ? value.map(item=>item['#text'] || '').join('') : Array.isArray(value)&&!['w:del','w:moveFrom'].includes(key) ? templateText(value) : [])).join('');
}
function paragraphsOf(nodes,context) {
  context.sourceIndex??=sourceIndex(nodes);context.counterGaps??={lists:false,notes:false};const result=[];let segment=0,blankStart=null;
  // Rows by source path, caught up with the append-only result before each table.
  const byPath=new Map();let indexed=0;
  // A body table is a continuation only when every native cell paragraph
  // survives extraction. The paths identify its literal body neighbours; blank
  // body rows may be omitted, while hidden or unsupported content stays a gap.
  function tableBoundary(node,siblings,boundary) {
    if(boundary.container!=='body')return null;
    const at=siblings.indexOf(node),prior=siblings[at-1];
    if(!prior?.['w:p'])return null;
    const empty=value=>value.every(item=>Object.keys(item).every(key=>key===':@'||key==='w:pPr'));
    let after=at+1;
    while(siblings[after]?.['w:p']&&empty(siblings[after]['w:p']))after++;
    const next=siblings[after];if(!next?.['w:p'])return null;
    const text=JSON.stringify(node);
    if(/"w:(?:ins|del|moveFrom|moveTo|tblPrChange|trPrChange|tcPrChange)"/u.test(text))return null;
    for(;indexed<result.length;indexed++)byPath.set(result[indexed].source.path,result[indexed]);
    let complete=true;
    function cells(nodes) {
      for(const item of nodes)for(const [key,value] of Object.entries(item)) {
        if(key===':@')continue;
        if(key==='w:p') {
          const row=byPath.get(context.sourceIndex.get(item).path);
          if(row?!row.source.complete:!empty(value))complete=false;
        } else if(['w:tr','w:tc'].includes(key))cells(value);
        else if(!['w:tblPr','w:tblGrid','w:trPr','w:tcPr'].includes(key))complete=false;
      }
    }
    cells(node['w:tbl']);
    return complete?{before:context.sourceIndex.get(prior).path,after:context.sourceIndex.get(next).path}:null;
  }
  function visit(nodes,boundary={container:'other',containerPath:'/'}) {
  for(const node of nodes || [])for(const [key,value] of Object.entries(node)) {
    if(key==='w:p'){
      const out={text:'',marks:[],spans:[],objects:[],...(context.formatting?{runs:[]}:{})},counterGaps={...context.counterGaps};
      context.paragraphStyle=property(children(value,'w:pPr'),'w:pStyle');
      const paragraphVisibility=context.style.styledHidden(context.paragraphStyle || context.style.defaultParagraph,context.style.defaults);
      if(!context.recast?.paragraphs.has(context.paragraphStyle))inline(value,paragraphVisibility,out,context);
      const properties=children(value,'w:pPr'),number=context.numberLabel?.(properties),unknownList=!!number?.label&&counterGaps.lists,
        label=unknownList?'?':number?.label,section=context.paragraphSections?.get(node);
      if(unknownList)context.warnings.add('Some automatic list labels are unknown after skipped document content.');
      if(label&&out.text.trim()){const prefix=label+'\t';out.text=prefix+out.text;for(const mark of out.marks)mark.offset+=prefix.length;for(const object of out.objects)object.offset+=prefix.length;for(const span of out.spans){span.start+=prefix.length;span.end+=prefix.length;}for(const run of out.runs||[]){run.start+=prefix.length;run.end+=prefix.length;}}
      // Only physically empty paragraphs certify an omitted blank. Hidden text,
      // numbering and unsupported blocks retain their ordinary source gaps.
      const hiddenBlank=paragraphVisibility.vanish||paragraphVisibility.webHidden||hiddenValue(children(properties,'w:rPr'))===true||hiddenValue(children(properties,'w:rPr'),'webHidden')===true;
      const empty=!hiddenBlank&&!child(properties,'w:sectPr')&&!number?.label&&!number?.incomplete&&(value||[]).every(item=>Object.keys(item).every(key=>key===':@'||key==='w:pPr'||key==='w:r'&&item[key].length===1&&item[key][0]['w:br']?.length===0&&item[key][0][':@']?.['@_w:type']==='page'));
      const previous=result.at(-1)?.source, location=context.sourceIndex.get(node);
      const previousParagraph=previous&&previous.container===boundary.container&&previous.containerPath===boundary.containerPath
        &&location.ordinal-previous.ordinal===segment-previous.segment+1&&segment>previous.segment&&blankStart===previous.path?previous.path:null;
      const text=out.text.trim(),lead=out.text.length-out.text.trimStart().length,at=offset=>Math.max(0,Math.min(text.length,offset-lead));
      if(text||out.marks.some(mark=>['w:footnoteReference','w:endnoteReference'].includes(mark.kind)))result.push({text,section,paragraphStyle:context.paragraphStyle,authorMarker:/<Depute>/.test(templateText(value)),
        properties:{styleId:property(properties,'w:pStyle')||context.style.defaultParagraph||null,numberingLabel:label||'',numberingComplete:!unknownList&&!number?.incomplete,notesComplete:!out.marks.some(mark=>mark.numberingUnknown&&!mark.label)},
        source:{...context.sourceIndex.get(node),...boundary,segment,...(previousParagraph?{previousParagraph}:{}),complete:!unknownList&&!number?.incomplete&&out.objects.every(object=>object.status==='mapped')&&!out.marks.some(mark=>mark.numberingUnknown&&!mark.label)},
        objects:out.objects.map(object=>({...object,offset:at(object.offset)})),
        marks:out.marks.map(mark=>({...mark,offset:at(mark.offset)})),spans:out.spans.map(span=>({start:at(span.start),end:at(span.end),url:span.url})).filter(span=>span.end>span.start),
        ...(context.formatting?{format:paragraphFormat(context.formatting.paragraph(properties),out.runs.map(run=>({...run,start:at(run.start),end:at(run.end)})),context.formatting.baseSize,text.length)}:{})});
      else {if(!empty)blankStart=null;else if(segment===previous?.segment)blankStart=previous.path;segment++;}
      if(text)blankStart=null;
    }
    else if(blockContainers.has(key)&&Array.isArray(value)) {
      const separated=['w:tbl','w:tc'].includes(key);if(separated){segment++;blankStart=null;}
      const tables=context.tables,layout=tables?.layout;
      // Only the outermost table is laid out; nested tables stay inside their cell.
      if(tables&&key==='w:tbl'&&!layout){tables.layout={rows:[],bordered:context.formatting.tableBordered(children(value,'w:tblPr'))};}
      else if(tables&&key==='w:tr'&&layout&&tables.depth===1){const trPr=children(value,'w:trPr');layout.rows.push({gridBefore:Number(property(trPr,'w:gridBefore'))||0,cells:[]});}
      else if(tables&&key==='w:tc'&&layout&&tables.depth===1&&layout.rows.length){const tcPr=children(value,'w:tcPr'),merge=child(tcPr,'w:vMerge');
        tables.cell={start:result.length,colSpan:Number(property(tcPr,'w:gridSpan'))||1,vMerge:merge?attribute(merge,'val')==='restart'?'restart':'continue':undefined,borders:context.formatting.cellBorders(tcPr)};}
      const cell=tables&&key==='w:tc'&&tables.depth===1?tables.cell:null;
      if(tables&&key==='w:tbl')tables.depth++;
      visit(value,key==='w:body'?{container:'body',containerPath:context.sourceIndex.get(node).path}:key==='w:tc'?{container:'table-cell',containerPath:context.sourceIndex.get(node).path}:boundary);
      if(separated){segment++;blankStart=null;}
      if(cell){cell.end=result.length;tables.layout.rows.at(-1).cells.push(cell);tables.cell=null;}
      if(tables&&key==='w:tbl'&&--tables.depth===0){const done=tables.layout;tables.layout=null;if(done.rows.some(row=>row.cells.some(cell=>cell.end>cell.start))){
        const layout=tableLayout(done),bodyBoundary=tableBoundary(node,nodes,boundary);
        tables.found.push({...layout,...(bodyBoundary?{bodyBoundary}:{})});
      }}
    }
    else if(key!==':@'&&key!=='#text'&&!key.startsWith('?')&&!nonText.has(key)&&!blockProperties.has(key)) {
      counterGap(node,context);
      segment++;blankStart=null;context.warnings.add('Some document blocks could not be read; paragraph source boundaries retain the gap.');
    }
    else if(['w:del','w:moveFrom'].includes(key)){segment++;blankStart=null;}
  }
  }
  visit(nodes);
  return result;
}
// Paragraphs stay plain strings. Footnotes and links are returned separately with exact positions.
export function docxContent(buffer,{includeParagraphProperties=false,includeNoteObjects=false,numbering=numberingLabels,recast=false}={}) {
  const parts=docxParts(buffer),images=docxImages(buffer,parts),style=styleVisibility(parts.get('word/styles.xml')),warnings=new Set(),extractionGaps=[];
  let incompleteNumber=false;
  const label=numbering(parts.get('word/numbering.xml'),parts.get('word/styles.xml'),{add(message){incompleteNumber=true;warnings.add(message);}});
  const numberLabel=properties=>{incompleteNumber=false;const value=label(properties);return {label:value,incomplete:incompleteNumber};};
  const document=parser().parse(parts.get('word/document.xml')),paragraphSections=new WeakMap(),noteLabel=noteNumbering(document,parts.get('word/settings.xml'),warnings,paragraphSections);
  const formatting=styleFormatting(children(parts.has('word/styles.xml')?parser().parse(parts.get('word/styles.xml')):[],'w:styles')),tables={depth:0,layout:null,cell:null,found:[]};
  const body=paragraphsOf(document,{style,numberLabel,warnings,paragraphSections,formatting,tables,images,recast:recast?recastStyles(parts.get('word/styles.xml')):null,links:externalLinks(parts.get('word/_rels/document.xml.rels'))});
  if(!body.length || body.length>20000 || body.map(p=>p.text).join('\n').length>2*1024*1024)throw new Error('DOCX text is empty or exceeds the supported size.');
  const supplied=new Map();
  for(const kind of ['footnote','endnote'])if(parts.has('word/'+kind+'s.xml')) {
    const sourcePart='word/'+kind+'s.xml',document=parser().parse(parts.get(sourcePart)),index=sourceIndex(document);
    const context={style,numberLabel,warnings,images,sourcePart,links:externalLinks(parts.get('word/_rels/'+kind+'s.xml.rels'))};
    for(const node of children(document,'w:'+kind+'s')||[]) {
      if(!node['w:'+kind]||!['normal',undefined].includes(attribute(node,'type')))continue;
      // Use the whole note part's index for unambiguous source paths. Ordinary
      // extraction keeps its existing note projection unless objects are asked for.
      const noteWarnings=includeNoteObjects?new Set():warnings;context.warnings=noteWarnings;
      context.sourceIndex=includeNoteObjects?index:undefined;
      const paragraphs=paragraphsOf(node['w:'+kind],context),spans=[],objects=[];let offset=0;
      for(const [paragraph,part] of paragraphs.entries()){
        spans.push(...part.spans.map(span=>({...span,start:span.start+offset,end:span.end+offset})));
        objects.push(...part.objects.map(object=>({...object,paragraph,paragraphOffset:object.offset,offset:object.offset+offset,sourcePart})));
        offset+=part.text.length+1;
      }
      for(const warning of noteWarnings)warnings.add(warning);
      const text=paragraphs.map(p=>p.text).join('\n').slice(0,NOTE_LIMITS.text);
      const key=(kind==='endnote'?'endnote:':'')+String(attribute(node,'id'));
      const availableSpans=spans.filter(span=>span.end<=text.length),truncated=offset-1>NOTE_LIMITS.text,linksTruncated=availableSpans.length>NOTE_LIMITS.links;
      supplied.set(key,{text,truncated,spans:availableSpans.slice(0,NOTE_LIMITS.links),
        ...(includeNoteObjects?{source:{part:sourcePart,path:index.get(node).path},objects:objects.filter(object=>object.offset+object.replacement.length<=text.length),
          gaps:[...(truncated?[{code:'note-text-truncated',limit:NOTE_LIMITS.text,retained:text.length,total:offset-1,message:'A source note exceeds the retained text limit.'}]:[]),
            ...(linksTruncated?[{code:'note-links-truncated',limit:NOTE_LIMITS.links,retained:NOTE_LIMITS.links,total:availableSpans.length,message:'A source note exceeds the retained hyperlink limit.'}]:[])],
          extractionComplete:!truncated&&!linksTruncated&&paragraphs.every(part=>part.properties.numberingComplete&&part.properties.notesComplete)&&![...noteWarnings].some(warning=>/blocks could not be read/iu.test(warning))}:{})});
    }
  }
  const notes=[],anchors=[],labels=new Map();
  body.forEach((paragraph,index)=>{for(const mark of paragraph.marks) {
    if(!['w:footnoteReference','w:endnoteReference'].includes(mark.kind))continue;
    const id=(mark.kind==='w:endnoteReference'?'endnote:':'')+mark.id;
    if(!labels.has(id)){
      if(mark.numberingUnknown&&!mark.label)warnings.add('Some automatic note labels are unknown after skipped document content.');
      labels.set(id,mark.label||(mark.numberingUnknown?'?':noteLabel(mark.kind,paragraph.section,mark.custom)));
    }
    if(!supplied.has(id)){warnings.add('A referenced footnote or endnote is missing.');if(includeNoteObjects)paragraph.properties.notesComplete=false;continue;}
    let note=notes.find(n=>n.id===id);
    if(!note){
      if(notes.length>=NOTE_LIMITS.notes){
        warnings.add('The referenced notes exceed the supported note count.');
        if(includeNoteObjects){
          paragraph.properties.notesComplete=false;
          const source=supplied.get(id).source;
          extractionGaps.push({code:'note-count-truncated',note:id,paragraph:index,offset:mark.offset,sourcePart:source.part,sourcePath:source.path,
            limit:NOTE_LIMITS.notes,message:'A referenced source note exceeds the retained note count.'});
        }
        continue;
      }
      const label=labels.get(id),source=supplied.get(id);
      if(includeNoteObjects)extractionGaps.push(...source.gaps.map(gap=>({...gap,note:id,sourcePart:source.source.part,sourcePath:source.source.path})));
      if(source.truncated)warnings.add('A referenced note exceeds the supported text size.');
      if(!source.text)warnings.add('A referenced footnote or endnote is empty.');
      // A custom mark repeats its label as ordinary footnote text; automatic numbering does not.
      const text=mark.custom&&mark.label&&source.text.startsWith(label)&&/^[\s.)]/.test(source.text.slice(label.length))?source.text.slice(label.length).replace(/^[\s.)]+/,''):source.text,removed=source.text.length-text.length;
      const linkSpans=source.spans.map(span=>({...span,start:span.start-removed,end:span.end-removed})).filter(span=>span.start>=0);
      note={id,label,text,links:[...new Set(source.spans.map(span=>span.url))],linkSpans,
        ...(includeNoteObjects?{source:source.source,extractionComplete:source.extractionComplete&&!source.truncated&&!!source.text,
          objects:source.objects.map(object=>({...object,note:id,offset:object.offset-removed})).filter(object=>object.offset>=0)}:{})};notes.push(note);
    }
    anchors.push({paragraph:index,offset:mark.offset,note:note.id,label:note.label});
  }});
  const documentLinks=body.flatMap((paragraph,index)=>paragraph.spans.map(span=>({paragraph:index,...span}))),links=documentLinks.slice(0,NOTE_LIMITS.documentLinks);
  if(includeNoteObjects){
    const omitted=new Map();
    for(const link of documentLinks.slice(NOTE_LIMITS.documentLinks))omitted.set(link.paragraph,(omitted.get(link.paragraph)??0)+1);
    for(const [paragraph,count] of omitted){
      body[paragraph].properties.annotationsComplete=false;body[paragraph].source.complete=false;
      extractionGaps.push({code:'document-links-truncated',paragraph,sourcePart:'word/document.xml',sourcePath:body[paragraph].source.path,
        limit:NOTE_LIMITS.documentLinks,omitted:count,message:'Source paragraph hyperlinks exceed the retained document hyperlink limit.'});
    }
  }
  const subject=body.findIndex(paragraph=>paragraph.paragraphStyle==='QuestionSubject');
  const authorBylineParagraphs=subject>0 ? body.slice(0,subject).map(paragraph=>paragraph.text) : body.filter(paragraph=>paragraph.authorMarker).map(paragraph=>paragraph.text);
  return {sourceHash:createHash('sha256').update(buffer).digest('hex'),imageAssets:images.assets,paragraphs:body.map(p=>p.text),notes,anchors,links,structureStatus:'extracted',paragraphSources:body.map(p=>p.source),
    ...(includeParagraphProperties?{paragraphProperties:body.map(p=>p.properties)}:{}),
    ...(includeNoteObjects?{extractionGaps}:{}),
    authorBylineParagraphs,
    documentObjects:body.flatMap((p,paragraph)=>p.objects.map(object=>({paragraph,...object}))),extractionWarnings:[...warnings],
    formattingVersion:FORMATTING_VERSION,paragraphFormats:body.map(p=>p.format),tables:tables.found};
}
export const docxParagraphs=buffer=>docxContent(buffer).paragraphs;

export function allowedDownload(value) {
  try {const u=new URL(value);return u.protocol==='https:' && !u.username && !u.password && !u.port && !u.hash && !u.search &&
    ((u.hostname==='data.europarl.europa.eu' && u.pathname.startsWith('/distribution/')) || (u.hostname==='redmapl3.europarl.europa.eu' && u.pathname.startsWith('/RedmapFront/media/')))
    && u.pathname.endsWith('.docx');}catch{return false;}
}
export async function downloadDocxBuffer(sourceUrl,{signal=requestSignal(),expectedByteSize=null,priority='interactive'}={}) {
  let url=sourceUrl;const requests=[];
  for(let hop=0;hop<4;hop++) {
    signal?.throwIfAborted();
    if(!allowedDownload(url))throw new Error('Unapproved official document download URL.');
    // This published distribution route returns 500 to Node fetch but a normal
    // 302 to Node HTTPS/Python. Use standard HTTPS without browser impersonation.
    const pool=new URL(url).hostname==='data.europarl.europa.eu'?'odp':'document-files';
    const downloaded=await boundedUpstream(async()=>{
    const headers={Accept:'*/*','User-Agent':userAgent('document text')};
    const response=await new Promise((resolve,reject)=>https.get(url,{headers,signal:AbortSignal.any([AbortSignal.timeout(25000),...(signal?[signal]:[])])},resolve).on('error',reject));
    requests.push({url,method:'GET',headers,response:{status:response.statusCode,contentType:response.headers['content-type']??null,...(response.headers.location?{location:response.headers.location}:{})}});
    const limited=upstreamResponseError(response,{source:pool});
    if(limited){response.resume();throw limited;}
    if([301,302,303,307,308].includes(response.statusCode)){const target=response.headers.location;response.resume();if(!target)throw new Error('Invalid document redirect.');return {redirect:new URL(target,url).href};}
    if(response.statusCode!==200){response.resume();const hint=response.headers['retry-after'];throw Object.assign(new Error(`Official document download unavailable (${response.statusCode}).`),{status:response.statusCode,retryAfter:hint?retryAfterSeconds(hint):0});}
    const expectedFormat=/(?:officedocument.wordprocessingml|octet-stream)/i.test(response.headers['content-type'] || '');
    const chunks=[];let size=0;
    for await(const chunk of response){size+=chunk.length;if(size>MAX_FILE){response.destroy();throw new Error('Official document exceeds 8 MiB.');}chunks.push(chunk);}
    if(Number.isSafeInteger(expectedByteSize)&&expectedByteSize>=0&&size!==expectedByteSize)throw new Error('Official document size does not match the selected edition.');
    const buffer=Buffer.concat(chunks);
    if(!expectedFormat)throw Object.assign(new Error('Unexpected document download format.'),{code:'unexpected_document_format',sourceHash:createHash('sha256').update(buffer).digest('hex')});
    return {buffer,resolvedSourceUrl:url,fetchedAt:new Date().toISOString(),requests};
    },{source:pool,priority,signal});
    if(downloaded.redirect){url=downloaded.redirect;continue;}
    return downloaded;
  }
  throw new Error('Too many document download redirects.');
}
export async function downloadDocx(sourceUrl,options={}) {
  if(backfillContext())backfillContext().downloaded=true;
  const {buffer,resolvedSourceUrl,fetchedAt,requests}=await downloadDocxBuffer(sourceUrl,options);
  if(options.retainedDescriptor)await retainBaseObservation({url:sourceUrl,resolvedSourceUrl,fetchedAt,status:200,request:{accept:'*/*',language:options.retainedDescriptor.language},headers:{'content-type':requests.at(-1)?.response.contentType},descriptor:options.retainedDescriptor},buffer,{directory:options.directory});
  const sourceHash=createHash('sha256').update(buffer).digest('hex');
  if(sourceHash===options?.rejectedHash)throw Object.assign(invalidDocx(Error('Unchanged rejected DOCX bytes.')),{sourceHash});
  try{if(options.distributionIdentity)requireDistributionIdentity([nativeDistributionText(docxParts(buffer).get('word/document.xml'))],options.distributionIdentity);return {...await (options.parser?.docx(buffer,{signal:options.signal})??docxContent(buffer,{includeNoteObjects:true})),resolvedSourceUrl,...(options.distributionIdentity?{distributionIdentity:options.distributionIdentity}:{})};}
  catch(error){
    // A parse that could not run says nothing about the file.
    if(parseThreadFailure(error)||options.signal?.aborted)throw error;
    throw Object.assign(invalidDocx(error),{sourceHash});
  }
}
// A busy, stopped or unavailable parse thread says nothing about the document;
// a timeout or out-of-memory parse is remembered by the parser for these bytes.
const parseCapacityFailure=error=>['document_parse_busy','document_parse_stopped','document_parse_unavailable'].includes(error?.code);
const parseRememberedFailure=error=>['document_parse_timeout','ERR_WORKER_OUT_OF_MEMORY'].includes(error?.code);
const parseThreadFailure=error=>parseCapacityFailure(error)||parseRememberedFailure(error)||isLocalRequestFailure(error);
// How long a failed read of one document is not repeated. A short wait after a
// capacity failure keeps a saturated thread from causing a download per reader.
const failureRetryMs=error=>parseCapacityFailure(error)?2_000:parseRememberedFailure(error)?DOCUMENT_PARSE_FAILURE_TTL_MS:Math.max(30_000,Number(error.retryAfter||0)*1000);
// Same as DOCUMENT_PARSE_LIMITS.failureTtlMs (document-parse.mjs imports this module).
const DOCUMENT_PARSE_FAILURE_TTL_MS=10*60_000;
// A visitor's download is parsed on the document parse thread, which keeps the
// result by source hash. The source writer parses inline on its own thread.
let visitorParser;
const visitorDocxParser=()=>visitorParser??=import('./document-parse.mjs').then(({documentParser})=>documentParser(),error=>{
  visitorParser=null;
  throw Object.assign(new Error('Document parsing is unavailable.',{cause:error}),{code:'document_parse_unavailable'});
});

const validSpan=(span,text)=>Number.isInteger(span?.start)&&Number.isInteger(span.end)&&span.start>=0&&span.end>span.start&&span.end<=text.length&&typeof span.url==='string'&&/^https?:\/\//i.test(span.url);
export function documentNotes(record) {
  const paragraphs=record?.paragraphs||[];
  const valid=Array.isArray(record?.notes)&&Array.isArray(record.anchors)&&Array.isArray(record.links)
    &&record.notes.every(n=>typeof n?.id==='string'&&typeof n.label==='string'&&typeof n.text==='string'&&Array.isArray(n.links)&&Array.isArray(n.linkSpans)&&n.linkSpans.every(span=>validSpan(span,n.text)))
    &&record.anchors.every(a=>Number.isInteger(a?.paragraph)&&a.paragraph>=0&&a.paragraph<paragraphs.length&&Number.isInteger(a.offset)&&a.offset>=0&&a.offset<=paragraphs[a.paragraph].length&&record.notes.some(n=>n.id===a.note))
    &&record.links.every(link=>Number.isInteger(link?.paragraph)&&link.paragraph>=0&&link.paragraph<paragraphs.length&&validSpan(link,paragraphs[link.paragraph]));
  return valid?{notesStatus:'extracted',notes:record.notes,noteAnchors:record.anchors,documentLinks:record.links}:{notesStatus:'not-extracted',notes:[],noteAnchors:[],documentLinks:[]};
}
async function readDocumentText(work,language,{directory=process.env.ODP_CACHE_DIR,download=downloadDocx,clock=Date.now,cacheOnly=false,format='DOCX',selectedFile=null,collector=false,enqueue=true}={}) {
  const extractionVersion=format==='PDF'?4:EXTRACTION_VERSION;
  requestSignal()?.throwIfAborted();
  const declared=documentFiles(work).filter(f=>f.format==='DOCX' && allowedDownload(f.url));
  const fallback=format==='DOCX'&&!declared.length?distributionCandidate(work,language):null;
  const candidate=fallback&&(!selectedFile||selectedFile.identityRequired&&selectedFile.url===fallback.url&&selectedFile.documentId===fallback.documentId)?fallback:null;
  if(selectedFile?.identityRequired&&!candidate)throw new Error('Standard distribution candidate no longer matches current metadata.');
  const files=selectedFile?[selectedFile]:candidate?[candidate]:declared;
  const languages=languagePreference(files.map(f=>f.language).filter(Boolean),language);
  const originals=array(work.originalLanguage).map(languageCode);
  const chosen=files.find(f=>f.language===languages[0]) || files[0];
  const adoptedTextXml=adoptedTextXmlSources(work,chosen?.language??language);
  const base={status:'unavailable',paragraphs:[],authorBylineParagraphs:[],extractionWarnings:[],notesStatus:'not-extracted',notes:[],noteAnchors:[],documentLinks:[],
    structureStatus:'not-extracted',paragraphSources:[],documentObjects:[],formatStatus:'not-extracted',paragraphFormats:[],tables:[],extractionVersion:null,sourceVersion:null,
    textLanguage:chosen?.language || null,requestedLanguage:language,availableTextLanguages:candidate?[]:languages,translationType:chosen?originals.includes(chosen.language)?'original':'unspecified':null,sourceFormat:chosen?format:null,sourceUrl:chosen?.url || null,fetchedAt:null,stale:false,refreshInProgress:false,refreshError:null,nextRetryAt:null,reason:null,extraction:chosen?(format==='PDF'?'official-pdf-text':'official-docx-paragraphs'):null,
    ...(adoptedTextXml?{adoptedTextXml}:{})};
  if(!chosen)return {...base,reason:'No supported DOCX text file is supplied for this publication.'};
  const sourceId=work.identifier||tail(work.id),sourceUrl=chosen.url;
  const key=format==='PDF'?JSON.stringify(['pdf',sourceId,chosen.language,sourceUrl]):sourceUrl;
  const name=createHash('sha256').update(key).digest('hex')+'.json',file=directory && path.join(directory,'document-text-v1',name);
  const budget=directory&&collector?diskBudget(directory):null,descriptor=format==='PDF'?documentFileEdition(chosen):fileDescriptor(work,sourceUrl);
  let saved;
  if(!saved && file)try{const record=JSON.parse(await readFile(file,'utf8'));requestSignal()?.throwIfAborted();if(record.schemaVersion===1 && record.extractionVersion===extractionVersion && record.sourceUrl===sourceUrl
    &&(format!=='PDF'||record.sourceId===sourceId&&record.sourceLanguage===chosen.language&&record.sourceFormat==='PDF')
    &&Number.isFinite(Date.parse(record.fetchedAt)) && Array.isArray(record.paragraphs) && record.paragraphs.every(p=>typeof p==='string')){saved=record;}}catch{}
  requestSignal()?.throwIfAborted();
  const pendingKey=JSON.stringify([key,collector]);
  const refresh=priority=> {
    if(pending.has(pendingKey))return pending.get(pendingKey);
    const job=sharedRequest(signal=>boundedUpstream(async()=>{
      const result=await download(sourceUrl,{signal,priority,directory,...(download===downloadDocx&&!collector&&isMainThread?{parser:await visitorDocxParser()}:{}),...(candidate?{distributionIdentity:candidate.documentId}:{}),retainedDescriptor:{...descriptor,url:sourceUrl,language:chosen.language,sourceId,format}});signal.throwIfAborted();if(candidate&&result.distributionIdentity!==candidate.documentId)throw new Error('Standard distribution identity proof is unavailable.');if(!result.paragraphs?.some(p=>p.trim()))throw Object.assign(new Error('Official document contains no readable text.'),{code:'empty_document',sourceHash:result.sourceHash});const record={schemaVersion:1,extractionVersion,sourceId,sourceUrl,sourceFormat:format,sourceLanguage:chosen.language,source:descriptor,fetchedAt:new Date(clock()).toISOString(),...result};
      const serialized=JSON.stringify(record);
      if(file&&collector){
        const size=Buffer.byteLength(serialized);
        if(size>Math.min(DOCUMENT_TEXT_MAX_RECORD_BYTES,Math.floor(budget.maxBytes*.1)))throw Object.assign(new Error('Extracted document exceeds the retained record limit.'),{code:'source_parser_rejection',sourceHash:result.sourceHash});
        const fits=await budget.canSave(name,size);
        if(!fits&&collector)throw Object.assign(new Error('Document text cache reached its configured disk limit.'),{code:'document_text_capacity'});
        if(fits){
        if(!await writeCacheFile(file,serialized,{signal}))throw new Error('Document text cache publication failed.');
        await budget.saved(name,size);
        }
      }
      signal.throwIfAborted();
      failures.delete(key);return record;
    },{source:'documents',priority,signal})).catch(error=>{if(!collector&&!isLocalRequestFailure(error))failures.set(key,{source:descriptor,retryAt:clock()+failureRetryMs(error),message:String(error.message).slice(0,250),code:error.code,status:error.status});throw error;}).finally(()=>pending.delete(pendingKey));
    pending.set(pendingKey,job);return job;
  };
  // The URL can be reused for a republished edition. Its predecessor's failed
  // download must not suppress a newly declared issue time or size.
  const previousFailure=failures.get(key);
  const changedEdition=previousFailure&&['byteSize','issued'].some(field=>descriptor[field]!==null&&descriptor[field]!==previousFailure.source?.[field]);
  const failure=changedEdition?null:previousFailure;
  const present=async record=>({...base,status:'available',...(candidate?{availableTextLanguages:[chosen.language]}:{}),paragraphs:record.paragraphs,authorBylineParagraphs:record.authorBylineParagraphs || [],...documentNotes(record),...documentStructure(record),...documentFormatting(record),imageAssets:await publishDocumentImages(record,{directory:collector?directory:null}),sourceHash:record.sourceHash||null,
    extractionVersion:record.extractionVersion,sourceVersion:record.source?{...record.source,...(format==='PDF'?{observedByteSize:record.observedByteSize,byteSizeMatches:record.byteSizeMatches}:{} )}:null,extractionWarnings:record.extractionWarnings || [],fetchedAt:record.fetchedAt});
  const needsIdentityProof=Boolean(candidate&&saved&&saved.distributionIdentity!==candidate.documentId);
  if(collector){
    if(!saved||needsIdentityProof||documentNeedsRefresh(saved,work,descriptor,clock())||saved.formattingVersion!==FORMATTING_VERSION) saved=await waitForRequest(refresh('background'));
    return present(saved);
  }
  if(!saved&&!cacheOnly&&enqueue)documentBodyHints.enqueue(sourceId,language);
  if(cacheOnly)return saved?present(saved):{...base,reason:'No saved document text is available.'};
  // Keep saved text readable while a background read adds formatting/byline metadata.
  if(saved){const stale=documentNeedsRefresh(saved,work,descriptor,clock()),bylineUpgrade=documentAuthorIdentities(work).length>1&&!Array.isArray(saved.authorBylineParagraphs),reformat=format==='DOCX'&&(saved.formattingVersion!==FORMATTING_VERSION||bylineUpgrade)&&!reformatted.has(key);
    if((stale||reformat||needsIdentityProof) && (!failure || failure.retryAt<=clock())){
      if(reformat){if(reformatted.size>=5000)reformatted.clear();reformatted.add(key);}
      if(enqueue)documentBodyHints.enqueue(sourceId,language);
    }return {...await present(saved),stale,refreshInProgress:pending.has(pendingKey),refreshError:failure?.message || null};}
  if(failure?.retryAt>clock())return {...base,status:'error',reason:failure.message,refreshError:failure.message,nextRetryAt:new Date(failure.retryAt).toISOString(),[failureEvidence]:failure};
  try {const record=await waitForRequest(refresh('interactive'));return present(record);}
  catch(error){requestSignal()?.throwIfAborted();if(isLocalRequestFailure(error))throw error;return {...base,status:'error',reason:String(error.message).slice(0,250),refreshError:String(error.message).slice(0,250),nextRetryAt:new Date(error.retryAt||failures.get(key)?.retryAt||clock()+(error.retryAfter||30)*1000).toISOString(),[failureEvidence]:error};}
}

// A readable DOCX remains preferred. Only a declared PDF of that same language
// can replace a missing/broken question file; upstream failures do not fan out.
export async function documentText(work,language,options={}) {
  let result;
  try {result=options.collectorPdfOnly?{status:'unavailable',textLanguage:options.selectedFile?.language,availableTextLanguages:[]}:await readDocumentText(work,language,options);}
  catch(error){
    if(!options.collector||!pdfFallbackEligible(error)||!questionPdf(work,options.selectedFile?.language||language))throw error;
    if(options.requestBudget===1)throw Object.assign(new Error('PDF alternative queued for the next body slice.'),{code:'document_body_pdf_pending'});
    result={status:'error',textLanguage:options.selectedFile?.language,availableTextLanguages:[],[failureEvidence]:error};
  }
  if(result.status==='available'||result.status==='error'&&!pdfFallbackEligible(result[failureEvidence]))return result;
  const available=documentFiles(work).filter(f=>f.format==='PDF').map(f=>f.language).filter(Boolean);
  const chosen=result.textLanguage||languagePreference(available,language)[0];
  const file=questionPdf(work,chosen);
  if(!file||Date.parse(file.issued)>(options.clock||Date.now)())return result;
  const fallback=await readDocumentText(work,language,{...options,format:'PDF',selectedFile:file,
    download:(_url,{signal,priority})=>(options.downloadPdf||downloadQuestionPdf)(file,{signal,priority})});
  return {...fallback,availableTextLanguages:languagePreference([...result.availableTextLanguages,...available.filter(code=>questionPdf(work,code))],language)};
}
