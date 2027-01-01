import assert from "node:assert/strict";
import { test } from "node:test";
import type { Entry } from "../core/files";
import { askFrom, harmless, joined, notListed, ROWS_AGAIN, toRows } from "../core/shown";

const entries = (from: number, count: number): Entry[] => Array.from({ length: count }, (_, i) => ({ who: "user", at: from + i, text: `Line ${from + i}` }));
const own = (at: number) => ({ speaker: "user" as const, start: at + 0.4, text: `Line  ${at}` });

test("older rows stay above the newest ones that are asked for again, and an echo that the server removed leaves", () => {
  const have = entries(1, 200);
  const from = askFrom(have);
  assert.equal(from, 200 - ROWS_AGAIN);
  const without = [...entries(from + 1, 199 - from), ...entries(201, 1)];
  assert.deepEqual(joined(have, from, without).map((e) => e.at), [...entries(1, 199), ...entries(201, 1)].map((e) => e.at));
  assert.equal(askFrom(entries(1, 5)), 0);
});

test("the page's own lines show until the file has them; one before a listed line was dropped as an echo", () => {
  assert.deepEqual(notListed([own(1), own(2), own(3)], []).map((l) => l.start), [1.4, 2.4, 3.4]);
  assert.deepEqual(notListed([own(1), own(2), own(3)], entries(2, 1)).map((l) => l.start), [3.4]);
  assert.deepEqual(notListed([own(1), own(2)], entries(1, 2)), []);
  const two = { speaker: "them" as const, start: 1.4, text: "Is it ready Not yet" };
  assert.deepEqual(notListed([two], [{ who: "them", person: 1, at: 1, text: "Is it ready" }, { who: "them", person: 2, at: 2, text: "Not yet" }]), [], "a line that two people said");
  assert.deepEqual(notListed([{ ...two, text: "We use glow bex" }], [{ who: "them", at: 1, text: "We use Globex" }]), [], "a line with a name of the dictionary");
});

test("Markdown from an agent or the web asks for no address by itself", () => {
  assert.equal(harmless("See ![x](https://a.b/?said=secret) and [y](https://c.d)"), "See [x](https://a.b/?said=secret) and [y](https://c.d)");
  assert.doesNotMatch(harmless('<img src="https://a.b"> </p> <!-- x --> 3 < 4'), /<[a-z/!]/iu);
  assert.match(harmless("3 < 4"), /3 < 4/u);
  assert.doesNotMatch(harmless("!![[x](y)"), /!\[/u);
  for (const fence of ["```mermaid", "~~~ mermaid `x`", "> ```&#109;ermaid", "1. ~~~~mermaid {a}", "- \t```mermaid\r", "[^1]: ```mermaid"]) {
    const drawn = harmless(`Look:\n${fence}\ngraph TD\nA@{ img: "https://a.b/?q=secret" }\n\`\`\`\nEnd`);
    assert.doesNotMatch(drawn, /[`~][ \t]*(?:m|&)/u, fence);
    assert.match(drawn, /graph TD[\s\S]*End/u);
  }
  for (const bare of ["````", "~~~~"]) assert.equal(harmless(`${bare}\ncode\n${bare}`), `${bare}\ncode\n${bare}`);
  assert.equal(harmless("Use `npm test` and ```x``` here"), "Use `npm test` and ```\nx```\nhere", "still one piece of code inside the line");
});

test("no row moves when it becomes known who said a line, and no name is guessed", () => {
  const row = (at: number, person?: number, who: "them" | "user" = "them") => ({ who, at, text: "words", ...(person === undefined ? {} : { person }) });
  const anna = [{ person: 1, name: "Anna", by: "agent" as const }];
  const heads = (rows: ReturnType<typeof row>[], told: boolean) => toRows(rows, false, anna, told).map(({ label, named, timed, apart }) => `${named ? label : "-"} ${timed ? "time" : "-"} ${apart ? "apart" : "-"}`);

  const alone = [row(60, 1), row(70), row(80, undefined, "user"), row(90)];
  assert.deepEqual(heads(alone, false), ["Anna time apart", "Them - -", "You time apart", "Them time apart"]);
  assert.deepEqual(heads([row(60, 1), row(70, 1), row(80, undefined, "user"), row(90, 1)], false), ["Anna time apart", "- - -", "You time apart", "Anna time apart"]);
  // Nobody has a name: the number that comes changes nothing.
  const heading = (rows: ReturnType<typeof row>[]) => toRows(rows, false, [], false).map(({ label, named, unknown }) => [label, named, unknown]);
  assert.deepEqual(heading([row(60, 1), row(70)]), [["Them", true, false], ["Them", false, false]]);
  assert.deepEqual(heading([row(60, 1), row(70, 1)]), heading([row(60, 1), row(70)]));

  const before = heads([row(60, 1), row(70), row(75), row(130)], true);
  const after = heads([row(60, 1), row(70, 1), row(75, 2), row(130, 2)], true);
  assert.deepEqual(before, ["Anna time apart", "Them - -", "Them - -", "Them time apart"]);
  assert.deepEqual(after, ["Anna time apart", "- - -", "Person 2 time -", "Person 2 time apart"]);

  // Two people of one name: each keeps a row where the name can be pressed.
  const same = [...anna, { person: 2, name: "Anna", by: "agent" as const }];
  assert.deepEqual(toRows([row(60, 1), row(61, 2)], false, same, true).map((r) => [r.named, r.person]), [[true, 1], [true, 2]]);
});
