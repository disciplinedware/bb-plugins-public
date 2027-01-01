// The folders of the calls on the BB server's disk: one folder per call, its files are the state (core/files.ts has their form).
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, sep } from "node:path";
import {
  entryRow, heardSeconds, type OutlineRow, readOutline, writeOutline, NEW_HINTS, newPlan, newTranscript, readHints, readItems, readMaterial, readPeople, readPlan, readResult, readTranscript, setPerson, slug, speechRows, stamp, withEntryAs, withLateEntry, writeHints, writeResult,
  type CallResult, type Entry, type Item, type Plan,
} from "./core/files";
import { readDictionary, spellerOf, type Spelling } from "./core/dictionary";
import AGENT_LIMITS from "./core/agent-limits.json";
import { areTold, type Hint, type Person } from "./core/model";
import { ROWS_AGAIN } from "./core/shown";

const PLAN = "plan.md";
const HINTS = "hints.md";
const OUTLINE = "outline.md";
const PEOPLE = "people.md";
const NEXT_STEPS = "next-steps.md";
const RESULT = "result.md";
/** It exists from the first Start on. */
const TRANSCRIPT = "transcript.md";
const PREP_NOTE = "prep-note.md";
const MATERIALS = "materials";
/** Where Claude Code looks for the settings of its start folder. */
export const AGENT_LIMITS_FILE = join(".claude", "settings.json");
/** Beside the folders of the calls. */
const DICTIONARY = "dictionary.md";
const REFUSED = join(".claude", "refused");
const NEW_STEPS = "# Next steps\n";

export type ListName = "plan" | "next-steps";
export interface Material {
  /** The path within the call's folder: `materials/prep-note.md`. */
  path: string;
  name: string;
  about: string;
}
export interface CallSummary {
  callId: string;
  title: string;
  when: string | null;
  /** When it was last listened to; null: planned. */
  heardAt: number | null;
  heardSeconds: number;
  hints: number;
  materials: number;
}
export interface CallFiles extends CallSummary {
  plan: Plan;
  hints: number;
  hintList: Hint[];
  outline: OutlineRow[];
  nextSteps: Item[];
  /** Null: not written yet. */
  result: CallResult | null;
  materialList: Material[];
  /** The other people who have a name. */
  people: Person[];
  /** The numbers of all the others whose voice was heard; `told`: more than one voice at a time. */
  voices: number[];
  told: boolean;
}

export type Store = ReturnType<typeof openStore>;

/** So many files stay parsed in the memory: the calls looked at last. */
const FILES_KEPT = 100;
/** Which state of a file this is: a write puts a new file in its place or makes it longer. */
const stateOfFile = (path: string): string => {
  const found = statSync(path, { throwIfNoEntry: false });
  return found === undefined ? "none" : `${found.ino} ${found.size} ${found.mtimeMs}`;
};
interface Said { text: string; entries: Entry[]; edition: number }
/** Every edition is another number, also after a restart. */
let editions = Date.now();

