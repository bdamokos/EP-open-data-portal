// characterSimilarity is 1-distance/length for the UTF-16 edit distance of the
// normalized texts, or 0 below the threshold. similarPassage finds the one run
// of rows that reaches the threshold with a margin over every other run.
export const SIMILARITY_THRESHOLD=.95, SIMILARITY_MARGIN=.02;
export const similarityNormal=s=>s.normalize('NFC').replace(/\u00ad/gu,'').replace(/[‘’‚‛ʻʼ]/gu,"'").replace(/[“”„‟«»]/gu,'"').replace(/\s+/gu,' ').trim();

// What similarityNormal makes of one unit in ranges where NFC changes nothing
// and no two units compose. Zero marks any other unit: its text goes through
// similarityNormal as a whole.
const SPACE=32,DROPPED=0xffff,plain=new Uint16Array(0x10000);
{
 const kept=[[0x01,0xac],[0xae,0x2ff],[0x388,0x482],[0x48a,0x52f],[0x2002,0x203f],[0x20a0,0x20c0]].flatMap(([from,to])=>Array.from({length:to-from+1},(_,i)=>from+i));
 const normal=similarityNormal(kept.map(unit=>'a'+String.fromCharCode(unit)).join('')+'a');
 for(const [i,unit] of kept.entries())plain[unit]=normal.charCodeAt(2*i+1);
 plain[0xad]=DROPPED;
}
// A reusable buffer of normalized UTF-16 units.
class Units{
 constructor(){this.text='';this.length=0;this.units=new Uint16Array(0);this.reserve(1024);}
 reserve(size){
  if(size<=this.units.length)return;
  const units=new Uint16Array(2*size);units.set(this.units);
  this.units=units;this.pairs=new Int32Array(units.buffer);this.bytes=Buffer.from(units.buffer);
 }
 // Writes the normalized text at `at` and returns its end.
 append(text,at){
  const end=at+text.length;this.reserve(end);
  const {units,pairs}=this;let i=at,to=at,last=SPACE;
  this.bytes.write(text,2*at,'utf16le');
  while(i<end){
   // Printable ASCII without a double space stays as it is: two units a step.
   if(to===i&&i%2===0){
    while(i+1<end){
     const pair=pairs[i>>1];
     if(((pair|(pair-0x200020)&0x80008000)&0xff80ff80)!==0||pair===0x200020||last===SPACE&&(pair&0xffff)===SPACE)break;
     last=pair>>>16;i+=2;
    }
    to=i;if(i===end)break;
   }
   const unit=plain[units[i++]];
   if(unit===0){const normal=similarityNormal(text);this.reserve(at+normal.length);this.bytes.write(normal,2*at,'utf16le');return at+normal.length;}
   if(unit===DROPPED||unit===SPACE&&last===SPACE)continue;
   units[to++]=last=unit;
  }
  return to>at&&last===SPACE?to-1:to;
 }
 // Successive calls often repeat a text, so the last one is kept.
 load(text){if(text!==this.text){this.text='';this.length=0;this.length=this.append(text,0);this.text=text;}return this.length;}
}
const query=new Units(),passage=new Units(),searched=new Units();

let reach=new Int32Array(256);
// Edit distance between a[from,from+n) and b[0,m), or Infinity above the limit.
// reach[k] is how far into a diagonal k gets with e edits (Ukkonen, Myers), so
// work grows with the square of the limit and not with the text length.
// Diagonals that cannot return to the end within the edits left are skipped.
function editDistance(a,from,n,b,m,limit){
 const delta=m-n,zero=limit+1;if(!(Math.abs(delta)<=limit))return Infinity;
 if(reach.length<2*limit+3)reach=new Int32Array(4*limit+3);
 reach.fill(-1,0,2*limit+3);
 for(let e=0;e<=limit;e++){
  const spare=limit-e,first=Math.max(-e,delta-spare,-n),final=Math.min(e,delta+spare,m);
  let below=reach[first+zero-1];
  for(let k=first;k<=final;k++){
   const at=k+zero,same=reach[at],above=reach[at+1],end=n<m-k?n:m-k;
   let i=e===0?0:same+1;if(above+1>i)i=above+1;if(below>i)i=below;if(i>end)i=end;
   while(i<end&&a[from+i]===b[i+k])i++;
   if(k===delta&&i===n)return e;
   below=same;reach[at]=i;
  }
 }
 return Infinity;
}
function similarity(a,from,n,b,m,threshold){
 const length=Math.max(n,m);if(!length)return 1;
 const distance=editDistance(a,from,n,b,m,Math.min(length,Math.floor((1-threshold)*length+1e-8)));
 return distance===Infinity?0:1-distance/length;
}
export function characterSimilarity(left,right,threshold=SIMILARITY_THRESHOLD){
 const n=passage.load(left),m=query.load(right);
 return similarity(passage.units,0,n,query.units,m,threshold);
}

