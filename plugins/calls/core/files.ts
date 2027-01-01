// The files of a call's folder: how each one is written and read. The files are the state; a person or an agent may edit
// plan.md by hand, so every change touches only its own lines and keeps the rest as it is. No BB and no disk in it.
import { areTold, HINT_KINDS, hintColumns, IMPORTANCES, ranked, whoMark, type Hint, type HintKind, type Person, type Speaker } from "./model";

/** One line of plan.md or next-steps.md: `- [ ] text`. `number` counts from 1 in the file's order. */
export interface Item {
  number: number;
  text: string;
  done: boolean;
}

export interface Plan {
  title: string;
  /** `2026-12-26 11:00`, in the time of the call record. */
  when: string | null;
  prepNote: string | null;
  /** What the user wants from the call, one line. */
  goal: string | null;
  topics: Item[];
}

/** One row of transcript.md. `start`: listening began; `stop`: it ended; `note`: the plugin's own remark. */
export interface Entry {
  who: Speaker | "start" | "stop" | "note";
  /** Only of "them": which of the others. */
  person?: number;
  at: number; // Unix seconds
  text: string;
}

const ITEM = /^\s*[-*]\s+\[([ xX])\]\s+(.+?)\s*$/u;
const one = (text: string): string => text.replace(/\s+/gu, " ").trim();
const lines = (file: string): string[] => file.replace(/\r\n/gu, "\n").replace(/\n+$/u, "").split("\n");
const file = (rows: readonly string[]): string => `${rows.join("\n").replace(/\n+$/u, "")}\n`;

const pad = (n: number) => String(n).padStart(2, "0");
const clocks = new Map<string, Intl.DateTimeFormat>();
const offsets = new Map<string, number>();
/** Seconds that the clock of `zone` ("Europe/Berlin") is ahead of UTC at a time. Every zone changes its clock at a quarter of an hour. */
function offsetAt(at: number, zone: string): number {
  const quarter = Math.floor(at / 900);
  const key = `${zone} ${quarter}`;
  const known = offsets.get(key);
  if (known !== undefined) return known;
  const clock = clocks.get(zone) ?? new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
  clocks.set(zone, clock);
  // "GMT", "GMT-05:00".
  const [, sign, hours, minutes] = /GMT([+-])(\d{2}):(\d{2})/u.exec(clock.format(quarter * 900_000)) ?? [];
  const offset = sign === undefined ? 0 : (sign === "-" ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60);
  if (offsets.size > 5000) offsets.clear();
  offsets.set(key, offset);
  return offset;
}
/** `2026-12-26 11:00:05` on a clock of `zone`. */
export const stamp = (at: number, zone: string): string => new Date((Math.floor(at) + offsetAt(at, zone)) * 1000).toISOString().slice(0, 19).replace("T", " ");
/** `Saturday 2026-12-26 11:00`. */
export const weekdayStamp = (at: number, zone: string): string => {
  const text = stamp(at, zone);
  return `${new Date(`${text.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })} ${text.slice(0, 16)}`;
};
/** The Unix seconds of `2026-12-26 11:00` or `2026-12-26 11:00:05` on a clock of `zone`; the first of two when the clock goes back; null: no such time. */
export function readStamp(text: string, zone: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/u.exec(text.trim());
  if (m === null) return null;
  const ms = Date.parse(`${m[1]}T${pad(Number(m[2]))}:${m[3]}:${m[4] ?? "00"}Z`);
  // "2026-02-31" is read as a day in March.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== m[1]) return null;
  const clock = ms / 1000;
  // The clock of the day before and of the day after: around a change each gives a time, and only a true one reads back the same.
  const times = [-86_400, 86_400].map((day) => offsetAt(clock + day, zone)).flatMap((offset) => (offsetAt(clock - offset, zone) === offset ? [clock - offset] : []));
  return times.length === 0 ? null : Math.min(...times);
}

// --- plan.md and next-steps.md

export function readItems(text: string): Item[] {
  return lines(text).flatMap((row) => {
    const m = ITEM.exec(row);
    return m === null ? [] : [{ done: m[1] !== " ", text: one(m[2]) }];
  }).map((item, i) => ({ number: i + 1, ...item }));
}

export function readPlan(text: string): Plan {
  const field = (name: string) => new RegExp(`^${name}:[ \\t]*(\\S.*?)\\s*$`, "imu").exec(text)?.[1] ?? null;
  return { title: one(/^# (.+)$/mu.exec(text)?.[1] ?? ""), when: field("When"), prepNote: field("Prep note"), goal: field("Goal"), topics: readItems(text) };
}

export function newPlan(plan: { title: string; when: string | null; prepNote: string | null; topics: readonly string[] }): string {
  return file([
    `# ${one(plan.title)}`,
    "",
    ...(plan.when === null ? [] : [`When: ${one(plan.when)}`]),
    ...(plan.prepNote === null ? [] : [`Prep note: ${one(plan.prepNote)}`]),
    ...(plan.when === null && plan.prepNote === null ? [] : [""]),
    ...plan.topics.map((topic) => `- [ ] ${one(topic)}`),
  ]);
}

