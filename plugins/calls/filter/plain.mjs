// What the call's agent writes and reads, as text that no program turns into a request. Plain JavaScript: the filter runs it without
// a build. Every expression here takes time in proportion to the text: a stranger's letter can be one endless word.

/** @param {string} word */
function isAddress(word) {
  if (/[/\\]{2}|(?:^|[^\p{L}\p{N}])www\./iu.test(word)) return true;
  const end = word.search(/[/?#]/u);
  // "example.com/x"; the path of a note ("people/anna.md") has no dot before its first slash.
  return end > 0 && /\.\p{L}{2,}(?::\d{1,5})?$/u.test(word.slice(Math.max(0, end - 80), end));
}
/** An address is a way to send private words out, by a picture or by a tap; so none stays.
 * @param {string} text @returns {string} */
export const withoutAddresses = (text) => text.replace(/[^\s<>()"']+/gu, (word) => (isAddress(word) ? "[address]" : word));

/** Markdown that draws no picture, no HTML, no diagram and no directive of another plugin: BB draws them by itself, and each can call an address with no click.
 * A picture becomes a plain link; a diagram its plain text, because a line ends right after every fence, so no block has a language.
 * @param {string} markdown @returns {string} */
export const harmless = (markdown) =>
  markdown
    .replace(/!+\[?/gu, (found) => (found.endsWith("[") ? "[" : found))
    .replace(/<(?=[a-z/!?])/giu, "<\u200b")
    .replace(/(`{3,}|~{3,})[ \t]*\n?/gu, (found, fence, at, all) => (at + found.length === all.length ? found : `${fence}\n`))
    .replace(/::(?=[a-z])/giu, ":\u200b:");

/** The agent's own words before BB draws them: also no link to tap, and no address written in HTML numbers ("&#104;ttps").
 * @param {string} text @returns {string} */
export const plain = (text) => harmless(withoutAddresses(text)).replace(/\](?=\(|:|\[)/gu, "]\u200b").replace(/&(?=#?\w+;)/gu, "&\u200b");