const wording=/[\p{L}\p{N}]/u;
// The last searched rows, joined by spaces: a line break is a boundary for NFC
// and for whitespace, so normalizing row by row equals normalizing the run.
let texts=[],starts=[],ends=[],worded=[];
function loadRows(rows){
 if(rows.length===texts.length&&rows.every((row,i)=>row.text===texts[i]))return;
 texts=[];starts=[];ends=[];worded=[];let used=0;
 for(const {text} of rows){
  const start=used?used+1:0,end=searched.append(text,start);
  if(end>start){if(used)searched.units[used]=SPACE;used=end;}
  starts.push(start);ends.push(used);worded.push(wording.test(text));
 }
 texts=rows.map(row=>row.text);
}
// One edit removes at most three trigrams, so a run that shares too few with a
// long query cannot reach the threshold. Hashing only overstates the overlap.
const TRIGRAM_QUERY=400,unmatched=new Int32Array(4096);
const trigram=(units,i)=>(units[i]*0x9e5^units[i+1]*0x1f3^units[i+2])&4095;
export function similarPassage(rows,original,{threshold=SIMILARITY_THRESHOLD,margin=SIMILARITY_MARGIN}={}){
 const m=query.load(original),key=query.units;if(m<30||m>10000)return null;
 loadRows(rows);
 const units=searched.units,floor=threshold-margin,trigrams=m>=TRIGRAM_QUERY,needed=(1-3*(1-floor))*m-2.001;
 if(trigrams)for(let i=0;i+2<m;i++)unmatched[trigram(key,i)]++;
 let best=null,second=0,stop=0,shared=0,from=0,to=0;
 for(let i=0;i<rows.length;i++){
  if(!worded[i])continue;
  // Rows i to stop-1 are the longest run from row i that is not too long.
  const start=starts[i];stop=Math.max(stop,i);
  while(stop<rows.length&&stop<i+30&&ends[stop]-start<=m/floor)stop++;
  if(stop===i||ends[stop-1]-start<m*floor)continue;
  if(trigrams){
   while(from<start&&from<to)if(++unmatched[trigram(units,from++)]>0)shared--;
   if(from<start)from=to=start;
   for(const end=ends[stop-1]-2;to<end;to++)if(unmatched[trigram(units,to)]-->0)shared++;
   if(shared<needed)continue;
  }
  for(let j=i;j<stop;j++){
   const n=ends[j]-start;if(!worded[j]||n<m*floor)continue;
   // Below the best score by more than the margin, the exact score is irrelevant.
   const score=similarity(units,start,n,key,m,best?Math.max(floor,best.similarity-Math.max(margin,0)-1e-9):floor);
   if(!best||score>best.similarity){second=best?.similarity??0;best={start:rows[i].index,end:rows[j].index,similarity:score};}
   else if(score>second)second=score;
  }
 }
 if(trigrams){while(from<to)unmatched[trigram(units,from++)]++;for(let i=0;i+2<m;i++)unmatched[trigram(key,i)]=0;}
 return best?.similarity>=threshold&&best.similarity-second>=margin?best:null;
}

