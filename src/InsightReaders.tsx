import {publicationRetry} from './publicationRetry';
import {RecordTopics} from './RecordTopics';
import {UiMessage, useUiI18n} from './UiI18nReact';
import {DocumentObjectText} from './DocumentObjectText';
import {DocumentPages} from './DocumentPages';
import {FollowupList} from './QuestionFollowups';
import {QuestionAnswerer} from './QuestionAnswerer';
import {useSpeechTranslation,SpeechTextStatus} from './SpeechTranslation';
import {useDossierReaderState} from './dossierJourney';
import type {SpeechSpeaker} from './legislationContributors.mjs';
import {TextLanguagePicker,TextLanguageFallback,useRetainedText} from './TextLanguagePicker';
import {publicationBody,publicationCoverLogo} from './publication-body.mjs';
import {useEffect,useId,useMemo,useRef} from 'react';
import {FindInText} from './TextSearch';
import {AmendmentTrailLink} from './AmendmentTrailLink';
import {useData} from './data';
import type {PublicationDocument,SpeechDetail,Speech} from './explorerTypes';
import {useSpeechVideo} from './SpeechPlayer';
import {interfaceCopy} from './interfaceCopy';
import {humanDate} from './InsightCharts';
import {transcriptParagraphs,TranscriptText} from './Transcript';
import {InterventionBadges,SpeechContextPanel} from './SpeechInterventions';
import {DocumentNotes,ReferenceScope,ReferenceText,readerTexts} from './References';
import {DocumentParagraphs,clipLinks,usableFormatting} from './DocumentFormatting';
import {Status} from './Status';
import {SpeakerName,SpeakerRoleLine} from './SpeakerIdentity';
import {speakerWithFallbackName} from './speakerPresentation.mjs';