/** Writes the line `Goal: ...`; an empty goal takes the line away. */
export function setGoal(text: string, goal: string): string {
  const rows = lines(text);
  const line = one(goal) === "" ? [] : [`Goal: ${one(goal)}`];
  const old = rows.findIndex((row) => /^Goal:/iu.test(row));
  if (old !== -1) rows.splice(old, 1, ...line);
  else if (line.length > 0) {
    const field = Math.max(...rows.map((row, i) => (/^(?:When|Prep note):/iu.test(row) ? i : -1)));
    const title = rows.findIndex((row) => row.startsWith("# "));
    if (field !== -1) rows.splice(field + 1, 0, ...line);
    else rows.splice(title + 1, 0, ...(title === -1 ? [] : [""]), ...line, ...((rows[title + 1] ?? "") === "" ? [] : [""]));
  }
  return file(rows);
}

/** The goal and the topics as the user edits them on the page, one text: a first line `Goal: ...`, then one topic per line. */
export const planText = (goal: string | null, topics: readonly { text: string }[]): string => [...(goal === null ? [] : [`Goal: ${goal}`]), ...topics.map((topic) => topic.text)].join("\n");
export function readPlanText(typed: string): { goal: string; topics: string } {
  const rows = typed.split(/\r?\n/u);
  const at = rows.findIndex((row) => /^\s*Goal:/iu.test(row));
  return { goal: at === -1 ? "" : one(rows[at].replace(/^\s*Goal:/iu, "")), topics: rows.filter((_row, i) => i !== at).join("\n") };
}

/** The name a call has before anybody gives it one: the time it was made, `2026-12-26 11:00`. */
const TIME_NAME = /^(?:Call )?(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/u;
export const isTimeName = (title: string): boolean => TIME_NAME.test(title);
/** `name` for a call: the time it was made stays in front of it. */
export function namedTitle(title: string, name: string): string {
  const time = TIME_NAME.exec(title)?.[1] ?? /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · /u.exec(title)?.[1];
  return time === undefined ? one(name) : `${time} · ${one(name)}`;
}
/** The name without that time, for a list that shows the time beside it. */
export const nameOf = (title: string): string => title.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · /u, "");

export function setTitle(text: string, title: string): string {
  const rows = lines(text);
  const at = rows.findIndex((row) => row.startsWith("# "));
  if (at === -1) return file([`# ${one(title)}`, "", ...rows]);
  rows[at] = `# ${one(title)}`;
  return file(rows);
}

/** Ticks item `number` or opens it again. */
export function setDone(text: string, number: number, done: boolean): string {
  let seen = 0;
  return file(lines(text).map((row) => {
    if (!ITEM.test(row)) return row;
    seen += 1;
    return seen === number ? row.replace(/\[[ xX]\]/u, done ? "[x]" : "[ ]") : row;
  }));
}

