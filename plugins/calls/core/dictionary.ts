// The user's dictionary: how names are spelled, and as what the speech model hears them. One line per name:
//   - Globex: glow bex, global x
// The words after the colon become the name; the name itself needs none to get its capitals back.

export interface Spelling {
  name: string;
  heard: string[];
}

const isWord = (text: string) => /[\p{L}\p{N}]/u.test(text);

export function readDictionary(text: string): Spelling[] {
  return text.split("\n").flatMap((row) => {
    const found = /^\s*(?:[-*]\s+)?([^#:\s][^:]*?)\s*(?::(.*))?$/u.exec(row);
    if (found === null || !isWord(found[1])) return [];
    return [{ name: found[1], heard: (found[2] ?? "").split(",").map((words) => words.trim()).filter(isWord) }];
  });
}

const escaped = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|/-]/gu, "\\$&");
const key = (words: string) => words.toLowerCase().split(/[\s-]+/u).join(" ");

/** Gives the function that puts the names of the dictionary into a text. All is replaced in one pass, so no name is changed by another one. */
export function spellerOf(dictionary: readonly Spelling[]): (text: string) => string {
  // The names come last and win: a name that is spelled right never becomes another one.
  const names = new Map([...dictionary.flatMap(({ name, heard }) => heard.map((words) => [key(words), name] as const)), ...dictionary.map(({ name }) => [key(name), name] as const)]);
  names.delete("");
  if (names.size === 0) return (text) => text;
  // The longest first: "Blue Kite Cloud" before "Blue Kite".
  const any = [...names.keys()].sort((a, b) => b.length - a.length).map((words) => words.split(" ").map(escaped).join("[\\s-]+"));
  const heard = new RegExp(`(?<![\\p{L}\\p{N}])(?:${any.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  return (text) => text.replace(heard, (words) => names.get(key(words)) ?? words);
}
