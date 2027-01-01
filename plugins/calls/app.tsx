// The page Calls; page/ has its parts. This page, and the menu of Calls for Mac, show that a call is listened to; other BB screens do not change.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { definePluginApp, experimental_ProviderModelPicker as ProviderModelPicker, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Panel, Pill } from "./page/look";
import type { AgentChoice, AgentView, CallRow, Heard, Role, SettingsView, rpcContract } from "./contract";
import { openItems } from "./core/model";
import { enterWindow, isPhone, NO_CALL_SOUND, type ListenerState, type ModelState } from "./listener/listener";
import { chooseSpeechModel, isMac, isOlder, lookForProgram, PROGRAM_VERSION, SPEECH_MODELS } from "./listener/program";
import { isRecorded, NOT_HEARD, startCall, stopRecording, useListener, useProgram } from "./listener/use-listener";
import { CallNav } from "./page/list";
import { Checklist, Hints, Materials, Said, Talk, showsResult, type Draft, type ListName, type TopView } from "./page/parts";
import { clock, count, day, elapsed, errorText, newestHint, planned, readAgain, useCallList, useCallView, useNow, type CallList, type Rpc } from "./page/state";
import "./page.css";
import MAC_RELEASE from "./mac/release.json";

/** Stop, from the window that records or from any other one: the server passes it on to the recording window. */
const stopCall = (rpc: Rpc): Promise<unknown> => Promise.all([stopRecording(), rpc.call("call_stop")]).finally(readAgain);

/** So long an error of a button stays on the page. */
const ERROR_SECONDS = 15;
/** So long Hint now waits for the agent. */
const THINKING_SECONDS = 30;

/** This browser asks for the sound of the call too. The choice of this computer, so it stays in it. */
const CALL_SOUND = "calls-with-call-sound";
const withCallSound = () => localStorage.getItem(CALL_SOUND) !== "no";

/** The open call; null: a new one that has no folder yet. `slot` changes when the user opens another, so the parts begin anew. */
interface Open { slot: number; callId: string | null }
/** Null: the list of calls. One screen at a time: while the user is in a call, nothing else is on the page. */
let lastOpen: Open | null = null;
/** Messages the user began to edit, by call. */
const drafts = new Map<string, Draft>();
let slots = 0;
/** The time of listening that already opened its call by itself, so the user can go back to the list while it runs. */
let openedStretch: string | null = null;
let lastSettings: SettingsView | null = null;

/** idle: nobody listens to this call; elsewhere: another window does. */
type Phase = "idle" | "starting" | "listening" | "stopping" | "elsewhere";

/**
 * One screen for a call before Start, while it is listened to and after Stop. The press shows at once: the phase comes from
 * this window's own listener, not from the server's answer.
 */
