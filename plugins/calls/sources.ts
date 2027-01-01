// The user's own things that the call's agent may read while it hears strangers: notes and skills from folders, and any other
// place (calendar, mail, a CRM) through one program of the user's own. README, "Your own things", has what that program gets and gives.
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { withoutAddresses } from "./filter/plain.mjs";

/** The place this file searches itself. */
export const NOTES = "notes";

export type Run = (command: string, args: string[], input: string, seconds: number) => Promise<string>;
/** Starts a program without a shell and gives its output. */
export const runProgram: Run = (command, args, input, seconds) =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: seconds * 1000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error === null) resolve(stdout);
      else reject(new Error(error.killed ? `no answer within ${seconds} s` : stderr.trim().slice(0, 200) || "it failed"));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });

/** Where the things are; an empty value turns that source off. */
export interface SourcesConfig {
  notesRoot: string;
  skillsRoot: string;
  /** The user's own program, and the places it can search. */
  program: string;
  places: string[];
  seconds: number;
  /** Most results of one source. */
  found: number;
  /** Most characters of one thing read. */
  characters: number;
}
export interface Search {
  query: string;
  /** Days, "YYYY-MM-DD"; `to` is included. */
  from?: string | undefined;
  to?: string | undefined;
}

const short = (text: string, most: number) => {
  const line = text.slice(0, most * 4).replace(/\s+/gu, " ").trim();
  return withoutAddresses(line.length > most ? `${line.slice(0, most)}...` : line);
};
const reason = (error: unknown) => short(error instanceof Error ? error.message : String(error), 200);
/** The words of a query, each without its ending, so another form of the word is found too. */
const stems = (query: string) => [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].map((w) => (w.length > 5 ? w.slice(0, -2) : w));

/** Characters from which a note is long: a long log holds every word, so it says less about a query. */
const LONG_NOTE = 8000;

async function noteFiles(folder: string, late?: AbortSignal): Promise<string[]> {
  if (late?.aborted) return [];
  const entries = await readdir(folder, { withFileTypes: true });
  const lists = await Promise.all(entries.filter((e) => !e.name.startsWith(".")).map(async (e) => {
    if (e.isDirectory()) return noteFiles(join(folder, e.name), late);
    return e.isFile() && e.name.endsWith(".md") ? [join(folder, e.name)] : [];
  }));
  return lists.flat();
}