/** Replaces the list with `items`. An item whose text stays keeps its tick, unless `done` says otherwise. Other lines stay. */
export function setItems(text: string, items: readonly { text: string; done?: boolean }[]): string {
  const old = readItems(text);
  // Two items of the same words keep their own ticks, in their order.
  const wasDone = (words: string): boolean => {
    const at = old.findIndex((item) => item.text === words);
    return at !== -1 && old.splice(at, 1)[0].done;
  };
  const rows = items.map((item) => ({ ...item, text: one(item.text) })).filter((item) => item.text !== "").map((item) => {
    const before = wasDone(item.text);
    return `- [${(item.done ?? before) ? "x" : " "}] ${item.text}`;
  });
  const before = lines(text);
  const at = before.findIndex((row) => ITEM.test(row));
  const kept = before.filter((row) => !ITEM.test(row));
  if (at === -1) return file([...file(kept).trimEnd().split("\n"), "", ...rows]);
  return file([...kept.slice(0, at), ...rows, ...kept.slice(at)]);
}

/** What a person typed or pasted, one item per line; list marks ("-", "1.", "[ ]") are dropped. */
export const typedItems = (typed: string): string[] =>
  typed.split(/\r?\n/u).map((row) => one(row.replace(/^\s*(?:[-*•]\s+)?(?:\d+[.)]\s+)?(?:\[[ xX]?\]\s*)?/u, ""))).filter((row) => row !== "");

// --- hints.md

export const NEW_HINTS = "# Hints\n";
/** A field of a hint line holds no separator, so the line always reads back the same. */
const field = (text: string): string => one(text).replaceAll(" · ", ", ");

const hintRow = (hint: Hint, zone: string): string =>
  ["- " + hint.number, stamp(hint.at, zone), hint.kind, field(hint.text), field(hint.because), hint.importance,
    ...(hint.liked === undefined ? [] : [hint.liked ? "liked" : "disliked"]),
    ...(hint.outdated ? ["outdated"] : []),
    ...(hint.usedAt === undefined ? [] : [`used ${stamp(hint.usedAt, zone)}`])].join(" · ");

function readHint(row: string, zone: string): Hint | null {
  const [number, at, kind, text, because, ...more] = row.replace(/^- /u, "").split(" · ").map((part) => part.trim());
  const time = readStamp(at ?? "", zone);
  if (!row.startsWith("- ") || !/^\d+$/u.test(number) || time === null || !HINT_KINDS.includes(kind as HintKind) || !text) return null;
  const usedAt = more.map((part) => (part.startsWith("used ") ? readStamp(part.slice(5), zone) : null)).find((used) => used !== null);
  return {
    number: Number(number), at: time, kind: kind as HintKind, text, because: because ?? "", importance: IMPORTANCES.find((one) => more.includes(one)) ?? "goal",
    ...(more.includes("liked") ? { liked: true } : more.includes("disliked") ? { liked: false } : {}),
    ...(more.includes("outdated") ? { outdated: true } : {}),
    ...(usedAt === undefined ? {} : { usedAt }),
  };
}

/** In the order they were given. */
export const readHints = (text: string, zone: string): Hint[] => lines(text).flatMap((row) => readHint(row, zone) ?? []).sort((a, b) => a.number - b.number);

/** For a reader of the file: first what waits, by importance, then what the user used, then what the user did not like. */
export function writeHints(hints: readonly Hint[], zone: string): string {
  const { used, disliked } = hintColumns(hints);
  const waiting = ranked(hints.filter((h) => h.usedAt === undefined && h.liked !== false));
  return file(["# Hints", "", ...[...waiting, ...used, ...disliked].map((hint) => hintRow(hint, zone))]);
}

// --- outline.md

/** One bullet of the outline: what was discussed, in the order of the talk. Level 0 is a theme. */
export interface OutlineRow {
  level: number;
  text: string;
}
/** Bullets with two spaces for each level. `below`: the level of the row they come after, because no row stands deeper than one level under the one before it. */
export function readOutline(text: string, below = -1): OutlineRow[] {
  let last = below;
  return lines(text).flatMap((row) => {
    const [, space, words] = /^(\s*)[-*•]\s+(.*)$/u.exec(row) ?? [];
    if (space === undefined || !words?.trim()) return [];
    last = Math.min(Math.floor(space.replaceAll("\t", "  ").length / 2), last + 1);
    return [{ level: last, text: one(words) }];
  });
}
export const writeOutline = (rows: readonly OutlineRow[]): string => file(["# Outline", "", ...rows.map(({ level, text }) => `${"  ".repeat(level)}- ${text}`)]);
/** As the agent reads it, each row with its number. */
export const formatOutline = (rows: readonly OutlineRow[], from = 0): string => rows.slice(from).map(({ level, text }, i) => `${from + i + 1}. ${"  ".repeat(level)}- ${text}`).join("\n");