function CallScreen({ rpc, open, list, settings, error, onOpened, onError, onErrorSeen, onSetUp, onBack }: {
  rpc: Rpc; open: Open; list: CallList | undefined; settings: SettingsView | null; error: string | null;
  onOpened: (callId: string) => void; onError: (cause: unknown) => void; onErrorSeen: () => void; onSetUp: () => void; onBack: () => void;
}) {
  const { callId } = open;
  const program = useProgram();
  const listener = useListener();
  const { value: call, error: readError } = useCallView(rpc, callId);
  /** What the list knows of the call shows at once, before its files are read. */
  const row = call ?? list?.calls.find((known) => known.callId === callId);
  const loading = callId !== null && call === undefined;
  const [title, setTitle] = useState<string | null>(null);
  const [stopPressed, setStopPressed] = useState(false);
  /** Hint now was pressed: the newest hint then, and when. */
  const [asked, setAsked] = useState<{ after: number; at: number } | null>(null);

  const mine = isRecorded(open.slot, callId);
  const records = mine && listener.phase !== "idle";
  const phase: Phase = records ? (stopPressed ? "stopping" : listener.phase) : callId !== null && list?.listening?.callId === callId && list.listening.stretchId !== listener.stretchId ? "elsewhere" : "idle";
  const running = phase !== "idle";
  const other = !running && (list?.listening != null || listener.phase !== "idle");
  const started = running || (row !== undefined && row.heardAt !== null);
  const now = useNow(running);
  const since = (records ? listener.startedAt : list?.listening?.startedAt) ?? now;

  const making = useRef<Promise<string> | null>(null);
  /** The id of the open call; a new one gets its folder now, once: a click on Start also ends the typing of the name, and both ask. */
  const ensure = (): Promise<string> => {
    if (callId !== null) return Promise.resolve(callId);
    making.current ??= rpc.call("call_new", { title: title?.trim() ?? "" }).then((made) => {
      onOpened(made.callId);
      return made.callId;
    }).catch((cause: unknown) => {
      making.current = null;
      throw cause;
    });
    return making.current;
  };
  const act = (work: Promise<unknown>): Promise<unknown> => {
    onErrorSeen();
    return work.catch((cause: unknown) => {
      onError(cause);
      throw cause;
    });
  };
  const quietly = (work: Promise<unknown>) => void act(work).catch(() => undefined);
  const saveTitle = () => {
    const words = title?.trim() ?? "";
    if (words !== "" && words !== row?.title) quietly(callId === null ? ensure() : rpc.call("call_rename", { callId, title: words }));
    if (callId !== null) setTitle(null);
  };
  const start = () => {
    if (settings === null) return;
    onErrorSeen();
    startCall(rpc, settings, open, ensure, withCallSound()).catch(onError);
  };
  const stop = () => {
    setStopPressed(true);
    stopCall(rpc).catch(onError).finally(() => setStopPressed(false));
  };
  const canHearMore = isMac() && program.is === "absent";
  const onlyMe = canHearMore && mine && phase === "listening" && listener.callSoundProblem === NO_CALL_SOUND;
  const setUp = <> <button type="button" className="rp-link" onClick={onSetUp}>Set up Calls for Mac</button></>;
  const newest = newestHint(call);
  const waited = asked === null || newest > asked.after ? null : now - asked.at;
  const thinking = running && waited !== null && waited < THINKING_SECONDS;
  const noHint = waited !== null && !thinking && waited < THINKING_SECONDS + ERROR_SECONDS;
  const status = callStatus(phase, other && list?.listening?.callId !== callId, running ? list?.listening?.agentProblem ?? null : null, mine ? listener : { ...listener, error: null }, row, error ?? readError, noHint);
  const topics = call?.topics ?? [];
  const steps = call?.nextSteps ?? [];
  /** While the call runs its plan matters, after it the next steps; the user's own choice holds until Start or Stop. */
  const [chosen, setChosen] = useState<ListName | null>(null);
  /** The hint board takes the room of the other parts; they stay as they are behind it. */
  const [chosenView, setChosenView] = useState<TopView | null>(null);
  const writesResult = settings?.writeResult === true;
  /** Once the result stood here it stays until Start or the user's own choice, however long the agent writes. */
  const [resultCame, setResultCame] = useState(false);
  const [wasRunning, setWasRunning] = useState(running);
  if (wasRunning !== running) {
    setWasRunning(running);
    setChosen(null);
    setChosenView(null);
    setResultCame(false);
  }
  if (!running && !resultCame && showsResult(call, running, writesResult)) setResultCame(true);
  /** The message the user edits: it lasts while the user looks at another tab or another call, or goes on with this one. */
  const [draft, setDraft] = useState<Draft | null>(callId === null ? null : drafts.get(callId) ?? null);
  useEffect(() => {
    if (callId !== null) void (draft === null ? drafts.delete(callId) : drafts.set(callId, draft));
  }, [callId, draft]);
  const withResult = !running && (resultCame || showsResult(call, running, writesResult));
  const view: TopView = chosenView ?? (withResult ? "result" : "hints");
  // The result shows the next steps, so the plan stays beside it, with what was not discussed.
  const planned = topics.length > 0 || (call?.goal ?? null) !== null;
  const shownList: ListName = !started ? "plan" : chosen ?? (running || (withResult && planned) ? "plan" : "next-steps");
  const onSave = (name: ListName) => (text: string, from: string) => act(ensure().then((id) => rpc.call("list_save", { callId: id, list: name, text, from })));
  const onTick = (name: ListName) => ({ number, text }: { number: number; text: string }, done: boolean) => callId !== null && quietly(rpc.call("list_tick", { callId, list: name, number, text, alone: (name === "plan" ? topics : steps).filter((item) => item.text === text).length === 1, done }));
  const tabs = (
    <span className="ca-switch">
      {([["plan", "Call plan"], ["next-steps", steps.length === 0 ? "Next steps" : `Next steps ${steps.length}`]] as const).map(([name, label]) => (
        <button key={name} type="button" aria-pressed={shownList === name} onClick={() => setChosen(name)}>{label}</button>
      ))}
    </span>
  );
  const listPart = (name: ListName) => (
    <Checklist
      key={name} name={name === "plan" ? "Call plan" : "Next steps"} title={started ? tabs : "Call plan"} className={started ? "ca-list" : "ca-fill"} hidden={shownList !== name}
      goal={name === "plan" ? call?.goal ?? null : null} openFirst={started} items={name === "plan" ? topics : steps}
      side={loading || name === "next-steps" || topics.length === 0 ? "" : started ? `${openItems(topics).length} of ${topics.length} open` : count(topics.length, "topic")}
      empty={loading ? "" : name === "plan" ? started && !running ? "This call had no plan: a goal and topics to discuss." : started ? "The agent writes the plan in the first minutes and ticks what you have discussed." : "What you want from the call and what to talk about. Press Prepare to get it now; without it the agent writes one in the first minutes of the call." : "What you and the others promised to do. The agent writes it here during the call and after Stop."} onTick={onTick(name)} onSave={onSave(name)}
    />
  );
  const talk = <Talk rpc={rpc} callId={callId} threadId={call?.threadId ?? null} started={started} running={running} prepared={(call?.materialList.length ?? 0) + topics.length > 0} result={call?.result ?? null} ensure={ensure} onError={onError} />;
  return (
    <div className="ca-call">
      <section className={"ca-bar" + (running ? " ca-bar-on" : "")}>
        <button type="button" className="ca-back" aria-label="All calls" title="All calls" onClick={onBack}><span aria-hidden="true">‹</span></button>
        <span className="ca-dot" aria-hidden="true" />
        <div className="ca-bar-text">
          <div className="ca-title">
            <input aria-label="Name of the call" placeholder="New call: who is it with?" maxLength={200} value={title ?? row?.title ?? ""} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
            {running && <span className="ca-time">{elapsed(now - since)}</span>}
            {!running && row !== undefined && (
              <button type="button" className="rp-link" onClick={() => quietly(rpc.call("call_archive", { callId: row.callId, archived: !row.archived }))}>{row.archived ? "Unarchive" : "Archive"}</button>
            )}
          </div>
          <div role="status" className={status.problem ? "ca-problem" : "rp-muted"} title={status.detail ?? status.text}>
            {status.text}
            {onlyMe && setUp}
          </div>
        </div>
        {running && (
          <button type="button" className="rp-btn ca-side-button" disabled={thinking || (phase !== "listening" && phase !== "elsewhere")} onClick={() => {
            setAsked({ after: newest, at: Date.now() / 1000 });
            act(rpc.call("hint_now")).catch(() => setAsked(null));
          }}>{thinking ? "Thinking…" : "Hint now"}</button>
        )}
        {running ? (
          <button key="main" type="button" className="rp-btn ca-main-button ca-stop" disabled={phase === "stopping" || stopPressed} onClick={stop}>Stop</button>
        ) : (
          <button key="main" type="button" className="rp-btn ca-main-button" disabled={settings === null || other || isPhone() || (program.state !== null && program.state.model.state !== "ready")} onClick={start}>{started ? "Continue call" : "Start call"}</button>
        )}
        <span className="ca-progress" style={{ width: `${loadedShare(listener) * 100}%` }} aria-hidden="true" />
      </section>
      {phase === "idle" && !other && !row?.archived && <ProgramNotice onSetUp={onSetUp} />}
      {started ? (
        <div className={"ca-parts" + (view === "board" ? " ca-on-board" : "")}>
          <div className="ca-column ca-wide">
            <Hints rpc={rpc} call={call} running={running} large={settings?.largeHints ?? 0} writesResult={writesResult} view={view} onView={setChosenView} draft={draft} onDraft={setDraft} onTick={onTick("next-steps")} onError={onError} />
            <Said rpc={rpc} call={call} running={running} listener={mine ? listener : null} onError={onError} />
          </div>
          <div className="ca-column">
            {listPart("plan")}
            {listPart("next-steps")}
            {talk}
          </div>
        </div>
      ) : (
        <div className="ca-parts ca-before">
          <div className="ca-column ca-wide">{talk}</div>
          <div className="ca-column">
            {listPart("plan")}
            {(call?.materialList.length ?? 0) > 0 && <Materials rpc={rpc} call={call} title="Materials" onError={onError} />}
          </div>
        </div>
      )}
    </div>
  );
}

