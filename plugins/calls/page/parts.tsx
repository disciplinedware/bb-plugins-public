// The parts of an open call: hints, what is said, materials, the two lists and the talk with the agent.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { Markdown, experimental_VoiceInputTextarea as VoiceTextarea, useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { CallView } from "../contract";
import { planText, stepOf, type Entry } from "../core/files";
import { HINT_LABELS, hintColumns, ONE_MICROPHONE, openHints, ranked, type Hint, type HintKind } from "../core/model";
import { headOf, notListed, toRows, type RowHead, type RowOf } from "../core/shown";
import type { ListenerState } from "../listener/listener";
import { clock, day, newestHint, useFeed, useNow, type Rpc } from "./state";

const TONE: Record<HintKind, string> = { reply: "ca-blue", ask: "ca-blue", meaning: "ca-green", term: "ca-green", promise: "ca-amber", fact: "ca-green", warn: "ca-red", remind: "ca-amber" };
/** So long the newest hint has the blue frame. */
const NEW_SECONDS = 60;
/** Empty for a new one: "now" there reads as "important now". */
const ago = (seconds: number) => (seconds < NEW_SECONDS ? "" : `${Math.floor(seconds / 60)} min`);

/** A part of the call: a head and a body that scrolls by itself. */
export function Frame({ title, side, className, children, foot }: { title: ReactNode; side?: ReactNode; className?: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <section className={`ca-frame ${className ?? ""}`}>
      <div className="ca-frame-head">
        {typeof title === "string" ? <h2>{title}</h2> : title}
        <span className="rp-muted">{side}</span>
      </div>
      {children}
      {foot}
    </section>
  );
}

/** The space above the first line of a long answer, px. */
const ABOVE = 14;

/** A body that stays at its newest line, unless the user scrolled up to an older one. A long last answer shows from its first line. */
function Following({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const placed = useRef<{ top: number; answer: Element | null }>({ top: 0, answer: null });
  useLayoutEffect(() => {
    const b = box.current;
    if (!follows.current || b === null) return;
    const answer = b.querySelector(":scope > .ca-answer:nth-last-child(2)");
    const start = answer === null ? Infinity : answer.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - ABOVE;
    const end = b.scrollHeight - b.clientHeight;
    // The user scrolled inside this long answer: it stays at the place being read.
    if (start < end && answer === placed.current.answer && Math.abs(b.scrollTop - placed.current.top) >= 2) return;
    b.scrollTop = Math.min(start, end);
    placed.current = { top: b.scrollTop, answer };
  });
  return (
    <div ref={box} className="ca-frame-body" tabIndex={0} role="log" aria-label={label} onScroll={({ currentTarget: b }) => {
      follows.current = Math.abs(b.scrollTop - placed.current.top) < 2 || b.scrollHeight - b.scrollTop - b.clientHeight < 40;
    }}>
      {children}
    </div>
  );
}

const THUMB = "M5 14V7l3-5.2c1.2 0 1.9.9 1.7 2L9.3 6h3.2c.9 0 1.5.8 1.3 1.7l-1 4.8c-.2.9-.9 1.5-1.8 1.5H5zM5 7H2.2v7H5";
const ICONS = { new: "M8 3v10M3 8h10", liked: THUMB, disliked: THUMB, used: "M3 8.5l3.2 3.2L13 4.8", back: "M6 4L3 7l3 3M3 7h6a3 3 0 0 1 0 6H7" } as const;
const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <svg className={`ca-icon-${name}`} width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={ICONS[name]} /></svg>
);
/** `size`: the most important hint is the largest, the next ones are large, the rest is plain. `onBoard`: no "Used" there, the agent marks it by itself and the user's own mark is for one it did not hear. */
function HintCard({ hint: h, size, isNew, when, onBoard, onMark }: { hint: Hint; onBoard: boolean; size: "first" | "large" | "plain"; isNew: boolean; when: string; onMark: (number: number, change: { liked?: boolean | null; used?: boolean }) => void }) {
  const used = h.usedAt !== undefined;
  return (
    <article className={`ca-hint ca-hint-${size}` + (isNew ? " ca-hint-now" : "") + (h.outdated && !used ? " ca-hint-outdated" : "")}>
      <div className="rp-muted ca-hint-head">
        <span><b className={TONE[h.kind]}>{HINT_LABELS[h.kind]}</b> {when}</span>
        <button type="button" className="ca-hint-button ca-like" aria-label="Like" title="Good hint" aria-pressed={h.liked === true} onClick={() => onMark(h.number, { liked: h.liked === true ? null : true })}><Icon name="liked" /></button>
        <button type="button" className="ca-hint-button ca-dislike" aria-label="Dislike" title="Bad hint" aria-pressed={h.liked === false} onClick={() => onMark(h.number, { liked: h.liked === false ? null : false })}><Icon name="disliked" /></button>
        {used ? <button type="button" className="ca-hint-button ca-put-back" aria-label="Not used" title="Not used: put it back" onClick={() => onMark(h.number, { used: false })}><Icon name="back" /></button>
          : !onBoard && <button type="button" className="ca-hint-button" aria-label="Used" title="I said it or did it" onClick={() => onMark(h.number, { used: true })}><Icon name="used" /></button>}
      </div>
      <div className="ca-hint-text">{h.text}</div>
      {size === "first" && h.because !== "" && <div className="rp-muted ca-why">Why: {h.because}</div>}
    </article>
  );
}

