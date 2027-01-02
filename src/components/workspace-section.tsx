"use client";

import Link from "next/link";
import { FormEvent, useEffect, useMemo, useRef, useState, useTransition } from "react";
import dynamic from "next/dynamic";
import { ArrowRight, BookOpen, BookOpenText, CalendarDays, ChartNoAxesCombined, Check, CircleHelp, FileText, FolderOpen, Layers3, Plus, Settings2, Sparkles, Trash2, UsersRound, X } from "lucide-react";
import { DEFAULT_ACADEMIC_SETTINGS } from "@/lib/academic";
import { interleave, type CalibrationEntry, type StudyOutcome } from "@/lib/learning";
import { recordOutcomes, recordTaskCompletion } from "@/lib/agent-memory";
import { countLabel } from "@/lib/plural";
import { filterStudyItems, groupStudyItems } from "@/lib/study-search";
import { SectionLoading, StudySearch } from "@/components/study-search";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { useOnline } from "@/components/offline-provider";
import { SAMPLE_DECK_ID, SAMPLE_QUIZ_ID, sampleDeck, sampleQuiz, starterLibrary } from "@/lib/starter-library";
import { clearWorkspace, LocalCourse, LocalDeck, LocalGroup, LocalQuiz, LocalResource, LocalResult, LocalTask, LocalTextbook, localInviteCode, newId, readWorkspace, WorkspaceData, writeWorkspace, persistWorkspace } from "@/lib/local-workspace";

// Load heavy, section-specific tools only on the pages that use them.

const MfaSettings = dynamic(() => import("@/components/mfa-settings").then((m) => m.MfaSettings));
const AccountDataSettings = dynamic(() => import("@/components/account-data-settings").then((m) => m.AccountDataSettings));
const SyncHealthSettings = dynamic(() => import("@/components/sync-health-settings").then((m) => m.SyncHealthSettings));
const ProgrammeSelect = dynamic(() => import("@/components/programme-select").then((m) => m.ProgrammeSelect));
// Shared loader so the study chunk can be prefetched before the click
// (hover/focus/touch on a deck, or idle time on the flashcards page).
// Without it, opening a deck waited on the chunk download and suspended
// the whole page to the root "Loading Colosseum…" fallback.
const loadFlashcardStudy = () => import("@/components/flashcard-study").then((m) => m.FlashcardStudy);
let flashcardStudyPrefetched = false;
function prefetchFlashcardStudy() {
  if (flashcardStudyPrefetched) return;
  flashcardStudyPrefetched = true;
  void loadFlashcardStudy();
}
// No `loading` fallback here: with one, React batches the reveal and
// the card appeared ~300ms after its code was ready (measured). The
// deck opens inside a transition instead, keeping the deck list on
// screen until the study session is ready to show.
const FlashcardStudy = dynamic(loadFlashcardStudy);
const loadTextbookReader = () => import("@/components/textbook-reader").then((m) => m.SavedTextbookReader);
const loadExamQuiz = () => import("@/components/exam-quiz").then((m) => m.ExamQuiz);
const loadCourseLibrary = () => import("@/components/course-library").then((m) => m.CourseLibrary);
const loadPdfStudySet = () => import("@/components/pdf-study-set").then((m) => m.PdfStudySet);
const loadStudyAssistant = () => import("@/components/study-assistant").then((m) => m.StudyAssistant);
const loadAcademicIntelligence = () => import("@/components/academic-intelligence").then((m) => m.AcademicIntelligence);
const TextbookReader = dynamic(loadTextbookReader, { loading: () => <SectionLoading label="Opening your chapter…" /> });
const ExamQuiz = dynamic(loadExamQuiz, { loading: () => <SectionLoading label="Opening your paper…" /> });
const CourseLibrary = dynamic(loadCourseLibrary, { loading: () => <SectionLoading label="Loading your courses…" /> });
const PdfStudySet = dynamic(loadPdfStudySet);
const StudyAssistant = dynamic(loadStudyAssistant);
const AcademicIntelligence = dynamic(loadAcademicIntelligence);

/**
 * Offline study needs every lazily-loaded study chunk in the service
 * worker's static cache before signal drops. Warm them through these
 * exact loaders (the bundler emits a chunk per importer, so warming from
 * another file would cache a duplicate the app never requests).
 */
let studyChunksWarmed = false;
function warmStudyChunks() {
  if (studyChunksWarmed || !navigator.onLine) return;
  studyChunksWarmed = true;
  prefetchFlashcardStudy();
  void loadExamQuiz().catch(() => undefined);
  void loadTextbookReader().catch(() => undefined);
  void loadCourseLibrary().catch(() => undefined);
  void loadPdfStudySet().catch(() => undefined);
  void loadStudyAssistant().catch(() => undefined);
  void loadAcademicIntelligence().catch(() => undefined);
}

type Section = "groups"|"courses"|"resources"|"textbook"|"flashcards"|"quizzes"|"assistant"|"academic"|"planner"|"settings"|"help";
const metadata: Record<Section, { title: string; description: string }> = {
  groups: { title: "Study groups", description: "Bring classmates together around a course and share an invite code." },
  courses: { title: "Courses", description: "Open a course to see its documents (PDF, PowerPoint, Excel), textbook chapters, decks and quizzes — and read them inside Colosseum." },
  resources: { title: "Resources", description: "Keep notes, readings, and files for class in one list." },
  textbook: { title: "Textbook", description: "Drop a PDF, PowerPoint or Excel file, get a structured textbook chapter you can study from." },
  flashcards: { title: "Flashcards", description: "Create a deck manually or generate flashcards and a practice quiz from a PDF, PowerPoint or Excel file." },
  quizzes: { title: "Quizzes", description: "Create practice questions to test your understanding." },
  assistant: { title: "Study assistant", description: "Work through a topic step by step or outline a study session." },
  academic: { title: "Academic intelligence", description: "Enter course results to estimate your GPA, compare terms, and model future credits." },
  planner: { title: "Study planner", description: "Track deadlines and study tasks in one place." },
  settings: { title: "Settings", description: "Your programme, account security, and how this workspace stores your data." },
  help: { title: "Help & support", description: "Learn how each part of Colosseum works and where your data is stored." },
};