/** Before a call: the Mac program is missing or old, said where the user looks first, with the button that repairs it. */
function ProgramNotice({ onSetUp }: { onSetUp: () => void }) {
  const { is, state } = useProgram();
  const old = state !== null && isOlder(state.version);
  if (!window.isSecureContext && !isPhone()) return (
    <section className="ca-notice" role="note">
      <div>
        <b>A call cannot be heard at this address of BB</b>
        <span>Open BB at an address with https, or on the computer where it runs. Browsers and Calls for Mac give no sound to a page at http on another computer.</span>
      </div>
    </section>
  );
  if (!isMac() || (is !== "absent" && !old)) return null;
  return (
    <section className="ca-notice" role="note">
      <div>
        <b>{old ? "Update Calls for Mac" : "Calls for Mac is not running: the text will not show who speaks"}</b>
        <span>{old ? `You have version ${state.version}, the new one is ${PROGRAM_VERSION}. The old one works until then.` : "It hears you and the others apart. Open it from Applications, or set it up."}</span>
      </div>
      <button type="button" className="rp-btn" onClick={onSetUp}>{old ? "Update" : "Set up"}</button>
    </section>
  );
}

/** The first files are tiny; their sum would read "0 of 0 MB". */
const isLoading = (m: ModelState) => m.state === "loading" && m.totalBytes > 5e6;
const loadedShare = ({ models: { exact } }: ListenerState): number => {
  return isLoading(exact) ? exact.loadedBytes / exact.totalBytes : 0;
};

const unsavedText = (phrases: number) => `Not saved yet: ${count(phrases, "phrase")}. Keep this window open.`;

/** The line under the title. `detail` has the technical reason, for the hover. */
interface Status { text: string; problem: boolean; detail?: string }