/** The hints and the result share one place of the page. */
export type TopView = "result" | "hints" | "board";
/** So long after Stop the page waits for the result, seconds. */
const RESULT_WAIT = 120;
/** So long after the user asked for it the page does not offer the button again, seconds. */
const ASKED_WAIT = 15;
/** A call that ended just now shows its result, also while the agent still writes it; an older one only when it has one. `writes`: the setting writeResult. */
export const showsResult = (call: CallView | undefined, running: boolean, writes: boolean): boolean => !running && call !== undefined && (call.result !== null || (writes && isFresh(call, Date.now() / 1000)));
const stoppedAt = (call: CallView): number => call.entries.filter((entry) => entry.who === "stop").at(-1)?.at ?? 0;
const isFresh = (call: CallView, now: number): boolean => now - stoppedAt(call) < RESULT_WAIT && call.entries.some((entry) => entry.who === "user" || entry.who === "them");

type Tick = (item: { number: number; text: string }, done: boolean) => void;
const StepRow = ({ item, text, onTick }: { item: CallView["nextSteps"][number]; text: ReactNode; onTick: Tick }) => (
  <li>
    <button type="button" role="checkbox" aria-checked={item.done} className={item.done ? "ca-done" : ""} onClick={() => onTick(item, !item.done)}>
      <span aria-hidden="true">{item.done ? "✓" : "○"}</span> <span>{text}</span>
    </button>
  </li>
);
/** "Anna: the name of the signer". */
const stepLine = (text: string): string => {
  const { who, what } = stepOf(text);
  return who === null ? what : `${who}: ${what}`;
};

/** A message the user edits; `from`: as it stood when the user began; `callId`: of which call. */
export interface Draft { text: string; from: string; callId: string }
type Edits = { draft: Draft | null; onDraft: Dispatch<SetStateAction<Draft | null>> };