/** `where` is read at each use, so a changed setting takes effect at once. */
export function openStore(where: () => { root: string; zone: string }) {
  const root = () => where().root;
  const zone = () => where().zone;
  const isCall = (name: string) => !name.startsWith(".") && existsSync(join(root(), name, PLAN));

  /** The call's folder. An id is only ever the name of a folder in the root. */
  function folder(callId: string): string {
    if (callId.includes("/") || callId.includes("\\") || !isCall(callId)) throw new Error("This call's folder was deleted.");
    const path = realpathSync(join(root(), callId));
    if (path !== join(realpathSync(root()), callId)) throw new Error("the call's folder is a link to another place");
    return path;
  }
  const read = (callId: string, file: string): string => {
    const path = join(folder(callId), file);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const parsed = new Map<string, { state: string; value: unknown }>();
  /** What `parse` makes of a file, once for each state of the file. */
  function known<T>(path: string, parse: (text: string, before: T | undefined) => T): T {
    const state = `${stateOfFile(path)} ${zone()}`;
    const last = parsed.get(path);
    parsed.delete(path);
    const value = last?.state === state ? (last.value as T) : parse(existsSync(path) ? readFileSync(path, "utf8") : "", last?.value as T | undefined);
    parsed.set(path, { state, value });
    if (parsed.size > FILES_KEPT) parsed.delete([...parsed.keys()][0]);
    return value;
  }
  /** The text of a call, and its edition: another one when a row changed that a page would not ask for again, whoever changed it. */
  const said = (callId: string): Said =>
    known<Said>(join(folder(callId), TRANSCRIPT), (text, before) => {
      const entries = readTranscript(text, zone());
      if (before === undefined) return { text, entries, edition: (editions += 1) };
      let same = 0;
      if (text.startsWith(before.text)) same = before.text.length;
      else while (same < before.text.length && before.text[same] === text[same]) same += 1;
      const changedRows = before.text.slice(same).split("\n").length;
      return { text, entries, edition: changedRows > ROWS_AGAIN ? (editions += 1) : before.edition };
    });

  /** In one step, so a reader never sees half a file. */
  function write(callId: string, file: string, text: string): void {
    writeWhole(join(folder(callId), file), text);
  }
  function writeWhole(path: string, text: string): void {
    writeFileSync(`${path}.part`, text, { mode: 0o600 });
    renameSync(`${path}.part`, path);
  }

  function materialList(callId: string): Material[] {
    const dir = join(folder(callId), MATERIALS);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("."))
      .sort((a, b) => Number(b.name === PREP_NOTE) - Number(a.name === PREP_NOTE) || a.name.localeCompare(b.name))
      .map((entry) => ({ path: `${MATERIALS}/${entry.name}`, ...known(join(dir, entry.name), (text) => readMaterial(text, entry.name)) }));
  }

  function files(callId: string): CallFiles {
    const plan = readPlan(read(callId, PLAN));
    const hintList = readHints(read(callId, HINTS), zone());
    const { entries } = said(callId);
    const materials = materialList(callId);
    return {
      callId, title: plan.title || callId, when: plan.when, heardAt: entries.filter((entry) => entry.who === "start").at(-1)?.at ?? null, heardSeconds: heardSeconds(entries),
      hints: hintList.length, materials: materials.length,
      plan, hintList, nextSteps: readItems(read(callId, NEXT_STEPS)), result: readResult(read(callId, RESULT), zone()), outline: readOutline(read(callId, OUTLINE)), materialList: materials,
      people: readPeople(read(callId, PEOPLE)), voices: [...new Set(entries.flatMap((entry) => entry.person ?? []))].sort((a, b) => a - b), told: areTold(entries),
    };
  }

  // A summary is read again only after a file of its call changed.
  const summaries = new Map<string, { key: string; summary: CallSummary }>();
  function list(): CallSummary[] {
    if (!existsSync(root())) return [];
    return readdirSync(root()).filter(isCall).flatMap((callId) => {
      try {
        const dir = folder(callId);
        const key = [PLAN, HINTS, TRANSCRIPT, MATERIALS].map((name) => (existsSync(join(dir, name)) ? statSync(join(dir, name)) : null)).map((s) => `${s?.mtimeMs}/${s?.size}`).join(" ");
        const known = summaries.get(callId);
        if (known?.key === key) return [known.summary];
        const { title, when, heardAt, heardSeconds: seconds, hints, materials } = files(callId);
        const summary = { callId, title, when, heardAt, heardSeconds: seconds, hints, materials };
        summaries.set(callId, { key, summary });
        return [summary];
      } catch {
        return []; // removed while the list was read
      }
    });
  }

  let lastDictionary: { state: string; text: string; problem: string | null; names: Spelling[]; spell: (text: string) => string } | undefined;
  /** How names are spelled in all calls. The file is read again only after a change. One that cannot be read corrects nothing: the text of a call never waits for it. */
  function dictionary() {
    const path = join(root(), DICTIONARY);
    const state = `${path} ${stateOfFile(path)}`;
    if (lastDictionary?.state !== state) {
      let [text, problem]: [string, string | null] = ["", null];
      try {
        text = existsSync(path) ? readFileSync(path, "utf8") : "";
      } catch (error) {
        problem = `The dictionary cannot be read, so no name is corrected: ${error instanceof Error ? error.message : String(error)}`;
      }
      const names = readDictionary(text);
      // A failed read is tried again: a repaired permission changes nothing in the state of the file.
      lastDictionary = { state: problem === null ? state : "", text, problem, names, spell: spellerOf(names) };
    }
    return lastDictionary;
  }
  /** `from`: the text as it stood when the user began to change it. False: it is another one now, and nothing is saved. */
  function saveDictionary(text: string, from: string): boolean {
    const { text: is, problem } = dictionary();
    if (problem !== null) throw new Error(problem);
    if (is !== from) return false;
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    writeWhole(join(root(), DICTIONARY), text);
    return true;
  }

  /** Makes the folder of a new call and gives its id, `2026-12-26-book-fair`; never one that is `taken`. */
  function create(call: { title: string; when: string | null; prepNote: string | null; topics: readonly string[] }, now: number, isTaken: (callId: string) => boolean): string {
    const day = call.when?.slice(0, 10) ?? stamp(now, zone()).slice(0, 10);
    const name = slug(call.title);
    const base = name.startsWith(day) ? name : [day, name].filter((part) => part !== "").join("-");
    mkdirSync(root(), { recursive: true, mode: 0o700 });
    for (let n = 1; ; n += 1) {
      const callId = n === 1 ? base : `${base}-${n}`;
      if (isTaken(callId)) continue;
      try {
        mkdirSync(join(root(), callId), { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      mkdirSync(join(root(), callId, MATERIALS), { mode: 0o700 });
      writeFileSync(join(root(), callId, PLAN), newPlan(call), { mode: 0o600 });
      return callId;
    }
  }

  /**
   * The folder where an agent of this call starts. Claude Code reads the limits that refuse it every other tool from the
   * settings in its start folder, so the plugin puts them there before each start. `stampKey` is the key of the output filter.
   */
  function agentFolder(callId: string, stampKey: string): string {
    const dir = folder(callId);
    const file = join(dir, AGENT_LIMITS_FILE);
    const own = dirname(file);
    // A link could lead to a file that somebody else changes.
    for (const path of [own, file]) if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path);
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const limits = `${JSON.stringify(AGENT_LIMITS, null, 2)}\n`.replace("<calls-filtered-KEY/>", `<calls-filtered-${stampKey}/>`);
    if (!existsSync(file) || readFileSync(file, "utf8") !== limits) writeFileSync(file, limits, { mode: 0o600 });
    return dir;
  }

  const openTranscript = (callId: string): void => {
    if (!existsSync(join(folder(callId), TRANSCRIPT))) write(callId, TRANSCRIPT, newTranscript(readPlan(read(callId, PLAN)).title));
  };

  /** The one place for a material's path: a `.md` file right in one of the two folders. */
  function materialPath(callId: string, path: string): string {
    if (!/^materials\/[^/\\]+\.md$/u.test(path) || path.includes("/.")) throw new Error("This file was deleted or renamed.");
    const full = join(folder(callId), path);
    if (!existsSync(full) || !realpathSync(full).startsWith(folder(callId) + sep)) throw new Error("This file was deleted or renamed.");
    return full;
  }

  /** The prep note's file; a path that leads out of the folder of prep notes is refused. */
  function prepNoteFile(note: string, notesFolder: string): string {
    const notes = realpathSync(notesFolder);
    const source = note.startsWith("/") ? note : join(notes, note);
    if (!existsSync(source)) throw new Error(`no prep note at ${source}`);
    if (!realpathSync(source).startsWith(notes + sep)) throw new Error(`the prep note must be inside ${notesFolder}; write any other text into the call's materials/`);
    return source;
  }

  /** Copies the prep note of the vault into the call while it is not heard yet: the note is still being written there. */
  function copyPrepNote(callId: string, notesFolder: string): void {
    const { prepNote } = readPlan(read(callId, PLAN));
    if (prepNote === null || notesFolder === "" || isStarted(callId)) return;
    const text = readFileSync(prepNoteFile(prepNote, notesFolder), "utf8");
    if (read(callId, `${MATERIALS}/${PREP_NOTE}`) === text) return;
    mkdirSync(join(folder(callId), MATERIALS), { recursive: true, mode: 0o700 });
    write(callId, `${MATERIALS}/${PREP_NOTE}`, text);
  }

  const isStarted = (callId: string): boolean => existsSync(join(folder(callId), TRANSCRIPT));
  const listFile = (name: ListName) => (name === "plan" ? PLAN : NEXT_STEPS);

  return {
    dictionary, saveDictionary,
    folder, files, list, create, agentFolder, isStarted, openTranscript, prepNoteFile, copyPrepNote,
    transcript: (callId: string): readonly Entry[] => said(callId).entries,
    edition: (callId: string): number => said(callId).edition,
    /** Another one when other words were said, or it became known who said them; "" for a call with no words, or one that is gone. */
    speechHash(callId: string): string {
      if (!isCall(callId)) return "";
      const rows = speechRows(said(callId).entries, zone());
      return rows === "" ? "" : createHash("sha256").update(rows).digest("hex").slice(0, 12);
    },
    addEntry: (callId: string, entry: Entry): void => appendFileSync(join(folder(callId), TRANSCRIPT), entryRow(entry, zone()), { mode: 0o600 }),
    /** A line that came after its time of listening ended; one that is already there stays once. */
    addLateEntry(callId: string, startedAt: number, entry: Entry): void {
      const text = read(callId, TRANSCRIPT);
      if (!text.includes(`\n${entryRow(entry, zone())}`)) write(callId, TRANSCRIPT, withLateEntry(text, startedAt, entry, zone()));
    },
    /** `now` empty: the row leaves. False: there is no such row. */
    replaceEntry(callId: string, entry: Entry, now: readonly Entry[]): boolean {
      const changed = withEntryAs(read(callId, TRANSCRIPT), entry, now, zone());
      if (changed !== null) write(callId, TRANSCRIPT, changed);
      return changed !== null;
    },
    /** The hook in agent-limits.json leaves this file when it refuses a message, because the output filter does not run. */
    isRefused: (callId: string): boolean => existsSync(join(folder(callId), REFUSED)),
    /** When it did so last (ms), or null. */
    refusedAt: (callId: string): number | null => statSync(join(folder(callId), REFUSED), { throwIfNoEntry: false })?.mtimeMs ?? null,
    /** The agent got everything again after the refusal at `at`; a newer refusal stays. */
    clearRefusal(callId: string, at: number): void {
      const file = join(folder(callId), REFUSED);
      if (statSync(file, { throwIfNoEntry: false })?.mtimeMs === at) unlinkSync(file);
    },
    /** Gives a person a name; an empty one takes it away. */
    setPerson: (callId: string, person: Person): void => write(callId, PEOPLE, setPerson(read(callId, PEOPLE), person)),
    editPlan: (callId: string, edit: (text: string) => string): void => write(callId, PLAN, edit(read(callId, PLAN))),
    editList: (callId: string, name: ListName, edit: (text: string) => string): void => write(callId, listFile(name), edit(read(callId, listFile(name)) || (name === "plan" ? "" : NEW_STEPS))),
    editHints(callId: string, edit: (hints: Hint[]) => Hint[]): void {
      write(callId, HINTS, writeHints(edit(readHints(read(callId, HINTS) || NEW_HINTS, zone())), zone()));
    },
    saveOutline: (callId: string, rows: readonly OutlineRow[]): void => write(callId, OUTLINE, writeOutline(rows)),
    saveResult: (callId: string, result: CallResult): void => write(callId, RESULT, writeResult(result, zone())),
    material: (callId: string, path: string): string => readFileSync(materialPath(callId, path), "utf8"),
    /** Saves a material under the name in its first heading; the same name replaces it. Gives its path. */
    saveMaterial(callId: string, name: string, text: string): string {
      const path = `${MATERIALS}/${slug(name) || "note"}.md`;
      if (path === `${MATERIALS}/${PREP_NOTE}`) throw new Error("the prep note is the user's own; use another name");
      mkdirSync(join(folder(callId), MATERIALS), { recursive: true, mode: 0o700 });
      write(callId, path, /^#\s/u.test(text.trimStart()) ? `${text.trim()}\n` : `# ${name.replace(/\s+/gu, " ").trim()}\n\n${text.trim()}\n`);
      return path;
    },
    /** Calls `changed` soon after any file under the root changes, whoever changed it. Gives the function that ends it. */
    watch(changed: () => void, failed: (error: unknown) => void): () => void {
      mkdirSync(root(), { recursive: true, mode: 0o700 });
      let timer: ReturnType<typeof setTimeout> | null = null;
      const watcher = watch(root(), { recursive: true }, () => {
        timer ??= setTimeout(() => {
          timer = null;
          changed();
        }, 300);
      });
      watcher.on("error", failed);
      return () => {
        if (timer !== null) clearTimeout(timer);
        watcher.close();
      };
    },
  };
}