/** How the speech model stands. Null: it works as it should, so there is nothing to say. */
function modelStatus({ models: { quick, exact } }: ListenerState): Status | null {
  const failed = (reason: string | null) => ({ text: "Speech to text does not work. Reload the page.", problem: true, detail: reason ?? undefined });
  // None: it left the memory, and Start brings it back.
  if (exact.state === "ready" || (exact.state === "none" && quick.state === "none")) return null;
  if (exact.state === "failed") return quick.state === "failed" ? failed(exact.message) : { text: "The small speech model works here: expect more mistakes.", problem: false, detail: exact.message ?? undefined };
  if (exact.state === "none" && quick.state === "failed") return failed(quick.message);
  const text = isLoading(exact) || isLoading(quick) ? "Speech model: downloading." : "Speech model: starting.";
  return { text: quick.state === "ready" ? `${text} A small one works until then.` : text, problem: false };
}

/** What matters most now, in one line with a place of its own, so nothing moves when it changes. Words that BB refused are told beside it: only here can the user still copy them. */
function callStatus(...of: Parameters<typeof statusNow>): Status {
  const now = statusNow(...of);
  const { undelivered } = of[3];
  return undelivered === null ? now : { text: now.problem ? `${now.text} ${undelivered}` : undelivered, problem: true, detail: [now.detail ?? now.text, undelivered].join("\n") };
}
function statusNow(phase: Phase, other: boolean, agentProblem: string | null, listener: ListenerState, call: CallRow | undefined, error: string | null, noHint: boolean): Status {
  const problem = (text: string) => ({ text, problem: true });
  const fine = (text: string) => ({ text, problem: false });
  if (listener.soundLost && phase === "listening") return problem("No sound from the microphone. Check if another app uses it.");
  // Before the page's own errors: while BB is away each of its requests fails too.
  if (listener.unsaved > 0) return { ...problem(unsavedText(listener.unsaved)), detail: listener.unsavedWhy };
  if (listener.error !== null) return problem(listener.error);
  if (error !== null) return problem(error);
  if (agentProblem !== null) return { ...problem("No hints for now, it tries again by itself. The text is saved."), detail: agentProblem };
  if (noHint) return fine("No new hint yet.");
  if (phase === "elsewhere") return fine(`Listening ${isPhone() ? "on your computer" : "in another window"}. You can stop it here.`);
  const model = modelStatus(listener);
  if (phase === "idle") {
    const about = call === undefined ? "" : call.heardAt !== null
      ? `${day(call.heardAt)}, ${clock(call.heardAt)}, ${Math.max(1, Math.round(call.heardSeconds / 60))} min, ${count(call.hints, "hint")}. `
      : call.when !== null ? `Planned for ${planned(call.when)}. ` : "";
    if (other) return fine(`${about}Another call is listened to now.`);
    if (isPhone()) return fine(`${about}To listen, open this page on your computer.`);
    if (call?.archived) return fine(`${about}Archived.`);
    return model === null ? fine(`${about}${call?.heardAt ? "The text is saved." : "When the call begins, press Start call."}`) : { ...model, text: `${about}${model.text}` };
  }
  if (phase === "starting") {
    return fine(listener.asks === "call sound" ? "Not recording yet. Choose the call in the browser's window, with its sound." : listener.asks === "microphone" ? "Not recording yet. Allow the microphone in the browser." : listener.asks === "program" ? "Not recording yet. Press Allow in the window of Calls for Mac." : "Not recording yet. BB starts the call.");
  }
  if (phase === "stopping") return fine("Stopping. The last words become text.");
  const writes = Object.values(listener.models).some((m) => m.state === "ready");
  if (listener.callSoundProblem === NO_CALL_SOUND && isMac()) return problem("Only your microphone is heard, so the text does not show who speaks. Press Stop, open Calls for Mac, then Continue call.");
  if (writes && listener.callSoundProblem !== null) return { text: listener.callSoundProblem, problem: listener.callSoundProblem !== NO_CALL_SOUND && listener.callSoundProblem !== NOT_HEARD };
  return model ?? fine(listener.callSoundProblem ?? (listener.callSound ? "Listening to you and the others." : "Microphone only: the text has no names."));
}