/** What the user has from the call, on one card: the takeaways, the promises of both sides, the message to the others. */
function Result({ rpc, call, auto, head, draft, onDraft: setTyped, onTick, onError }: Edits & { rpc: Rpc; call: CallView; /** The agent writes the result by itself after Stop. */ auto: boolean; head: ReactNode; onTick: Tick; onError: (cause: unknown) => void }) {
  const { result, callId } = call;
  const typed = draft?.callId === callId ? draft : null;
  const { value: feed } = useFeed(rpc, callId);
  /** When the user asked for the result here, in seconds; BB tells some seconds later that the agent works. */
  const [askedAt, setAskedAt] = useState(0);
  const [copied, setCopied] = useState(false);
  const older = result?.outdated === true;
  const isAsked = (at: number) => at - askedAt < ASKED_WAIT;
  const now = useNow((result === null || older) && (isFresh(call, Date.now() / 1000) || isAsked(Date.now() / 1000)));
  const failed = feed?.failed ?? null;
  const writes = failed === null && (feed?.works === true || (auto && isFresh(call, now)) || isAsked(now));
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const ask = () => {
    setAskedAt(Date.now() / 1000);
    rpc.call("agent_tell", { callId, text: "Write the next steps and the result of this call." }).catch((cause: unknown) => {
      setAskedAt(0);
      onError(cause);
    });
  };
  const button = <button type="button" className="rp-btn" onClick={ask}>Write the result</button>;
  if (result === null) return (
    <Frame title={head} className="ca-hints ca-after">
      <div className="ca-frame-body">
        {writes ? <div className="rp-muted" role="status">The agent writes the result: what you take away, the promises, and a message to them. It takes about a minute.</div>
          : <div className="ca-no-result"><div className="rp-muted">{failed === null ? "This call has no result yet." : `The agent could not write the result: ${failed}`}</div>{button}</div>}
      </div>
    </Frame>
  );
  const [yours, theirs] = [call.nextSteps.filter((s) => stepOf(s.text).who === null), call.nextSteps.filter((s) => stepOf(s.text).who !== null)];
  const save = () => typed !== null && void rpc.call("message_save", { callId, text: typed.text, from: typed.from }).then(({ ok }) => {
    // What the user typed while this was on its way stays.
    if (ok) setTyped((is) => (is === null || is.text === typed.text ? null : { ...is, from: typed.text }));
    else onError(new Error("The agent changed this message meanwhile. Copy your words, press Cancel, and edit the new one."));
  }, onError);
  return (
    <Frame title={head} className="ca-hints ca-after" side={!older ? undefined : writes ? "The agent brings it up to date" : <button type="button" className="rp-link" onClick={ask}>Bring it up to date</button>}>
      <div className="ca-frame-body ca-result">
        <div>
          <section>
            <h3>You take away</h3>
            {result.takeaways.map((row, i) => <p key={i}>{row}</p>)}
          </section>
          {([["You promised", yours], ["They promised", theirs]] as const).map(([name, steps]) => steps.length > 0 && (
            <section key={name}>
              <h3>{name}</h3>
              <ul className="ca-steps-list">{steps.map((item) => <StepRow key={item.number} item={item} text={stepLine(item.text)} onTick={onTick} />)}</ul>
            </section>
          ))}
          {call.nextSteps.length === 0 && <div className="rp-muted">Nobody promised anything.</div>}
        </div>
        {(result.message !== "" || typed !== null) && (
          <section className="ca-message">
            <div className="ca-message-head">
              <h3>Message to them</h3>
              <span className="ca-row">
                {typed !== null && <button type="button" className="rp-link" onClick={() => setTyped(null)}>Cancel</button>}
                <button type="button" className="rp-link" onClick={() => (typed === null ? setTyped({ text: result.message, from: result.message, callId }) : save())}>{typed === null ? "Edit" : "Save"}</button>
                {typed === null && <button type="button" className="rp-link" onClick={() => navigator.clipboard.writeText(result.message).then(() => setCopied(true), () => onError(new Error("The browser did not copy it. Select the message and copy it by hand.")))}>{copied ? "Copied" : "Copy"}</button>}
              </span>
            </div>
            {typed === null ? <div className="ca-message-text">{result.message}</div>
              : <textarea className="ca-message-text" autoFocus aria-label="Message to them" value={typed.text} onChange={(e) => setTyped({ ...typed, text: e.target.value })} onKeyDown={(e) => e.key === "Escape" && setTyped(null)} />}
          </section>
        )}
      </div>
    </Frame>
  );
}