// --- the owner of a next step

/** Who does a step of next-steps.md: "Anna · the name of the signer" is Anna's; without the mark it is the user's. */
export function stepOf(text: string): { who: string | null; what: string } {
  const [, who, what] = /^(.+?) · (.+)$/u.exec(text) ?? [];
  return who === undefined ? { who: null, what: text } : { who, what };
}
export const stepText = (who: string | undefined, what: string): string => (who === undefined || field(who) === "" ? field(what) : `${field(who)} · ${field(what)}`);

// --- result.md

/** What the user has from a call right after it. The promises stand only in next-steps.md. */
export interface CallResult {
  /** When the agent or the user wrote it last. */
  at: number;
  takeaways: string[];
  /** A draft to the others; empty: this call needs none. */
  message: string;
  /** When the user changed the message last. */
  editedAt?: number;
  /** Of the words of the call it was written from (store.ts, speechHash). */
  transcriptHash?: string;
}
const MESSAGE = "## Message to them";
const EDITED = "Message changed by you:";
const TRANSCRIPT_HASH = "Transcript hash:";
export function readResult(text: string, zone: string): CallResult | null {
  const rows = lines(text);
  const at = readStamp(/^Written:\s*(.+)$/u.exec(rows.find((row) => row.startsWith("Written:")) ?? "")?.[1] ?? "", zone);
  if (at === null) return null;
  const split = rows.indexOf(MESSAGE);
  const head = split === -1 ? rows : rows.slice(0, split);
  const editedAt = readStamp(head.find((row) => row.startsWith(EDITED))?.slice(EDITED.length).trim() ?? "", zone);
  const transcriptHash = head.find((row) => row.startsWith(TRANSCRIPT_HASH))?.slice(TRANSCRIPT_HASH.length).trim();
  return { at, ...(editedAt === null ? {} : { editedAt }), ...(transcriptHash === undefined ? {} : { transcriptHash }), takeaways: head.flatMap((row) => (row.startsWith("- ") ? [one(row.slice(2))] : [])), message: split === -1 ? "" : rows.slice(split + 1).join("\n").trim() };
}
export const writeResult = ({ at, takeaways, message, editedAt, transcriptHash }: CallResult, zone: string): string =>
  file(["# Result", "", `Written: ${stamp(at, zone)}`, ...(editedAt === undefined ? [] : [`${EDITED} ${stamp(editedAt, zone)}`]), ...(transcriptHash === undefined ? [] : [`${TRANSCRIPT_HASH} ${transcriptHash}`]), "", ...takeaways.map((row) => `- ${one(row)}`), ...(message.trim() === "" ? [] : ["", MESSAGE, "", message.replace(/\r\n/gu, "\n").trim()])]);

// --- people.md

const PERSON = /^- (\d{1,3}) · (.+?) · (user|agent)$/u;
export const readPeople = (text: string): Person[] => lines(text).flatMap((row) => {
  const m = PERSON.exec(row.trim());
  return m === null ? [] : [{ person: Number(m[1]), name: m[2], by: m[3] as Person["by"] }];
});
/** An empty name takes the person off the list. */
export function setPerson(text: string, person: Person): string {
  const people = [...readPeople(text).filter((known) => known.person !== person.person), ...(one(person.name) === "" ? [] : [person])].sort((a, b) => a.person - b.person);
  return file(["# The other people on the call", "", "Number in the text of the call · name · who gave the name", "", ...people.map((p) => `- ${p.person} · ${field(p.name)} · ${p.by}`)]);
}

// --- transcript.md

export const newTranscript = (title: string): string => `# ${one(title)}\n\nWritten by the Calls plugin while it listened. Words can be misheard.\n`;

/** The row or heading of one entry, with its line end. */
export function entryRow(entry: Entry, zone: string): string {
  const at = stamp(entry.at, zone);
  return entry.who === "start" ? `\n## ${at}\n\n` : `[${at.slice(11)} ${whoMark(entry.who, entry.person)}] ${one(entry.text)}\n`;
}

