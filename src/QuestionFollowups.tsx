import {createContext, Fragment, useContext, useEffect, useState, type ReactNode} from 'react';
import {postSavedQuestions} from './followingTransport';
import {humanDate} from './InsightCharts';
import {PersonName} from './PersonName';
import {UiMessage, useUiI18n} from './UiI18nReact';
import './QuestionFollowups.css';

type Followup = {
  id:string; title:string; titleLanguage:string|null; date:string;
  authors:{id:string;name:string|null}[]; sameAuthor:boolean|null;
  excerpt:string; sourceUrl:string; fetchedAt:string;
};
export type FollowupResponse = {ready:boolean; records:{id:string;followups:Followup[]}[]};
const Batch=createContext(new Map<string,Followup[]|null>());
const questionId=/^[EPO]-10-20\d{2}-\d{6}$/;

export function FollowupBatch({ids,language,children,saved}:{ids:string[];language:string;children:ReactNode;saved?:FollowupResponse|null}) {
  const questions=[...new Set(ids.filter(id=>questionId.test(id)))].sort();
  const key=questions.join(','),standalone=saved===undefined;
  const [result,setResult]=useState<{key:string;language:string;data:FollowupResponse|null}>();
  useEffect(()=>{
    if(!standalone||!key)return;
    const controller=new AbortController();
    // Public lists reuse the same private, read-only status check as Following.
    // The local selection is never put into the page URL or a GET query.
    let timer:ReturnType<typeof setTimeout>|undefined;
    const delays=[2000,6000];
    const lookup=async()=>{
      try{
        const response=await postSavedQuestions(language,key.split(','),undefined,controller.signal);
        if(controller.signal.aborted)return;
        // A busy reader returns null. Do not retry empty matches or HTTP errors.
        if(response.followups===null&&delays.length){
          timer=setTimeout(lookup,delays.shift());
          return;
        }
        setResult({key,language,data:response.followups??null});
      }catch{/* Optional context. The question and answer remain usable. */}
    };
    lookup();
    return ()=>{clearTimeout(timer);controller.abort();};
  },[key,language,standalone]);
  const page=standalone?(result?.key===key&&result.language===language?result.data:null):saved;
  const entries=new Map(useContext(Batch));
  for(const id of questions)entries.set(id,null);
  if(page?.ready)for(const record of page.records)entries.set(record.id,record.followups);
  return <Batch.Provider value={entries}>{children}</Batch.Provider>;
}

const groups=[
  {same:true,label:'questionFollowups.original'},
  {same:false,label:'questionFollowups.others'},
  {same:null,label:'questionFollowups.general'},
] as const;

type Props={id:string;language:string;inReader?:boolean;renderQuestion:(id:string)=>ReactNode};
export function FollowupList({id,language,inReader,renderQuestion}:Props) {
  const ui=useUiI18n(),batch=useContext(Batch);
  const [reading,setReading]=useState<string|null>(null);
  if(!questionId.test(id))return null;
  if(!batch.has(id))return <FollowupBatch ids={[id]} language={language}>
    <FollowupList id={id} language={language} renderQuestion={renderQuestion}/>
  </FollowupBatch>;
  const followups=batch.get(id);
  if(inReader||!followups?.length)return null;
  return <div className="question-followups" lang={ui.language}>
    {groups.map(({same,label})=>{
      const rows=followups.filter(row=>row.sameAuthor===same);
      if(!rows.length)return null;
      return <details key={label} data-shared-author={same??'unknown'}>
        <summary><UiMessage id={label}/> ({ui.number(rows.length)})</summary>
        <ol>{rows.map(row=><li key={row.id}>
          <button type="button" className="followup-title" aria-expanded={reading===row.id}
            onClick={()=>setReading(reading===row.id?null:row.id)}>
            <span lang={row.titleLanguage??''}>{row.title||row.id}</span>
          </button>
          <div className="followup-byline">
            <time dateTime={row.date} lang={language}>{humanDate(row.date,language)}</time>
            {row.authors.map((author,i)=><Fragment key={author.id}>{i?', ':' · '}
              <PersonName id={author.id} label={author.name} fallback={ui.t('amendments.mep_member_name_unavailable.f5ff8c',{member:author.id})}/>
            </Fragment>)}
          </div>
          {reading===row.id&&<>
            {row.excerpt&&<blockquote lang="en">{row.excerpt}</blockquote>}
            <a href={row.sourceUrl} target="_blank" rel="noreferrer" lang="en">{row.id} ↗</a>
            {renderQuestion(row.id)}
          </>}
        </li>)}</ol>
      </details>;
    })}
  </div>;
}