/** The hints by importance: as a list beside the call, or as a board with a column for each thing the user did with them. */
export function Hints({ rpc, call, running, large, writesResult, view, onView, draft, onDraft, onTick, onError }: Edits & { rpc: Rpc; call: CallView | undefined; running: boolean; large: number; /** The agent writes the result by itself after Stop. */ writesResult: boolean; view: TopView; onView: (view: TopView) => void; onTick: Tick; onError: (cause: unknown) => void }) {
  const [hidesDisliked, setHidesDisliked] = useState(true);
  const board = view === "board";
  const hints = call?.hintList ?? [];
  const columns = hintColumns(hints);
  const list = ranked([...columns.new, ...columns.liked, ...(hidesDisliked ? [] : columns.disliked)]);
  const newest = newestHint(call);
  const onMark = (number: number, change: { liked?: boolean | null; used?: boolean }) => call !== undefined && void rpc.call("hint_mark", { callId: call.callId, number, ...change }).catch(onError);
  const now = useNow(running);
  const box = useRef<HTMLDivElement>(null);
  // The size says what matters most of what the user can still say.
  const top = openHints(hints).slice(0, large).map((h) => h.number);
  /** The user reads further down: the user stays there, and a button says that a new hint stands on top. */
  const [seenOnTop, setSeenOnTop] = useState({ number: newest, reads: false });
  const waitsAbove = running && !board && seenOnTop.reads && newest > seenOnTop.number && top.includes(newest);
  const card = (h: Hint) => (
    <HintCard key={h.number} hint={h} onBoard={board} size={h.usedAt !== undefined || !top.includes(h.number) ? "plain" : top[0] === h.number ? "first" : "large"} isNew={running && h.usedAt === undefined && h.number === newest && now - h.at < NEW_SECONDS}
      when={running ? ago(now - (h.usedAt ?? h.at)) : clock(h.usedAt ?? h.at)} onMark={onMark} />
  );
  const head = (
    <span className="ca-switch">
      {([...(running ? [] : [["result", "Result"] as const]), ["hints", "Hints"], ["board", "Hint board"]] as const).map(([name, label]) => (
        <button key={name} type="button" aria-pressed={view === name} onClick={() => onView(name)}>{label}</button>
      ))}
    </span>
  );
  if (view === "result" && call !== undefined) return <Result key={call.callId} rpc={rpc} call={call} auto={writesResult} head={head} draft={draft} onDraft={onDraft} onTick={onTick} onError={onError} />;
  if (board) return (
    <Frame title={head} className="ca-hints">
      <div className="ca-board">
        {([["New", "new"], ["Liked", "liked"], ["Disliked", "disliked"], ["Used", "used"]] as const).map(([name, column]) => (
          <section key={name} className="ca-board-column" aria-label={name}>
            <h3><Icon name={column} />{name} <span className="rp-muted">{columns[column].length}</span></h3>
            <div tabIndex={0}>{columns[column].map(card)}</div>
          </section>
        ))}
      </div>
    </Frame>
  );
  return (
    <Frame title={head} className="ca-hints" side={<label className="ca-hide"><input type="checkbox" checked={hidesDisliked} onChange={(e) => setHidesDisliked(e.target.checked)} />Hide disliked</label>}>
      {waitsAbove && <button type="button" className="ca-above" onClick={() => box.current?.scrollTo({ top: 0 })}>↑ New hint</button>}
      <div ref={box} className="ca-frame-body" aria-live="polite" onScroll={({ currentTarget: b }) => {
        const reads = b.scrollTop > 24;
        setSeenOnTop((was) => (was.reads === reads ? was : { number: newest, reads }));
      }}>
        {call !== undefined && list.length === 0 && <div className="rp-muted">{running ? "No open hints. They come by themselves, the most important on top." : hints.length > 0 ? "Nothing is left here. The hints you used are on the hint board." : "No hints in this call."}</div>}
        {list.map(card)}
      </div>
    </Frame>
  );
}