const sectionIcons: Record<Section, typeof UsersRound> = {
  groups: UsersRound,
  courses: BookOpen,
  resources: FolderOpen,
  textbook: BookOpenText,
  flashcards: Layers3,
  quizzes: BookOpen,
  assistant: Sparkles,
  academic: ChartNoAxesCombined,
  planner: CalendarDays,
  settings: Settings2,
  help: CircleHelp,
};

export function WorkspaceSection({section, groupId}:{section:Section;groupId?:string}) {
  const online = useOnline();
  const [data,setData]=useState<WorkspaceData>({chats:[],groups:[],tasks:[],courses:[],resources:[],decks:[],quizzes:[],results:[],textbooks:[]});
  const [modal,setModal]=useState(""); const [notice,setNotice]=useState(""); const [activeQuiz,setActiveQuiz]=useState<string|null>(null); const [activeTextbook,setActiveTextbook]=useState<string|null>(null); const [addCardDeckId,setAddCardDeckId]=useState<string|null>(null); const [mixedQuiz,setMixedQuiz]=useState<LocalQuiz|null>(null);
  const [openingDeckId,setOpeningDeckId]=useState<string|null>(null); const [quizQuery,setQuizQuery]=useState(""); const [textbookQuery,setTextbookQuery]=useState(""); const [,startDeckTransition]=useTransition();
  const openDeck=(deckId:string)=>{prefetchFlashcardStudy();setOpeningDeckId(deckId);startDeckTransition(()=>{setModal(`review:${deckId}`);setOpeningDeckId(null)})};
  useEffect(()=>{const sync=()=>setData(readWorkspace());sync();window.addEventListener("colosseum:workspace",sync);window.addEventListener("storage",sync);return()=>{window.removeEventListener("colosseum:workspace",sync);window.removeEventListener("storage",sync)}},[]);
  useEffect(()=>{const id=window.setTimeout(warmStudyChunks,500);return()=>window.clearTimeout(id)},[]);
  // On the flashcards page, opening a deck is the primary action: fetch
  // its chunk in idle time so the click itself never waits on it.
  useEffect(()=>{
    if(section!=="flashcards")return;
    if(typeof window.requestIdleCallback==="function"){const id=window.requestIdleCallback(()=>prefetchFlashcardStudy(),{timeout:2000});return()=>window.cancelIdleCallback(id)}
    const id=window.setTimeout(prefetchFlashcardStudy,300);return()=>window.clearTimeout(id);
  },[section]);
  const deckStats=useMemo(()=>new Map(data.decks.map(deck=>[deck.id,{
    due:deck.cards.filter(card=>!card.review?.nextReviewAt||new Date(card.review.nextReviewAt).getTime()<=Date.now()).length,
    reviews:deck.cards.reduce((total,card)=>total+(card.review?.history.length??0),0),
  }])),[data.decks]);
  const page=metadata[section]; const group=groupId?data.groups.find(x=>x.id===groupId):null;
  const act=(fn:(next:WorkspaceData)=>WorkspaceData)=>{const result=persistWorkspace(fn(readWorkspace()));setData(result.data);if(!result.ok||result.dropped)setNotice("Couldn’t save everything in this browser — storage may be full or an entry was too long. Shorten it or free space, then try again.");return result.ok&&!result.dropped};
  const saveTextbook=(textbook:LocalTextbook):boolean=>{const next={...readWorkspace(),textbooks:[textbook,...(readWorkspace().textbooks??[])]};const ok=writeWorkspace(next);if(ok){setData(next);setNotice(`Saved “${textbook.title}” to Textbook.`)}return ok};
  const logConfidence=(entries:CalibrationEntry[])=>{if(entries.length)act(d=>({...d,confidenceLog:[...(d.confidenceLog??[]),...entries.map(e=>({...e,at:new Date().toISOString()}))].slice(-500)}))};
  // Stage 5: quiz/flashcard outcomes actually reach Eddy's mastery
  // learning (consent-gated inside recordOutcomes), with an audit
  // entry carrying counts only — never question or card content.
  const logOutcomes=(outcomes:StudyOutcome[])=>{if(!outcomes.length)return;act(d=>{if(!d.agentMemory?.consent)return d;const correct=outcomes.filter(o=>o.correct).length;return {...d,agentMemory:recordOutcomes(d.agentMemory,outcomes),agentAudit:[...(d.agentAudit??[]),{id:newId(),at:new Date().toISOString(),action:"outcomes-recorded",detail:`${outcomes.length} study outcomes (${correct} correct) updated topic mastery`,costAssistant:0,costDocument:0,approval:"not-needed" as const}].slice(-200)}})};
  const startMixedReview=()=>{const groups=data.quizzes.filter(q=>q.format!=="essay").map(q=>q.questions.map(question=>({...question,course:question.course||q.course||undefined,topic:question.topic||q.title})));const questions=interleave(groups,20);if(questions.length<2){setNotice("Mixed review needs multiple-choice questions from at least one quiz — generate a study set from a document first.");return}setMixedQuiz({id:"mixed-review",title:"Mixed review — interleaved practice",course:"Across your quizzes",format:"multiple-choice",questions,createdAt:new Date().toISOString()})};
  const updateDeck=(deck:LocalDeck)=>act(current=>({...current,decks:current.decks.map(item=>item.id===deck.id?deck:item)}));
  const addSampleSet=()=>{const hasDeck=readWorkspace().decks.some(d=>d.id===SAMPLE_DECK_ID);act(d=>({...d,decks:d.decks.some(x=>x.id===SAMPLE_DECK_ID)?d.decks:[sampleDeck(),...d.decks],quizzes:d.quizzes.some(x=>x.id===SAMPLE_QUIZ_ID)?d.quizzes:[sampleQuiz(),...d.quizzes]}));setNotice(hasDeck?"The sample deck and quiz are already in your study tools.":"Sample deck and quiz added. Find them under Flashcards and Quizzes.")};
  const remove=(key:keyof WorkspaceData,id:string)=>{if(!window.confirm("Delete this item? This can’t be undone."))return;act(d=>({...d,[key]:(d[key] as {id:string}[]).filter(x=>x.id!==id)}))};
  const deleteCourse=(id:string)=>{const course=readWorkspace().courses.find(c=>c.id===id);if(!course)return;if(!window.confirm(`Delete “${course.name}”? Its documents, chapters, decks and quizzes move to Unsorted.`))return;const name=course.name.trim().toLowerCase();const clear=(v?:string):string=>v&&v.trim().toLowerCase()===name?"":(v??"");act(d=>({...d,courses:d.courses.filter(c=>c.id!==id),decks:d.decks.map(x=>({...x,course:clear(x.course)})),quizzes:d.quizzes.map(x=>({...x,course:clear(x.course)})),textbooks:(d.textbooks??[]).map(x=>({...x,course:clear(x.course)})),resources:d.resources.map(x=>({...x,course:clear(x.course)})),documentMeta:(d.documentMeta??[]).map(x=>({...x,course:clear(x.course)}))}))};
  function submit(e:FormEvent<HTMLFormElement>,kind:string){e.preventDefault();const f=new FormData(e.currentTarget);const str=(key:string)=>String(f.get(key)||"").trim();
    if(kind==="group"){const name=str("name");if(name.length<2){setNotice("Please enter a group name with at least 2 characters.");return}const g:LocalGroup={id:newId(),name,code:str("code"),description:str("description"),createdAt:new Date().toISOString(),inviteCode:localInviteCode()};act(d=>({...d,groups:[g,...d.groups]}));setNotice(`“${name}” is ready. Invite classmates with code ${g.inviteCode}.`)}
    if(kind==="join"){const code=str("code").toUpperCase();const g=readWorkspace().groups.find(x=>x.inviteCode===code);if(!g){setNotice("We couldn’t find that code among groups saved in this browser. Double-check it or ask the group owner for a new one.");return}setNotice(`You’ve joined “${g.name}”.`)}
    if(kind==="task"){const title=str("title");if(!title)return;const task:LocalTask={id:newId(),title,course:str("course"),dueAt:str("dueAt"),completed:false,createdAt:new Date().toISOString()};act(d=>({...d,tasks:[task,...d.tasks]}));setNotice("Added to your planner. You’ve got this.")}
    if(kind==="course"){const name=str("name");if(!name)return;if(name.toLowerCase()==="unsorted"||readWorkspace().courses.some(c=>c.name.trim().toLowerCase()===name.toLowerCase())){setNotice("That course name is already in use (or reserved). Pick a different name.");return}const c:LocalCourse={id:newId(),name,code:str("code"),description:str("description"),createdAt:new Date().toISOString()};act(d=>({...d,courses:[c,...d.courses]}));setNotice(`“${name}” is in your course list.`)}
    if(kind==="resource"){const file=f.get("file");if(!(file instanceof File)||!file.name){setNotice("Choose a file from your device first.");return}const r:LocalResource={id:newId(),name:str("name")||file.name,course:str("course"),fileName:file.name,size:file.size,createdAt:new Date().toISOString()};act(d=>({...d,resources:[r,...d.resources]}));setNotice("Added the file details — they sync to your account. The file itself hasn’t been uploaded or shared.")}
    if(kind==="deck"){const title=str("title");const front=str("front");const back=str("back");if(!title||!front||!back){setNotice("Add a deck title, a prompt, and an answer for your first card.");return}const deck:LocalDeck={id:newId(),title,course:str("course"),cards:[{id:newId(),front,back}],createdAt:new Date().toISOString()};act(d=>({...d,decks:[deck,...d.decks]}));setNotice("Your first flashcard is saved. Add more whenever you’re ready.")}
    if(kind==="card"){const front=str("front"),back=str("back");if(!addCardDeckId||!front||!back){setNotice("Add a prompt and an answer for the new card.");return}act(d=>({...d,decks:d.decks.map(deck=>deck.id===addCardDeckId?{...deck,cards:[...deck.cards,{id:newId(),front,back}]}:deck)}));setNotice("Card added to your deck.")}
    if(kind==="quiz"){const title=str("title"),prompt=str("prompt");const format=str("format")==="essay"?"essay":"multiple-choice";if(format==="essay"){const modelAnswer=str("modelAnswer");const marks=Math.min(25,Math.max(1,Number(str("marks"))||10));if(!title||!prompt||modelAnswer.length<10){setNotice("Add a title, an essay question, and a model answer to mark against.");return}const quiz:LocalQuiz={id:newId(),title,course:str("course"),format,questions:[{prompt,options:[],answer:0,modelAnswer,marks}],createdAt:new Date().toISOString()};act(d=>({...d,quizzes:[quiz,...d.quizzes]}));setNotice("Your essay examination is ready.")}else{const rawOptions=[str("a"),str("b"),str("c"),str("d")];const options=rawOptions.filter(Boolean);const correctRaw=Number(str("answer"));const correct=rawOptions.slice(0,correctRaw).filter(Boolean).length;if(!rawOptions[correctRaw]){setNotice("Choose a correct answer that has an answer choice.");return}if(!title||!prompt||options.length<2){setNotice("Add a quiz title, a question, and at least two answer choices.");return}if(correct>=options.length){setNotice("Choose a correct answer that has an answer choice.");return}const quiz:LocalQuiz={id:newId(),title,course:str("course"),format,questions:[{prompt,options,answer:correct,marks:1}],createdAt:new Date().toISOString()};act(d=>({...d,quizzes:[quiz,...d.quizzes]}));setNotice("Your practice quiz is ready. It’s saved as your own study material.")}}
    if(kind==="result"){const course=str("course"),term=str("term"),grade=str("grade");const credits=Number(str("credits")),points=Number(str("points"));if(!course||!term||credits<=0||points<0){setNotice("Please check the course, term, credits, and grade points.");return}const result:LocalResult={id:newId(),course,term,grade,credits,points,createdAt:new Date().toISOString()};act(d=>({...d,results:[result,...d.results]}));setNotice("Result saved and syncing to your account. Check it against your transcript; it hasn’t been verified by your school.")}
    e.currentTarget.reset();setModal("");
  }
  const button=(label:string,onClick:()=>void)=><button className="button button-primary" onClick={onClick}><Plus size={15}/>{label}</button>;
  const rowActions=(key:keyof WorkspaceData,id:string,label="item")=><button className="delete-button" aria-label={`Delete ${label}`} title={`Delete ${label}`} onClick={()=>remove(key,id)}><Trash2 size={14}/></button>;
  const date=(v:string)=>v?new Intl.DateTimeFormat("en",{month:"short",day:"numeric"}).format(new Date(v)):"No deadline";
  const openGroup=group;
  const courses=data.courses;
  const visibleTextbooks=filterStudyItems(data.textbooks??[],textbookQuery,t=>[t.title,t.course]);
  const visibleQuizzes=filterStudyItems(data.quizzes,quizQuery,q=>[q.title,q.course,q.format==="essay"?"essay examination":"multiple choice"]);

  if(section==="groups") return <WorkspaceLayout section={section} title={groupId?(openGroup?.name??"Study group"):page.title} description={groupId?(openGroup?.description||"Your private learning group."):page.description} notice={notice} setNotice={setNotice} actions={<>{button("Create group",()=>setModal("group"))}<button className="button button-secondary" onClick={()=>setModal("join")}>Join with code</button></>}>
    {groupId?(openGroup?<><div className="workspace-grid"><div className="item-card large"><span className="pill">YOUR STUDY GROUP</span><h2>{openGroup.name}</h2><p>{openGroup.description||"A place to study and share ideas with classmates."}</p><div className="invite-box"><span>Invite classmates</span><strong>{openGroup.inviteCode}</strong><button className="button button-secondary" onClick={async()=>{await navigator.clipboard.writeText(openGroup.inviteCode);setNotice("Invite code copied. Send it to your classmates when you’re ready.")}}>Copy invite code</button></div></div><div className="item-card"><h3>Courses</h3><p>Keep the class materials and study work you share here organized.</p><Link className="button button-secondary" href="/courses">View courses <ArrowRight size={14}/></Link></div></div><div className="item-card"><h3>Resources and conversations</h3><p>Group sharing and chat aren’t available just yet. For now, what you add syncs to your own account and won’t appear for classmates.</p><Link className="button button-secondary" href="/resources">Browse resources</Link></div></>:<Empty title="We couldn’t find that group." detail="It may have been deleted. Head back to your groups to create one or try another invite code." />):<><div className="workspace-toolbar">{button("Create a study group",()=>setModal("group"))}<button className="button button-secondary" onClick={()=>setModal("join")}>Join with invitation code</button></div>{data.groups.length?<div className="workspace-grid">{data.groups.map(g=><article className="item-card" key={g.id}><div className="item-card-top"><span className="group-monogram monogram-green">{g.name.slice(0,2).toUpperCase()}</span>{rowActions("groups",g.id)}</div><Link className="item-title" href={`/groups/${g.id}`}>{g.name}<ArrowRight size={14}/></Link><p>{g.description||"A place to study with classmates."}</p><div className="item-meta"><span>{g.code||"No course code added"}</span><span>Created {date(g.createdAt)}</span></div><div className="invite-inline">Invite code <strong>{g.inviteCode}</strong><button onClick={async()=>{await navigator.clipboard.writeText(g.inviteCode);setNotice("Invite code copied. Send it to your classmates when you’re ready.")}}>Copy</button></div></article>)}</div>:<Empty title="Start a study group." detail="Bring your classmates together around a course, or join a group with an invite code." />}</>}
    <Modal title={modal==="join"?"Join a study group":"Create a study group"} open={!!modal} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,modal)}>{modal==="join"?<><p className="form-intro">Enter the six-character code your classmate shared with you.</p><Field label="Invite code"><input name="code" required minLength={6} maxLength={6} placeholder="e.g. A1B2C3"/></Field></>:<><p className="form-intro">Give your group a name classmates will recognize.</p><Field label="Group name"><input name="name" required minLength={2} maxLength={100} placeholder="e.g. Biology study circle"/></Field><Field label="Course code (optional)"><input name="code" placeholder="e.g. BIO 204"/></Field><Field label="Description (optional)"><textarea name="description" rows={3} maxLength={500} placeholder="What are you hoping to study together?"/></Field></>}<button className="button button-primary" type="submit">{modal==="join"?"Join group":"Create group"}</button><p className="form-footnote">These older-style groups sync to your own account between devices, but invite codes only work for groups in your workspace — create a group from the Groups page for a shared room classmates can join.</p></form></Modal>
  </WorkspaceLayout>;

  if(section==="planner") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice} actions={button("Add a task",()=>setModal("task"))}><div className="workspace-toolbar">{button("Add a study task",()=>setModal("task"))}</div>{data.tasks.length?<div className="item-list">{data.tasks.map(t=><div className={`list-row ${t.completed?"is-complete":""}`} key={t.id}><button className={`check-task ${t.completed?"checked":""}`} aria-label={t.completed?`Mark ${t.title} as not done`:`Mark ${t.title} as done`} onClick={()=>act(d=>{const next={...d,tasks:d.tasks.map(x=>x.id===t.id?{...x,completed:!x.completed}:x)};if(d.agentMemory?.consent&&t.source==="eddy"){next.agentMemory=recordTaskCompletion(d.agentMemory,{delta:t.completed?-1:1,source:"student-action"});next.agentAudit=[...(d.agentAudit??[]),{id:newId(),at:new Date().toISOString(),action:t.completed?"task-uncompleted":"task-completed",detail:`planner task ${t.completed?"reopened":"completed"}; pacing ${next.agentMemory.pacing.completed}/${next.agentMemory.pacing.planned}`,costAssistant:0,costDocument:0,approval:"not-needed" as const}].slice(-200)}return next})}>{t.completed&&<Check size={13}/>}</button><div className="list-main"><strong>{t.title}</strong><span>{t.course||"No course added"} · {date(t.dueAt)}</span></div>{rowActions("tasks",t.id)}</div>)}</div>:<Empty title="A clear list can help you get started." detail="Add one task you’d like to make progress on. You can always change it later." />}<Modal title="Add a study task" open={modal==="task"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"task")}><p className="form-intro">What’s one thing you want to make time for?</p><Field label="Task"><input name="title" required maxLength={160} placeholder="e.g. Review lecture notes"/></Field><Field label="Course"><input name="course" list="course-options" placeholder="Optional course"/><datalist id="course-options">{courses.map(c=><option key={c.id} value={c.name}/>)}</datalist></Field><Field label="Due date"><input name="dueAt" type="date"/></Field><button className="button button-primary">Add to planner</button></form></Modal></WorkspaceLayout>;

  if(section==="academic") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice}><AcademicIntelligence results={data.results} settings={data.academicSettings ?? DEFAULT_ACADEMIC_SETTINGS} onChange={(results,academicSettings)=>act(current=>({...current,results,academicSettings}))} onCreateTask={(title,course)=>{const task:LocalTask={id:newId(),title,course,dueAt:"",completed:false,createdAt:new Date().toISOString()};act(current=>({...current,tasks:[task,...current.tasks]}));setNotice("Added to your study planner.")}}/></WorkspaceLayout>;

  if(section==="courses") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice} actions={button("Create course",()=>setModal("course"))}><CourseLibrary data={data} onCreateCourse={()=>setModal("course")} onDeleteCourse={deleteCourse} onNotice={setNotice}/><Modal title="Add a course" open={modal==="course"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"course")}><p className="form-intro">Add a course you’re taking or studying this term. Its documents, chapters, decks and quizzes will gather under it.</p><Field label="Course name"><input name="name" required placeholder="e.g. Introduction to Biology"/></Field><Field label="Course code"><input name="code" placeholder="e.g. BIO 101"/></Field><Field label="Description"><textarea name="description" rows={3} placeholder="Optional notes about the course"/></Field><button className="button button-primary">Add course</button></form></Modal></WorkspaceLayout>;

  if(section==="resources") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice} actions={button("Add a resource",()=>setModal("resource"))}><div className="privacy-callout"><FileText size={16}/><span>Colosseum works with your own material: download a free textbook chapter below, or use your course PDF, slides or workbook on the Flashcards page to generate a deck and quiz. Files listed here stay on your device; they aren’t uploaded or shared.</span></div>
    {(data.textbooks??[]).length>0&&<div className="starter-library"><div className="starter-library-heading"><div><h2>Your textbook chapters</h2><p>Chapters generated from your documents, synced to your account. Generate and read them in the <Link href="/textbook">Textbook section</Link>.</p></div></div><div className="workspace-grid">{(data.textbooks??[]).map(t=><article className="item-card" key={t.id}><div className="item-card-top"><BookOpen size={18}/>{rowActions("textbooks",t.id)}</div><span className="pill">TEXTBOOK CHAPTER</span><h3>{t.title}</h3><p>{t.course||"General study"} · {countLabel(t.chapter.sections.length,"section")}{t.sourcePages?` · from ${countLabel(t.sourcePages,"page")}`:""}</p><button className="button button-secondary" onClick={()=>setActiveTextbook(t.id)}>Read chapter <ArrowRight size={14}/></button></article>)}</div></div>}
    <div className="starter-library"><div className="starter-library-heading"><div><h2>Starter library</h2><p>Free, legal textbooks and course material. Download a chapter PDF, then use “Make a set from a document” on the Flashcards page.</p></div><button className="button button-secondary" onClick={addSampleSet}>Add sample deck &amp; quiz</button></div><div className="starter-library-grid">{starterLibrary.map(item=><a className="starter-library-card" key={item.title} href={item.url} target="_blank" rel="noreferrer"><strong>{item.title}</strong><small>{item.provider}</small><span>{item.description}</span></a>)}</div></div>{data.resources.length?<div className="item-list">{data.resources.map(r=><div className="list-row" key={r.id}><div className="activity-icon activity-resource"><FileText size={15}/></div><div className="list-main"><strong>{r.name}</strong><span>{r.course||"No course added"} · {r.fileName} · {formatBytes(r.size)}</span></div>{rowActions("resources",r.id)}</div>)}</div>:<Empty title="Keep your study materials close." detail="Add a file to make a note of it here. The file itself stays on your device until uploads are available." />}<Modal title="Textbook chapter" open={Boolean(activeTextbook)} close={()=>setActiveTextbook(null)}>{activeTextbook&&(()=>{const t=(data.textbooks??[]).find(x=>x.id===activeTextbook);return t?<TextbookReader textbook={t}/>:null})()}</Modal><Modal title="Add a study resource" open={modal==="resource"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"resource")}><p className="form-intro">Choose a file to add its details to your resource list. It won’t be uploaded yet.</p><Field label="Choose file"><input name="file" type="file" required accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.png,.jpg,.jpeg,.txt"/></Field><Field label="Display name (optional)"><input name="name" placeholder="Use the file name"/></Field><Field label="Course"><input name="course" list="course-options" placeholder="Optional course"/><datalist id="course-options">{courses.map(c=><option key={c.id} value={c.name}/>)}</datalist></Field><button className="button button-primary">Add to my resources</button></form></Modal></WorkspaceLayout>;


  if(section==="textbook") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice}>
    <div className="textbook-section">
    <div className="item-card textbook-generate-card">
      <div className="textbook-generate-head">
        <div>
          <span className="panel-kicker">DOCUMENT TO CHAPTER · PDF · PPTX · XLSX</span>
          <h2>Make a textbook chapter</h2>
          <p>Drop a PDF, lecture PowerPoint (PPTX) or Excel workbook (XLSX) and Colosseum writes it back as a structured chapter — objectives, sections in teaching order, worked examples, key terms, summary and review questions, faithful to your source. Prefer flashcards and a quiz? That lives on the <Link href="/flashcards">Flashcards page</Link>.</p>
        </div>
        <span className="pill textbook-cost-pill">2 document credits per chapter</span>
      </div>
      <PdfStudySet fixedMode="textbook" courses={courses.map(item=>item.name)} onSaveTextbook={saveTextbook} onSave={(deck,quiz)=>{act(d=>({...d,decks:[deck,...d.decks],quizzes:[quiz,...d.quizzes]}));setNotice(`Saved “${deck.title}” and a quiz to your study tools.`)}}/>
    </div>
    <section aria-label="Your textbook chapters">
      <div className="textbook-saved-head"><h2>Your textbook chapters</h2><p>{(data.textbooks??[]).length ? "Synced to your account" : "Synced to your account"}</p></div>
      {(data.textbooks??[]).length ? <>
        <StudySearch label="Search textbook chapters" placeholder="Search chapters by title or course…" value={textbookQuery} onChange={setTextbookQuery} resultCount={visibleTextbooks.length} totalCount={(data.textbooks??[]).length} noun="chapter" />
        {visibleTextbooks.length
          ? groupStudyItems(visibleTextbooks,t=>t.course||"General study").map(group=><div className="study-group-block" key={group.label}><h3 className="study-group-heading">{group.label} <span>{countLabel(group.items.length,"chapter")}</span></h3><div className="textbook-saved-grid">{group.items.map(t=><article className="item-card textbook-card" key={t.id}><div className="item-card-top"><BookOpenText size={18}/>{rowActions("textbooks",t.id,`chapter “${t.title}”`)}</div><span className="pill">TEXTBOOK CHAPTER</span><h3>{t.title}</h3><p>{countLabel(t.chapter.sections.length,"section")}{t.sourcePages?` · from ${countLabel(t.sourcePages,"page")}`:""} · {date(t.createdAt)}</p><button className="button button-primary" onClick={()=>setActiveTextbook(t.id)}>Read chapter <ArrowRight size={14}/></button></article>)}</div></div>)
          : <Empty title="No chapters match that search." detail="Try a shorter title or course name, or clear the search to see every chapter again." action={<button className="button button-secondary" onClick={()=>setTextbookQuery("")}>Clear search</button>} />}
      </> : <Empty title="No textbook chapters yet." detail="Drop your first PDF, PPTX or XLSX above and Colosseum will write it back as a chapter you can study from." />}
    </section>
    </div>
    <Modal title="Textbook chapter" open={Boolean(activeTextbook)} close={()=>setActiveTextbook(null)}>{activeTextbook&&(()=>{const t=(data.textbooks??[]).find(x=>x.id===activeTextbook);return t?<TextbookReader textbook={t}/>:null})()}</Modal>
  </WorkspaceLayout>;

  if(section==="flashcards") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice} actions={<>{button("Create a deck",()=>setModal("deck"))}<button className="button button-secondary" disabled={!online} title={!online?OFFLINE_DISABLED_REASON:undefined} onClick={()=>setModal("pdf")}>Make a set from a document</button></>}>
    {modal.startsWith("review:") ? (()=>{const deck=data.decks.find(item=>item.id===modal.slice(7));return deck?<Modal title={`Study · ${deck.title}`} open close={()=>setModal("")}><FlashcardStudy deck={deck} onDeckChange={updateDeck} onClose={()=>setModal("")} onOutcomes={logOutcomes}/></Modal>:null})() : <>
      {data.decks.length ? <div className="workspace-grid">{data.decks.map(deck=>{
        const stats=deckStats.get(deck.id)??{due:0,reviews:0};
        const due=stats.due;
        return <article className="item-card flashcard-deck-card" key={deck.id}>
          <div className="item-card-top"><Layers3 size={18}/>{rowActions("decks",deck.id)}</div>
          <h3>{deck.title}</h3>
          <p>{deck.course||"Personal deck"} · {deck.cards.length} {deck.cards.length===1?"card":"cards"}</p>
          <div className="flashcard-deck-progress"><span className={due ? "is-due" : "is-clear"}>{due ? `${due} ready to review` : "You’re up to date"}</span><span>{stats.reviews} reviews</span></div>
          <div className="flashcard-deck-actions"><button className="button button-primary" onMouseEnter={prefetchFlashcardStudy} onFocus={prefetchFlashcardStudy} onTouchStart={prefetchFlashcardStudy} onClick={()=>openDeck(deck.id)} disabled={openingDeckId===deck.id}>{openingDeckId===deck.id ? "Opening…" : due ? "Review this deck" : "Open this deck"}<ArrowRight size={14}/></button><button className="subtle-button" onClick={()=>{setAddCardDeckId(deck.id);setModal("add-card")}}>Add card</button></div>
        </article>;
      })}</div> : <Empty title="Make a deck for something you’re learning." detail="Add a prompt and answer, then use the deck to quiz yourself whenever you have a few minutes." />}
    </>}
    <Modal title="Create a flashcard deck" open={modal==="deck"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"deck")}><p className="form-intro">Start with one card. You can add more as you study.</p><Field label="Deck title"><input name="title" required placeholder="e.g. Cell biology"/></Field><Field label="Course"><input name="course" list="course-options" placeholder="Optional course"/><datalist id="course-options">{courses.map(c=><option key={c.id} value={c.name}/>)}</datalist></Field><Field label="Prompt"><textarea name="front" required rows={2} placeholder="What do you want to remember?"/></Field><Field label="Answer"><textarea name="back" required rows={2} placeholder="Write the answer in your own words"/></Field><button className="button button-primary">Create deck</button></form></Modal>
    <Modal title="Add a flashcard" open={modal==="add-card"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"card")}><p className="form-intro">Add another prompt and answer to this deck.</p><Field label="Prompt"><textarea name="front" required rows={2} placeholder="What do you want to remember?"/></Field><Field label="Answer"><textarea name="back" required rows={2} placeholder="Write the answer in your own words"/></Field><button className="button button-primary">Add card</button></form></Modal>
    <Modal title="Make a study set from a document" open={modal==="pdf"} close={()=>setModal("")}><PdfStudySet courses={courses.map(item=>item.name)} onSaveTextbook={saveTextbook} onSave={(deck,quiz)=>{act(d=>({...d,decks:[deck,...d.decks],quizzes:[quiz,...d.quizzes]}));setNotice(`Saved “${deck.title}” and a quiz to your study tools.`);setModal("")}}/></Modal>
  </WorkspaceLayout>;
  if(section==="quizzes") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice} actions={<><button className="button button-secondary" onClick={()=>setModal("quiz")}><Plus size={15}/>Create practice quiz</button><button className="button button-primary" disabled={!online} title={!online?OFFLINE_DISABLED_REASON:undefined} onClick={()=>setModal("pdf")}>Upload document → examination</button></>}>{!mixedQuiz&&!activeQuiz&&<><div className="privacy-callout"><CircleHelp size={16}/><span>Upload a chapter PDF, lecture PowerPoint or Excel workbook and choose multiple choice or essay — Colosseum drafts an examination-style paper with marks. These are your own practice questions, not official exam questions from your school.</span></div>{data.quizzes.length>0&&<div className="study-list-toolbar"><StudySearch label="Search quizzes" placeholder="Search quizzes by title, course or format…" value={quizQuery} onChange={setQuizQuery} resultCount={visibleQuizzes.length} totalCount={data.quizzes.length} noun="quiz" pluralNoun="quizzes" /><div className="workspace-toolbar"><button className="button button-secondary" onClick={startMixedReview}>Mixed review — interleaved across quizzes</button><span className="toolbar-hint">Mixing topics feels harder and retains better than one-topic blocks.</span></div></div>}</>}{mixedQuiz?<ExamQuiz quiz={mixedQuiz} onExit={()=>setMixedQuiz(null)} onConfidence={logConfidence} onOutcomes={logOutcomes}/>:activeQuiz?(()=>{const q=data.quizzes.find(x=>x.id===activeQuiz);if(!q)return null;return <ExamQuiz quiz={q} onExit={()=>setActiveQuiz(null)} onConfidence={logConfidence} onOutcomes={logOutcomes}/>})():data.quizzes.length?(visibleQuizzes.length?groupStudyItems(visibleQuizzes,q=>q.course||"General practice").map(group=><div className="study-group-block" key={group.label}><h2 className="study-group-heading">{group.label} <span>{countLabel(group.items.length,"quiz","quizzes")}</span></h2><div className="workspace-grid">{group.items.map(q=><article className="item-card quiz-card" key={q.id}><div className="item-card-top"><BookOpen size={18}/>{rowActions("quizzes",q.id,`quiz “${q.title}”`)}</div><span className="pill">{q.format==="essay"?"ESSAY EXAMINATION":"MULTIPLE CHOICE"}</span><h3>{q.title}</h3><p>{countLabel(q.questions.length,"question")} · {q.questions.reduce((sum,item)=>sum+(item.marks??1),0)} marks</p><button className="button button-primary" onClick={()=>setActiveQuiz(q.id)}>Sit the paper <ArrowRight size={14}/></button></article>)}</div></div>):<Empty title="No quizzes match that search." detail="Try a shorter title or course name, or clear the search to see every quiz again." action={<button className="button button-secondary" onClick={()=>setQuizQuery("")}>Clear search</button>} />):<Empty title="Make an examination for yourself." detail="Upload a chapter PDF, PowerPoint or Excel file and pick multiple choice or essay, or write a question by hand." action={<><button className="button button-primary" disabled={!online} title={!online?OFFLINE_DISABLED_REASON:undefined} onClick={()=>setModal("pdf")}>Upload document → examination</button><button className="button button-secondary" onClick={()=>setModal("quiz")}><Plus size={15}/>Create practice quiz</button></>} />}<Modal title="Create a practice quiz" open={modal==="quiz"} close={()=>setModal("")}><form className="workflow-form" onSubmit={e=>submit(e,"quiz")}><p className="form-intro">Choose the examination style, then write your question.</p><Field label="Examination style"><select name="format" defaultValue="multiple-choice"><option value="multiple-choice">Multiple choice</option><option value="essay">Essay</option></select></Field><Field label="Quiz title"><input name="title" required placeholder="e.g. Cell structure check-in"/></Field><Field label="Course"><input name="course" list="course-options" placeholder="Optional course"/><datalist id="course-options">{courses.map(c=><option key={c.id} value={c.name}/>)}</datalist></Field><Field label="Question"><textarea name="prompt" required rows={3} placeholder="What do you want to test yourself on?"/></Field><p className="form-footnote">Multiple choice: fill choices A–D below. Essay: fill the model answer and marks instead.</p><Field label="Answer choice A"><input name="a" placeholder="First possible answer"/></Field><Field label="Answer choice B"><input name="b" placeholder="Second possible answer"/></Field><Field label="Answer choice C (optional)"><input name="c" placeholder="Another possible answer"/></Field><Field label="Answer choice D (optional)"><input name="d" placeholder="Another possible answer"/></Field><Field label="Correct answer"><select name="answer"><option value="0">A</option><option value="1">B</option><option value="2">C</option><option value="3">D</option></select></Field><Field label="Essay model answer / marking guide"><textarea name="modelAnswer" rows={4} placeholder="Key points an examiner would award marks for"/></Field><Field label="Essay marks"><input name="marks" type="number" min="1" max="25" defaultValue="10"/></Field><button className="button button-primary">Save my quiz</button></form></Modal><Modal title="Make an examination from a document" open={modal==="pdf"} close={()=>setModal("")}><PdfStudySet courses={courses.map(item=>item.name)} onSaveTextbook={saveTextbook} onSave={(deck,quiz)=>{act(d=>({...d,decks:[deck,...d.decks],quizzes:[quiz,...d.quizzes]}));setNotice(`Saved “${quiz.title}” (${quiz.format==="essay"?"essay":"multiple choice"}) and its flashcard deck.`);setModal("")}}/></Modal></WorkspaceLayout>;

  if(section==="assistant") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice}><StudyAssistant/></WorkspaceLayout>;
  if(section==="settings") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice}>
    <nav className="settings-jump" aria-label="Settings sections">
      <a href="#settings-learn">Learning</a><a href="#settings-security">Security</a><a href="#settings-data">Your data</a>
    </nav>
    <section className="settings-group" id="settings-learn" aria-labelledby="settings-learn-heading">
      <h2 id="settings-learn-heading">Learning</h2>
      <p className="settings-group-note">How Colosseum guides you and answers for your programme.</p>
      <div className="item-card"><h3>Eddy&rsquo;s tour</h3><p>New here, or lost? Eddy walks you through where everything lives — dashboard, uploads, flashcards, the assistant, courses, offline sync and credits — in about a minute.</p><Link className="button button-secondary" href="/?guide=1">Show me around</Link></div>
      <div className="item-card"><h3>Your programme</h3><ProgrammeSelect /></div>
    </section>
    <section className="settings-group" id="settings-security" aria-labelledby="settings-security-heading">
      <h2 id="settings-security-heading">Security</h2>
      <p className="settings-group-note">Protect your account sign-in.</p>
      <MfaSettings/>
    </section>
    <section className="settings-group" id="settings-data" aria-labelledby="settings-data-heading">
      <h2 id="settings-data-heading">Your data</h2>
      <p className="settings-group-note">Where your workspace lives, how sync is doing, and export or deletion.</p>
      <div className="item-card"><h3>Your data on this device and account</h3>
        <p>Your study workspace syncs to your private account between devices, with a copy on each device for offline use. Group content is shared with group members.</p>
        <details className="settings-detail"><summary>Exactly what is stored where</summary>
          <p>Group memberships, group messages, and shared attachments are stored in Supabase and available to group members. Your study workspace — courses, planner tasks, flashcards, quizzes, textbook chapters, resource-list details, and assistant chats — syncs to your private account between devices, with a copy on each device for offline use; another account on this browser never sees it. Documents pinned for offline reading stay on the device you pinned them on. Academic results sync with your workspace, and can also be saved to your private account record.</p>
          <p>Deleting your synced study workspace removes it from this device, your account, and your other devices, and can’t be undone. It does not delete group content or academic records saved to your account record. See the <Link href="/privacy">Privacy page</Link> for details. Exporting your data or deleting your whole account is below.</p>
        </details>
        <div className="settings-danger"><strong>Delete synced study workspace</strong><span>Removes it from this device, your account, and your other devices. This can’t be undone.</span><button className="button button-secondary danger-button" onClick={()=>{if(confirm("Delete your synced study workspace everywhere — this device, your account, and your other devices? This can’t be undone.")){clearWorkspace();setData(readWorkspace());setNotice("Your synced study workspace has been deleted.")}}}>Delete synced study workspace</button></div>
      </div>
      <SyncHealthSettings/><AccountDataSettings/>
    </section>
  </WorkspaceLayout>;
  if(section==="help") return <WorkspaceLayout section={section} title={page.title} description={page.description} notice={notice} setNotice={setNotice}><div className="item-card"><h3>What works right now?</h3><p>Study groups are shared through Supabase. Members can exchange live messages, links, feedback, and PDF or image attachments in each group room. Invite codes let classmates join from their own accounts. Older groups you created before shared rooms sync with your workspace but have no room, so create a new group to get a shared room.</p><p>Courses, planner items, flashcards, quizzes, textbook chapters, and resource-list details sync to your account between devices, with an offline copy on each device; Documents pinned for offline reading stay on that device. Colosseum does not host textbooks: bring your own PDF, PowerPoint or Excel file, or start from the free Starter library on the Resources page. Academic results sync with your workspace and can also be saved to your private account record. The AI study assistant answers questions you type. On the Flashcards page, a PDF, PowerPoint or Excel file can be stored privately in Supabase, converted to markdown on Colosseum’s server, and read by Gemini to create an editable quiz and deck. The assistant and document tool don’t read academic records. Academic Intelligence can extract transcript rows from a PDF, image, CSV, or text file up to 15 MB. When you choose Extract rows, a PDF, image, or unstructured text is sent to Google Gemini through Colosseum for processing; CSV and structured lines are parsed on the server and are not sent to Gemini; extracted entries are only saved after you review and confirm them. See the <Link href="/privacy">Privacy page</Link> for provider data handling details.</p><Link className="button button-secondary" href="/settings">See how your data is stored</Link></div></WorkspaceLayout>;
  return null;
}