export function openSources(config: () => SourcesConfig, run: Run) {
  /** The program gets one request as JSON on its standard input, so no word of an agent or a stranger is ever an argument. */
  const ask = (work: "search" | "read", request: object): Promise<string> => run(config().program, [work], JSON.stringify(request), config().seconds);

  async function searchNotes({ query }: Search): Promise<string[]> {
    const words = stems(query);
    if (words.length === 0) return [];
    const found: { path: string; score: number; lines: string[] }[] = [];
    // Hints wait for the answer: what was found in time is better than nothing.
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), config().seconds * 1000);
    const over = new Promise<void>((done) => late.signal.addEventListener("abort", () => done(), { once: true }));
    await Promise.race([over, look(config().notesRoot, words, found, late.signal)]).finally(() => clearTimeout(timer));
    // Of two equal notes the one whose path sorts last: dated names put the newest there.
    return found.sort((a, b) => b.score - a.score || b.path.localeCompare(a.path)).slice(0, config().found).map((f) => [`notes/${f.path}`, ...f.lines.map((l) => `  ${l}`)].join("\n"));
  }
  async function look(folder: string, words: readonly string[], found: { path: string; score: number; lines: string[] }[], late: AbortSignal): Promise<void> {
    const root = await realpath(folder);
    const files = await noteFiles(root, late);
    for (let i = 0; i < files.length && !late.aborted; i += 100) {
      await Promise.all(files.slice(i, i + 100).map(async (file) => {
        const path = relative(root, file);
        const content = await readFile(file, { encoding: "utf8", signal: late }).catch(() => "");
        if (late.aborted) return;
        const [low, name] = [content.toLowerCase(), path.toLowerCase()];
        const inName = words.filter((w) => name.includes(w)).length;
        const either = words.filter((w) => low.includes(w) || name.includes(w)).length;
        if (either === 0) return;
        const lines = content.split("\n").map((line) => ({ line, hits: words.filter((w) => line.toLowerCase().includes(w)).length })).filter((l) => l.hits > 0);
        lines.sort((a, b) => b.hits - a.hits);
        found.push({ path, score: either * 10 + inName * 6 + (lines[0]?.hits ?? 0) * 4 - Math.max(0, Math.log2(content.length / LONG_NOTE)) * 4, lines: lines.slice(0, 2).map((l) => short(l.line, 200)) });
      }));
    }
  }

  const places = (): string[] => {
    const c = config();
    return [...(c.notesRoot === "" ? [] : [NOTES]), ...(c.program === "" ? [] : c.places)];
  };

  /** A Markdown file inside `folder`, reached by no link that leads out of it and in no hidden folder. */
  async function readInside(folder: string, path: string): Promise<string | null> {
    const root = await realpath(folder);
    const file = await realpath(join(root, path)).catch(() => "");
    if (!file.startsWith(root + sep) || !file.endsWith(".md") || relative(root, file).split(sep).some((part) => part.startsWith("."))) return null;
    return readFile(file, "utf8");
  }
  async function readNote(path: string): Promise<string> {
    const note = await readInside(config().notesRoot, path);
    if (note === null) throw new Error(`no note ${path}`);
    return note;
  }
  /** The names of the user's skills: each is a folder with a SKILL.md. */
  function skills(): string[] {
    const root = config().skillsRoot;
    return root === "" || !existsSync(root) ? [] : readdirSync(root).filter((name) => existsSync(join(root, name, "SKILL.md"))).sort();
  }
  async function skill(name: string, file?: string): Promise<{ text: string; files: string[] }> {
    if (!skills().includes(name)) throw new Error(`no skill ${name}; the user's skills: ${skills().join(", ") || "none"}`);
    const folder = join(config().skillsRoot, name);
    const text = await readInside(folder, file ?? "SKILL.md");
    if (text === null) throw new Error(`the skill ${name} has no file ${file}`);
    const root = await realpath(folder);
    const files = file === undefined ? (await noteFiles(root)).map((path) => relative(root, path)).filter((path) => path !== "SKILL.md" && !path.startsWith("evals")) : [];
    return { text: withoutAddresses(text), files };
  }
  const cut = (found: string) => (found.length > config().characters ? `${found.slice(0, config().characters)}\n(The rest is cut.)` : found);

  return {
    /** What can be searched now. */
    places,
    skills,
    skill,
    /** One part per source; a source that fails says so and stops no other. */
    async search(where: readonly string[], what: Search): Promise<string> {
      const parts = await Promise.all([...new Set(where)].map(async (source) => {
        if (!places().includes(source)) return `${source}: not connected`;
        try {
          const found = source === NOTES ? (await searchNotes(what)).join("\n") : cut(withoutAddresses((await ask("search", { place: source, ...what, most: config().found })).trim()));
          return `${source}:\n${found || "nothing found"}`;
        } catch (error) {
          return `${source}: no answer (${reason(error)})`;
        }
      }));
      return parts.join("\n\n");
    },
    /** `about`: words; of a thing that is too long, the part around them comes. */
    async read(id: string, about = ""): Promise<string> {
      return withoutAddresses(part(await whole(id), about, config().characters));
    },
  };

  async function whole(id: string): Promise<string> {
    if (id.startsWith(`${NOTES}/`)) {
      if (config().notesRoot !== "") return readNote(id.slice(NOTES.length + 1));
    } else if (config().program !== "") return ask("read", { id });
    throw new Error(`nothing has the id ${id}; take an id from search_sources`);
  }
}

/** The part of a long text that holds most of the words, else its start; it says what is left out. */
export function part(full: string, about: string, most: number): string {
  if (full.length <= most) return full;
  const words = stems(about);
  let [best, at, from] = [0, 0, 0];
  for (const line of words.length === 0 ? [] : full.toLowerCase().split("\n")) {
    const hits = words.filter((w) => line.includes(w)).length;
    if (hits > best) [best, at] = [hits, from];
    from += line.length + 1;
  }
  const start = Math.min(Math.max(0, at - Math.floor(most / 3)), full.length - most);
  return `(Characters ${start} to ${start + most} of ${full.length}. For another part give read_source its words in "about".)\n${full.slice(start, start + most)}`;
}