const because = (reason: string) => (reason === "stopped by the user" || reason === "listening started again" ? "" : `: ${reason}`);
/** One break: from this Stop to the next Start. */
const Pause = memo(function Pause({ from, to, reason }: { from: number; to: number; reason: string }) {
  return <div className="ca-break">Paused {clock(from)} - {day(from) === day(to) ? "" : `${day(to)}, `}{clock(to)}{because(reason)}</div>;
});
const Row = memo(function Row({ who, person, at, text, onPerson, ...head }: RowOf & { onPerson: (person: number) => void }) {
  if (who === "start") return <div className="ca-break">{day(at)}, {clock(at)}</div>;
  if (who === "stop") return <div className="ca-break">Stopped at {clock(at)}{because(text)}</div>;
  if (who === "note") return <div className="ca-break">{text === ONE_MICROPHONE ? "One microphone: no names from here" : text}</div>;
  return <SaidRow who={who} time={clock(at)} text={text} {...head} onPress={person === undefined ? undefined : () => onPerson(person)} />;
});
const SaidRow = ({ who, label, unnamed, unknown, named, timed, apart, time, text, draft, onPress }: RowHead & { who: "user" | "them"; time: string; text: string; draft?: boolean; onPress?: (() => void) | undefined }) => (
  <div className={"ca-line" + (apart ? " ca-line-first" : "") + (label === null ? " ca-line-time" : "") + (draft ? " ca-draft" : "")}>
    <span className="rp-muted">
      {named && (onPress === undefined
        ? <b className={unknown ? "" : who === "them" ? "ca-blue" : "ca-amber"}>{label}</b>
        : <button type="button" className={"ca-who ca-blue" + (unnamed ? " ca-who-asks" : "")} title={`${label}: give or change the name`} onClick={onPress}>{label}</button>)}
      {timed && <span>{time}</span>}
    </span>
    <span>{text}</span>
  </div>
);
/** The name of one of the others, for all their rows. It stands under the text, because the rows move while people speak. */
function NameRow({ person, name, onSave, onDone }: { person: number; name: string; onSave: (name: string) => void; onDone: () => void }) {
  const [typed, setTyped] = useState(name);
  return (
    <form className="ca-name" onSubmit={(e) => {
      e.preventDefault();
      onSave(typed.trim());
    }}>
      <label htmlFor="ca-name">Person {person} is</label>
      <input id="ca-name" type="text" autoFocus autoComplete="off" maxLength={60} placeholder="Name" value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === "Escape" && onDone()} />
      <button type="submit" className="rp-link">Save</button>
      <button type="button" className="rp-link rp-muted" onClick={onDone}>Cancel</button>
    </form>
  );
}

/** The bullets of the talk, grown by the agent. */
const Outline = memo(function Outline({ rows }: { rows: CallView["outline"] }) {
  return <ul className="ca-outline">{rows.map(({ level, text }, i) => <li key={i} className={level === 0 ? "ca-theme" : ""} style={{ marginInlineStart: `${level * 18}px` }}>{text}</li>)}</ul>;
});

