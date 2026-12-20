import {lazy,Suspense,useMemo,useRef,useState} from 'react';
import {UiMessage,useUiI18n} from './UiI18nReact';
import {insightMemberHref} from './InsightShared';
import {useDirectoryMembers,usePersonName} from './PersonName';
import {useData} from './data';
import {dossierBackHref,dossierLinkClick} from './dossierJourney';
import {dossierHref} from './followDossiers.mjs';
import {decisionVotesRoute,validateDecisionVotes} from './decisionVotesPresentation.mjs';
import {displayVoteTitle,memberVoteTotals} from './memberVotesPresentation.mjs';
import {publicUrl} from './publicUrl';
import {selectLanguageText} from './language.mjs';
import {documentReferenceLabel,readableDocument,readHref} from './readRoute.mjs';
import {agendaItemHref,clockTime,correctionsByPerson,countrySummary,dayDate,decisionVoterRows,differingByGroup,findMember,findableMembers,fullDate,groupCountsOf,groupLead,itemVoteSections,memberBackHref,memberVoteLine,membersByGroup,shortDate,type CorrectionRow,type MemberVoteLine,type VoteMarginBar,sittingHref,voteCentre,voteCorrections,voteHref,voteMarginBar,voteNumbers,voteOutcomeWord,voteRowLabel,voteSentence,voteSequencePosition,voteSteps,wayLine} from './votePagePresentation.mjs';
import {FoldLink,FoldRow} from './FoldRow';
import {PageStrip,StripLink} from './PageStrip';
import {InItsPlace,VoteText} from './VoteAmendmentText';
import {VoteMark} from './VoteMark';
import {TallyHeads,TotalFigure,TotalsFigures,VoteRow} from './VoteRow';
import {WordSwitch} from './WordSwitch';
import {groupLabel,groupLabelLanguage} from './groupLabels';
import {groupShortLabel} from './groupShort';
import {voteCountryName as countryName} from './voteCountryName';
import {filterCountry,matchesCountry} from './countries.mjs';
import {delegationsDiffering} from './voteGroupMetrics.mjs';
import {differingVoterIds,planGroupOrder,tableGroupOrder} from './voteSeatsModel.mjs';
import {panelVoters} from './voterPanelModel.mjs';
import {decodeSeats,groupCounts} from './hemicycleModel.mjs';
import {validateVotePeriods,type VotePeriodsResponse} from './plenaryPeriods.mjs';
import {votePositionKeys,type VotePosition} from './votePositions';
import type {DecisionItemVote,DecisionVotesResponse} from './DecisionVotesTypes';
import type {InsightProps} from './InsightTypes';

import './VoteSystem.css';
import './VotePage.css';

const VoteArc=lazy(()=>import('./VoteArc').then(module=>({default:module.VoteArc})));
const VoteCountries=lazy(()=>import('./VoteCountries').then(module=>({default:module.VoteCountries})));
const DossierStatus=lazy(()=>import('./DossierStatus').then(module=>({default:module.DossierStatus})));
const chamberFor=(location:string|null|undefined)=>location==='Brussels'?'bru':'str';
const column={for:'f',against:'a',abstaining:'x'} as const;
type Row={id:string;name:string|null;country:string|null;group:string;position:VotePosition};
type HemicyclePlan={chamber:string;seatRadius:number|null;seatRadii:number[]|null;groups:string[];seats:(number|string|null)[][]};