/** The download and how the program stands. */
function MacProgram() {
  const program = useProgram();
  if (!isMac()) return null;
  const { is, state } = program;
  const download = (main: boolean) => <a className={"rp-btn" + (main ? " ca-main-link" : "")} href={MAC_RELEASE.address} target="_blank" rel="noreferrer">Download</a>;
  const old = state !== null && isOlder(state.version);
  const pill = is === "absent" ? <Pill tone="mute">Not running</Pill> : old ? <Pill tone="info">New version</Pill> : state !== null && state.model.state !== "ready" ? <Pill tone="mute">Getting ready</Pill> : is === "asks" ? <Pill tone="ok">Installed</Pill> : <Pill tone="ok">Ready</Pill>;
  return (
    <Panel title="Calls for Mac" action={pill}>
      {is === "absent" ? (
        <div className="ca-setup">
          <div>Hears you and the others in Zoom, Meet and every other program. The sound stays on this Mac.</div>
          <ol className="rp-muted ca-notes ca-steps">
            <li>Press Download (about 17 MB). Double-click Calls.zip to unpack it, if your browser has not done that, and drag the program Calls into Applications.</li>
            <li>Open Calls. macOS refuses the first time: close that window and keep the program. Open System Settings, Privacy &amp; Security, scroll down, press Open Anyway, and then Open.</li>
            <li>Press Continue, then allow the microphone and the sound of this Mac. If Chrome asks to reach apps on this device, allow it too.</li>
            <li>Calls then downloads its two models, about 1.1 GB. The first one, 0.7 GB, must be there before you can start a call.</li>
          </ol>
          <div className="ca-row">{download(true)}<span className="rp-muted">Version {PROGRAM_VERSION}. Already installed? Open it from Applications.</span></div>
        </div>
      ) : old ? (
        <div className="ca-setup">
          <div className="rp-muted">Press Download. Then quit Calls from its mark at the top of the screen, and put the new one into Applications.</div>
          <div className="ca-row">{download(false)}</div>
        </div>
      ) : state !== null && state.model.state !== "ready" ? (
        <div className="rp-muted" title={state.model.message}>
          {state.model.state === "failed" ? "The speech model does not download. The program tries again by itself." : <Loading what="Downloading the speech model" model={state.model} />}
        </div>
      ) : (
        <div className="rp-muted" title={state?.voices.message}>{is === "asks" ? "At the first Start call it asks if this page may record. Press Allow." : state?.voices.state === "loading" && state.voices.totalBytes > 0
          ? <Loading what="You can start a call; it tells the others apart when this is done. Downloading the second model" model={state.voices} />
          : `Version ${state?.version}. It records only between Start and Stop.${state?.voices.state === "failed" ? " It cannot tell the others apart now; the text works." : ""}`}</div>
      )}
    </Panel>
  );
}
/** The user picks by language: no model knows them all. */
function SpeechModels() {
  const { is, state } = useProgram();
  const [problem, setProblem] = useState<string | null>(null);
  if (is === "asks") return <Panel title="Speech model of Calls for Mac"><div className="rp-muted">To choose another model, for fewer mistakes in Russian or for languages such as Kazakh and Georgian, press Start call once and then Allow. The choice comes up here at once.</div></Panel>;
  if (state === null || isOlder(state.version)) return null;
  const busy = state.phase !== "idle";
  const { model } = state;
  return (
    <Panel title="Speech model of Calls for Mac" list>
      <div className="rp-muted ca-settings-note">{busy ? "You can change the model after the call." : "Pick the model for the languages of your calls. A change downloads the new model, up to 0.8 GB. You cannot start a call until it is there. Then the other one is deleted."}</div>
      {problem !== null && <div className="ca-problem ca-settings-note" role="alert">{problem}</div>}
      {SPEECH_MODELS.map(({ name, title, note, languages }) => (
        <div key={name} className="rp-row ca-speech-model">
          <div className="rp-grow">
            <div>{title}</div>
            <div className="rp-muted">{note} Knows {languages.join(", ")}.</div>
            {name === state.speechModel && model.state === "loading" && <div className="rp-muted"><Loading what="Downloading" model={model} /></div>}
            {name === state.speechModel && model.state === "failed" && <div className="ca-problem" title={model.message}>It does not download. The program tries again by itself. If you used another model before, choose it to start a call now.</div>}
          </div>
          {name !== state.speechModel
            ? <button type="button" className="rp-btn" disabled={busy} aria-label={`Use ${title}`} onClick={() => { setProblem(null); chooseSpeechModel(name).catch((error: unknown) => setProblem(errorText(error))); }}>Use this one</button>
            : model.state === "ready" ? <Pill tone="ok">In use</Pill> : <Pill tone="mute">Chosen</Pill>}
        </div>
      ))}
    </Panel>
  );
}
const Loading = ({ what, model }: { what: string; model: { loadedBytes: number; totalBytes: number } }) => (
  <>
    {what}: {megabytes(model.loadedBytes)} of {megabytes(model.totalBytes)} MB.
    <div className="ca-loading" aria-hidden="true"><div style={{ width: `${(100 * model.loadedBytes) / Math.max(1, model.totalBytes)}%` }} /></div>
  </>
);
const megabytes = (bytes: number) => Math.round(bytes / 1e6);