/** What was said: the outline first, the full text and the materials behind the buttons of its head. */
export function Said({ rpc, call, running, listener, onError }: { rpc: Rpc; call: CallView | undefined; running: boolean; listener: ListenerState | null; onError: (cause: unknown) => void }) {
  const [part, setPart] = useState<"outline" | "said" | "materials" | null>(null);
  /** The person whose name the user writes now, and in which call. */
  const [naming, setNaming] = useState<{ callId: string; person: number } | null>(null);
  const callId = call?.callId;
  const onPerson = useCallback((person: number) => callId !== undefined && setNaming({ callId, person }), [callId]);
  const entries = call?.entries ?? [];
  const people = call?.people ?? [];
  const alone = listener?.phase === "listening" && !listener.callSound;
  const own = listener === null ? [] : notListed(listener.lines, entries);
  const told = call?.told ?? false;
  const rows = toRows([...entries, ...own.map((line): Entry => ({ who: line.speaker, at: line.start, text: line.text }))], alone, people, told);
  const speaking = (["them", "user"] as const).filter((speaker) => (listener?.drafts[speaker] ?? "") !== "");
  const materials = call?.materialList.length ?? 0;
  const outline = call?.outline ?? [];
  // A call from before the outline shows its text.
  const shown = part !== null && (part !== "materials" || materials > 0) ? part : running || outline.length > 0 || entries.length === 0 ? "outline" : "said";
  const head = (
    <span className="ca-switch">
      {([["outline", "Outline"], ["said", "Transcript"], ...(materials === 0 ? [] : [["materials", `Materials ${materials}`] as const])] as const).map(([key, label]) => (
        <button key={key} type="button" aria-pressed={shown === key} onClick={() => setPart(key)}>{label}</button>
      ))}
    </span>
  );
  if (shown === "materials") return <Materials rpc={rpc} call={call} title={head} onError={onError} />;
  if (shown === "outline") return (
    <Frame title={head} className="ca-fill">
      <Following key="outline" label="Outline">
        {outline.length > 0 ? <Outline rows={outline} /> : <div className="rp-muted">{running ? "What you talk about, as bullets. The agent begins in the first minute." : "No outline in this call."}</div>}
      </Following>
    </Frame>
  );
  return (
    <Frame title={head} side={listener?.phase === "listening" && listener.peopleLost ? <span title="Press Stop and Continue call to try again. The text goes on without it.">New lines get no names</span> : undefined} className="ca-fill ca-said" foot={naming !== null && naming.callId === callId && (
      <NameRow key={naming.person} person={naming.person} name={people.find((p) => p.person === naming.person)?.name ?? ""} onDone={() => setNaming(null)}
        onSave={(name) => rpc.call("person_rename", { ...naming, name }).then(() => setNaming((now) => (now === naming ? null : now)), onError)} />
    )}>
      <Following key="said" label="Transcript">
        {rows.map((entry, i) => {
          const next = rows[i + 1];
          if (entry.who === "start" && rows[i - 1]?.who === "stop") return null;
          return entry.who === "stop" && next?.who === "start" ? <Pause key={i} from={entry.at} to={next.at} reason={entry.text} /> : <Row key={i} {...entry} onPerson={onPerson} />;
        })}
        {listener !== null && speaking.map((speaker) => <SaidRow key={speaker} who={speaker} {...headOf(speaker, rows, alone, people, told)} time="now" text={listener.drafts[speaker]} draft />)}
        {running && rows.length + speaking.length < 2 && <div className="rp-muted">Speak, and the text appears here.</div>}
      </Following>
    </Frame>
  );
}

export function Materials({ rpc, call, title, onError }: { rpc: Rpc; call: CallView | undefined; title: ReactNode; onError: (cause: unknown) => void }) {
  const [open, setOpen] = useState<{ path: string; text: string | null } | null>(null);
  const list = call?.materialList ?? [];
  const callId = call?.callId;
  const path = open?.path;
  // `call` is new after each change of its files, so an open material follows its file.
  useEffect(() => {
    if (callId === undefined || path === undefined) return;
    let current = true;
    rpc.call("material_get", { callId, path }).then(({ text }) => current && setOpen({ path, text }), (cause: unknown) => {
      if (!current) return;
      setOpen(null);
      onError(cause);
    });
    return () => {
      current = false;
    };
  }, [rpc, callId, path, call, onError]);
  return (
    <Frame title={title} side={open === null ? (typeof title === "string" ? String(list.length) : "") : <button type="button" className="rp-link" onClick={() => setOpen(null)}>All materials</button>} className="ca-fill">
      <div className="ca-frame-body" key={path ?? "list"}>
        {open !== null ? <div className="ca-reading"><Markdown content={open.text ?? ""} /></div> : list.map((m) => (
          <button key={m.path} type="button" className="ca-material" onClick={() => setOpen({ path: m.path, text: null })}>
            <b>{m.name}</b>
            <span className="rp-muted">{m.about}</span>
          </button>
        ))}
      </div>
    </Frame>
  );
}