/** Only what was said. The numbers of the others count once there is more than one: before, a number tells nothing new. */
export const speechRows = (entries: readonly Entry[], zone: string): string => {
  const told = areTold(entries);
  return entries.filter(isSpeech).map((entry) => entryRow(told ? entry : { ...entry, person: undefined }, zone)).join("");
};

/** Every entry in the file's order. A heading gives the day; a time far before the one above it is after midnight. */
export function readTranscript(text: string, zone: string): Entry[] {
  const entries: Entry[] = [];
  let day = "";
  let last = 0;
  for (const row of lines(text)) {
    const heading = /^## (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})$/u.exec(row);
    if (heading !== null) {
      last = readStamp(heading[1], zone) ?? last;
      day = heading[1].slice(0, 10);
      entries.push({ who: "start", at: last, text: "" });
      continue;
    }
    const m = /^\[(\d{2}:\d{2}:\d{2}) (user|them|stop|note)(?: (\d{1,3}))?\] (.*)$/u.exec(row);
    const time = m === null || day === "" ? null : readStamp(`${day} ${m[1]}`, zone);
    if (m === null || time === null) continue;
    let at = time;
    while (at < last - 43200) at += 86400;
    last = Math.max(last, at);
    entries.push({ who: m[2] as Entry["who"], ...(m[3] === undefined ? {} : { person: Number(m[3]) }), at, text: m[4] });
  }
  return entries;
}

/** Null: there is no such row. The file with `now` in place of the last row that is exactly `entry`: nothing for an echo of the microphone, the same words by person when the voices are told apart. */
export function withEntryAs(text: string, entry: Entry, now: readonly Entry[], zone: string): string | null {
  const row = entryRow(entry, zone);
  const at = text.lastIndexOf(`\n${row}`);
  if (at === -1) return null;
  return text.slice(0, at + 1) + now.map((one) => entryRow(one, zone)).join("") + text.slice(at + 1 + row.length);
}

/** The file with an entry that came after its time of listening ended: before the `stop` of the part that began at `startedAt`, or at the end of that part. */
export function withLateEntry(text: string, startedAt: number, entry: Entry, zone: string): string {
  const heading = entryRow({ who: "start", at: startedAt, text: "" }, zone);
  const at = text.lastIndexOf(heading);
  if (at === -1) return text + entryRow(entry, zone);
  const from = at + heading.length;
  const next = text.indexOf("\n## ", from);
  const part = text.slice(from, next === -1 ? undefined : next);
  const stop = part.search(/^\[\d{2}:\d{2}:\d{2} stop\]/mu);
  const place = from + (stop === -1 ? part.length : stop);
  return text.slice(0, place) + entryRow(entry, zone) + text.slice(place);
}

export const isSpeech = (entry: Entry): entry is Entry & { who: Speaker } => entry.who === "user" || entry.who === "them";
/** Seconds of listening, all stretches together. */
export function heardSeconds(entries: readonly Entry[]): number {
  let sum = 0;
  let from: number | null = null;
  let last = 0;
  for (const entry of entries) {
    if (entry.who === "start") {
      if (from !== null) sum += last - from;
      from = entry.at;
    }
    last = Math.max(entry.who === "start" ? entry.at : last, entry.at);
    if (entry.who === "stop" && from !== null) {
      sum += last - from;
      from = null;
    }
  }
  return from === null ? sum : sum + last - from;
}

// --- materials/*.md

/** The name and the one-line description a person reads: the first heading and the first line of text under it. */
export function readMaterial(text: string, fileName: string): { name: string; about: string } {
  const rows = lines(text.replace(/^---\n[\s\S]*?\n---\n/u, ""));
  const heading = rows.findIndex((row) => /^#\s+\S/u.test(row));
  const about = rows.slice(heading + 1).map((row) => row.replace(/^[#>\-*\s]+/u, "").replace(/[*_`]|\[\[|\]\]/gu, "").trim()).find((row) => row !== "") ?? "";
  return { name: heading === -1 ? fileName.replace(/\.md$/u, "") : one(rows[heading].replace(/^#\s+/u, "")), about: about.length > 140 ? `${about.slice(0, 139)}…` : about };
}

/** A file or folder name from words: letters and digits of any alphabet, joined by "-". */
export const slug = (text: string): string => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join("-").slice(0, 60).replace(/-+$/u, "");