function HowItWorks() {
  return (
    <Panel title="How it works">
      <ul className="rp-muted ca-notes">
        <li>Before the call, tell the agent about it by voice or text and press Prepare. It looks up what it can reach, such as your notes, calendar and the web, and writes the plan and a brief. The hints use them.</li>
        <li>When the call begins, press Start call. It writes the talk down and dials nobody. Stop ends it, Continue call adds to the same call.</li>
        <li>A hint comes when the agent finds something worth saying, not on a timer. It reads the talk soon after the others finish a thought, and often it stays silent, so that you do not get a stream. When you want one at once, press Hint now: it comes in some seconds.</li>
        <li>Calls for Mac hears you and the others in any program. It goes on when you close this window; Stop is also in its mark at the top of the screen.</li>
        <li>Without the program, this window listens, so keep it open. In Chrome, choose the tab with the call and leave its sound on. In the BB app only your microphone is heard, so leave the call on the speakers: with headphones the others are not in the text. Firefox and Safari cannot listen.</li>
        <li>With the program, the transcript tells the others apart by voice: first Person 1, Person 2, then a name when the agent hears it in the talk. It can mistake a voice or a name. Press a name to change it.</li>
        <li>The models stay on your computer after the first download: 1.1 GB for the program, 1.4 GB for a browser. When you change the speech model of the program, it downloads the other one.</li>
        <li>Tell the others that the call is turned into text, and ask if that is fine with them: in many places the law requires it.</li>
        <li>The sound of a call never leaves this computer and is not saved. The text goes to the call's folder on your BB server and to its agent, so to the company of the model you chose above.</li>
        <li>After Stop the agent writes the result: what you take away, who promised what, and a message to the others that you can edit and copy. You can prepare more and continue, or ask for a summary or what you missed.</li>
        <li>The microphone inside a message box is BB's own voice input: your words become text there, and you send them.</li>
        <li>The agent is told to follow only what you send, and to take what is said on the call as information.</li>
        <li>The agent that reads the call can also read your skills, and the notes and other places you connect in the plugin's settings. It is an ordinary agent of your BB, with the rights that your agents have there.</li>
        <li>A second agent prepares the call and looks things up. It is an ordinary agent of your BB too, so it can use the web. It gets your messages and what it prepared, not what was said, and it is told to read and to send nothing.</li>
      </ul>
    </Panel>
  );
}

/** What to look at before a call: is the sound of the others asked for, and was each sound heard before. */
function ListenPanel({ rpc }: { rpc: Rpc }) {
  const [sound, setSound] = useState(withCallSound);
  const program = useProgram();
  const [heard, setHeard] = useState<Heard | null>(null);
  useEffect(() => {
    rpc.call("heard_get").then(setHeard, () => setHeard({}));
  }, [rpc]);
  const state = (at: number | undefined) =>
    heard === null ? <Pill tone="mute">…</Pill> : at === undefined ? <Pill tone="mute">Not heard yet</Pill> : <Pill tone="mute">Last heard {day(at)}, {clock(at)}</Pill>;
  return (
    <Panel title="Sound" list>
      {program.is === "absent" && <label className="rp-row ca-check">
        <input type="checkbox" checked={sound} onChange={(e) => {
          setSound(e.target.checked);
          localStorage.setItem(CALL_SOUND, e.target.checked ? "yes" : "no");
        }} />
        Record the others too (Chrome asks which tab)
      </label>}
      <div className="rp-row">
        <span className="rp-grow">Your microphone</span>
        {state(heard?.microphoneAt)}
      </div>
      <div className="rp-row">
        <span className="rp-grow">The others</span>
        {state(heard?.callSoundAt)}
      </div>
    </Panel>
  );
}