type ListName = "plan" | "next-steps";
/** The call plan or the next steps: a tick by a click, the whole list by Edit. `hidden`: it stands behind the other tab and keeps what the user typed. */
export function Checklist({ name, title, className, hidden, goal, openFirst, items, side, empty, onTick, onSave }: {
  name: string; title: ReactNode; className: string; hidden?: boolean; goal: string | null; openFirst: boolean; items: CallView["topics"]; side: string; empty: string;
  onTick: (item: { number: number; text: string }, done: boolean) => void; onSave: (text: string, from: string) => Promise<unknown>;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  return (
    <Frame title={title} className={className + (hidden ? " ca-off" : "")} side={
      <span className="ca-row">
        {side}
        {typed !== null && <button type="button" className="rp-link" onClick={() => setTyped(null)}>Cancel</button>}
        <button type="button" className="rp-link" onClick={() => {
          if (typed === null) {
            const now = planText(goal, items);
            setFrom(now);
            setTyped(now);
          } else void onSave(typed, from).then(() => setTyped(null), () => undefined);
        }}>
          {typed === null ? "Edit" : "Save"}
        </button>
      </span>
    }>
      {typed !== null ? (
        <textarea className="ca-edit" autoFocus aria-label={`${name}, one per line`} placeholder={name === "Call plan" ? "Goal: what you want from the call\nThen one topic per line" : "One per line"} rows={Math.min(8, Math.max(3, typed.split("\n").length + 1))} value={typed}
          onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setTyped(null)} />
      ) : (
        <div className="ca-items">
        {goal !== null && <p className="ca-goal"><span className="rp-muted">Goal</span> <b>{goal}</b></p>}
        <ul>
          {(openFirst ? [...items].sort((a, b) => Number(a.done) - Number(b.done)) : items).map((item) => (
            <StepRow key={item.number} item={item} text={name === "Next steps" ? stepLine(item.text) : item.text} onTick={onTick} />
          ))}
          {items.length === 0 && goal === null && <li className="rp-muted">{empty}</li>}
        </ul>
        </div>
      )}
    </Frame>
  );
}
export type { ListName };

/** What stands in the input of each call, so another tab or call does not wipe it. */
const typedTo = new Map<string, string>();

/** Requests the user need not type. The button shows the short name, the agent gets the sentence. */
const PREPARE = "Prepare me for this call. Look in my calendar for it if you can reach it.";
const BEFORE: readonly [string, string][] = [
  ["Find out about them", "Find out about the people on this call and save what helps me."],
  ["Practise hard questions", "Practise with me: ask me the hardest questions they may ask, one at a time, and improve my answers."],
  ["What can go wrong?", "What can go wrong in this call, and what do I do then?"],
];
const AFTER: readonly [string, string][] = [
  ["Summary", "Write a short summary of this call."],
  ["Message to them", "Write the message I send them after this call."],
  ["What I missed", "What did I miss in this call: a worry, an open question, a promise?"],
];
/** The result already has the summary and the message. */
const WITH_RESULT = AFTER.slice(2);
const WITH_MESSAGE: readonly [string, string][] = [["Shorter message", "Make the message to them shorter."], ...WITH_RESULT];

/**
 * The one conversation with the call's agent: the same chat as in BB, without the plugin's own messages.
 * `prepared`: another agent already wrote a plan or materials for this call.
 */
