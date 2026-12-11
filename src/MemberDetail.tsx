import {publicationRetry} from './publicationRetry';
import {TopicBatch,RecordTopics,OfficialTitle} from './RecordTopics';
import {emptyDossierRedirect,agendaTitle} from './topicPresentation.mjs';
import {weekModeRedirect} from './weekAddress.mjs';
import {UiMessage,useUiI18n} from './UiI18nReact';
import {DocumentObjectText} from './DocumentObjectText';
import {DocumentPages} from './DocumentPages';
import {QuestionAnswerer} from './QuestionAnswerer';
import {useSpeechTranslation,SpeechTextStatus} from './SpeechTranslation';
import {ActivityDossierLinks} from './DossierActivity';
import {dossierJourneyRestoring,useDossierReaderState} from './dossierJourney';
import {AvailabilityNote} from './AvailabilityNote';
import {PersonName} from './PersonName';
import {languagePreference} from '../server/language-order.mjs';
import {TextLanguagePicker,TextLanguageFallback,useRetainedText} from './TextLanguagePicker';
import {lazyView} from './lazyView';
import {useExplorerParam} from './explorerUrl';
import {SpeechCloud} from './SpeechCloud';
import {FindInText,TextSearch} from './TextSearch';
import {InterventionBadges,SpeechContextPanel,InterventionStatistics,matchesSpeechCategory,speechCategoriesUi} from './SpeechInterventions';
import type {SpeechCategory} from './SpeechInterventions';
import {SpeakerName,SpeakerRoleLine} from './SpeakerIdentity';
import {publicationBody,publicationCoverLogo,repeatedSubmittedLine} from './publication-body.mjs';
import {CommitteeMemberships} from './CommitteeMemberships';
import {ParliamentaryService} from './ParliamentaryService';
import {ProfileMemberships} from './ProfileMemberships';
import {SaveButton} from './SavedControls';
import {interfaceTerm} from './terms.mjs';
import {QuestionFollowups} from './InsightReaders';
import {FollowupBatch} from './QuestionFollowups';
import {QuestionStatus} from './QuestionStatus';
import {MotionStatuses,MotionOutcome} from './MotionOutcome';
import {Suspense,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type MutableRefObject} from "react";
import {DocumentNotes,ReferenceScope,ReferenceText,readerTexts} from "./References";
import {DocumentParagraphs,clipLinks,usableFormatting,type FormatMark} from "./DocumentFormatting";
import {interfaceCopy} from "./interfaceCopy";
import type {Directory,MemberProfile,Speech,SpeechDetail,JoinedActivityPage,JoinedActivity,DocumentFile,PublicationDocument,CoAuthor,NoteAnchor,DocumentLink} from "./explorerTypes";
import {activitySourceId} from "../server/activity-links.mjs";
import {transcriptParagraphs,TranscriptText} from "./Transcript";
import {transcriptLanguage} from "./transcriptLanguage";
import {useData} from "./data";
import {validateVotePeriods,type VotePeriodsResponse} from "./plenaryPeriods.mjs";
import {useSpeechVideo} from "./SpeechPlayer";
import {AmendmentTrailLink} from './AmendmentTrailLink';
import {Status} from './Status';
import {coAuthorSegments,linkedCoAuthors,coAuthorProfileUrl} from './coAuthors.mjs';
import {selectLanguageText} from './language.mjs';
import {motionJourneyParams} from './motionJourney.mjs';
import type {MemberMotionReaderProps} from './MemberMotionReader';
import {title,date,time,ErrorView} from './appShared';
const MemberMotionReader=lazyView(()=>import('./MemberMotionReader').then(module=>({default:module.MemberMotionReader})));
export function transcript(xml: string | null) {
  if (!xml) return { paragraphs: [], machine: false, error: false };
  const text=transcriptParagraphs(xml);
  return {...text,machine:transcriptLanguage(xml).machine};
}
function Detail({ speech, lang, transcriptLanguage=lang }: { speech: Speech; lang: string;transcriptLanguage?:string }) {
  const ui = useUiI18n();
  const c = interfaceCopy(lang);
  const transcriptText=useRef<HTMLDivElement>(null);
  const [requestedTranscript,setRequestedTranscript]=useState(transcriptLanguage);useEffect(()=>setRequestedTranscript(transcriptLanguage),[transcriptLanguage,speech.id]);
  const translation=useSpeechTranslation(speech.id,requestedTranscript);
  const video=useSpeechVideo(speech,lang);
  const state = translation.state;
  const body=state.transcript;
  const text = useMemo(
    () => transcript(body?.xml ?? null),
    [body?.xml],
  );
  return <div className="explorer-speech-detail" lang={lang} data-reader-source={speech.id} data-reader-language={transcriptLanguage} data-reader-pending={state.loading ? "true" : undefined}>
      <RecordTopics id={speech.id} full language={lang}/><Status scope={`transcript:${speech.id}:${lang}`} pending={state.loading} message={(state.error||!body) ? null : (text.error ? ui.t("app.transcript_could_not_be_read") : (text.paragraphs.length ? ui.t("app.transcript_loaded") : ui.t("batch4.speechinterventions.tsx.transcript.unavailable")))}/>
      {state.data?.speakers?.map(person=><div key={person.id}><strong><SpeakerName person={person} language={lang}/></strong><SpeakerRoleLine person={person} language={lang} intervention={state.data?.intervention} className="insight-secondary"/></div>)}
      {state.data?.intervention?.type!=='chair'&&<InterventionBadges value={state.data?.intervention} language={lang}/>}
      <SpeechContextPanel key={speech.id} id={speech.id} language={lang} transcriptLanguage={transcriptLanguage} preload={Boolean(state.data)&&!state.loading}/>
      <div className="explorer-speech-transcript-heading" lang={ui.language}><h3 lang={lang}>{c.transcript}</h3><div className="explorer-reader-tools">{video.toggle}{text.paragraphs.length>0&&<FindInText key={speech.id+':'+transcriptLanguage} label={ui.t("app.find_in_speech")} target={transcriptText}/>}</div></div>
      {video.panel}
      <TextLanguagePicker available={state.availableTextLanguages} requested={transcriptLanguage} value={body?.textLanguage||null} offer={!translation.showingOriginal} onChange={value=>{translation.reset();setRequestedTranscript(value);}} status={<SpeechTextStatus translation={translation}/>} note={<TextLanguageFallback requested={translation.selected} actual={body?.textLanguage||null} interfaceLanguage={lang}/>}/>
      {translation.originalGap&&<p lang={ui.language}><UiMessage id="batch4.speechinterventions.tsx.original.text.unavailable"/></p>}
      {state.loading && !body && <p role="status" lang={ui.language}><UiMessage id="app.loading_transcript"/></p>}
      {state.error && <ErrorView message={state.error} retry={state.retry} />}
      {body && <>
          
          {text.error ? <p lang={ui.language}><UiMessage id="app.transcript_could_not_be_read"/></p> : (text.paragraphs.length ? <div
              className="explorer-transcript"
              ref={transcriptText}
              lang={body.textLanguage || ""}
            >
              {text.paragraphs.map((p, i) => <p key={i}><TranscriptText paragraph={p}/></p>)}
            </div> : <p lang={ui.language}><UiMessage id="batch4.speechinterventions.tsx.transcript.unavailable"/></p>)}
        </>}
    </div>;
}
// Files follow the interface language, falling back like the reader text.
// Unlabelled files do not establish that the interface language is missing.
function PublicationFiles({ files, lang }: { files: DocumentFile[]; lang: string }) {
  const ui = useUiI18n();
  if (!files.length) return <p lang={ui.language}><UiMessage id="app.no_files_available"/></p>;
  const shown = languagePreference(files.map(f => f.language || "und"),lang)[0];
  return <div className="explorer-publication-files" lang={ui.language}>
    {shown !== lang && shown !== "und" && <small><UiMessage id="speechcloud.not_available_in_this_language.37fcae"/></small>}
    <p>{files.filter(f => (f.language || "und") === shown).map((f,i) => <a key={f.url + i} href={f.url} target="_blank" rel="noreferrer"><span lang="">{f.format}</span> · <span lang={f.language ? "" : ui.language}>{f.language?.toUpperCase() || ui.t("app.language_unavailable")}</span> ↗</a>)}</p>
  </div>;
}
function AuthorMention({text,authors,lang,anchors,links,marks,notePrefix,offset=0,final=true}:{text:string;authors?:CoAuthor[];lang:string;anchors?:NoteAnchor[];links?:DocumentLink[];marks?:FormatMark[];notePrefix?:string;offset?:number;final?:boolean}) {
  const parts=coAuthorSegments(text,authors);let start=offset;
  return <>{parts.map((part,index)=>{const from=start;start+=part.text.length;return part.id ? <a key={index} lang="" className="explorer-author-link" href={coAuthorProfileUrl(lang,part.id)}>{part.text}</a> : (anchors ? <ReferenceText key={index} text={part.text} start={from} final={final&&index===parts.length-1} anchors={anchors} links={links} marks={marks} notePrefix={notePrefix}/> : part.text);})}</>;
}
function CoAuthors({authors,lang,member}:{authors?:CoAuthor[];lang:string;member:number}) {
  const ui = useUiI18n();
  const people=linkedCoAuthors(authors);
  if(!people.length)return null;
  return <details className="explorer-coauthors" lang={ui.language}><summary><UiMessage id={people.some(person=>person.role==='QUESTION_AUTHOR') ? "app.questionAuthors" : "app.mepAuthors"} values={{count:people.length}}/></summary><ul>{people.map(person=><li key={person.id} lang="">{(person.id===member) ? <strong><PersonName id={person.id} label={person.name}/></strong> : <a href={coAuthorProfileUrl(lang,person.id)}><PersonName id={person.id} label={person.name}/></a>}</li>)}</ul></details>;
}
function PublicationText({ sourceId, member, lang, heading, headingDate, shownDate, includeAnswers = false,question, showDownloads = true }: { sourceId: string; member: number; lang: string; heading: string; headingDate?:string|null; shownDate?:string|null; includeAnswers?: boolean;question?:{id:string;title?:string};showDownloads?:boolean }) {
  const ui = useUiI18n();
  const [requestedLanguage,setRequestedLanguage]=useState(lang);useEffect(()=>setRequestedLanguage(lang),[lang,sourceId]);
  const state=useData<PublicationDocument>(`document/${encodeURIComponent(sourceId)}?member=${member}&lang=${requestedLanguage}`,{...publicationRetry,unavailable:'error.text'});
  const text=(state.data?.selectedDocumentId===sourceId) ? state.data.selectedText : null;
  const questionDocument=/^[EPHO]-\d+-\d{4}-\d+(?:-ASW)?$/.test(sourceId);
  const pickerText=useRetainedText(sourceId,text);
  const files=sourceId.endsWith('-ASW') ? (state.data?.answers.find(answer=>answer.id===sourceId)?.files||[]) : (state.data?.files||[]);
  const body=publicationBody(text?.paragraphs||[],sourceId,text?.textLanguage),repeatedDate=repeatedSubmittedLine(body,sourceId,text?.textLanguage,shownDate),notePrefix='notes'+useId().replace(/[^A-Za-z0-9_-]/g,'');
  const logo=publicationCoverLogo(text,sourceId,text?.textLanguage);
  const notes=text?.notes||[],anchors=body.exact ? (text?.noteAnchors||[]) : ([]),documentLinks=body.exact ? (text?.documentLinks||[]) : ([]);
  const failed=Boolean(state.error||text?.status==='error'||text?.refreshError||state.data&&!text),retryAt=state.retryAt??(text?.nextRetryAt ? Date.parse(text.nextRetryAt) : undefined);
  return <section className="explorer-document-text" lang={ui.language} id={'document-'+sourceId}><RecordTopics id={sourceId} full language={lang}/>
    <Status scope={`document:${sourceId}:${member}:${requestedLanguage}`} pending={state.loading||state.retrying} message={failed ? ui.t("app.documentStatusUnavailable", {heading: String(heading)}) : (state.data ? ((text?.status==='available') ? ui.t("app.documentStatusLoaded", {heading: String(heading)}) : ui.t("app.documentStatusNoText", {heading: String(heading)})) : null)}/>
    <div className="explorer-reader-heading"><h3>{headingDate ? <><UiMessage id="batch4.questiontopics.tsx.answer.date" values={{date: <span lang={lang}>{date(headingDate,lang)}</span>}}/></> : heading}</h3>{question&&<a lang="" href={"#document-"+question.id} title={question.title}><span lang={ui.language}><UiMessage id="textsearch.read_question"/></span></a>}</div>
    {questionDocument&&!sourceId.endsWith('-ASW')&&<QuestionFollowups id={sourceId} language={lang} inReader/>}
    {pickerText&&<TextLanguagePicker available={pickerText.availableTextLanguages} requested={lang} value={text ? text.textLanguage : requestedLanguage} onChange={setRequestedLanguage} title={(text?.translationType==='original') ? ui.t("textsearch.original_text") : undefined} note={<TextLanguageFallback requested={requestedLanguage} actual={text?.textLanguage??null} interfaceLanguage={lang}/>}/>}
    {/^(?:A|B|RC)-/.test(sourceId)&&<AmendmentTrailLink document={sourceId} language={lang}><UiMessage id="app.amendments_to_this_document"/></AmendmentTrailLink>}
    {sourceId.endsWith('-ASW')&&<QuestionAnswerer answerer={state.data?.answerer}/>}
    {state.loading&&!text&&<p role="status"><UiMessage id="dossieractivity.loading_text"/></p>}{failed&&!state.loading&&!state.retrying&&<p>{ui.t("app.text_temporarily_unavailable")}</p>}
    {text&&!questionDocument&&<DocumentPages documentId={sourceId} language={text.textLanguage||requestedLanguage}/>}{(text?.status==='available') ? <ReferenceScope texts={readerTexts(body.paragraphs,notes,documentLinks)} notes={notes} notePrefix={notePrefix} language={lang} textLanguage={text.textLanguage} renderQuestion={question=><PublicationText sourceId={question} member={member} lang={lang} heading={ui.t("batch6.references.referenced.question.112")} includeAnswers showDownloads={showDownloads}/>}><div className="explorer-transcript" lang={text.textLanguage||""}><DocumentParagraphs texts={body.paragraphs} start={body.start} renderParagraph={(source,paragraph)=>(source===repeatedDate) ? null : paragraph} formatting={usableFormatting(text,text.paragraphs.length)} exactOffsets={body.exact} renderText={(source,paragraph,from,to,final,marks)=><DocumentObjectText logo={logo} text={paragraph} paragraph={source} from={from} to={to} final={final} marks={marks} objects={text.documentObjects||[]} assets={text.imageAssets} sourceUrl={text.sourceUrl} anchors={anchors.filter(anchor=>anchor.paragraph===source)} links={clipLinks(documentLinks.filter(link=>link.paragraph===source),from,to)} notePrefix={notePrefix} renderText={(a,b,last)=><AuthorMention text={paragraph.slice(a,b)} offset={a} final={last} authors={state.data?.coAuthors} lang={lang} anchors={anchors.filter(anchor=>anchor.paragraph===source)} links={clipLinks(documentLinks.filter(link=>link.paragraph===source),a,b)} marks={marks} notePrefix={notePrefix}/>}/>}/><DocumentNotes assets={text.imageAssets} notes={notes} prefix={notePrefix}/></div></ReferenceScope> : (text&&!failed&&<p><UiMessage id="batch5.dossiervotetext.tsx.24.50"/></p>)}
    {text&&<>{!sourceId.endsWith('-ASW')&&<CoAuthors authors={state.data?.coAuthors} lang={lang} member={member}/>}{showDownloads&&!questionDocument&&<details className="explorer-reader-download"><summary><UiMessage id="app.document_download"/></summary>{body.header.map((paragraph,index)=><p lang={text.textLanguage||""} key={index}><AuthorMention text={paragraph} authors={state.data?.coAuthors} lang={lang}/></p>)}<PublicationFiles files={files} lang={lang}/></details>}</>}
    {includeAnswers&&state.data?.answers.map(answer=><PublicationText key={answer.id} sourceId={answer.id} member={member} lang={lang} heading={answer.date ? ui.t("batch4.questiontopics.tsx.answer.date", {date: String(date(answer.date,lang))}) : ui.t("textsearch.answer")} headingDate={answer.date} showDownloads={showDownloads}/>)}
    {includeAnswers&&state.data&&!failed&&!state.loading&&!state.retrying&&!state.data.answers.length&&<p><UiMessage id="app.no_answer_published"/></p>}
  </section>;
}
function JoinedDetails({ item, lang, member, memberName, motionQuery, onMotionChange, showDownloads = true }: { item: JoinedActivity; lang: string; member: number; memberName?:string; motionQuery:URLSearchParams; onMotionChange:MemberMotionReaderProps['onJourneyChange']; showDownloads?:boolean }) {
  const ui = useUiI18n();
  const hasText=item.category==='written-questions' || item.category==='oral-questions' || item.recordKind==='answer';
  const motion=/^(?:B|RC)-10-\d{4}-\d{4,6}$/.test(item.sourceId);
  const [documentOpen,setDocumentOpen]=useDossierReaderState('activity-document:'+item.sourceId,false);
  const document=useData<PublicationDocument>((((item.recordKind!=='speech') && (!hasText)) && (!motion||documentOpen)) ? (`document/${item.sourceId}?member=${member}&lang=${lang}`) : null,{...publicationRetry,unavailable:'error.text'});
  const roles: Record<string,string> = {AUTHOR:ui.t("insightshared.author"),QUESTION_AUTHOR:ui.t("app.author_of_the_question"),RAPPORTEUR:ui.t("insightshared.rapporteur"),RAPPORTEUR_SHADOW:ui.t("insightshared.shadow_rapporteur"),RAPPORTEUR_OPINION:ui.t("insightshared.opinion_rapporteur"),RAPPORTEUR_SHADOW_OPINION:ui.t("insightshared.shadow_opinion_rapporteur"),SPEAKER:ui.t("app.plenary_contribution")};
  const stage=(item.provenance.stage==='RDG1') ? interfaceTerm('first-reading',lang) : ((item.provenance.stage==='RDG2') ? interfaceTerm('second-reading',lang) : ({text:item.provenance.stage,language:''}));
  if (item.recordKind === "speech") return <><ActivityDossierLinks procedureIds={item.procedureIds} person={member} language={lang}/><Detail speech={{id:item.sourceId,date:item.date,start:item.start || null,end:item.end || null,titles:item.titles || {},kind:item.speechKind || "PLENARY_DEBATE_SPEECH",reference:item.reference,originalLanguages:item.originalLanguages || [],participants:[],websiteUrl:item.websiteUrl || null,websiteLanguage:item.websiteLanguage || null}} lang={lang} /></>;
  return <div className="explorer-speech-detail" lang={lang} data-reader-pending={document.loading ? "true" : undefined}>
    <ActivityDossierLinks procedureIds={item.procedureIds} person={member} language={lang}/>
    {!hasText&&<p lang={ui.language}><strong lang={roles[item.provenance.role] ? ui.language : ""}>{(item.relatedJointMotions?.length && (item.provenance.role==="AUTHOR")) ? ui.t("app.author_of_the_original_motion") : (roles[item.provenance.role] || item.provenance.role)}</strong>{item.provenance.stage ? <> · <span lang={stage.language}>{stage.text}</span></> : ""}</p>}
    {!hasText&&<span lang={ui.language}><AmendmentTrailLink document={item.sourceId} language={lang}><UiMessage id="app.amendments_to_this_document"/></AmendmentTrailLink></span>}
    <MotionOutcome outcome={item.resolutionOutcome} related={item.relatedJointMotions} reference={item.reference} sourceId={item.sourceId} language={lang} memberId={member} memberName={memberName}/>
    {motion&&<Suspense fallback={<p data-motion-pending="true" role="status" lang={ui.language}><UiMessage id="app.loading_motion_reader"/></p>}>
      <MemberMotionReader activity={item} memberId={member} memberName={memberName} language={lang} query={motionQuery} onJourneyChange={onMotionChange}/>
    </Suspense>}
    {(item.category==='written-questions' || item.category==='oral-questions' || item.recordKind==='answer') && <>
      {item.recordKind!=='answer'&&<SaveButton language={lang} item={{kind:'question',id:item.sourceId,title:item.title,titleLanguage:item.titleLanguage,memberId:String(member),date:item.date,baseline:item.answerIds ? ({answerIds:item.answerIds}) : undefined}}/>}
      <PublicationText sourceId={item.sourceId} member={member} lang={lang} shownDate={(item.recordKind==='answer') ? null : item.date} heading={(item.recordKind==='answer') ? ui.t("textsearch.answer") : ui.t("textsearch.question")} includeAnswers={item.recordKind!=='answer'} question={((item.recordKind==='answer') && item.relatedQuestionId) ? ({id:item.relatedQuestionId,title:item.relatedQuestionTitle}) : undefined} showDownloads={showDownloads} />
      {item.recordKind==='answer' && item.relatedQuestionId && <PublicationText sourceId={item.relatedQuestionId} member={member} lang={lang} heading={ui.t("app.linked_question")} showDownloads={showDownloads} />}
    </>}
    {!hasText && (motion ? <details className="explorer-reader-download" lang={ui.language} onToggle={event=>setDocumentOpen(event.currentTarget.open)}><summary>{item.relatedJointMotions?.length ? <UiMessage id="app.original_motion_document_and_authors"/> : <UiMessage id="app.document_and_authors"/>}</summary>
      {document.loading&&<p role="status"><UiMessage id="app.loading_document_details"/></p>}
      {document.error&&<ErrorView message={document.error} retry={document.retry}/>}
      <CoAuthors authors={document.data?.coAuthors} lang={lang} member={member}/>
      <PublicationFiles files={item.files} lang={lang}/>
    </details> : <section lang={ui.language} aria-label={item.relatedJointMotions?.length ? ui.t("app.original_motion_document") : ui.t("dossierCard.event.1")}>
      {!!item.relatedJointMotions?.length && <h3><UiMessage id="app.original_motion_document"/></h3>}
      <CoAuthors authors={document.data?.coAuthors} lang={lang} member={member}/>
      <PublicationFiles files={item.files} lang={lang}/>
    </section>)}

  </div>;
}
function LinkedActivityFallback({ sourceId, member, lang, complete, showDownloads = true }: { sourceId: string | null; member: number; lang: string; complete: boolean; showDownloads?:boolean }) {
  const ui = useUiI18n();
  const [check, setCheck] = useState(false);
  const speech=Boolean(sourceId?.startsWith("MTG-PL-"));
  const document=useData<PublicationDocument>(((check && sourceId) && (!speech)) ? (`document/${sourceId}?member=${member}&lang=${lang}`) : null,{...publicationRetry,unavailable:'error.text'});
  const contribution=useData<SpeechDetail>(((check && sourceId) && speech) ? (`speech/${sourceId}?lang=${lang}`) : null,{unavailable:'error.speech'});
  const answer=document.data?.answers.find(item=>item.id===sourceId);
  const matched=answer || ((document.data?.id===sourceId) ? document.data : null);
  const authored=document.data?.roles.includes("AUTHOR");
  const speechAuthor=contribution.data?.participants.includes(String(member));
  const matchedTitle=selectLanguageText(matched?.titles,lang,matched?.id||'', '');
  return <aside className="explorer-notice" lang={ui.language}>
    <Status scope={`linked:${sourceId}:${member}:${lang}:${check}`} pending={document.loading||contribution.loading} message={(document.error||contribution.error) ? null : ((!check) ? ((!sourceId) ? ui.t("app.link_not_recognised") : (complete ? ui.t("app.not_in_this_mep_s_activity") : ui.t("app.not_loaded_yet"))) : ((document.data && (!matched)) ? ui.t("app.linked_item_unavailable") : ((matched||contribution.data) ? ui.t("app.linked_item_loaded") : null)))}/>
    <strong><UiMessage id="app.linkedActivity" values={{identifier: <span lang={sourceId ? "" : ui.language}>{sourceId || ui.t("app.identifier_not_recognised")}</span>}}/></strong>
    <p>{(!sourceId) ? ui.t("app.link_not_recognised") : (complete ? ui.t("app.not_in_this_mep_s_activity") : ui.t("app.not_loaded_yet"))}</p>
    {sourceId && !check && <button onClick={() => setCheck(true)}><UiMessage id="app.look_it_up"/></button>}
    {(document.loading || contribution.loading) && <p role="status"><UiMessage id="insightshared.loading"/></p>}
    {document.error && <ErrorView message={document.error} retry={document.retry} />}
    {contribution.error && <ErrorView message={contribution.error} retry={contribution.retry} />}
    {matched && <>
      <h3 lang={matchedTitle.language}>{matchedTitle.text}</h3>
      {matched.date && <p><span lang={lang}>{date(matched.date,lang)}</span>{answer ? (' · '+ui.t('textsearch.answer')) : ""}</p>}
      {(answer && authored) ? <p><UiMessage id="app.answer_to_this_mep_s_question"/></p> : (document.data!.roles.length ? <p><UiMessage id="app.linkedRoles" values={{roles: <span lang="">{document.data!.roles.join(", ")}</span>}}/></p> : <p><UiMessage id="app.not_linked_to_this_mep"/></p>)}
      <PublicationText sourceId={sourceId!} member={member} lang={lang} heading={answer ? ui.t("textsearch.answer") : (/^[EPO]-/.test(sourceId!) ? ui.t("textsearch.question") : ui.t("batch6.documentcontextreader.document.text.37"))} includeAnswers={!answer && /^[EPO]-/.test(sourceId!)} showDownloads={showDownloads} />
      {answer && document.data!.id!==sourceId && <PublicationText sourceId={document.data!.id} member={member} lang={lang} heading={ui.t("app.linked_question")} showDownloads={showDownloads} />}
      {showDownloads&&<PublicationFiles files={matched.files} lang={lang} />}
    </>}
    {document.data && !matched && <p><UiMessage id="app.linked_item_unavailable"/></p>}
    {contribution.data && <>{!speechAuthor&&<p><UiMessage id="app.not_linked_to_this_mep"/></p>}<Detail speech={contribution.data} lang={lang} /></>}
  </aside>;
}
export function FollowingActivityDetail({member,sourceId,lang,profileHref,onOpenProfile}:{member:number|string;sourceId:string;lang:string;profileHref:string;onOpenProfile:()=>void}) {
  const ui = useUiI18n();
  const state=useData<JoinedActivityPage>(`latest-activities/${member}?lang=${lang}&limit=1&source-id=${encodeURIComponent(sourceId)}`,{unavailable:'error.activity'});
  const selected=state.data?.selectedItems.find(item=>item.sourceId===sourceId);
  const showDownloads=!/^[EPHO]-10-\d{4}-\d{6}(?:-ASW)?$/.test(sourceId);
  const scope=JSON.stringify([member,sourceId,lang]);
  const [motion,setMotion]=useState(()=>({scope,query:new URLSearchParams()}));
  const motionQuery=(motion.scope===scope) ? motion.query : (new URLSearchParams());
  const onMotionChange:MemberMotionReaderProps['onJourneyChange']=(binding,next)=>{
    const query=motionJourneyParams(binding,next, ui);query.set('member',String(member));
    setMotion({scope,query});
  };
  return <section lang={ui.language}>
    <Status scope={`following-detail:${scope}`} pending={state.loading} message={state.error ? ui.t("app.activity_temporarily_unavailable") : (selected ? ui.t("app.activity_loaded") : (state.data ? ui.t("app.this_activity_is_unavailable") : null))}/>
    {state.loading&&!selected&&<p role="status"><UiMessage id="insightshared.loading"/></p>}
    {state.error&&<ErrorView message={state.error} retry={state.retry}/>}
    {selected ? <JoinedDetails key={`${scope}:${selected.id}`} item={selected} member={Number(member)} lang={lang} motionQuery={motionQuery} onMotionChange={onMotionChange} showDownloads={showDownloads}/> : (!state.loading&&state.data&&<LinkedActivityFallback key={scope} sourceId={sourceId} member={Number(member)} lang={lang} complete={state.data.cache.complete} showDownloads={showDownloads}/>)}
    {!selected&&(!state.loading||state.retrying)&&<p><a href={profileHref} onClick={event=>{
      if(event.defaultPrevented||event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return;
      event.preventDefault();onOpenProfile();
    }}><UiMessage id="app.open_in_profile"/></a></p>}
  </section>;
}
function Activities({ id, lang, memberName, initialActivity, onOpen, category, onCategory, offset, onOffset, motionQuery, onMotionChange, preserveScroll }: { id: number; lang: string; memberName?:string; initialActivity: string | null; onOpen: (id: string | null,options?:{replace?:boolean}) => void; category: string; onCategory: (category: string) => void; offset:number; onOffset:(offset:number)=>void; motionQuery:URLSearchParams; onMotionChange:MemberMotionReaderProps['onJourneyChange']; preserveScroll:boolean }) {
  const ui = useUiI18n();
  const [categoriesOpen,setCategoriesOpen]=useState(false);
  const resultsHeading=useRef<HTMLHeadingElement>(null);
  const moveToResults=useRef(false);
  const lastPage=useRef<{member:number;data:JoinedActivityPage} | null>(null);
  const revealed=useRef<string|null>(null);
  const open=initialActivity;
  const sourceId=activitySourceId(open);
  const c=interfaceCopy(lang);
  const state=useData<JoinedActivityPage>(`latest-activities/${id}?lang=${lang}&limit=10&offset=${offset}${category ? (`&category=${encodeURIComponent(category)}`) : ""}`,{unavailable:'error.activity'});
  if(state.data)lastPage.current={member:id,data:state.data};
  const page=state.data || ((lastPage.current?.member===id) ? lastPage.current.data : null);
  const visibleSelection = state.data?.items.some(item => item.sourceId === sourceId);
  const pinned=useData<JoinedActivityPage>(((sourceId && state.data) && (!visibleSelection)) ? (`latest-activities/${id}?lang=${lang}&limit=10&source-id=${encodeURIComponent(sourceId)}`) : null,{unavailable:'error.activity'});
  const selectedItems = pinned.data?.selectedItems || [];
  const items=state.data ? ([...selectedItems.filter(selected=>!state.data!.items.some(item=>item.id===selected.id)),...state.data.items]) : ([]);
  const isOpen=(item:JoinedActivity)=>open===`${item.category}:${item.sourceId}` || sourceId===item.sourceId && !open?.includes(":");
  useEffect(()=>{
    if(open && !open.includes(":") && selectedItems.length===1){
      const selected=selectedItems[0];onOpen(`${selected.category}:${selected.sourceId}`,{replace:true});
    }
  },[open,pinned.data,onOpen]);
  useEffect(()=>{
    if(!open){revealed.current=null;return;}
    const selected=items.find(isOpen);
    if(!selected)return;
    const key=String(id)+':'+selected.id;
    if(revealed.current===key)return;
    revealed.current=key;
    if(!preserveScroll)document.getElementById(`publication-${selected.id}`)?.scrollIntoView({block:"nearest"});
  },[id,open,state.data,pinned.data,preserveScroll]);
  useEffect(()=>{
    if(!moveToResults.current)return;
    moveToResults.current=false;
    resultsHeading.current?.focus({preventScroll:true});
    resultsHeading.current?.scrollIntoView({block:"start"});
  },[category,categoriesOpen,offset]);
  const choose=(value:string)=>{moveToResults.current=true;setCategoriesOpen(false);onCategory(value);onOffset(0);onOpen(null);};
  const coverage=category ? page?.categoryCoverage[category] : null;
  const selectedLabel=category ? (page?.categories[category] || category) : ui.t("app.all_activities");
  return <section className="explorer-activities" lang={ui.language} data-activities-pending={(state.loading&&!state.data||open&&pinned.loading&&!items.some(isOpen)) ? 'true' : undefined}>
    <div className="explorer-section-title"><h2 lang={lang}>{c.activities}</h2>
    <TextSearch prefix="mep-activity-fts" label={ui.t("app.search_this_mep_s_text")} language={lang} member={id} kinds={['speech','question','answer']} from="2024-07-16"/></div>
    {page && <>
      <div className="explorer-category-selection">
        <button aria-expanded={categoriesOpen} aria-controls="activity-categories" onClick={()=>setCategoriesOpen(value=>!value)}>{categoriesOpen ? <UiMessage id="app.close_categories"/> : <UiMessage id="app.change_category"/>}</button>
      </div>
      {categoriesOpen && <nav id="activity-categories" className="explorer-category-groups" aria-label={ui.t("app.parliamentary_activity_categories")}>
        <button className={(!category) ? "selected" : ""} aria-pressed={!category} onClick={()=>choose("")}><UiMessage id="app.all_activities"/></button>
        {page.categoryGroups.map(group=><section key={group.label}><h3>{group.label}</h3>{group.categories.map(key=>{
          const status=page.categoryCoverage[key];
          const count=(status.status === "source-not-verified") ? ui.t("grouplabels.ts.unavailable") : (`${status.indexedCount}`);
          return <button key={key} className={(category===key) ? "selected" : ""} aria-pressed={category===key} onClick={()=>choose(key)}><span>{page.categories[key]}</span><small>{count}</small></button>;
        })}</section>)}
      </nav>}
    </>}
    <h3 ref={resultsHeading} tabIndex={-1} className="explorer-activity-results-title">{selectedLabel}{(state.data && (coverage?.status!=="source-not-verified")) ? (` · ${state.data.indexedTotal}`) : ""}</h3>
    {page&&coverage?.status!=='source-not-verified'&&<AvailabilityNote showGaps={false} sources={page.availability} language={lang}/>}
    {state.loading && !state.data && <p role="status"><UiMessage id="insightshared.loading"/></p>}
    {state.error && <ErrorView message={state.error} retry={state.retry} />}
    {page && <>
      {coverage?.status === "source-not-verified" && <p className="explorer-notice"><UiMessage id="error.activity"/></p>}
      {coverage?.status === "incomplete-joins" && <p className="explorer-notice"><UiMessage id="availabilitynote.partial"/></p>}
      {!state.loading && state.data && !state.data.items.length && coverage?.status !== "source-not-verified" && <p><UiMessage id="app.no_activities_in_this_selection"/></p>}
      {open && pinned.loading && !items.some(isOpen) && <p role="status"><UiMessage id="insightshared.loading"/></p>}
      {open && pinned.error && <ErrorView message={pinned.error} retry={pinned.retry} />}
      {open && state.data && !pinned.loading && !items.some(isOpen) && <LinkedActivityFallback key={sourceId} sourceId={sourceId} member={id} lang={lang} complete={page.cache.complete} />}
      <FollowupBatch ids={items.map(item=>item.sourceId)} language={lang}>
      <TopicBatch ids={items.map(item=>item.sourceId)} language={lang}>{items.map(item=>{
        const key=`${item.category}:${item.sourceId}`;
        return <article className="explorer-speech" id={`publication-${item.id}`} key={key}><RecordTopics id={item.sourceId}/>
          <button className="explorer-speech-toggle" aria-expanded={isOpen(item)} onClick={()=>{const next=isOpen(item) ? null : key;onOpen(next);}}><span><small><span><>{((item.recordKind === "answer") ? ui.t("textsearch.answer") : ((item.category === "written-questions") ? ui.t("batch4.questiontopics.tsx.written.question") : ((item.category === "oral-questions") ? ui.t("batch4.questiontopics.tsx.oral.question") : item.categoryLabel)))} · {<time lang={lang} dateTime={item.date}>{date(item.date,lang)}</time>}</></span></small><strong lang={item.titleLanguage||""}><OfficialTitle title={item.title} language={item.titleLanguage} agenda={item.recordKind==='speech'}/></strong>{item.recordKind!=="answer"&&item.answerStatus&&<QuestionStatus answered={item.answerStatus==="answered"}/>} {item.resolutionOutcome&&<MotionStatuses outcome={item.resolutionOutcome} related={item.relatedJointMotions} sourceId={item.sourceId}/>}</span><b aria-hidden="true">{isOpen(item) ? "−" : "+"}</b></button>

          {item.recordKind!=='answer'&&<QuestionFollowups id={item.sourceId} language={lang}/>}
          {!isOpen(item)&&item.provenance.role.startsWith('RAPPORTEUR')&&<ActivityDossierLinks procedureIds={item.procedureIds} person={id} language={lang}/>}
          {isOpen(item) && <JoinedDetails item={item} lang={lang} member={id} memberName={memberName} motionQuery={motionQuery} onMotionChange={onMotionChange} />}
        </article>;
      })}</TopicBatch>
      </FollowupBatch>
      {state.data && <div className="explorer-category-top">{offset>0 && <button onClick={()=>{moveToResults.current=true;onOffset(Math.max(0,offset-10));onOpen(null);}}><UiMessage id="textsearch.previous"/></button>}{state.data.nextOffset!==null && <button onClick={()=>{moveToResults.current=true;onOffset(state.data!.nextOffset!);onOpen(null);}}><UiMessage id="app.next_10"/></button>}</div>}
      {page.cache.lastSuccessfulRefresh&&<p className="explorer-source-join"><UiMessage id="outsidevoices.updated_tolocaledatestring.62ed42" values={{date:<span lang={lang}>{date(page.cache.lastSuccessfulRefresh,lang)}</span>}}/></p>}
    </>}
    {open && state.error && !state.data && <LinkedActivityFallback key={sourceId} sourceId={sourceId} member={id} lang={lang} complete={false} />}
  </section>;
}
function speechSummary(item: JoinedActivity): Speech {
  return {id:item.sourceId,date:item.date,start:item.start || null,end:item.end || null,titles:item.titles || {},kind:item.speechKind || "PLENARY_DEBATE_SPEECH",reference:item.reference,originalLanguages:item.originalLanguages || [],participants:[],websiteUrl:item.websiteUrl || null,websiteLanguage:item.websiteLanguage || null};
}
function revealSpeech(target: HTMLElement) {
  const scroller=target.closest<HTMLElement>('.explorer');
  if(!scroller)return;
  const margin=Number.parseFloat(getComputedStyle(target).scrollMarginTop)||0;
  const top=scroller.scrollTop+target.getBoundingClientRect().top-scroller.getBoundingClientRect().top-scroller.clientTop-margin;
  scroller.scrollTo({top});
}
export type SpeechOrigin={key:string;owner:Element|null};
function Speeches({ id, lang, initialSpeech, onOpen, origin }: { id:number;lang:string;initialSpeech:string|null;onOpen:(id:string|null)=>void;origin?:MutableRefObject<SpeechOrigin|null> }) {
  const ui = useUiI18n();
  const c=interfaceCopy(lang);
  const calendar=useData<VotePeriodsResponse>('vote-periods',{unavailable:'error.records'});
  const sittingLocations=new Map(validateVotePeriods(calendar.data) ? calendar.data.weeks.flatMap(week=>week.sittings.map(sitting=>[sitting.sittingId,sitting.location] as const)) : []);
  const [offset,setOffset]=useState(0),[speechLanguage,setSpeechLanguage]=useState<string|null>(null);
  const [enrichedSpeeches,setEnrichedSpeeches]=useState<Speech[]>([]);
  const [speechSearchActive,setSpeechSearchActive]=useState(false);
  const [speechSearchReset,setSpeechSearchReset]=useState(0);
  const [statisticsStatus,setStatisticsStatus]=useState<'loading'|'ready'|'unavailable'>('loading');
  const speechSearchInput=useRef<HTMLInputElement>(null);
  const resetSpeechSearch=useRef<(()=>void)|null>(null);
  const [,setSpeechSearch]=useExplorerParam<string>('mep-speech-fts-search','');
  const [,setSpeechSearchRead]=useExplorerParam<string>('mep-speech-fts-read','');
  const [category,setCategory]=useExplorerParam<string>('mep-speech-category','',speechCategoriesUi(ui).map(([key])=>key));
  const [categoryOffset,setCategoryOffset]=useState(0);
  const filtered=category ? enrichedSpeeches.filter(speech=>matchesSpeechCategory(speech,category as SpeechCategory)) : null;
  const lastCategoryOffset=Math.max(0,Math.ceil((filtered?.length||0)/10)-1)*10;
  const filteredOffset=Math.min(categoryOffset,lastCategoryOffset);
  const filterHeading=useRef<HTMLHeadingElement>(null),revealFilter=useRef(false);
  const filterHref=(value:SpeechCategory)=>{const url=new URL(location.href);url.searchParams.set('mep-speech-category',value);url.searchParams.delete('speech');url.hash='speech-filter-results-'+id;return url.href;};
  const selectCategory=(value:SpeechCategory)=>{revealFilter.current=true;filterHeading.current?.focus({preventScroll:true});if(filterHeading.current)revealSpeech(filterHeading.current);setCategoryOffset(0);setCategory(value);setSpeechLanguage(null);onOpen(null);};
  useEffect(()=>{setCategoryOffset(0);},[category]);
  useEffect(()=>{setCategoryOffset(value=>Math.min(value,lastCategoryOffset));},[lastCategoryOffset]);
  useEffect(()=>{if(!category||!initialSpeech)return;const index=enrichedSpeeches.filter(speech=>matchesSpeechCategory(speech,category as SpeechCategory)).findIndex(speech=>speech.id===initialSpeech);if(index>=0)setCategoryOffset(Math.floor(index/10)*10);},[category,initialSpeech,enrichedSpeeches]);
  useEffect(()=>{if(revealFilter.current){revealFilter.current=false;filterHeading.current?.focus({preventScroll:true});if(filterHeading.current)revealSpeech(filterHeading.current);}},[category,categoryOffset]);
  const focusedSpeech=useRef<string|null>(null);
  const resultsHeading=useRef<HTMLHeadingElement>(null);
  // App captures the origin before the lazy boundary; a standalone mount tracks its own.
  const ownOrigin=useRef<SpeechOrigin|null>(null),speechOrigin=origin??ownOrigin;
  useLayoutEffect(()=>{
    if(origin)return;
    const intent=initialSpeech ? ({key:id+':'+initialSpeech,owner:document.activeElement}) : null;
    speechOrigin.current=intent;
    const cancel=(event:FocusEvent)=>{if(event.target!==speechOrigin.current?.owner)speechOrigin.current=null;};
    document.addEventListener('focusin',cancel);
    return()=>{document.removeEventListener('focusin',cancel);speechOrigin.current=null;};
  },[id,initialSpeech,origin]);
  const state=useData<JoinedActivityPage>(`latest-activities/${id}?lang=${lang}&limit=10&offset=${offset}&category=plenary-contributions`,{unavailable:'error.contributions'});
  const pinned=useData<JoinedActivityPage>(((initialSpeech && state.data) && (!state.data.items.some(item=>item.sourceId===initialSpeech))) ? (`latest-activities/${id}?lang=${lang}&limit=10&category=plenary-contributions&source-id=${encodeURIComponent(initialSpeech)}`) : null,{unavailable:'error.contributions'});
  useEffect(()=>{setOffset(0);setSpeechLanguage(null);},[id,lang]);
  useEffect(()=>{setEnrichedSpeeches([]);},[id]);
  const items=state.data ? [...(pinned.data?.selectedItems || []).filter(item=>!state.data!.items.some(row=>row.id===item.id)),...state.data.items].filter(item=>item.recordKind==='speech') : ([]);
  const changePage=(next:number)=>{
    const heading=resultsHeading.current;
    heading?.focus({preventScroll:true});
    heading?.scrollIntoView({block:'start'});
    setOffset(next);onOpen(null);
  };
  useEffect(()=>{if(!initialSpeech){focusedSpeech.current=null;return;}if(speechSearchActive)return;const key=id+':'+initialSpeech;if(focusedSpeech.current===key)return;const target=document.getElementById('speech-'+initialSpeech);if(!target)return;const origin=speechOrigin.current,active=document.activeElement;if(origin?.key===key&&(active===origin.owner||active===document.body&&!origin.owner?.isConnected)){revealSpeech(target);target.querySelector<HTMLButtonElement>('.explorer-speech-toggle')?.focus({preventScroll:true});}focusedSpeech.current=key;},[id,initialSpeech,state.data,pinned.data,enrichedSpeeches,category,categoryOffset,speechSearchActive,speechSearchReset]);
  return <section lang={lang}>
    <div className="explorer-section-title"><h2 lang={lang} ref={resultsHeading} id={'speech-results-'+id} tabIndex={-1}>{c.speeches}</h2></div>
    <InterventionStatistics key={'statistics:'+id} member={id} onItems={setEnrichedSpeeches} onStatus={setStatisticsStatus} filter={{selected:category,href:filterHref,select:selectCategory}}/>
    <SpeechCloud key={'cloud:'+id} member={id} interfaceLanguage={lang} onSpeech={(speech,language)=>{focusedSpeech.current=null;speechOrigin.current={key:id+':'+speech,owner:document.activeElement};resetSpeechSearch.current?.();setSpeechSearchReset(value=>value+1);setSpeechSearch('');setSpeechSearchRead('');setCategory('');setSpeechLanguage(language);onOpen(speech);}}/>
    {filtered&&<div className="explorer-section-title" lang={ui.language}><h3 ref={filterHeading} id={'speech-filter-results-'+id} tabIndex={-1}>{statisticsStatus==='unavailable' ? <UiMessage id="app.contributions_unavailable"/> : statisticsStatus==='loading' ? <UiMessage id="app.loading_contributions"/> : <UiMessage id="app.filteredSpeechCount" values={{category: speechCategoriesUi(ui).find(([key])=>key===category)?.[1], count: filtered.length}}/>}</h3>{speechSearchActive&&<button onClick={()=>{speechSearchInput.current?.focus({preventScroll:true});setCategory('');}}><UiMessage id="app.clear_category"/></button>}</div>}
    <TextSearch key={'search:'+id} inline inputRef={speechSearchInput} resetRef={resetSpeechSearch} prefix="mep-speech-fts" label={ui.t("app.search_this_mep_s_speeches")} language={lang} member={id} kinds={['speech']} from="2024-07-16" sourceIds={filtered?.map(speech=>speech.id)} disabledReason={(category && (statisticsStatus!=='ready')) ? ((statisticsStatus==='loading') ? ui.t("app.loading_category") : ui.t("app.category_unavailable")) : undefined} onActiveChange={setSpeechSearchActive} summary={<>{state.data ? <UiMessage id="app.termContributions" values={{count: state.data.indexedTotal}} counts={{count: state.data.indexedTotal}}/> : <UiMessage id="batch4.speechinterventions.tsx.term.10"/>}</>}/>
    {!speechSearchActive&&<>
    {!filtered&&state.loading && !state.data && <p role="status" lang={ui.language}><UiMessage id="app.loading_speeches"/></p>}
    {!filtered&&state.error && <ErrorView message={state.error} retry={state.retry} />}
    {(filtered && (!filtered.length)) ? <p className="explorer-notice" lang={ui.language}>{(statisticsStatus==='loading') ? ui.t("app.loading_contributions") : ((statisticsStatus==='unavailable') ? ui.t("app.contributions_unavailable") : ui.t("app.no_matching_contributions"))}</p> : (!filtered&&state.data && !items.length && <p className="explorer-notice" lang={ui.language}>{state.data.cache.complete ? <UiMessage id="app.no_plenary_contributions"/> : <UiMessage id="app.no_plenary_contributions_loaded_yet"/>}</p>)}
    {!filtered&&initialSpeech && pinned.loading && <p role="status" lang={ui.language}><UiMessage id="insightshared.loading"/></p>}
    {!filtered&&initialSpeech && pinned.error && <ErrorView message={pinned.error} retry={pinned.retry} />}
    {!filtered&&initialSpeech && state.data && !pinned.loading && !items.some(item=>item.sourceId===initialSpeech) && <LinkedActivityFallback key={initialSpeech} sourceId={initialSpeech} member={id} lang={lang} complete={state.data.cache.complete} />}
    <TopicBatch language={lang} ids={filtered ? filtered.slice(filteredOffset,filteredOffset+10).map(s=>s.id) : items.map(i=>i.sourceId)}>{(filtered ? filtered.slice(filteredOffset,filteredOffset+10) : items.map(item=>{const base=speechSummary(item),enriched=enrichedSpeeches.find(row=>row.id===item.sourceId);return {...base,...enriched,titles:{...base.titles,...enriched?.titles}};})).map(speech=>{const open=initialSpeech===speech.id,speechTitle=title(speech,lang, ui),city=(speech.id.startsWith('MTG-PL-'+speech.date+'-') ? sittingLocations.get('MTG-PL-'+speech.date) : null);return <article className="explorer-speech" key={speech.id} id={`speech-${speech.id}`}><RecordTopics id={speech.id}/>
      <button className="explorer-speech-toggle" lang={ui.language} onClick={()=>{setSpeechLanguage(null);onOpen(open ? null : speech.id);}} aria-expanded={open}><span><span lang={lang}>{date(speech.date,lang)}</span> · {(speech.kind==='PLENARY_DEBATE_WRITTEN_STATEMENT') ? ui.t("insightshared.written_statement") : ui.t("app.plenary_speech")}{speech.start ? <> · <span lang={lang}>{time(speech.start,lang)}</span></> : ''}{city&&<> · <span lang="en">{city}</span></>}</span><span className="explorer-speech-heading"><strong lang={speechTitle.language}>{agendaTitle(speechTitle.text)}</strong><b aria-hidden="true">{open ? '−' : '+'}</b></span></button>
      {!open&&<div className="explorer-speech-list-badges"><InterventionBadges value={speech.intervention} language={lang}/></div>}
      {open && <Detail speech={speech} lang={lang} transcriptLanguage={speechLanguage||lang} />}
    </article>})}</TopicBatch>
    {filtered ? <div className="explorer-category-top" lang={ui.language}>{filteredOffset>0&&<button onClick={()=>{revealFilter.current=true;setCategoryOffset(Math.max(0,filteredOffset-10));onOpen(null);}}><UiMessage id="app.newer"/></button>}{filteredOffset+10<filtered.length&&<button onClick={()=>{revealFilter.current=true;setCategoryOffset(filteredOffset+10);onOpen(null);}}><UiMessage id="app.older"/></button>}<button onClick={()=>{setCategory('');setCategoryOffset(0);changePage(0);}}><UiMessage id="app.clear_filter"/></button></div> : (state.data && <div className="explorer-category-top" lang={ui.language}>{offset>0 && <button onClick={()=>changePage(Math.max(0,offset-10))}><UiMessage id="app.newer"/></button>}{state.data.nextOffset!==null && <button onClick={()=>changePage(state.data!.nextOffset!)}><UiMessage id="app.older"/></button>}</div>)}
    </>}
  </section>;
}
export function MemberBody({tab,member,lang,memberName,speechLink,speechOrigin,onSpeechLink,onActivity,activityLink,activityCategory,onActivityCategory,activityOffset,onActivityOffset,motions,profile,committees,roleName,onOrganization}:{tab:string;member:number;lang:string;memberName:string;speechLink:string|null;speechOrigin?:MutableRefObject<SpeechOrigin|null>;onSpeechLink:(id:string|null)=>void;activityLink:string|null;onActivity:(id:string|null,options?:{replace?:boolean})=>void;activityCategory:string;onActivityCategory:(category:string)=>void;activityOffset:number;onActivityOffset:(offset:number)=>void;motions:{query:URLSearchParams;onJourneyChange:MemberMotionReaderProps['onJourneyChange'];hasSavedScroll:boolean};profile:{data:MemberProfile|null;loading:boolean;error:string|null;retry:()=>void};committees:Directory['committees'];roleName:(value:string)=>string;onOrganization:(id:string,name:string)=>void}) {
  const ui=useUiI18n(),c=interfaceCopy(lang);
  if(tab==='speeches')return <Speeches key={member} id={member} lang={lang} initialSpeech={speechLink} onOpen={onSpeechLink} origin={speechOrigin}/>;
  if(tab==='activities')return <Activities id={member} lang={lang} memberName={memberName} initialActivity={activityLink} onOpen={onActivity} category={activityCategory} onCategory={onActivityCategory} offset={activityOffset} onOffset={onActivityOffset} motionQuery={motions.query} onMotionChange={motions.onJourneyChange} preserveScroll={motions.hasSavedScroll||dossierJourneyRestoring()} />;
  return <>
                  {profile.loading && <p role="status" lang={ui.language}><UiMessage id="app.loading_profile"/></p>}
                  {profile.error && <ErrorView message={profile.error} retry={profile.retry} />}{" "}
                  {profile.data && <>
                      <h2 lang={lang}>{c.profile}</h2>
                      <ParliamentaryService profile={profile.data} lang={lang} date={date}/>
                      {profile.data.birthDate && <p lang={ui.language}>{profile.data.birthPlace ? <UiMessage id="app.bornWithPlace" values={{date: <span lang={lang}>{date(profile.data.birthDate, lang)}</span>, place: <span lang="">{profile.data.birthPlace}</span>}}/> : <UiMessage id="app.born" values={{date: <span lang={lang}>{date(profile.data.birthDate, lang)}</span>}}/>}</p>}
                      {profile.data.email && <p>
                          <a lang="" href={`mailto:${profile.data.email}`}>
                            {profile.data.email}
                          </a>
                        </p>}
                      {!(profile.data.committeeMemberships?.complete && !profile.data.committeeMemberships.items.length) && <>
                        <h2 lang={ui.language}>{(profile.data.currentAffiliation?.status==='matched') ? c.committee : ui.t("app.committee_records")}</h2>
                        <CommitteeMemberships profile={profile.data} committees={committees} lang={lang} roleName={roleName} date={date} retry={profile.retry} onOrganization={onOrganization}/>
                      </>}
                      <ProfileMemberships profile={profile.data} lang={lang} roleName={roleName} date={date} retry={profile.retry} onOrganization={onOrganization}/>
                    </>}
  </>;
}