function WorkspaceLayout({section,title,description,actions,notice,setNotice,children}:{section:Section;title:string;description:string;actions?:React.ReactNode;notice:string;setNotice:(v:string)=>void;children:React.ReactNode}){const Icon=sectionIcons[section];return <section className="section-page"><Link href="/" className="back-link">← Dashboard</Link><div className="section-heading"><div className="section-icon"><Icon size={20}/></div><div><h1>{title}</h1></div>{actions&&<div className="section-heading-actions" data-guide={`${section}-actions`}>{actions}</div>}</div><p className="section-description">{description}</p>{notice&&<div role="status" className="notice"><Check size={15}/><span>{notice}</span><button onClick={()=>setNotice("")} aria-label="Dismiss"><X size={14}/></button></div>}<div className="section-body" data-guide={`${section}-body`}>{children}</div></section>}
function Empty({title,detail,action}:{title:string;detail:string;action?:React.ReactNode}){return <div className="section-empty"><div className="empty-state-icon"><BookOpen size={18}/></div><h2>{title}</h2><p>{detail}</p>{action&&<div className="section-empty-actions">{action}</div>}</div>}
function Modal({title,open,close,children}:{title:string;open:boolean;close:()=>void;children:React.ReactNode}){
  const dialogRef=useRef<HTMLElement>(null);
  const closeRef=useRef(close);
  useEffect(()=>{closeRef.current=close},[close]);
  useEffect(()=>{
    if(!open)return;
    const previouslyFocused=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const dialog=dialogRef.current;
    dialog?.querySelector<HTMLElement>("input, textarea, select, button")?.focus();
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.key==="Escape"){event.preventDefault();closeRef.current();return}
      if(event.key!=="Tab"||!dialog)return;
      const focusable=Array.from(dialog.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]:not([tabindex='-1'])")).filter(el=>!el.hasAttribute("disabled"));
      if(!focusable.length)return;
      const first=focusable[0],last=focusable[focusable.length-1];
      if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus()}
      else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus()}
    };
    document.addEventListener("keydown",onKeyDown);
    return()=>{document.removeEventListener("keydown",onKeyDown);previouslyFocused?.focus()};
  },[open]);
  if(!open)return null;
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)close()}}><section ref={dialogRef} className="workflow-modal" role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button className="icon-button" onClick={close} aria-label="Close dialog"><X size={18}/></button></header>{children}</section></div>
}
function Field({label,children}:{label:string;children:React.ReactNode}){return <label className="workflow-field"><span>{label}</span>{children}</label>}
function formatBytes(n:number){return n<1024?`${n} B`:n<1048576?`${(n/1024).toFixed(0)} KB`:`${(n/1048576).toFixed(1)} MB`}