export function QuestionFollowups({id,language,inReader}:{id:string;language:string;inReader?:boolean}) {
  return <FollowupList key={id} id={id} language={language} inReader={inReader}
    renderQuestion={question=><InsightQuestionReader key={question} id={question} language={language} includeAnswers showFollowups={false}/>}/>;
}
export function InsightQuestionReader({id,member,language,heading: headingProp,includeAnswers=false,showFollowups=true}:{id:string;member?:string|null;language:string;heading?:string;includeAnswers?:boolean;showFollowups?:boolean}) {
  const ui = useUiI18n();
const heading = headingProp ?? ui.t("textsearch.question");

  const [selected,setSelected]=useDossierReaderState('question-language:'+id+':'+language,language),readerText=useRef<HTMLDivElement>(null);
  const state=useData<PublicationDocument>(`document/${encodeURIComponent(id)}?${member ? ('member='+member+'&') : ''}lang=${selected}`,{...publicationRetry,unavailable:'error.text'}),text=(state.data?.selectedDocumentId===id) ? state.data.selectedText : null;
  const questionDocument=/^[EPHO]-\d+-\d{4}-\d+(?:-ASW)?$/.test(id);
  const pickerText=useRetainedText(id,text);
  const body=publicationBody(text?.paragraphs||[],id,text?.textLanguage),notePrefix='notes'+useId().replace(/[^A-Za-z0-9_-]/g,'');
  const logo=publicationCoverLogo(text,id,text?.textLanguage);
  const notes=text?.notes||[],anchors=body.exact ? (text?.noteAnchors||[]) : ([]),documentLinks=body.exact ? (text?.documentLinks||[]) : ([]);
  const files=id.endsWith('-ASW') ? (state.data?.answers.find(answer=>answer.id===id)?.files||[]) : (state.data?.files||[]);
  const matchingFiles=files.filter(file=>file.language===(text?.textLanguage||selected)),shownFiles=matchingFiles.length ? matchingFiles : files,download=shownFiles.find(file=>file.format==='PDF')||shownFiles[0];
  const failed=Boolean(state.error||text?.status==='error'||text?.refreshError||state.data&&!text),retryAt=state.retryAt??(text?.nextRetryAt ? Date.parse(text.nextRetryAt) : undefined);
  const message=failed ? ui.t('app.documentStatusUnavailable',{heading}) : ((text?.status==='available') ? ui.t('app.documentStatusLoaded',{heading}) : (state.data ? ui.t('app.documentStatusNoText',{heading}) : null));
  return <section lang={ui.language} className="insight-inline-reader" data-reader-source={id} data-reader-language={selected} data-reader-pending={state.loading ? "true" : undefined} id={'insight-document-'+id+'-'+notePrefix}><RecordTopics id={id} full language={language}/><Status scope={`document:${id}:${member||''}:${selected}`} message={message} pending={state.loading||state.retrying}/><div className="insight-reader-heading"><h3>{heading}</h3>{text?.status==='available'&&<FindInText key={id+':'+selected} label={ui.t('ui.findInHeading',{heading:heading.toLocaleLowerCase(ui.locale)})} target={readerText}/>}</div>{showFollowups&&questionDocument&&<QuestionFollowups id={id.endsWith('-ASW') ? state.data?.id||'' : id} language={language} inReader/>}{pickerText&&<TextLanguagePicker available={pickerText.availableTextLanguages} requested={language} value={text ? text.textLanguage : selected} onChange={setSelected} note={<TextLanguageFallback requested={selected} actual={text?.textLanguage??null} interfaceLanguage={language}/>}/>}{id.endsWith('-ASW')&&<QuestionAnswerer answerer={state.data?.answerer}/>}{/^(?:A|B|RC)-/.test(id)&&<AmendmentTrailLink document={id} language={language}><UiMessage id="app.amendments_to_this_document"/></AmendmentTrailLink>}{!text&&state.loading&&<p role="status"><UiMessage id="dossieractivity.loading_text"/></p>}{failed&&!state.loading&&!state.retrying&&<p>{ui.t("app.text_temporarily_unavailable")}</p>}{(text?.status==='available') ? <ReferenceScope textLanguage={text.textLanguage} texts={readerTexts(body.paragraphs,notes,documentLinks)} notes={notes} notePrefix={notePrefix} language={language} renderQuestion={question=><InsightQuestionReader id={question} language={language} heading={ui.t("batch6.references.referenced.question.112")} includeAnswers/>}><div className="insight-reader-text" ref={readerText} lang={text.textLanguage??''}><DocumentParagraphs texts={body.paragraphs} start={body.start} formatting={usableFormatting(text,text.paragraphs.length)} exactOffsets={body.exact} renderText={(source,paragraph,from,to,final,marks)=><DocumentObjectText logo={logo} text={paragraph} paragraph={source} from={from} to={to} final={final} marks={marks} objects={text.documentObjects||[]} assets={text.imageAssets} sourceUrl={text.sourceUrl} anchors={anchors.filter(anchor=>anchor.paragraph===source)} links={clipLinks(documentLinks.filter(link=>link.paragraph===source),from,to)} notePrefix={notePrefix}/>}/><DocumentNotes assets={text.imageAssets} notes={notes} prefix={notePrefix}/></div></ReferenceScope> : (text&&!failed&&<p><UiMessage id="batch5.dossiervotetext.tsx.24.50"/>{download&&<> <a href={download.url} target="_blank" rel="noreferrer">{download.language ? <UiMessage id="insightreaders.open.format.language" values={{format: download.format, language: download.language.toUpperCase()}}/> : <UiMessage id="insightreaders.open.format" values={{format: download.format}}/>}</a></>}</p>)}{text&&!questionDocument&&<DocumentPages documentId={id} language={text.textLanguage||selected}/>}{text&&<details className="insight-reader-source"><summary><UiMessage id="dossierCard.event.1"/></summary>{body.header.map((paragraph,index)=><p key={index} lang={text.textLanguage??''}>{paragraph}</p>)}{text.translationType==='original'&&<p><UiMessage id="textsearch.original_text"/></p>}{text.sourceUrl&&<a href={text.sourceUrl} target="_blank" rel="noreferrer"><>{(text.sourceFormat||ui.t("dossierCard.event.1"))} ↗</></a>}{shownFiles.filter(file=>file.url!==text.sourceUrl).map(file=><a key={file.url} href={file.url} target="_blank" rel="noreferrer">{file.format}{file.language ? (' · '+file.language.toUpperCase()) : ''} ↗</a>)}</details>}{includeAnswers&&state.data?.answers.map(answer=><InsightQuestionReader key={answer.id} id={answer.id} member={member} language={language} showFollowups={false} heading={ui.t("textsearch.answer")}/>)}{includeAnswers&&state.data&&!failed&&!state.loading&&!state.retrying&&!state.data.answers.length&&<p className="insight-secondary"><UiMessage id="app.no_answer_published"/></p>}</section>;
}
export function InsightSpeechReader({id,language,transcriptLanguage,onSpeakers,highlight,fallbackSpeaker}:{id:string;language:string;transcriptLanguage?:string;highlight?:string|null;fallbackSpeaker?:{id:string;name:string|null};onSpeakers?:(people:(SpeechSpeaker&{name:string})[],speechId?:string)=>void}) {
  const ui = useUiI18n();
  const [selected,setSelected]=useDossierReaderState('speech-language:'+id+':'+language+':'+(transcriptLanguage||''),transcriptLanguage||language),readerText=useRef<HTMLDivElement>(null);
  const translation=useSpeechTranslation(id,selected),state=translation.state,speech=(state.data?.id===id) ? state.data : null,body=state.transcript,text=useMemo(()=>transcriptParagraphs(body?.xml||null).paragraphs,[body?.xml]);
  useEffect(()=>{if(speech?.id===id&&speech.speakers?.length)onSpeakers?.(speech.speakers.map(person=>({...person,role:person.role??null,...(((!person.roleSource) && speech.metadataSource) ? ({roleSource:{speechId:id,date:speech.date,url:speech.metadataSource.url,fetchedAt:speech.metadataSource.fetchedAt}}) : ({}))})),id);},[id,speech,onSpeakers]);
  const mediaSource=useRef<Speech|null>(null);
  if(speech)mediaSource.current=speech;
  // A transcript-language request must not close or retune the current video.
  const video=useSpeechVideo((mediaSource.current?.id===id) ? mediaSource.current : null,language);
  const failed=Boolean(state.error||state.refreshError||speech?.textCache?.refreshError||state.data&&state.data.id!==id),pending=state.loading||state.refreshing;
  const message=failed ? ui.t("insightreaders.speech.temporarily.unavailable") : (body ? (text.length ? ui.t("insightreaders.speech.loaded") : ui.t("batch4.speechinterventions.tsx.transcript.unavailable")) : null);
  return <section lang={ui.language} className="insight-inline-reader" data-reader-source={id} data-reader-language={selected} data-reader-pending={pending ? "true" : undefined}><RecordTopics id={id} full language={language}/><Status scope={`speech:${id}:${selected}`} message={message} pending={pending}/><div className="insight-reader-heading"><h3 lang="">{speech?.speakers?.length ? speech.speakers.map(person=>speakerWithFallbackName(person,fallbackSpeaker,language)).map((person,index)=><span key={person.id}>{index ? ', ' : ''}<SpeakerName person={person} language={language}/></span>) : ui.t("dossieractivity.speech")}</h3></div>{speech?.speakers?.map(person=>speakerWithFallbackName(person,fallbackSpeaker,language)).map(person=><SpeakerRoleLine key={person.id} person={person} language={language} intervention={speech?.intervention} className="insight-secondary"/>)}{speech&&<>{speech.intervention?.type!=='chair'&&<InterventionBadges value={speech.intervention} language={language}/>}<SpeechContextPanel key={id} id={id} language={language} transcriptLanguage={selected}/></>}<div className="explorer-speech-transcript-heading" lang={ui.language}><h4 lang={language}>{interfaceCopy(language).transcript}</h4><div className="explorer-reader-tools">{video.toggle}{text.length>0&&<FindInText key={id+':'+selected} label={ui.t("app.find_in_speech")} target={readerText}/>}</div></div>{video.panel}<TextLanguagePicker available={state.availableTextLanguages} requested={language} value={body?.textLanguage||null} offer={!translation.showingOriginal} onChange={value=>{translation.reset();setSelected(value);}} status={<SpeechTextStatus translation={translation}/>} note={<TextLanguageFallback requested={translation.selected} actual={body?.textLanguage||null} interfaceLanguage={language}/>}/>{translation.originalGap&&<p><UiMessage id="batch4.speechinterventions.tsx.original.text.unavailable"/></p>}{state.loading&&!body&&<p role="status"><UiMessage id="insightreaders.loading.speech"/></p>}{failed&&!pending&&<p>{ui.t("insightreaders.speech.temporarily.unavailable")}</p>}{(text.length>0) ? <div className="insight-reader-text" ref={readerText} lang={body?.textLanguage??''}>{text.map((paragraph,i)=><p key={i}><TranscriptText paragraph={paragraph} highlight={highlight}/></p>)}</div> : (body&&<p><UiMessage id="batch4.speechinterventions.tsx.transcript.unavailable"/></p>)}</section>;
    }