/** Names as the user spells them, and the words the speech model writes for them. */
function Dictionary({ rpc }: { rpc: Rpc }) {
  const [saved, setSaved] = useState<string | null>(null);
  /** `from`: the text as it stood when the user began. */
  const [typed, setTyped] = useState<{ text: string; from: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const read = useCallback(() => void rpc.call("dictionary_get", null).then(({ text }) => setSaved(text), (error: unknown) => setProblem(errorText(error))), [rpc]);
  useEffect(read, [read]);
  const save = (change: { text: string; from: string }) => rpc.call("dictionary_save", change).then(({ ok }) => {
    setProblem(ok ? null : "Somebody changed the dictionary meanwhile. Copy your text, press Cancel and Edit, and put it in again.");
    // What the user typed while this was on its way stays.
    if (ok) setTyped((is) => (is === null || is.text === change.text ? null : { text: is.text, from: change.text }));
    read();
  }, (error: unknown) => setProblem(errorText(error)));
  return (
    <Panel title="Dictionary" list>
      <div className="rp-muted ca-settings-note">Names that speech to text writes wrong, one per line: first as you spell it, then as it was written. For example: Globex: glow bex, globe ex</div>
      {problem !== null && <div className="ca-problem ca-settings-note" role="alert">{problem}</div>}
      {typed === null
        ? <pre className="ca-settings-note ca-dictionary">{saved === "" ? "Empty" : saved}</pre>
        : <textarea className="ca-edit ca-dictionary-text" autoFocus aria-label="Dictionary, one name per line" rows={Math.min(16, Math.max(5, typed.text.split("\n").length + 1))} value={typed.text} onChange={(e) => setTyped({ ...typed, text: e.target.value })} />}
      <div className="ca-settings-note ca-row">
        {typed === null
          ? <button type="button" className="rp-link" disabled={saved === null} onClick={() => saved !== null && setTyped({ text: saved, from: saved })}>Edit</button>
          : <><button type="button" className="rp-link" onClick={() => void save(typed)}>Save</button><button type="button" className="rp-link" onClick={() => { setTyped(null); setProblem(null); read(); }}>Cancel</button></>}
      </div>
    </Panel>
  );
}

const AGENTS: { role: Role; title: string; note: string }[] = [
  { role: "call", title: "During the call", note: "Gives the hints and writes the result. A fast model gives its hints sooner." },
  { role: "prepare", title: "Before the call", note: "Prepares the call with you and looks things up." },
];
/** Any provider, model, reasoning level and profile that this BB offers, for each of the two agents. */
function Agents({ rpc }: { rpc: Rpc }) {
  const [agents, setAgents] = useState<Record<Role, AgentView> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const read = useCallback(() => rpc.call("agents_get").then(setAgents).catch((error: unknown) => setProblem(errorText(error))), [rpc]);
  useEffect(() => void read(), [read]);
  const save = (role: Role, choice: AgentChoice | null) => {
    setProblem(null);
    // The choice shows at once; what BB makes of it follows.
    if (choice !== null) setAgents((now) => (now === null ? now : { ...now, [role]: { ...now[role], ...choice, chosen: true } }));
    rpc.call("agents_save", { role, choice }).catch((error: unknown) => setProblem(errorText(error))).finally(read);
  };
  return (
    <Panel title="Agents and models" list>
      <div className="rp-muted ca-settings-note">Choose any model of your BB. It counts from the next new call; with another provider, an older call goes on in a new chat too.</div>
      {problem !== null && <div className="ca-problem ca-settings-note" role="alert">{problem}</div>}
      {agents === null ? <div className="rp-muted ca-settings-note">{problem === null ? "Asking BB for its models" : ""}</div> : AGENTS.map(({ role, title, note }) => {
        const { providerId, model, reasoningLevel, serviceTier, profile, profiles, chosen, hostId, problem: failed } = agents[role];
        return (
          <div key={role} className="rp-row ca-speech-model">
            <div className="rp-grow">
              <div>{title}</div>
              <div className="rp-muted">{note}</div>
              {failed !== null && <div className="ca-problem" role="alert">BB names no model: {failed}</div>}
            </div>
            <div className="ca-agent">
              <ProviderModelPicker value={{ providerId, model, reasoningLevel, ...(serviceTier === "" ? {} : { serviceTier }) }} routing={{ kind: "host", hostId }} align="end"
                onChange={(next) => save(role, { providerId: next.providerId, model: next.model, reasoningLevel: next.reasoningLevel, serviceTier: next.serviceTier ?? "", profile: next.providerId === providerId ? profile : "" })} />
              {profiles.length > 0 && (
                <label className="ca-row">Profile
                  <select className="ca-select" value={profile} onChange={(e) => save(role, { providerId, model, reasoningLevel, serviceTier, profile: e.target.value })}>
                    <option value="">Default</option>
                    {profiles.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                  </select>
                </label>
              )}
              {chosen ? <button type="button" className="rp-link" onClick={() => save(role, null)}>Use the default of BB</button> : <span className="rp-muted">The default of BB</span>}
            </div>
          </div>
        );
      })}
    </Panel>
  );
}

function SettingsList({ v }: { v: SettingsView }) {
  const rows: [string, string][] = [
    ["Stops by itself", `after ${v.silenceStopMinutes} min of silence or ${v.maxCallMinutes} min in all`],
    ["Hints", `when they help, the ${v.largeHints} most important large on top`],
    ["The agent reads the talk", `soon after each thought of the others, and about every ${v.heartbeatSeconds} s while somebody speaks`],
    ["Reminder of open topics", v.notify && v.reminderMinutes > 0 ? `every ${v.reminderMinutes} min by your own program` : "off"],
    ["Hints by your own program", v.notify ? "on" : "off"],
    ["Result after a call", v.writeResult ? "the agent writes it after Stop" : "only when you ask for it"],
    ["Speech model of the page", `${v.sttModel} · ${v.listener.languages.join(", ") || "the languages of this browser"}`],
    ["Prep notes folder", v.notesFolder || "not set"],
    ["Calls folder", v.callsFolder],
  ];
  return (
    <Panel title="Settings" list>
      <div className="rp-muted ca-settings-note">To change any of these, open BB Settings, Plugins, Calls.</div>
      {rows.map(([name, value]) => (
        <div key={name} className="rp-row">
          <span className="rp-grow">{name}</span>
          <span className="rp-muted">{value}</span>
        </div>
      ))}
    </Panel>
  );
}

export function CallsPage() {
  const rpc = useRpc<typeof rpcContract>();
  const { value: list, error: listError } = useCallList(rpc);
  const listener = useListener();
  const [settings, setSettings] = useState(lastSettings);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const [tab, setTab] = useState<"calls" | "settings">("calls");
  const [open, setOpen] = useState(lastOpen);
  const busy = listener.phase !== "idle" || list?.listening != null;
  const onError = useCallback((cause: unknown) => setError(errorText(cause)), []);
  const choose = (next: Open | null) => {
    lastOpen = next;
    setOpen(next);
  };
  useEffect(lookForProgram, []);
  // An error of a button leaves by itself; a problem that goes on has its own line.
  useEffect(() => {
    if (error === null) return;
    const timer = setTimeout(() => setError(null), ERROR_SECONDS * 1000);
    return () => clearTimeout(timer);
  }, [error]);
  const connected = useRealtimeConnectionState() === "connected";
  useEffect(() => {
    if (!connected && lastSettings !== null) return;
    let again: ReturnType<typeof setTimeout> | undefined;
    rpc.call("settings_get").then((answer) => {
      setSettings((lastSettings = answer));
    }, (cause: unknown) => {
      onError(cause);
      // Start waits for the settings, so they are asked for again.
      if (lastSettings === null) again = setTimeout(() => setTries((n) => n + 1), 3000);
    });
    return () => clearTimeout(again);
  }, [rpc, onError, connected, tries]);
  const known = (callId: string | null) => callId !== null && list?.calls.some((call) => call.callId === callId) === true;
  const show = (callId: string | null) => {
    setError(null);
    choose({ slot: ++slots, callId });
  };
  // A call that starts, in this window or in another one, opens on every screen that shows the list: so the phone beside the user follows.
  const live = list?.listening;
  useLayoutEffect(() => {
    if (live == null || live.stretchId === openedStretch) return;
    openedStretch = live.stretchId;
    if (open === null) show(live.callId);
  }, [live?.stretchId]);
  /** The call that is listened to has Stop in its own bar. */
  const barShown = tab === "calls" && open !== null && (listener.phase === "idle" ? live?.callId === open.callId : isRecorded(open.slot, open.callId));
  const top = tab === "settings" || open === null;
  return (
    <div className="rp-root ca-root">
      <main className={"rp-main ca-page" + (tab === "calls" ? " ca-page-calls" : "")}>
        {(top || (busy && !barShown)) && <div className="ca-top">
          {top && <div className="rp-tabs" role="tablist" aria-label="Calls sections">
            {(["calls", "settings"] as const).map((key) => (
              <button key={key} type="button" role="tab" className="rp-tab" aria-selected={tab === key} onClick={() => setTab(key)}>{key === "calls" ? "Calls" : "Settings"}</button>
            ))}
          </div>}
          {busy && !barShown && (
            <LiveMark rpc={rpc} since={listener.startedAt ?? list?.listening?.startedAt}>
              <button type="button" className="rp-btn" onClick={() => {
                setTab("calls");
                if (list?.listening != null) show(list.listening.callId);
              }}>Open</button>
            </LiveMark>
          )}
        </div>}
        {tab === "calls" ? (
          <div className="ca-screen">
            {open === null ? <CallNav notice={busy ? null : <ProgramNotice onSetUp={() => setTab("settings")} />} list={list} locked={busy} onSelect={show} onNew={() => show(null)} /> : (
              <CallScreen key={open.slot} rpc={rpc} open={open} list={list} settings={settings} error={error ?? (open.callId === null || known(open.callId) ? listError : null)}
                onOpened={(callId) => choose({ ...open, callId })} onError={onError} onErrorSeen={() => setError(null)} onSetUp={() => setTab("settings")} onBack={() => choose(null)} />
            )}
            {open === null && listError !== null && <div className="ca-problem" role="alert">The BB server does not answer: {listError}</div>}
          </div>
        ) : (
          <>
            <MacProgram />
            <SpeechModels />
            <Agents rpc={rpc} />
            <ListenPanel rpc={rpc} />
            <HowItWorks />
            <Dictionary rpc={rpc} />
            {settings !== null && <SettingsList v={settings} />}
          </>
        )}
      </main>
    </div>
  );
}

/** Beside the list and the settings: a call is listened to, in red, with Stop. `since` undefined: the time is not known yet. */
function LiveMark({ rpc, since, children }: { rpc: Rpc; since: number | undefined; children?: ReactNode }) {
  const { phase, unsaved } = useListener();
  const now = useNow(since != null);
  const [stop, setStop] = useState<"ready" | "sent" | "failed">("ready");
  const label = unsaved > 0 ? unsavedText(unsaved) : stop === "failed" ? "BB did not answer. Press Stop again" : stop === "sent" ? "Stopping" : phase === "stopping" ? "Saving the last words" : phase === "starting" ? "Listening starts" : `Listening${since === undefined ? "" : ` · ${elapsed(now - since)}`}`;
  return (
    <span className="ca-mark" role="status">
      <span className="ca-mark-dot" aria-hidden="true" />
      <span>{label}</span>
      {children}
      <button type="button" className="rp-btn" disabled={stop === "sent"} onClick={() => {
        setStop("sent");
        stopCall(rpc).then(() => setStop("ready"), () => setStop("failed"));
      }}>Stop</button>
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "calls", title: "Calls", icon: "Phone", path: "calls", component: CallsPage });
  app.contentScripts.register({ id: "free-memory", mount: enterWindow });
});