export function singleWordDifference(left,right) {
 const parts=value=>value.normalize('NFC').match(/[\p{L}\p{N}]+|[^\s]/gu)||[];
 const a=parts(left),b=parts(right),long=a.length>b.length?a:b,short=a.length>b.length?b:a;
 if(long.length>512||short.length<3||long.length!==short.length+1)return false;
 let i=0;while(i<short.length&&short[i]===long[i])i++;
 return /^\p{L}+$/u.test(long[i]||'')&&short.slice(i).every((value,j)=>value===long[i+j+1]);
}

// A quoted original can carry a normal typo (maintainer ruling, 8 November
// 2026): at most TYPO_TOKENS changed words and punctuation marks. Label
// formatting ("37 b" for "37b", "1." or "(1)" for "1)") is not a change. A
// number, a list or letter reference ("(b)", "Annex II"), a word right after a
// number or a list marker never differs: another cross-reference or label is not a typo, and neither are
// words added at either end of the quote. Every passage that
// does not overlap the best one must be at least TYPO_MARGIN tokens further
// from the quote, and no overlapping passage may tie it.
export const TYPO_TOKENS=2, TYPO_MARGIN=3;
// Line-start labels become one token ("(a)", "a)" and "a." read "§a)"); an
// elided article keeps its apostrophe ("l'").
const typoTokens=value=>similarityNormal(value.replace(/^[ \t]*\(?([\p{L}\p{N}]{1,4})[.)](?=\s)/gmu,'§$1)')).replace(/[‐‑]/gu,'-').replace(/[şŞţŢ]/gu,c=>({ş:'ș',Ş:'Ș',ţ:'ț',Ţ:'Ț'})[c]).match(/§[\p{L}\p{N}]{1,4}\)|[\p{L}\p{N}]+'?|[^\s\p{L}\p{N}]/gu)||[];
// Banded token edit distance; returns cap+1 once the band is exceeded.
function tokenDistance(a,b,cap) {
 const n=a.length,m=b.length;if(Math.abs(n-m)>cap)return cap+1;
 const width=2*cap+1,big=cap+1;let previous=new Int32Array(width).fill(big),current=new Int32Array(width);
 // Cell j of row i lives at j-i+cap.
 for(let j=0;j<=Math.min(m,cap);j++)previous[j+cap]=j;
 for(let i=1;i<=n;i++){
  current.fill(big);let minimum=big;
  for(let j=Math.max(0,i-cap);j<=Math.min(m,i+cap);j++){
   const k=j-i+cap;
   let value=j===0?i:big;
   if(j>0){value=Math.min(value,(k>0?current[k-1]:big)+1,previous[k]+(a[i-1]===b[j-1]?0:1));}
   if(k+1<width)value=Math.min(value,previous[k+1]+1);
   current[k]=Math.min(value,big);if(current[k]<minimum)minimum=current[k];
  }
  if(minimum>cap)return big;[previous,current]=[current,previous];
 }
 return Math.min(previous[m-n+cap],big);
}
// Differing regions between two token lists, from a longest common subsequence.
function tokenRegions(a,b) {
 const n=a.length,m=b.length;if(n*m>4_000_000)return null;
 const dp=Array.from({length:n+1},()=>new Uint32Array(m+1));
 for(let i=n-1;i>=0;i--)for(let j=m-1;j>=0;j--)dp[i][j]=a[i]===b[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1]);
 const regions=[];let i=0,j=0,open=null;
 const close=()=>{if(open){regions.push({...open,left:a.slice(open.i,i),right:b.slice(open.j,j)});open=null;}};
 while(i<n||j<m){
  if(i<n&&j<m&&a[i]===b[j]){close();i++;j++;continue;}
  if(!open)open={i,j};
  if(j<m&&(i===n||dp[i][j+1]>=dp[i+1][j]))j++;else i++;
 }
 close();
 return regions;
}
const numeric=token=>/\p{N}/u.test(token??'');
// Labels compare by their characters only: Cyrillic and Latin look-alikes,
// brackets and full stops do not change a label.
const homoglyphs={'а':'a','е':'e','о':'o','р':'p','с':'c','х':'x','і':'i','А':'A','Е':'E','О':'O','Р':'P','С':'C','Х':'X','І':'I'};
const labelKey=list=>list.join('').replace(/[§().]/gu,'').replace(/[аеорсхіАЕОРСХІ]/gu,c=>homoglyphs[c]);
function typoCost(regions,a,b) {
 let cost=0;
 const words=list=>list.filter(token=>/^[\p{L}\p{N}]/u.test(token)).length,marks=list=>list.filter(token=>!/^[\p{L}\p{N}§]/u.test(token)).length;
 for(const region of regions){
  const tokens=[...region.left,...region.right];
  // Spacing inside a label ("37 b" for "37b"), or one full stop or bracket right
  // after a number ("30a." for "30a"), is formatting.
  if(region.left.join('')===region.right.join('')||tokens.some(token=>token.startsWith('§'))&&labelKey(region.left)===labelKey(region.right))continue;
  if(tokens.every(token=>/^[.()]$/u.test(token))&&Math.max(region.left.length,region.right.length)===1&&(numeric(a[region.i-1])||numeric(b[region.j-1])))continue;
  if(tokens.some(token=>numeric(token)||token.startsWith('§')||/^[-–—•·*]$/u.test(token))||numeric(a[region.i-1])||numeric(b[region.j-1]))return null;
  // Letter references are labels too: "point (a)", "(ii)", "Annex II".
  const reference=(list,at,length)=>Array.from({length},(_,k)=>at+k).some(index=>/^[IVXLC]+$/u.test(list[index])||list[index-1]==='('&&list[index+1]===')'&&/^[\p{L}]{1,4}$/u.test(list[index]));
  if(reference(a,region.i,region.left.length)||reference(b,region.j,region.right.length))return null;
  // Words added or dropped at either end move the passage boundary instead.
  const mark=list=>list.every(token=>!/[\p{L}\p{N}]/u.test(token));
  if((mark(region.left)||mark(region.right))&&(mark(a.slice(0,region.i))&&mark(b.slice(0,region.j))||mark(a.slice(region.i+region.left.length))&&mark(b.slice(region.j+region.right.length))))return null;
  cost+=Math.max(words(region.left),words(region.right))+Math.max(marks(region.left),marks(region.right));
 }
 return cost;
}
const rowTokens=new WeakMap();
const tokensOf=row=>{let tokens=rowTokens.get(row);if(!tokens){tokens=typoTokens(row.text);rowTokens.set(row,tokens);}return tokens;};
function typoWindows(rows,size,slack) {
 const out=[];
 for(let i=0;i<rows.length;i++){
  if(!tokensOf(rows[i]).length)continue;
  let length=0;
  for(let j=i;j<rows.length&&j<i+40;j++){
   if(rows[j].index!==rows[i].index+(j-i))break;
   length+=tokensOf(rows[j]).length;
   if(length>size+slack)break;
   if(length>=size-slack&&tokensOf(rows[j]).length)out.push({start:rows[i].index,end:rows[j].index,rows:rows.slice(i,j+1)});
  }
 }
 return out;
}
const windowTokens=window=>window.rows.flatMap(tokensOf);
export function typoPassage(rows,allRows,original) {
 const key=typoTokens(original);if(key.length<5||key.length>2000)return null;
 const cap=TYPO_TOKENS*2+TYPO_MARGIN;
 const local=typoWindows(rows,key.length,cap).map(w=>({...w,distance:tokenDistance(key,windowTokens(w),cap)})).sort((x,y)=>x.distance-y.distance);
 const best=local[0];
 if(!best||best.distance>cap||local.some(w=>w!==best&&w.distance===best.distance))return null;
 const tokens=windowTokens(best),regions=tokenRegions(key,tokens),cost=regions&&typoCost(regions,key,tokens);
 if(cost===null||cost===undefined||cost>TYPO_TOKENS)return null;
 const limit=best.distance+TYPO_MARGIN-1;
 for(const w of typoWindows(allRows,key.length,limit)){
  if(w.start<=best.end&&w.end>=best.start)continue;
  if(tokenDistance(key,windowTokens(w),limit)<=limit)return null;
 }
 return {start:best.start,end:best.end,distance:best.distance,cost};
}
