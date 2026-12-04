const emptyDossierUrl=emptyDossierRedirect(new URLSearchParams(location.search))||weekModeRedirect(new URLSearchParams(location.search));
if(emptyDossierUrl)history.replaceState(history.state,'',emptyDossierUrl+location.hash);
import {emptyDossierRedirect} from './topicPresentation.mjs';
import {weekModeRedirect} from './weekAddress.mjs';
const Topics=lazyView(()=>import('./Topics').then(m=>({default:m.Topics})));
import {usePlenaryUiLanguage} from './PlenaryLive';
import {appUiI18n,uiForLocale} from './appUiI18n';
import {UiI18nProvider} from './UiI18nReact';
import {UiMessage} from './UiI18nReact';
import {MemberAffiliation} from './components/MemberAffiliation';
import {MemberList} from './MemberList';
import {effectiveMemberView,queryMemberView} from './memberListPresentation.mjs';
import type {MemberSort} from './memberListPresentation.mjs';
import {groupLabel,groupLabelLanguage} from './groupLabels';
import {useMediaQuery} from './useMediaQuery';
import {navigateDossier,openFromOrigin,useDossierJourney,dossierJourneyRestoring} from './dossierJourney';
import {legacyReaderRedirect} from './readRoute.mjs';
import {committeeCoverageComplete,matchesCommittee,matchesOrganization,organizationId,organizationCoverageComplete} from './memberFilters.mjs';
import {coverageStore} from './SavedControls';
import {FormerMemberNotice} from './MembershipUpdates';
import {PersonNamesProvider} from './PersonName';
import {ErrorBoundary,ViewContent,ViewLoading} from './ErrorBoundary';
import {lazyView} from './lazyView';
import {filterCountry,matchesCountry} from './countries.mjs';
import {explorerParams,useExplorerParam} from './explorerUrl';
import {compareMembers} from './memberOrder.mjs';
import {ProfileMemberships} from './ProfileMemberships';
import {SaveButton,useSavedChecks,useSaved} from './SavedControls';
import {ParliamentHeader} from './ParliamentHeader';
import {InsightFrame} from './InsightFrame';
import {plenaryModes,type PlenaryMode,plenaryModeTitlesUi} from './plenaryModes';
import {startTransition,Suspense,useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import {Portrait} from "./components/Portrait";
import './focus.css';
import {DataNotice} from "./components/DataNotice";
import {API_ROOT} from "./api";
import {interfaceLabel,countryName,compareCountries} from "./interfaceLabels.mjs";
import {interfaceCopy,interfaceLanguages} from "./interfaceCopy";
import {defaultInterfaceLanguage,interfaceLanguageInUrl,saveInterfaceLanguage} from "./interfaceLanguage.mjs";
import type {Directory,MemberProfile} from "./explorerTypes";
import "./explorer.css";
import './Controls.css';
import {title,date,ErrorView} from './appShared';
import {api,useData} from "./data";
import {publicAmendmentsEnabled,publicExplorerView,publicMemberModule} from './publicFeatures';
import {Status} from './Status';
import {selectLanguageText} from './language.mjs';
import {memberVotesJourneyParams} from './memberVotesJourney.mjs';
import {useMemberVotesJourney} from './useMemberVotesJourney';
import {useMemberMotionJourney} from './useMemberMotionJourney';

const MemberVoteRecord=lazyView(()=>import('./MemberVoteRecord').then(module=>({default:module.MemberVoteRecord})));
const MemberVotes=lazyView(()=>import('./MemberVotes').then(module=>({default:module.MemberVotes})));
if(typeof window!=='undefined'){const legacy=legacyReaderRedirect(window.location.search);if(legacy)openFromOrigin(legacy.origin,legacy.read);}
const ReadView=lazyView(()=>import('./ReadPage').then(module=>({default:module.ReadView})));
const DocumentContextReader=lazyView(()=>import('./DocumentContextReader').then(module=>({default:module.DocumentContextReader})));

const Hemicycle=lazyView(()=>import('./Hemicycle').then(module=>({default:module.Hemicycle})));
const GroupVoices=lazyView(()=>import('./GroupVoices').then(module=>({default:module.GroupVoices})));
const Legislation=lazyView(()=>import('./Legislation').then(module=>({default:module.Legislation})));
const QuestionTopics=lazyView(()=>import('./QuestionTopics').then(module=>({default:module.QuestionTopics})));
const OutsideVoices=lazyView(()=>import('./OutsideVoices').then(module=>({default:module.OutsideVoices})));
const Saved=lazyView(()=>import('./Saved').then(module=>({default:module.Saved})));
const Amendments=lazyView(()=>import('./Amendments').then(module=>({default:module.Amendments})));
const AmendmentsPage=lazyView(()=>import('./Amendments').then(module=>({default:module.AmendmentsPage})));

const normalize = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase();
const queryLanguage = (query: URLSearchParams) =>
  interfaceLanguages.includes(query.get("lang") || "") ? (query.get("lang")!) : defaultInterfaceLanguage();
const queryRole = (query: URLSearchParams) =>
  ["both", "member", "substitute"].includes(query.get("role") || "") ? (query.get("role")!) : "both";
const queryActivityOffset=(query:URLSearchParams)=>{
  const value=query.get('activity-offset');
  return (((value!==null) && /^\d{1,7}$/.test(value)) && (Number(value)<=1_000_000)) ? Number(value) : 0;
};
const FollowingActivityDetail=lazyView(()=>import('./MemberDetail').then(module=>({default:module.FollowingActivityDetail})));
const MemberBody=lazyView(()=>import('./MemberDetail').then(module=>({default:module.MemberBody})));
export default function App() {
  useDossierJourney();
  const [initial] = useState(() => new URLSearchParams(location.search));
  const [restoration,setRestoration]=useState(0);
  const [plenaryMode]=useExplorerParam<PlenaryMode>('pl-mode','agenda',plenaryModes);
  const [lang, setLang] = useState(() => queryLanguage(initial));
  const ui = uiForLocale(lang);
  usePlenaryUiLanguage(lang);
  const [member, setMember] = useState<number | null>(
    /^\d+$/.test(initial.get("member") || "") ? Number(initial.get("member")) : null,
  );
  const [organization,setOrganization]=useState(()=>organizationId(initial.get('organization')));
  const [organizationName,setOrganizationName]=useState(()=>initial.get('organization-name')?.slice(0,512)||'');
  const [committee, setCommittee] = useState(initial.get("committee") || "");
  const [role, setRole] = useState(() => queryRole(initial));
  const [country, setCountry] = useState(initial.get("view") ? "" : filterCountry(initial.get("country")));
  const [group, setGroup] = useState(initial.get("group") || "");
  const [search, setSearch] = useState("");
  const [memberView, setMemberView] = useState(() => queryMemberView(initial.get("mep-view")));
  const [memberSort, setMemberSort] = useState<MemberSort>({key: null});
  const narrow = useMediaQuery("(max-width:767px)");
  const shownMemberView = effectiveMemberView(memberView);
  const [speechLink, setSpeechLink] = useState(initial.get("speech"));
  const [activityLink, setActivityLink] = useState(initial.get("activity"));
  const [activityCategory, setActivityCategory] = useState(initial.get("activity-category") || "");
  const [activityOffset,setActivityOffset]=useState(()=>queryActivityOffset(initial));
  const [view, setView] = useState<'legislation'|'questions'|'geopolitics'|'outside'|'amendments'|'groups'|'hemicycle'|'saved'|null>(
    publicExplorerView(initial.get('view')),
  );
  // The focus owner at the moment a speech link opens; it must outlive the lazy
  // MemberBody download, and any other focus choice cancels it.
  const speechOrigin=useRef<{key:string;owner:Element|null}|null>(null);
  useLayoutEffect(()=>{
    if(view||!member||!speechLink){speechOrigin.current=null;return;}
    speechOrigin.current={key:member+':'+speechLink,owner:document.activeElement};
    const cancel=(event:FocusEvent)=>{if(event.target!==speechOrigin.current?.owner)speechOrigin.current=null;};
    document.addEventListener('focusin',cancel);
    return()=>{document.removeEventListener('focusin',cancel);speechOrigin.current=null;};
  },[view,member,speechLink]);
  const [tab, setTab] = useState(
    publicMemberModule(initial.get('module')),
  );
  const votes=useMemberVotesJourney(member,!view&&Boolean(member)&&tab==='votes',initial);
  const motions=useMemberMotionJourney(member,!view&&Boolean(member)&&tab==='activities',initial,{language:lang,activity:activityLink,category:activityCategory,offset:activityOffset});
  const memberOpener=useRef<number|null>(null);
  const viewOpener=useRef<{node:HTMLElement|null;headerIndex:number}|null>(null);
  // Member and Votes tab navigation add one entry through the URL effect.
  const memberStep=useRef(false);
  const pendingDestination=useRef<{view:typeof view;member:number|null;portrait?:number|null;opener?:{node:HTMLElement|null;headerIndex:number}|null}|null>(null);
  const directoryState=useData<Directory>((view==='outside'||view==='groups'||view==='hemicycle'||view==='legislation'&&plenaryMode==='read') ? null : "directory");
  const directory = directoryState.data;
  const coverageFollows=useSaved().items;
  useEffect(()=>{coverageStore.observe(directory,coverageFollows,Boolean(directoryState.error));},[directory,directoryState.error,coverageFollows]);
  const followed=useSaved().items.find(item=>item.kind==='mep'&&item.id===String(member));
  const outsideRoster=Boolean(member&&directory&&!directoryState.error&&!directory.members.some(item=>item.id===member));
  const error = directoryState.error;
  const profile = useData<MemberProfile>((((!view) && member) && (tab === "profile")) ? (`profile/${member}`) : null);
  const c = interfaceCopy(lang);
  useSavedChecks(lang,view==='saved');
  const label = (key: string, fallback: string) => interfaceLabel(lang,key,fallback);
  useLayoutEffect(() => {
    const page=document.querySelector<HTMLElement>(".explorer"),tabs=page?.querySelector<HTMLElement>(".explorer-tabs");
    if(!page||!tabs)return;
    const measure=()=>page.style.setProperty("--explorer-tabs-height",`${tabs.getBoundingClientRect().height}px`);
    measure();
    const observer=new ResizeObserver(measure);observer.observe(tabs);
    return ()=>{observer.disconnect();page.style.removeProperty("--explorer-tabs-height");};
  }, [member, view, lang]);
  // The member wall stays mounted (hidden) behind member pages and Following,
  // so returning keeps its portraits; restore where the reader left it.
  const wallVisible=!view&&!member;
  const wallScroll=useRef(0);
  // Where the whole page scrolls, the count row sticks; once the filters scroll away it offers them instead of a reset.
  const wallFilters=useRef<HTMLDivElement>(null),[filtersPassed,setFiltersPassed]=useState(false);
  useEffect(()=>{
    const filters=wallFilters.current;
    if(!wallVisible||!filters||typeof IntersectionObserver!=='function')return;
    const observer=new IntersectionObserver(([entry])=>setFiltersPassed(!entry.isIntersecting&&entry.boundingClientRect.top<0));
    observer.observe(filters);
    return ()=>{observer.disconnect();setFiltersPassed(false);};
  },[wallVisible]);
  // Focus scrolling keeps portrait controls clear of the sticky count row.
  useLayoutEffect(()=>{
    const page=document.querySelector<HTMLElement>(".explorer"),results=page?.querySelector<HTMLElement>(".explorer-results");
    if(!wallVisible||!page||!results||typeof ResizeObserver!=='function')return;
    const measure=()=>page.style.setProperty("--explorer-results-height",`${results.getBoundingClientRect().height}px`);
    measure();
    const observer=new ResizeObserver(measure);observer.observe(results);
    return ()=>{observer.disconnect();page.style.removeProperty("--explorer-results-height");};
  },[wallVisible,directory]);
  const showFilters=()=>{
    const page=document.querySelector<HTMLElement>(".explorer"),heading=page?.querySelector<HTMLElement>(".explorer-wall h1");
    page?.scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
    if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}
  };
  const wallShown=useRef(wallVisible);
  useLayoutEffect(()=>{
    const returned=wallVisible&&!wallShown.current;wallShown.current=wallVisible;
    if(!returned)return;
    const page=document.querySelector<HTMLElement>(".explorer");
    if(page)page.scrollTop=wallScroll.current;
  },[wallVisible]);
  const scrolledView = useRef({member,tab,view});
  useEffect(() => {
    // Small screens scroll the whole explorer; start new pages at the top and new tabs at their content.
    const previous=scrolledView.current;scrolledView.current={member,tab,view};
    const page=document.querySelector<HTMLElement>(".explorer");
    if(!page||page.scrollHeight<=page.clientHeight||dossierJourneyRestoring())return;
    if(!view&&tab==='votes'&&votes.hasSavedScroll)return;
    if(!view&&tab==='activities'&&motions.hasSavedScroll)return;
    if(previous.member!==member||previous.view!==view){if(!wallVisible&&!speechLink&&!activityLink)page.scrollTo({top:0});return;}
    if(previous.tab===tab||(tab==="speeches"&&speechLink)||(tab==="activities"&&activityLink))return;
    const body=page.querySelector<HTMLElement>(".explorer-profile-body"),tabs=page.querySelector<HTMLElement>(".explorer-tabs");
    if(!body||!tabs||getComputedStyle(tabs).position!=="sticky")return;
    const contentTop=page.scrollTop+body.getBoundingClientRect().top-page.getBoundingClientRect().top-tabs.offsetHeight;
    if(page.scrollTop>contentTop)page.scrollTo({top:contentTop});
  }, [member, tab, view, speechLink, activityLink,votes.hasSavedScroll,motions.hasSavedScroll,wallVisible]);
  // Apply the destination after the existing responsive scroll policy has settled.
  function focusDestination(){
    const intent=pendingDestination.current;
    if(!intent||intent.view!==view||intent.member!==member||dossierJourneyRestoring())return;
    // Suspense can retain the previous view's hidden DOM while a chunk loads.
    if(document.querySelector('[data-view-loading]'))return;
    // Selected speech links already hand focus to the exact item once it mounts.
    if(!view&&member&&speechLink&&!intent.opener){pendingDestination.current=null;return;}
    const page=document.querySelector<HTMLElement>('main.explorer,main.explorer-insights');
    const portrait=(intent.portrait!=null) ? page?.querySelector<HTMLElement>(`[data-member-id="${intent.portrait}"] :is(.portrait--button,.member-list__open)`) : null;
    const opener=intent.opener;
    const returned=opener?.node?.isConnected ? opener.node : ((opener && (opener.headerIndex>=0)) ? page?.querySelectorAll<HTMLElement>('.parliament-header nav button')[opener.headerIndex] : null);
    const target=portrait||returned||page?.querySelector<HTMLElement>('h1');
    if(!target)return;
    pendingDestination.current=null;
    if(target.tagName==='H1')target.tabIndex=-1;
    target.focus({preventScroll:true});
    if(portrait||returned)target.scrollIntoView({block:'nearest'});
  }
  useEffect(()=>{
    focusDestination();
    const cancel=()=>{pendingDestination.current=null;};
    document.addEventListener('focusin',cancel);
    return ()=>document.removeEventListener('focusin',cancel);
  },[view,member,speechLink]);
  useEffect(() => {
    if(directoryState.retrying||directoryState.error||directoryState.status||directory?.index.error||directory?.committeeDetails?.error)return;
    const settled=directory?.index.complete && directory?.committeeDetails?.complete!==false;
    // A settled directory changes at most daily; a reload or retry reads it sooner.
    const timer=window.setInterval(directoryState.retry,settled ? 30*60_000 : 10_000);
    return ()=>window.clearInterval(timer);
  }, [directory?.index.complete,directory?.committeeDetails?.complete,directoryState.retry,directoryState.retrying,directoryState.error,directoryState.status]);
  useEffect(() => {
    if (!directory?.members.length) return;
    if (committee) {
      const body = directory.committees.find(
        b => b.id === committee || b.code.toUpperCase() === committee.toUpperCase(),
      );
      if (body) setCommittee(body.id);
      else if (directory.index.complete) setCommittee("");
    }
    // A link to a listed committee is the committee filter, so the control, role and count agree.
    if (organization && (!committee || committee === organization) && directory.committees.some(b => b.id === organization)) {
      setCommittee(organization);setOrganization("");setOrganizationName("");
    }
    if (country && !directory.members.some(m => matchesCountry(country,m.countryCode))) setCountry("");
    if (group && !directory.members.some(m => m.groupCode === group)) setGroup("");
  }, [directory, committee, organization, country, group]);
  useEffect(() => {
    const u = new URL(location.href);
    const ownParams=explorerParams(u.searchParams,view,member);
    for(const key of [...ownParams.keys()])if(key.startsWith('mv-')||key.startsWith('ma-'))ownParams.delete(key);
    if(!view&&member)for(const [key,value] of memberVotesJourneyParams(votes.journey))ownParams.set(key,value);
    u.search = new URLSearchParams({
      ...Object.fromEntries(ownParams),
      ...(interfaceLanguageInUrl(lang) ? ({lang}) : ({})),
      ...(((!view) && member) ? ({ member: String(member), module: tab }) : ({})),
      ...((!view && organization) ? {organization,...(organizationName?{'organization-name':organizationName}:{})} : {}),
      ...(((!view) && committee) ? ({ committee }) : ({})),
      ...(((!view) && country) ? ({ country }) : ({})),
      ...(((!view) && group) ? ({ group }) : ({})),
      ...(((!view) && (role!=='both')) ? ({role}) : ({})),
      ...(((!view) && memberView) ? ({ "mep-view": memberView }) : ({})),
      ...(view ? ({ view }) : ({})),
      ...((((!view) && member) && speechLink) ? ({ speech: speechLink }) : ({})),
      ...((((!view) && member) && activityLink) ? ({ activity: activityLink }) : ({})),
      ...((((!view) && member) && activityCategory) ? ({ "activity-category": activityCategory }) : ({})),
      ...((((!view) && member) && activityOffset) ? ({ "activity-offset": String(activityOffset) }) : ({})),
    }).toString();
    // Retain duplicate motion-reader fields so an invalid share cannot become a
    // valid selection merely because App rewrote its own navigation fields.
    if(!view&&member)for(const [key,value] of motions.query)if(key.startsWith('ma-'))u.searchParams.append(key,value);
    const step=memberStep.current;memberStep.current=false;
    if (u.href !== location.href) step ? history.pushState(history.state, "", u) : history.replaceState(history.state, "", u);
    window.dispatchEvent(new Event('explorer-query-change'));
    document.documentElement.lang = lang;
  }, [lang, member, tab, committee, organization, organizationName, role, country, group, memberView, view, speechLink, activityLink, activityCategory,activityOffset,votes.journey,motions.query]);
  const filtered = useMemo(
    () =>
      (organization&&directoryState.loading?[]:directory?.members)?.filter(
        (m) =>
          matchesOrganization(m,organization) &&
          matchesCountry(country,m.countryCode) &&
          (!group || group === m.groupCode) &&
          (!search ||
            normalize(m.firstName + " " + m.lastName).includes(
              normalize(search),
            )) &&
          matchesCommittee(m,committee,role),
      ).sort(compareMembers) || [],
    [directory, country, group, search, committee, role,organization,directoryState.loading],
  );
  const partialCommittee = Boolean((committee||organization) && (!directory?.index.complete||Boolean(organization&&directoryState.loading)||Boolean(organization&&directory?.members.some(m=>!organizationCoverageComplete(m,organization)))||Boolean(committee&&directory?.members.some(m=>!committeeCoverageComplete(m,committee)))));
  const selected = directory?.members.find((m) => m.id === member);
  const viewSwitch = <div className="explorer-view-switch" role="group">
    <button type="button" lang={ui.messageLocale("app.memberViewCards")} aria-pressed={shownMemberView==='cards'} onClick={()=>setMemberView('cards')}><UiMessage id="app.memberViewCards"/></button>
    <button type="button" lang={ui.messageLocale("app.memberViewList")} aria-pressed={shownMemberView==='list'} onClick={()=>setMemberView('list')}><UiMessage id="app.memberViewList"/></button>
  </div>;
  const openMember = (id: number) => {
    memberOpener.current=id;
    pendingDestination.current={view:null,member:id};
    memberStep.current=true;setMember(id);
    setSpeechLink(null);
    setActivityLink(null);
    setActivityCategory('');
    setActivityOffset(0);
    setTab("speeches");
  };
  const sortMemberList = (key: 'name'|'group'|'country') => setMemberSort(current => {
    const active = current.key ?? 'name';
    return key === active ? {key, descending: !(current.key && current.descending)} : {key, descending: false};
  });
  const titleMember = (profile.data?.id === member) ? profile.data : selected;
  const memberName = [titleMember?.firstName,titleMember?.lastName].filter(Boolean).join(' ') || followed?.title || ui.t("amendmentnamedvotes.tsx.mep.id", {id: String(member)});
  const pageTitle = (view==='legislation') ? null : (view ? {hemicycle:ui.t('hemicycle.title'),geopolitics:ui.t("topics.geopolitics"),questions:ui.t("textsearch.questions"),outside:ui.t("outsidevoices.outside_voices.a027e6"),groups:ui.t("groupvoices.group_voices.f21b8b"),amendments:ui.t("legislation.amendments.900866"),saved:ui.t("batch4.dossiercontrols.tsx.64.2")}[view] : (member ? ui.t("app.activityResultsCount", {category: String(memberName), count: String(((tab==='profile') ? c.profile : ((tab==='activities') ? c.activities : ((tab==='amendments') ? ui.t("legislation.amendments.900866") : ((tab==='votes') ? ui.t("dossieractivity.votes") : c.speeches)))))}) : c.title));
  const pageTitleLanguage=ui.language;
  useEffect(()=>{if(pageTitle)document.title = ui.t("legislation.pagetitle_european_parliament_data_explorer.42a26b", {pageTitle: String(pageTitle)});document.querySelector('title')?.setAttribute('lang',pageTitleLanguage);},[pageTitle,pageTitleLanguage]);
  const roleName = (value: string) =>
    (value === "MEMBER_SUBSTITUTE") ? label("substitute", c.substitutes) : ((value === "MEMBER") ? label("member", c.members) : ((value === "CHAIR") ? ((lang === "en") ? ui.t("batch4.speechinterventions.tsx.chair") : label("chair", ui.t("batch4.speechinterventions.tsx.chair"))) : ((value === "CHAIR_VICE") ? ((lang === "en") ? ui.t("interfaceLabels.viceChair") : label("viceChair", ui.t("interfaceLabels.viceChair"))) : value.toLowerCase().replaceAll("_", " "))));
  function navigateView(next:typeof view) {
    next=publicExplorerView(next);
    if(next===view){
      const url=new URL(location.href);
      // The highlighted tab is the way back to the agenda from a vote page or another week.
      const mode=url.searchParams.get('pl-mode')||'agenda',otherWeek=mode==='agenda'&&url.searchParams.get('agenda-period')?.startsWith('week:')&&!url.searchParams.has('agenda-topic');
      if(next==='legislation'&&(mode==='vote'||otherWeek)){for(const key of ['pl-mode','pl-vote','agenda-period','agenda-country','vote-country-sort','vote-country-order','vote-member'])url.searchParams.delete(key);url.hash='';navigateDossier(url.pathname+url.search);return;}
      if(!['legislation','geopolitics'].includes(next||'')||!['topic','place','t-record','t-records'].some(key=>url.searchParams.has(key)))return;
      for(const key of [...url.searchParams.keys()])if(key==='topic'||key==='place'||key.startsWith('t-'))url.searchParams.delete(key);
      if(next==='legislation')url.searchParams.set('pl-mode','topics');
      url.hash='';navigateDossier(url.pathname+url.search);return;
    }
    votes.remember();
    motions.remember();
    const active=(document.activeElement instanceof HTMLElement) ? document.activeElement : null;
    viewOpener.current={node:active,headerIndex:active ? Array.from(document.querySelectorAll('.parliament-header nav button')).indexOf(active) : (-1)};
    pendingDestination.current={view:next,member:next ? member : null};
    const url=new URL(location.href);
    // Country on the member wall is deliberately not an explorer default.
    url.searchParams.delete('country');
    for(const key of [...url.searchParams.keys()])if(/^(t|q|pl|agenda|hot|cloud|dossier|trend|ov|am|gv|mv|ma|mep-speech-fts|mep-activity-fts)-/.test(key))url.searchParams.delete(key);
    url.searchParams.delete('topic');url.searchParams.delete('place');
    next ? url.searchParams.set('view',next) : url.searchParams.delete('view');
    history.pushState(history.state,'',url);setView(next);
  }
  useEffect(()=>{
    const restore=()=>{
      const redirect=emptyDossierRedirect(new URLSearchParams(location.search))||weekModeRedirect(new URLSearchParams(location.search));if(redirect)history.replaceState(history.state,'',redirect+location.hash);
      pendingDestination.current=null;
      setRestoration(value=>value+1);
      const query=new URLSearchParams(location.search),next=query.get('view');
      const restored=publicExplorerView(next);
      setLang(queryLanguage(query));setRole(queryRole(query));setMemberView(queryMemberView(query.get('mep-view')));setOrganization(organizationId(query.get('organization')));setOrganizationName(query.get('organization-name')?.slice(0,512)||'');
      const nextMember=/^\d+$/.test(query.get('member')||'') ? Number(query.get('member')) : null;
      votes.restore(query,nextMember);
      motions.restore(query,nextMember);
      setView(restored);setMember(nextMember);
      if(!restored){setCountry(filterCountry(query.get('country')));setCommittee(query.get('committee')||'');setGroup(query.get('group')||'');}
      setTab(publicMemberModule(query.get('module')));
      setSpeechLink(query.get('speech'));setActivityLink(query.get('activity'));setActivityCategory(query.get('activity-category')||'');setActivityOffset(queryActivityOffset(query));
      // A restored disabled link may resolve to the current state, so the URL
      // effect need not run. Canonicalize that history entry immediately too.
      if(!publicAmendmentsEnabled&&(next==='amendments'||query.get('module')==='amendments')){
        const url=new URL(location.href);
        if(next==='amendments')url.searchParams.delete('view');
        if(query.get('module')==='amendments')url.searchParams.set('module','speeches');
        for(const key of [...url.searchParams.keys()])if(key.startsWith('am-'))url.searchParams.delete(key);
        history.replaceState(history.state,'',url);
      }
    };
    window.addEventListener('popstate',restore);return()=>window.removeEventListener('popstate',restore);
  },[]);
  const changeMemberTab=(next:string)=>{if(next!==tab){votes.remember();motions.remember();if(['votes','activities'].includes(next)||['votes','activities'].includes(tab))memberStep.current=true;}setTab(next);};
  const changeActivity=(next:string|null,options?:{replace?:boolean})=>{
    if(next===activityLink)return;
    motions.remember();if(!options?.replace)memberStep.current=true;setActivityLink(next);
  };
  const changeActivityCategory=(next:string)=>{
    motions.remember();memberStep.current=true;setActivityCategory(next);setActivityOffset(0);
  };
  const changeActivityOffset=(next:number)=>{
    if(next===activityOffset)return;
    motions.remember();memberStep.current=true;setActivityOffset(next);
  };
  const openInsightMember = (id: number, sourceId?: string) => {
    votes.remember();
    motions.remember();
    navigateView(null);setMember(id);setActivityCategory('');setActivityOffset(0);
    memberOpener.current=null;
    pendingDestination.current={view:null,member:id};
    const speech=Boolean(sourceId?.startsWith('MTG-PL-'));
    setTab(sourceId ? (speech ? 'speeches' : 'activities') : 'profile');
    setSpeechLink(speech ? (sourceId!) : null);
    setActivityLink((sourceId && (!speech)) ? sourceId : null);
  };
  const showMembers = () => {
    votes.remember();
    motions.remember();
    navigateView(null);setMember(null);setSpeechLink(null);setActivityLink(null);
    pendingDestination.current={view:null,member:null};
  };
  const openOrganization=(id:string,name:string)=>{
    votes.remember();motions.remember();memberStep.current=true;
    directoryState.retry();setOrganization(id);setOrganizationName(name);setCommittee('');setCountry('');setGroup('');setSearch('');setRole('both');
    setMember(null);setSpeechLink(null);setActivityLink(null);setActivityCategory('');setActivityOffset(0);
    wallScroll.current=0;pendingDestination.current={view:null,member:null};
  };
  const leaveMember=()=>{
    votes.remember();
    motions.remember();
    pendingDestination.current={view:null,member:null,portrait:memberOpener.current};
    memberStep.current=true;setMember(null);setSpeechLink(null);setActivityLink(null);
  };
  const changeLanguage=(language:string)=>{
    votes.remember();motions.remember();saveInterfaceLanguage(language);
    const url=new URL(location.href);if(interfaceLanguageInUrl(language))url.searchParams.set('lang',language);else url.searchParams.delete('lang');
    history.replaceState(history.state,'',url);startTransition(()=>setLang(language));
  };
  const leaveSaved=()=>{
    const opener=viewOpener.current;
    navigateView(null);
    pendingDestination.current={view:null,member,opener};
  };
  return <UiI18nProvider i18n={appUiI18n} language={lang}><PersonNamesProvider members={directory?.members}><ErrorBoundary resetKey={`${view}:${member}:${tab}:${restoration}`} language={lang}
    navigation={<ParliamentHeader view={view||'members'} onMembers={showMembers} onNavigate={navigateView} onSaved={()=>navigateView('saved')} onLanguageChange={changeLanguage} language={lang}/>}
    onRetry={()=>{pendingDestination.current={view,member};}}
  ><Suspense fallback={<ViewLoading language={lang}/>}><ViewContent onReady={focusDestination} render={()=>{
  if (view === 'geopolitics' || view === 'legislation' || view === 'questions' || view === 'outside' || (publicAmendmentsEnabled && view === 'amendments') || view === 'groups' || view === 'hemicycle') {
    const props={language:lang,onBack:showMembers,onNavigate:navigateView,onMember:openInsightMember,onSaved:()=>navigateView('saved')};
    const title={hemicycle:ui.t('hemicycle.title'),groups:ui.t("groupvoices.group_voices.f21b8b"),amendments:ui.t("legislation.amendments.900866"),legislation:plenaryModeTitlesUi(ui)[plenaryMode],outside:ui.t("outsidevoices.outside_voices.a027e6"),geopolitics:ui.t("topics.geopolitics"),questions:ui.t("textsearch.questions")}[view];
    return <InsightFrame {...props} view={view} onLanguageChange={changeLanguage}><Suspense fallback={<ViewLoading language={lang} title={title} embedded/>}><ViewContent onReady={focusDestination} render={()=>(view==='legislation'&&plenaryMode==='read') ? <ReadView {...props}/> : (view==='geopolitics') ? <Topics {...props}/> : (view==='hemicycle') ? <Hemicycle {...props}/> : (view==='groups') ? <GroupVoices {...props}/> : ((view==='amendments') ? <AmendmentsPage {...props}/> : ((view==='legislation') ? <Legislation {...props} members={directory?.members}/> : ((view==='outside') ? <OutsideVoices {...props}/> : <QuestionTopics {...props}/>)))}/></Suspense></InsightFrame>;
  }
  return <main className="explorer" lang={lang} onScroll={event=>{if(wallVisible&&event.target===event.currentTarget)wallScroll.current=event.currentTarget.scrollTop;}}>
        <ParliamentHeader view={(view==='saved') ? 'saved' : 'members'} onMembers={showMembers} onNavigate={navigateView} onSaved={()=>navigateView('saved')} onLanguageChange={changeLanguage} language={lang}/>
        {(view === 'saved') ? <Suspense fallback={<ViewLoading language={lang} title={ui.t("batch4.dossiercontrols.tsx.64.2")} embedded/>}><ViewContent onReady={focusDestination} render={()=><Saved members={directory?.members} language={lang} onBack={leaveSaved} onMember={openInsightMember} renderActivity={props=><Suspense fallback={null}><FollowingActivityDetail {...props} lang={lang}/></Suspense>}/>}/></Suspense> : (member ? <section className="explorer-profile">
            <button
              lang={lang}
              className="explorer-back"
              onClick={leaveMember}
            >
              ← {c.back}
            </button>
            <div className="explorer-profile-header">
              {selected && <Portrait
                  member={{
                    ...selected,
                    imageUrl: `${API_ROOT}/portrait/${selected.id}`,
                  }}
                />}
              <div>
                <h1 lang="" tabIndex={-1} aria-label={memberName}>
                  {profile.data?.firstName || selected?.firstName || followed?.title || (outsideRoster ? ui.t("amendmentnamedvotes.tsx.mep.id", {id: String(member)}) : null)}
                  <br />
                  {profile.data?.lastName || selected?.lastName}
                </h1>
                <MemberAffiliation group={selected?.groupCode} country={selected?.countryCode} language={lang}/>
                <SaveButton item={{kind:'mep',id:String(member),title:[profile.data?.firstName||selected?.firstName,profile.data?.lastName||selected?.lastName].filter(Boolean).join(' ')}}/>
              </div>
            </div>
            <nav className="explorer-tabs" aria-label={ui.t("app.mep_sections")} lang={lang}>
              <button
                className={(tab === "profile") ? "selected" : ""}
                aria-pressed={tab === "profile"}
                onClick={() => changeMemberTab("profile")}
              >
                {c.profile}
              </button>
              <button
                className={(tab === "speeches") ? "selected" : ""}
                aria-pressed={tab === "speeches"}
                onClick={() => changeMemberTab("speeches")}
              >
                {c.speeches}
              </button>
              <button className={(tab === "activities") ? "selected" : ""} aria-pressed={tab === "activities"} onClick={() => changeMemberTab("activities")}>{c.activities}</button>
              <button lang={ui.language} className={(tab==='votes') ? 'selected' : ''} aria-pressed={tab==='votes'} onClick={()=>changeMemberTab('votes')}><UiMessage id="dossieractivity.votes"/></button>
              {publicAmendmentsEnabled&&<button lang={ui.language} className={(tab === "amendments") ? "selected" : ""} aria-pressed={tab === "amendments"} onClick={() => changeMemberTab("amendments")}><UiMessage id="legislation.amendments.900866"/></button>}
            </nav>
            <div className="explorer-profile-body">
              {outsideRoster&&<FormerMemberNotice member={member} language={lang}/>}
              {(outsideRoster && (tab==='activities')) ? null : ((tab==='votes') ? <>
                  <Suspense fallback={null}><MemberVoteRecord memberId={member} language={lang} scope={votes.journey.state.recordScope??'all'} offset={votes.journey.state.recordOffset??0} tag={votes.journey.state.recordTag??null}
                    onScopeChange={recordScope=>votes.onStateChange({...votes.journey.state,recordScope,recordOffset:0})}
                    onTagChange={recordTag=>votes.onStateChange({...votes.journey.state,recordTag:recordTag??undefined,recordOffset:0})}
                    onOffset={recordOffset=>votes.onStateChange({...votes.journey.state,recordOffset})}/></Suspense>
                  {votes.journey.invalid ? <section lang={ui.language} role="alert"><h2><UiMessage id="app.invalid_voting_records_link"/></h2><p><UiMessage id="membervotes.tsx.these.voting.records.are.unavailable"/></p></section> : <Suspense fallback={<p className="member-votes-loading" role="status" lang={ui.language}><UiMessage id="membervotes.tsx.loading.voting.records"/></p>}>
                    <MemberVotes key={member} memberId={member} memberName={memberName} language={lang} state={votes.journey.state} onStateChange={votes.onStateChange}
                      renderContext={request=><Suspense fallback={<p className="member-votes-loading" role="status" lang={ui.language}><UiMessage id="app.loading_document_context"/></p>}>
                        <DocumentContextReader request={request} language={lang} selectedDocumentId={votes.journey.adoptedId} onSelectedDocumentIdChange={votes.onSelectedDocumentIdChange}/>
                      </Suspense>}/>
                  </Suspense>}
                </> : ((publicAmendmentsEnabled && (tab === "amendments")) ? <Amendments key={member} member={member} language={lang} onMember={openInsightMember} heading={ui.t("app.amendments_tabled")}/> : <Suspense fallback={null}><MemberBody tab={tab} member={member} lang={lang} memberName={memberName} speechLink={speechLink} speechOrigin={speechOrigin} onSpeechLink={setSpeechLink} activityLink={activityLink} onActivity={changeActivity} activityCategory={activityCategory} onActivityCategory={changeActivityCategory} activityOffset={activityOffset} onActivityOffset={changeActivityOffset} motions={motions} profile={profile} committees={directory?.committees||[]} roleName={roleName} onOrganization={openOrganization}/></Suspense>))}
            </div>
          </section> : null)}
          <section className="explorer-wall" hidden={!wallVisible}>
            <h1 lang={lang}>{c.title}</h1>
            {organization&&<p className="explorer-organization-filter"><strong>{organizationName||organization}</strong> <button type="button" onClick={()=>{setOrganization('');setOrganizationName('');}}><UiMessage id="app.clear_filter"/></button></p>}
            {(() => {
              const searchInput = <input
                lang={lang}
                aria-label={c.search}
                placeholder={c.search}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />;
              const groupCodes = Array.from(
                new Set(directory?.members.map((m) => m.groupCode).filter((code): code is string => typeof code === 'string' && Boolean(code))),
              ).sort((a,b) => groupLabel(a,ui).localeCompare(groupLabel(b,ui),lang));
              return <div className="explorer-filters" ref={wallFilters}>
              <label lang={lang}>
                {c.committee}
                <select
                  value={committee}
                  onChange={(e) => setCommittee(e.target.value)}
                >
                  <option value="">{c.all}</option>
                  {committee && !directory?.committees.some(b => b.id === committee) && <option lang={ui.language} value={committee}><UiMessage id="app.checkingCommittee" values={{committee: committee}}/></option>}
                  {directory?.committees.map((b) => {
                    const name=selectLanguageText(b.names,lang,ui.t("insightshared.name_unavailable"), ui.messageLocale("insightshared.name_unavailable"));
                    return <option lang={name.language} key={b.id} value={b.id}><>{b.code} · {name.text}</></option>;
                  })}
                </select>
              </label>
              <div className="explorer-filter-line">
                <label lang={ui.language}>
                   <UiMessage id="app.membership"/> <select
                    lang={lang}
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                  >
                    <option value="both">{c.both}</option>
                    <option value="member">{c.members}</option>
                    <option value="substitute">{c.substitutes}</option>
                  </select>
                </label>
                <label lang={lang}>
                  {label("country", ui.t("interfaceLabels.country"))}
                  <select
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                  >
                    <option lang={ui.language} value=""><UiMessage id="dossieractivity.all"/></option>
                    {Array.from(
                      new Set(directory?.members.map((m) => filterCountry(m.countryCode))),
                    )
                      .filter(Boolean)
                      .sort((a,b) => compareCountries(lang,a,b, ui))
                      .map((v) => {
                        const name=countryName(lang,v, ui);
                        return <option lang={(name===v) ? '' : lang} key={v} value={v}>{name}</option>;
                      })}
                  </select>
                </label>
                <label lang={lang}>
                  {label("political_group", ui.t("groupvoices.political_group.c2db1f"))}
                  <select
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                  >
                    <option lang={ui.language} value=""><UiMessage id="dossieractivity.all"/></option>
                    {groupCodes.map((v) => <option lang={groupLabelLanguage(v,ui)} key={v} value={v}>{groupLabel(v,ui)}</option>)}
                  </select>
                </label>
              </div>
              {searchInput}
            </div>;
            })()}
            <Status scope={JSON.stringify([lang,committee,organization,country,group,search,role])} pending={directoryState.loading} oncePerScope message={(() => {
              if(!directory||error)return null;
              const resultMessage=partialCommittee
                ? filtered.length ? ui.t("app.knownMepMatchMany",{count:filtered.length}) : ui.t("app.no_matches_in_the_loaded_memberships_yet")
                : filtered.length ? ui.t("app.mepMatchMany",{count:filtered.length}) : ui.t("app.no_meps_match_these_filters");
              return directory.index.complete ? resultMessage : ui.t("app.directoryResultStatus",{resultMessage});
            })()}/>
            {error && <ErrorView
                message={error}
                retry={directoryState.retry}
              />}{" "}
            {!directory && !error && <p role="status" lang={ui.language}><UiMessage id="app.loading_current_meps_and_committees"/></p>}
            {directory && <>
                <div className={filtersPassed ? 'explorer-results is-stuck' : 'explorer-results'}>
                  <strong>{partialCommittee ? (filtered.length ? (`${filtered.length}+`) : "—") : filtered.length}</strong>
                  <span lang={lang}>
                    {partialCommittee && !filtered.length ? <UiMessage id="app.mepCountUnknownUnit"/> : <UiMessage id="app.mepCountUnit" counts={{count:filtered.length}}/>}{" "}
                    <small lang={ui.language}><UiMessage id="app.currentAt" values={{date: <time lang={lang} dateTime={directory.day}>{date(directory.day, lang)}</time>}}/></small>
                  </span>
                  {!narrow && viewSwitch}
                  {filtersPassed ? <button type="button" lang={ui.language} onClick={showFilters}><UiMessage id="app.show_filters"/></button> : <button
                    lang={lang}
                    onClick={() => {
                      setOrganization("");setOrganizationName("");
                      setCommittee("");
                      setCountry("");
                      setGroup("");
                      setSearch("");
                      setRole("both");
                    }}
                  >
                    {label("reset_filters", ui.t("interfaceLabels.reset_filters"))}
                  </button>}
                </div>
                {directory.sync?.error && <div className="explorer-index" role="status" lang={ui.language}><UiMessage id="app.feedUnavailable" values={{lastSuccess: <span lang={directory.sync.lastSuccess ? "" : ui.language}>{directory.sync.lastSuccess || ui.t("app.not_yet_completed")}</span>}}/></div>}
                {directory.committeeDetails && (!directory.committeeDetails.complete || directory.committeeDetails.error) && <div className="explorer-index" role="status" lang={ui.language}>
                    {directory.committeeDetails.error ? ui.t("committeememberships.tsx.committee.information.is.unavailable") : ui.t("app.loading_committee_names")}
                    {directory.committeeDetails.error && null}
                  </div>}
                {!directory.index.complete && <div className="explorer-index" role="status" lang={ui.language}>
                    {directory.index.error ? ui.t("ProfileMemberships.membership_information_is_unavailable") :
                      ui.t("app.loadingMemberships", {loaded: String(directory.index.loaded), total: String(directory.index.total)})}
                    {directory.index.error && null}
                  </div>}
                {(() => {
                  const noMatches = !filtered.length && <p lang={ui.language}>{partialCommittee ? <UiMessage id="app.no_matches_yet"/> : <UiMessage id="app.no_meps_match_these_filters"/>}</p>;
                  return shownMemberView === 'list' ? <>
                    {narrow && viewSwitch}
                    <MemberList key={JSON.stringify([committee,organization,country,group,search,role])} members={filtered} committees={directory.committees} parties={directory.parties} language={lang} narrow={narrow} sort={memberSort} onSort={sortMemberList} onOpen={openMember} portrait={m=><Portrait lazy member={{...m,imageUrl:`${API_ROOT}/portrait/${m.id}`}}/>}/>
                    {noMatches}
                  </> : <div className="explorer-portraits">
                    {filtered.map((m, index) => <div className="explorer-portrait-item" lang="" key={m.id} data-member-id={m.id}>
                        <Portrait
                          member={{
                            ...m,
                            imageUrl: `${API_ROOT}/portrait/${m.id}`,
                          }}
                          labelled
                          eager={index < 8}
                          onClick={() => openMember(m.id)}
                        />
                        <div className="explorer-portrait-follow">
                          <SaveButton compact item={{kind:'mep',id:String(m.id),title:[m.firstName,m.lastName].filter(Boolean).join(' ')}}/>
                        </div>
                        {committee && <small>
                            {m.committees
                              ?.filter(([id]) => id === committee)
                              .map(([, memberRole], index) => <span key={index} lang={['MEMBER_SUBSTITUTE','MEMBER','CHAIR','CHAIR_VICE'].includes(memberRole) ? lang : ''}>{(index>0) ? " · " : ""}{roleName(memberRole)}</span>)}
                          </small>}
                      </div>)}
                    {noMatches}
                  </div>;
                })()}
              </>}
          </section>
        <footer className="explorer-footer" lang={ui.language}>
          <DataNotice/>
        </footer>
    </main>;
  }}/></Suspense></ErrorBoundary></PersonNamesProvider></UiI18nProvider>;
}
