import {lazy,Suspense,useEffect,useId,useRef,useState} from 'react';
import {useUiI18n} from './UiI18nReact';
import {useGlobalSearchMemory,useTextSearchParam} from './globalSearchState';
import './TextSearch.css';

const loadTextSearch=()=>import('./TextSearch');
const TextSearch=lazy(()=>loadTextSearch().then(module=>({default:module.TextSearch})));

function Magnifier(){return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>;}

// The header search is closed on most visits. Until it is opened, or the URL
// carries an open search, only its launcher is rendered; the search itself loads
// on first use and the launcher keeps the same markup, place and focus order.
export function GlobalTextSearch({label,language}:{label:string;language:string}) {
  const ui=useUiI18n(),panel=useId();
  useGlobalSearchMemory('global-fts');
  const [query]=useTextSearchParam<string>('global-fts-search','');
  const [read]=useTextSearchParam<string>('global-fts-read','');
  const [closed,setClosed]=useTextSearchParam<string>('global-fts-closed','',['','1']);
  const [requested,setRequested]=useState(false);
  const wanted=requested||closed!=='1'&&Boolean(query||read);
  // Opening focus belongs to the click that started a cold download. It lapses
  // once focus lands anywhere else, so the search cannot take focus back.
  const focusIntent=useRef<boolean|null>(null),launcherButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const lapse=(event:FocusEvent)=>{if(event.target!==launcherButton.current&&focusIntent.current)focusIntent.current=false;};
    document.addEventListener('focusin',lapse);
    return()=>document.removeEventListener('focusin',lapse);
  },[]);
  const focusOnOpen=()=>{const wantsFocus=focusIntent.current!==false;focusIntent.current=null;return wantsFocus;};
  const [loaded,setLoaded]=useState(wanted);
  useEffect(()=>{if(wanted)setLoaded(true);},[wanted]);
  const launcher=<div lang={ui.language} className="explorer-text-search explorer-text-search-global">
    <button ref={launcherButton} type="button" className="explorer-search-icon" aria-label={label} title={label} aria-expanded={false} aria-controls={panel}
      onPointerEnter={()=>{void loadTextSearch();}} onFocus={()=>{void loadTextSearch();}}
      onClick={()=>{focusIntent.current=true;setClosed('');setRequested(true);}}><Magnifier/>{query&&<span className="explorer-search-dot"/>}</button>
  </div>;
  if(!loaded&&!wanted)return launcher;
  return <Suspense fallback={launcher}><TextSearch global prefix="global-fts" label={label} language={language} className="explorer-text-search-global" initiallyOpen={requested} focusOnOpen={focusOnOpen}/></Suspense>;
}