function usePositionWords() {
  const ui=useUiI18n();
  return (position:VotePosition)=>ui.t(position==='for'?'votepage.line.for':position==='against'?'votepage.line.against':'votepage.line.abstained');
}
function groupName(code:string,ui:ReturnType<typeof useUiI18n>) {
  return code==='unavailable'?ui.t('votegroups.seats.unknownGroup'):groupLabel(code,ui);
}
function Names({people,language,correctionsMap}:{people:Row[];language:string;correctionsMap?:Map<string,VotePosition[]>}) {
  const ui=useUiI18n(),words=usePositionWords();
  return <>{people.map((person,index)=>{
    const later=correctionsMap?.get(person.id);
    return <span key={person.id}>{index?', ':''}<a href={insightMemberHref(person.id,language)} lang="">{person.name||ui.t('insightshared.mep')}</a>{later?.length?<span className="later"> (<UiMessage id="votepage.later" values={{position:later.map(words).join(', ')}}/>)</span>:null}</span>;
  })}</>;
}
function WayLine({rows,order}:{rows:Row[];order:string[]}) {
  const ui=useUiI18n(),words=usePositionWords(),way=wayLine(rows,order);
  const names=(codes:string[])=>codes.map((code,index)=><span key={code}>{index?', ':''}<span lang={groupLabelLanguage(code,ui)}>{groupName(code,ui)}</span></span>);
  if(!votePositionKeys.some(position=>way[position].length)&&!way.split.length)return null;
  return <p className="way">{votePositionKeys.filter(position=>way[position].length).map(position=><span key={position} className="wp"><VoteMark position={position}/><span className="muted">{words(position)}:</span> {names(way[position])}</span>)}{way.split.length>0&&<span className="wp"><span className="muted"><UiMessage id="votepage.split"/></span> {names(way.split)}</span>}</p>;
}
function MarginBar({bar}:{bar:VoteMarginBar}) {
  const ui=useUiI18n();
  if(bar.kind==='higher-majority')return <p className="margin-higher"><UiMessage id="votepage.higher_majority"/></p>;
  return <div className="margin-bar">
    <div className="margin-track" role="img" aria-label={ui.t('votepage.margin_aria',{for:bar.for,against:bar.against,decided:bar.decided})}>
      <span className="margin-fill" style={{width:`${(bar.share*100).toFixed(2)}%`}}/>
      <span className="margin-mid" aria-hidden="true"/>
    </div>
    <div className="margin-scale">
      <span className="margin-half"><UiMessage id="votepage.margin_half"/></span>
      <span className="margin-decided"><UiMessage id="votepage.margin_decided" values={{count:bar.decided}}/></span>
    </div>
  </div>;
}
// A group is the same row as a vote, in a real table. Pointing at it picks out its wedge.
function GroupTable({rows,order,totals,official,bar,onDim,onPickPosition,onPickGroup}:{rows:Row[];order:string[];totals:ReturnType<typeof memberVoteTotals>;official:Record<VotePosition,number|null>;bar:VoteMarginBar|null;onDim:(group:string|null)=>void;onPickPosition?:(position:VotePosition)=>void;onPickGroup?:(group:string)=>void}) {
  const ui=useUiI18n(),counts=useMemo(()=>groupCountsOf(rows),[rows]),pointer=useRef('mouse'),tapped=useRef<string|null>(null);
  const tap=(code:string)=>{if(pointer.current==='mouse')return;tapped.current=tapped.current===code?null:code;onDim(tapped.current);};
  return <section className="ledger" id="groups"><table>
    <colgroup><col/><col className="numcol"/><col className="numcol"/><col className="numcol"/></colgroup>
    <thead>
      <tr className="total"><th scope="col" className="meta">{totals?<UiMessage id="votepage.votes_cast" values={{count:totals.total}} counts={{count:totals.total}}/>:<span className="sr"><UiMessage id="groupvoices.political_group.c2db1f"/></span>}</th>{votePositionKeys.map(position=>{
        const value=official[position],figure=<TotalFigure position={position} value={value}/>;
        return <th scope="col" key={position} className={'n fig '+column[position]}>{onPickPosition&&value!==null&&value>0?<button type="button" className="fig-btn" onClick={()=>onPickPosition(position)}>{figure}</button>:figure}</th>;
      })}</tr>
      {bar&&<tr className="bar-row"><td colSpan={4}><MarginBar bar={bar}/></td></tr>}
    </thead>
    <tbody>{order.filter(code=>counts.has(code)).map(code=>{
      const row=counts.get(code)!,lead=groupLead(row);
      return <tr key={code} className="grp" onPointerDown={event=>{pointer.current=event.pointerType;}} onPointerEnter={event=>{if(event.pointerType==='mouse')onDim(code);}} onPointerLeave={event=>{if(event.pointerType==='mouse')onDim(null);}} onClick={()=>tap(code)}>
        <th scope="row">{onPickGroup?<button type="button" className="t grp-btn" lang={groupLabelLanguage(code,ui)} onClick={event=>{event.stopPropagation();onPickGroup(code);}}>{groupName(code,ui)}</button>:<span className="t" lang={groupLabelLanguage(code,ui)}>{groupName(code,ui)}</span>}</th>
        {votePositionKeys.map(position=><td key={position} className={['n',column[position],row[position]===0?'zero':'',lead===position?'maj':''].filter(Boolean).join(' ')}>{row[position]}</td>)}
      </tr>;
    })}</tbody>
  </table></section>;
}
function FindMember({people,language,correctionsMap,onFound}:{people:(Omit<Row,'position'>&{position:VotePosition|null})[];language:string;correctionsMap:Map<string,VotePosition[]>;onFound:(id:string|null)=>void}) {
  const ui=useUiI18n(),words=usePositionWords(),[query,setQuery]=useState('');
  const options=useMemo(()=>[...new Set(people.map(person=>person.name!))].sort((a,b)=>a.localeCompare(b)),[people]);
  const found=findMember(people,query);
  const change=(value:string)=>{setQuery(value);const next=findMember(people,value);onFound(next?.position?next.id:null);};
  const details=found?[groupName(found.group,ui),found.country?countryName(found.country,language):null].filter(Boolean).join(', '):'';
  const later=found?correctionsMap.get(found.id):undefined;
  return <div className="findbox"><label className="find"><span className="sr"><UiMessage id="votepage.find"/></span><input type="search" placeholder={ui.t('votepage.find')} autoComplete="off" list="vote-page-members" value={query} onChange={event=>change(event.target.value)}/><datalist id="vote-page-members">{options.map(name=><option key={name} value={name}/>)}</datalist></label>
    <p className="findans" aria-live="polite">{found&&<><UiMessage id="votepage.find_answer" values={{member:<><a href={insightMemberHref(found.id,language)} lang="">{found.name}</a>, {details}</>,position:found.position?words(found.position):ui.t('votepage.no_vote')}}/>{later?.length?<span className="later"> · <UiMessage id="votepage.later" values={{position:later.map(words).join(', ')}}/></span>:null}</>}</p>
  </div>;
}
function PeopleBlock({entries,language,correctionsMap}:{entries:ReturnType<typeof membersByGroup>;language:string;correctionsMap:Map<string,VotePosition[]>}) {
  const ui=useUiI18n(),words=usePositionWords();
  return <div className="people">{entries.map(entry=><div key={entry.code}><p className="gname" lang={groupLabelLanguage(entry.code,ui)}>{groupName(entry.code,ui)}</p>{entry.positions.map(line=><p key={line.position}><VoteMark position={line.position}/><b>{words(line.position)} {line.people.length}:</b> <Names people={line.people as Row[]} language={language} correctionsMap={correctionsMap}/></p>)}</div>)}</div>;
}
function DifferBlock({entries,language,correctionsMap}:{entries:ReturnType<typeof differingByGroup>;language:string;correctionsMap:Map<string,VotePosition[]>}) {
  const ui=useUiI18n(),words=usePositionWords();
  return <div className="people">{entries.map(entry=><div key={entry.code}>
    <p className="gname"><span lang={groupLabelLanguage(entry.code,ui)}>{groupName(entry.code,ui)}</span>{entry.majority&&<span className="diff-meta"> <UiMessage id="votepage.differs_group_meta" values={{count:entry.count,position:words(entry.majority),majority:entry.majorityCount}}/></span>}</p>
    {entry.count>=3&&entry.countries.length>0&&<p className="diff-countries">{entry.countries.slice(0,5).map((item,index)=><span key={item.code}>{index?' · ':''}<span lang={language}>{countryName(item.code,language)}</span> {item.count}</span>)}</p>}
    {entry.positions.map(line=><p key={line.position}><VoteMark position={line.position}/><b>{words(line.position)} {line.people.length}:</b> <Names people={line.people as Row[]} language={language} correctionsMap={correctionsMap}/></p>)}
  </div>)}</div>;
}
function CorrectionsBlock({rows,language}:{rows:CorrectionRow[];language:string}) {
  const ui=useUiI18n(),words=usePositionWords();
  return <div className="corr">
    <p className="corr-note"><UiMessage id="votepage.corrections.note"/></p>
    <table className="corr-table">
      <thead><tr>
        <th scope="col"><UiMessage id="votepage.corrections.member"/></th>
        <th scope="col"><UiMessage id="votepage.corrections.recorded"/></th>
        <th scope="col" className="corr-arr" aria-hidden="true"/>
        <th scope="col"><UiMessage id="votepage.corrections.intended"/></th>
      </tr></thead>
      <tbody>{rows.map(row=>{
        const meta=[row.group?groupName(row.group,ui):null,row.country?countryName(row.country,language):null].filter(Boolean).join(' · ');
        return <tr key={row.id+':'+row.intended}>
          <th scope="row"><a href={insightMemberHref(row.id,language)} lang="">{row.name||ui.t('insightshared.mep')}</a>{meta&&<span className="corr-sub">{meta}</span>}</th>
          <td className="corr-pos">{row.recordedStatus==='recorded'&&row.recorded?<><VoteMark position={row.recorded}/>{words(row.recorded)}</>:row.recordedStatus==='no_record'?<span className="muted"><UiMessage id="votepage.no_vote"/></span>:<span className="muted" aria-label={ui.t('activityvote.position_unavailable')}>–</span>}</td>
          <td className="corr-arr" aria-hidden="true">→</td>
          <td className="corr-pos"><VoteMark position={row.intended}/>{words(row.intended)}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
// How the member the reader came from voted, right under the page's sentence.
function MemberLine({line,name,language}:{line:MemberVoteLine;name:string;language:string}) {
  const ui=useUiI18n(),who=<span lang="">{name}</span>;
  if(line.state==='no_record')return <p className="member-line"><UiMessage id="votepage.member.no_record" values={{name:who}}/></p>;
  return <p className="member-line"><VoteMark position={line.position}/><b><UiMessage id={line.id} values={{name:who,...(line.position==='abstaining'?{}:{position:ui.t('votepage.member.position.'+line.position)}),...(line.group?{group:<span lang={groupLabelLanguage(line.group,ui)}>{groupName(line.group,ui)}</span>}:{})}}/></b>{line.country&&<> <UiMessage id={'votepage.country.'+line.country.kind+'.'+(!line.country.all?'most':line.country.kind==='delegation'&&line.country.total===2?'both':'all')+'.'+line.country.position} values={{count:line.country.count,total:line.country.total,country:<span lang={language}>{countryName(line.country.code,language)}</span>,...(line.country.group?{group:<span lang={groupLabelLanguage(line.country.group,ui)}>{groupShortLabel(line.country.group,ui)}</span>}:{})}}/></>}</p>;
}
// Every vote on the item, complete, main vote first. The agenda item uses the same rows.
export function ItemVotes({votes,current,mainVoteId,language,mainByLabel=false,member=null}:{votes:DecisionItemVote[];current?:string;mainVoteId:string|null;language:string;mainByLabel?:boolean;member?:string|null}) {
  const ui=useUiI18n();
  const heading=(key:string,count:number)=><h3><UiMessage id={'votepage.section.'+key}/> <small>{count}</small></h3>;
  return <>{itemVoteSections(votes,mainVoteId).map(section=>{
    const counted=section.key==='counted';
    return <div key={section.key}>
      {counted?<TallyHeads heading={heading(section.key,section.votes.length)}/>:<div className="heads static"><span className="main">{heading(section.key,section.votes.length)}</span></div>}
      {section.votes.map(row=>{
        const label=voteRowLabel(row,language,ui,{mainVoteId});
        // A part's page says nothing about the final vote beyond naming it.
        if(mainByLabel&&row.id===mainVoteId)return <VoteRow key={row.id} tight title={<span className="t" lang="">{label}</span>}/>;
        return <VoteRow key={row.id} tight title={row.id===current?<span className="t"><b lang="">{label}</b></span>:<a className="t" lang="" href={voteHref(row.id,language,member)} onClick={dossierLinkClick}>{label}</a>} sub={row.id===current?<UiMessage id="votepage.this_vote"/>:undefined} word={voteOutcomeWord(row,ui)} rejected={row.outcome==='REJECTED'} totals={counted?row.totals:null}/>;
      })}
    </div>;
  })}</>;
}
function NoChart() {
  return <figure className="seats"><p className="seatkey" role="status"><UiMessage id="votepage.seat_chart_unavailable"/></p></figure>;
}

export function VotePage({decisionId,language,onMember,country,onCountry,member=null}:{decisionId:string;language:string;onMember:InsightProps['onMember'];country:string|null;onCountry:(country:string|null)=>void;member?:string|null}) {
  const ui=useUiI18n(),words=usePositionWords();
  const directory=useDirectoryMembers(),displayName=usePersonName();
  const route=decisionVotesRoute(decisionId,language);
  const request=useData<DecisionVotesResponse>(route,{unavailable:'votepage.unavailable'});
  const data=request.data&&validateDecisionVotes(request.data,decisionId) ? request.data : null;
  const vote=data?.decision??null;
  const rows=useMemo<Row[]>(()=>data?decisionVoterRows(data,directory,displayName) as Row[]:[],[data,directory,displayName]);
  const named=rows.length>0;
  const calendar=useData<VotePeriodsResponse>(route?'vote-periods':null,{unavailable:'error.records'});
  const sitting=useMemo(()=>calendar.data&&validateVotePeriods(calendar.data)?calendar.data.weeks.flatMap(week=>week.sittings).find(row=>row.sittingId===decisionId.slice(0,17))??null:null,[calendar.data,decisionId]);
  const chamber=chamberFor(sitting?.location);
  const planState=useData<HemicyclePlan>(named&&(calendar.data||calendar.error)?`hemicycle/${chamber}`:null,{unavailable:'error.unavailable'});
  const plan=planState.data?.chamber===chamber?planState.data:null;
  const seats=useMemo(()=>plan?decodeSeats(plan).filter(seat=>seat.member):[],[plan]);
  const voteCounts=useMemo(()=>[...groupCountsOf(rows)].map(([code,counts])=>[code,counts.total] as [string,number]),[rows]);
  const tableOrder=useMemo(()=>tableGroupOrder(voteCounts,groupCounts(seats)),[voteCounts,seats]);
  const seatOrder=useMemo(()=>planGroupOrder(seats),[seats]);
  const differIds=useMemo(()=>differingVoterIds(rows),[rows]);
  const differing=useMemo(()=>differingByGroup(rows,differIds,tableOrder,member),[rows,differIds,tableOrder,member]);
  const people=useMemo(()=>data?findableMembers(rows,data.noRecord,data,directory,displayName):[],[data,rows,directory,displayName]);
  const [picked,setPicked]=useState<string|null>(null),[dimmed,setDimmed]=useState<string|null>(null);
  const [highlightDiffers,setHighlightDiffers]=useState(false);
  const [chosenCountry,setChosenCountry]=useState<string|null>(null);
  const [chosenGroup,setChosenGroup]=useState<string|null>(null);
  const [chosenPosition,setChosenPosition]=useState<VotePosition|'all'>('all');
  const [membersOpen,setMembersOpen]=useState(false);
  const [votesOpen,setVotesOpen]=useState<boolean|null>(typeof location!=='undefined'&&location.hash==='#votes'?true:null);
  const activeCountry=chosenCountry??country;
  const filtered=useMemo(()=>{
    const positions=Object.fromEntries(votePositionKeys.map(position=>[position,rows.filter(row=>row.position===position)]));
    const groups=new Map(rows.map(row=>[row.id,row.group]));
    const base=panelVoters(positions,{groupOf:(id:string)=>groups.get(String(id))??null,matchesCountry:(code:string|null|undefined)=>matchesCountry(activeCountry,code??''),group:chosenGroup}).rows as Row[];
    return chosenPosition==='all'?base:base.filter(row=>row.position===chosenPosition);
  },[rows,activeCountry,chosenGroup,chosenPosition]);
  const memberEntries=useMemo(()=>membersByGroup(filtered,tableOrder),[filtered,tableOrder]);
  const corrections=useMemo(()=>data?voteCorrections(data,rows,directory,displayName):[],[data,rows,directory,displayName]);
  const correctionsMap=useMemo(()=>correctionsByPerson(corrections),[corrections]);
  const activeCountrySummary=useMemo(()=>named?countrySummary(rows,activeCountry):null,[named,rows,activeCountry]);
  const breaks=useMemo(()=>{
    const rank=new Map(tableOrder.map((code,index)=>[code,index]));
    return delegationsDiffering(rows).sort((a,b)=>countryName(a.country,language).localeCompare(countryName(b.country,language),language)||(rank.get(a.group)??rank.size)-(rank.get(b.group)??rank.size));
  },[rows,tableOrder,language]);
  const loading=Boolean(route&&request.loading&&!data);
  const stripDate=/^MTG-PL-(\d{4}-\d{2}-\d{2})/.exec(decisionId)?.[1]??null;
  const dayBack=stripDate?<StripLink href={sittingHref(decisionId.slice(0,17),language)} onClick={dossierLinkClick} wide={<>‹ {dayDate(stripDate,language)}</>} narrow={<>‹ {shortDate(stripDate,language)}</>}/>:<span/>;
  const memberLine=useMemo(()=>data&&member?memberVoteLine(data,rows,member):null,[data,rows,member]);
  // A name the reply and the directory don't hold reads as a member once the directory is in.
  const memberName=member?data?.people?.[member]?.name??(displayName(member)||(memberLine&&directory.size?ui.t('insightshared.mep'):null)):null;
  const memberBack=member&&memberName?<StripLink href={memberBackHref(dossierBackHref()||(typeof history!=='undefined'?history.state?.dossierOrigin:null),member,language)} onClick={dossierLinkClick} wide={<>‹ <span lang="">{memberName}</span></>} narrow={<>‹ <span lang="">{memberName}</span></>}/>:null;
  const back=memberBack??dayBack;
  const page=(children:React.ReactNode)=><article className="vs vote-page" lang={ui.language} data-vote-page={decisionId} data-vote-pending={loading ? 'true' : undefined}>{children}</article>;
  if(loading)return page(<><PageStrip back={back}/><h1 className="vote-page-placeholder" role="status" tabIndex={-1}><UiMessage id="votepage.loading"/></h1></>);
  if(!data||data.status!=='found'||!vote)return page(<><PageStrip back={back}/><h1 tabIndex={-1}>{!route||data?.coverage==='complete' ? <UiMessage id="votepage.not_found"/> : <UiMessage id="votepage.unavailable"/>}</h1></>);
  const subject=data.subject,agendaItem=subject?.agendaItemIds[0]??null;
  const mainVoteId=data.mainVoteId,siblings=data.siblings;
  const itemTitle=subject?.title ? displayVoteTitle(subject.title) : null,itemLanguage=subject?.titleLanguage??'';
  const sentence=voteSentence(vote,{mainVoteId,procedureReferral:data.procedureReferral,language},ui);
  const {n}=voteNumbers(vote),amendmentPage=Boolean(n)&&vote.id!==mainVoteId,partPage=amendmentPage&&vote.parts.length>0;
  const totals=memberVoteTotals(vote),bar=voteMarginBar(vote);
  const conflicting=data.integrity==='conflicting',hands=vote.ballotStatus==='conducted'&&vote.method==='VOTE_HAND';
  const centre=voteCentre(vote,{mainVoteId,procedureReferral:data.procedureReferral},ui);
  const stepList=partPage?siblings.filter(row=>row.id!==mainVoteId):siblings;
  const steps=voteSteps(stepList,mainVoteId,decisionId),seq=voteSequencePosition(stepList,mainVoteId,decisionId);
  const labelFor=(id:string|null)=>{const row=id?stepList.find(item=>item.id===id):null;return row?voteRowLabel(row,language,ui,{mainVoteId}):undefined;};
  const count=siblings.length;
  const openVotes=(event:React.MouseEvent<HTMLAnchorElement>)=>{event.preventDefault();setVotesOpen(true);requestAnimationFrame(()=>document.getElementById('votes')?.scrollIntoView({block:'start'}));};
  const place=sitting?.location??null;
  const say=<>
    <UiMessage id={sentence.id} values={sentence.values.label?{...sentence.values,label:<span lang="">{sentence.values.label}</span>}:sentence.values}/>{sentence.noNames&&<> <UiMessage id="votepage.no_names"/></>}
  </>;
  const scrollToMembers=()=>{setMembersOpen(true);requestAnimationFrame(()=>{const fold=document.getElementById('members');fold?.scrollIntoView({block:'start'});fold?.querySelector<HTMLElement>('summary')?.focus({preventScroll:true});});};
  const chooseCountry=(next:string|null)=>{if(next===null){clearFilter();return;}setChosenCountry(next);scrollToMembers();};
  const openMembersPosition=(position:VotePosition)=>{setChosenPosition(position);scrollToMembers();};
  const openMembersGroup=(code:string)=>{setChosenGroup(code);scrollToMembers();};
  const clearFilter=()=>{setChosenCountry(null);if(country)onCountry(null);};
  const documents=subject?.documentIds??[];
  const referenceDossier=data.procedureReferral&&!partPage?subject?.procedures[0]??null:null;
  const voteText=<VoteText key={decisionId+':'+language} vote={vote} siblings={siblings} language={language} member={member} amendmentPage={amendmentPage}/>;
  const requesters=vote.rollCallRequesters.filter(row=>row.binding==='exact-decision-was_motivated_by').map(row=>selectLanguageText(row.organizationLabels,language)).filter(label=>label.text);
  return page(<>
    <PageStrip back={back}>
      {count>1&&<>
        <StripLink href={steps.previous?voteHref(steps.previous,language,member):null} onClick={dossierLinkClick} label={ui.t('votepage.previous_vote')} title={labelFor(steps.previous)} wide={<>‹ <UiMessage id="votepage.previous_vote"/></>} narrow="‹"/>
        <StripLink href="#votes" onClick={openVotes} wide={seq?<UiMessage id="votepage.vote_of" values={seq}/>:<UiMessage id="votepage.votes_on_item" values={{count}} counts={{count}}/>} narrow={seq?<UiMessage id="votepage.vote_of_short" values={seq}/>:<UiMessage id="votepage.votes_short" values={{count}} counts={{count}}/>}/>
        <StripLink href={steps.next?voteHref(steps.next,language,member):null} onClick={dossierLinkClick} label={ui.t('votepage.next_vote')} title={labelFor(steps.next)} wide={<><UiMessage id="votepage.next_vote"/> ›</>} narrow="›"/>
      </>}
    </PageStrip>
    {amendmentPage||!itemTitle?<>
      {(amendmentPage&&itemTitle)&&<p className="kicker">{agendaItem?<a lang={itemLanguage} href={agendaItemHref(agendaItem,language)} onClick={dossierLinkClick}>{itemTitle}</a>:<span lang={itemLanguage}>{itemTitle}</span>}<span className="meta">{place?<UiMessage id="votepage.date_place" values={{date:fullDate(vote.date,language),place}}/>:fullDate(vote.date,language)}</span></p>}
      <h1 tabIndex={-1}>{say}</h1>
    </>:<>
      <h1 tabIndex={-1} lang={itemLanguage}>{itemTitle}</h1>
      <p className="say">{say}</p>
    </>}
    {memberLine&&memberName&&<MemberLine line={memberLine} name={memberName} language={language}/>}
    {member&&voteText}
    {named&&<WayLine rows={rows} order={tableOrder}/>}
    {named&&activeCountry&&activeCountrySummary&&<p className="country-line"><b><span lang={language}>{countryName(activeCountry,language)}</span>:</b> <UiMessage id="votepage.country_summary" values={{for:activeCountrySummary.for,against:activeCountrySummary.against,abstaining:activeCountrySummary.abstaining}}/> · <button type="button" className="word" onClick={()=>chooseCountry(activeCountry)}><UiMessage id="votepage.show_meps" values={{members:<UiMessage id="votepage.meps" values={{count:activeCountrySummary.total}} counts={{count:activeCountrySummary.total}}/>}}/></button></p>}
    {!member&&voteText}
    {named&&<div className="split">
      {planState.error&&!plan?<NoChart/>:plan?<Suspense fallback={<figure className="seats"><div className="stage stage-empty"/></figure>}><VoteArc voters={rows} order={seatOrder} word={centre.word} small={centre.small} smallLanguage={centre.smallLanguage} noRecord={data.noRecord?data.noRecord.ids.length:null} picked={picked} marked={member} onPick={setPicked} dimmedGroup={dimmed} highlightIds={highlightDiffers?differIds:null} differsCount={differIds.size} highlightDiffers={highlightDiffers} onToggleDiffers={()=>setHighlightDiffers(value=>!value)} language={language} onMember={onMember?(id:number)=>onMember(id):undefined} positionWord={words}/></Suspense>:<figure className="seats"><div className="stage stage-empty"/></figure>}
      <GroupTable rows={rows} order={tableOrder} totals={totals} official={vote.totals} bar={bar} onDim={setDimmed} onPickPosition={openMembersPosition} onPickGroup={openMembersGroup}/>
      <FindMember people={people} language={language} correctionsMap={correctionsMap} onFound={setPicked}/>
    </div>}
    {!named&&totals&&<><TotalsFigures totals={totals} label={<UiMessage id="votepage.votes_cast" values={{count:totals.total}} counts={{count:totals.total}}/>}/>{bar&&<div className="margin-standalone"><MarginBar bar={bar}/></div>}</>}
    {requesters.length>0&&<p className="note"><UiMessage id="activityvote.roll_call_requested_by_requesters" values={{requesters:requesters.map((label,index)=><span key={index} lang={label.language}>{index>0?', ':''}{label.text}</span>)}}/></p>}
    {data.integrity==='partial'&&named&&<p className="note"><UiMessage id="legislation.the_named_voter_list_differs_from_parliament_s_published_totals.d739ef"/></p>}
    {conflicting&&<p className="note"><UiMessage id="legislation.individual_votes_unavailable.ca5dc2"/></p>}
    {amendmentPage&&<InItsPlace key={'place:'+decisionId+':'+language} vote={vote} siblings={siblings} language={language}/>}
    <div className="frows">
      {differing.length>0&&<FoldRow title={<UiMessage id="votepage.differs"/>} value={<UiMessage id="votepage.meps" values={{count:differIds.size}} counts={{count:differIds.size}}/>}><DifferBlock entries={differing} language={language} correctionsMap={correctionsMap}/></FoldRow>}
      {named&&<FoldRow id="members" title={<UiMessage id="votepage.members"/>} value={rows.length} open={membersOpen} onOpenChange={setMembersOpen}>
        <div className="member-filters">
          <WordSwitch label={ui.t('votepage.members')} value={chosenPosition} onChange={setChosenPosition} options={[{value:'all',label:<UiMessage id="votepage.filter_all"/>},...votePositionKeys.map(position=>({value:position,label:words(position)}))]}/>
          {activeCountry&&<p className="chip"><button type="button" className="word" onClick={clearFilter}><UiMessage id="legislation.meps_elected_in_countryname.9c4b7d" values={{country:<span lang={language}>{countryName(activeCountry,language)}</span>}}/><span aria-hidden="true"> ×</span></button></p>}
          {chosenGroup&&<p className="chip"><button type="button" className="word" onClick={()=>setChosenGroup(null)}><span lang={groupLabelLanguage(chosenGroup,ui)}>{groupName(chosenGroup,ui)}</span><span aria-hidden="true"> ×</span></button></p>}
        </div>
        {memberEntries.length?<PeopleBlock entries={memberEntries} language={language} correctionsMap={correctionsMap}/>:<p className="note"><UiMessage id="textsearch.no_matches"/></p>}
      </FoldRow>}
      {named&&<FoldRow title={<UiMessage id="votepage.countries"/>} value={new Set(rows.flatMap(row=>row.country?[filterCountry(row.country)]:[])).size}>
        <Suspense fallback={<p role="status"><UiMessage id="insightshared.loading"/></p>}><VoteCountries rows={rows} language={language} country={activeCountry} outcome={vote.outcome} onChoose={chooseCountry}/></Suspense>
        {breaks.length>0&&<><h3 className="breaks"><UiMessage id="votegroups.delegations.differs_heading"/></h3><ul className="break-list">{breaks.map(row=><li key={row.group+row.country}><UiMessage id="votegroups.delegation.differs_row" values={{country:<span lang={language}>{countryName(row.country,language)}</span>,group:groupName(row.group,ui),for:row.counts.for,against:row.counts.against,abstaining:row.counts.abstaining,groupFor:row.overall.for,groupAgainst:row.overall.against,groupAbstaining:row.overall.abstaining}}/></li>)}</ul></>}
      </FoldRow>}
      {count>1&&<FoldRow id="votes" title={<UiMessage id="votepage.votes_fold"/>} value={count} open={votesOpen??hands} onOpenChange={setVotesOpen}><ItemVotes votes={siblings} current={decisionId} mainVoteId={mainVoteId} language={language} mainByLabel={partPage} member={member}/></FoldRow>}
      {referenceDossier&&<FoldRow title={<UiMessage id="votepage.the_file"/>} value={referenceDossier.reference}><Suspense fallback={<p role="status"><UiMessage id="insightshared.loading"/></p>}><DossierStatus reference={referenceDossier.reference} language={language}/></Suspense></FoldRow>}
      {partPage&&subject?.procedures.map(procedure=><FoldLink key={procedure.id} title={<UiMessage id="searchreference.dossier"/>} value={procedure.reference} href={dossierHref(procedure.reference,language)} onClick={dossierLinkClick}/>)}
      {corrections.length>0&&<FoldRow title={<UiMessage id="votepage.corrections"/>} value={corrections.length}><CorrectionsBlock rows={corrections} language={language}/></FoldRow>}
      {subject?.debates.map(debate=><FoldLink key={debate.id} title={<UiMessage id="votepage.debate"/>} value={debate.start?<UiMessage id="votepage.date_time" values={{date:shortDate(debate.date,language),time:clockTime(debate.start,language)}}/>:shortDate(debate.date,language)} href={debate.agendaItemId?agendaItemHref(debate.agendaItemId,language):sittingHref(debate.id.slice(0,17),language)} onClick={dossierLinkClick}/>)}
      {!partPage&&documents.length>0&&<FoldRow title={<UiMessage id="votepage.documents"/>} value={documents.length}><ul className="refs">{documents.map(id=><li key={id}>{readableDocument(id)?<a href={publicUrl(readHref({documentId:id,language}))} onClick={dossierLinkClick}>{documentReferenceLabel(id)}</a>:id}</li>)}</ul></FoldRow>}
    </div>
  </>);
}