export function Talk({ rpc, callId, threadId, started, running, prepared, result, ensure, onError }: {
  rpc: Rpc; callId: string | null; threadId: string | null; started: boolean; running: boolean; prepared: boolean; result: CallView["result"]; ensure: () => Promise<string>; onError: (cause: unknown) => void;
}) {
  const navigate = useBbNavigate();
  const { value: feed, error: feedError, read } = useFeed(rpc, callId);
  const key = callId ?? "";
  const [text, setText] = useState(typedTo.get(key) ?? "");
  /** The user speaks into the input, or BB turns it into text now. */
  const [speaking, setSpeaking] = useState(false);
  /** Sent from here and not in the chat yet; `taken`: BB has it. */
  const [sending, setSending] = useState<{ text: string; after: number; taken: boolean } | null>(null);
  const busy = sending !== null && !sending.taken;
  const messages = feed?.messages ?? [];
  const arrived = sending !== null && messages.slice(sending.after).some((m) => m.who === "user");
  useEffect(() => {
    if (arrived) setSending(null);
  }, [arrived]);
  const type = (value: string) => {
    setText(value);
    typedTo.set(key, value);
  };
  /** `ready`: the sentence of a button; what the user typed meanwhile stays in the input. */
  const send = (ready?: string) => {
    const words = ready ?? text.trim();
    if (words === "" || busy || speaking) return;
    setSending({ text: words, after: messages.length, taken: false });
    if (ready === undefined) type("");
    ensure().then((id) => rpc.call("agent_tell", { callId: id, text: words })).then(() => {
      setSending((now) => now && { ...now, taken: true });
      read();
    }, (cause: unknown) => {
      setSending(null);
      if (ready === undefined) type(words);
      onError(cause);
    });
  };
  const silent = messages.length === 0 && sending === null && (callId === null || feed !== undefined);
  const quick = running ? [] : started ? (result === null ? AFTER : result.message === "" ? WITH_RESULT : WITH_MESSAGE) : silent ? [] : BEFORE;
  const waits = feed?.works === true || (busy && !arrived);
  /** The first words about a call have the middle of the part for themselves. */
  const invites = silent && !started;
  const input = {
    "aria-label": started ? "Write to the agent" : "Tell the agent about the call",
    placeholder: started ? "Ask the agent anything" : invites && !prepared ? "For example: tomorrow at 18:00 I talk with my old team. Prepare my story of the year." : "Ask for a change, or tell more",
    value: text,
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
      e.preventDefault();
      send();
    },
  };
  // While the call is listened to, the microphone belongs to the call.
  const field = running ? <textarea rows={1} {...input} onChange={(e) => type(e.target.value)} /> : <VoiceTextarea rows={invites ? 5 : 1} {...input} onValueChange={type} onVoiceInputActiveChange={setSpeaking} />;
  return (
    <Frame title="Agent" className="ca-fill" side={threadId !== null && <button type="button" className="rp-link" onClick={() => navigate.toThread(threadId)}>Open in BB</button>} foot={<>
      {quick.length > 0 && (
        <div className="ca-quick">
          {quick.map(([name, words]) => <button key={name} type="button" className="ca-chip" title={words} disabled={busy} onClick={() => send(words)}>{name}</button>)}
        </div>
      )}
      {!invites && <form className="ca-ask" onSubmit={(e) => {
        e.preventDefault();
        send();
      }}>
        <div className="ca-field">{field}</div>
        <button type="submit" className={"rp-btn" + (text.trim() === "" ? "" : " rp-primary")} disabled={busy || speaking}>Send</button>
      </form>}
    </>}>
      <Following label="Talk with the agent">
        {silent && started && <div className="rp-muted">Ask what was said, what to do next, or to find something out.</div>}
        {invites && (
          <div className="ca-invite">
            <h3>{prepared ? "This call is prepared" : "Prepare this call"}</h3>
            <p>{prepared ? "Read what stands on the right. To change or add something, say or type it here." : "Say or type who it is with, when, and what you want from it. The agent looks into what it can reach, such as your notes, your calendar and the web, and writes the plan and a brief."}</p>
            <div className="ca-field">{field}</div>
            <button type="button" className="rp-btn rp-primary" disabled={speaking || (prepared && text.trim() === "")} onClick={() => send(text.trim() === "" ? PREPARE : undefined)}>{prepared ? "Send" : "Prepare"}</button>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={m.who === "user" ? "ca-mine" : "ca-answer"}>
            {m.who === "user" ? m.text : <Markdown content={m.text} />}
          </div>
        ))}
        {sending !== null && !arrived && <div className="ca-mine">{sending.text}</div>}
        <div className="rp-muted ca-works" role="status">{feedError !== null ? `New messages do not come now: ${feedError}` : waits ? (started ? "Working…" : "Working. A full preparation can take 10 minutes; you can leave this page.") : typeof feed?.failed === "string" ? `The agent failed${feed.failed === "" ? "" : `: ${feed.failed}`}. Send your message again.` : ""}</div>
      </Following>
    </Frame>
  );
}
