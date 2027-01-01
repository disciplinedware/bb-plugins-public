import assert from "node:assert/strict";
import { test } from "node:test";
import { readDictionary, spellerOf } from "../core/dictionary";

test("a name replaces what was heard, only as whole words, in every alphabet and in one pass", () => {
  const spell = spellerOf(readDictionary("# Dictionary\n\n- Globex: glow bex, γκλόμπεξ\n- Blue Kite: blue kyte\nZürich\n- C++: see plus plus, -\n- Ann: Anna\n- Anna: Hanna\n"));
  for (const [heard, right] of [
    ["We use Glow-Bex and blue  kyte.", "We use Globex and Blue Kite."],
    ["Η Γκλόμπεξ, όχι γκλόμπεξας", "Η Globex, όχι γκλόμπεξας"],
    ["globex in zürich, zürichs", "Globex in Zürich, zürichs"],
    ["see plus plus code", "C++ code"],
    ["Hanna met Anna", "Anna met Anna"],
  ]) assert.equal(spell(heard), right);
});

test("rows without a name are passed over, and an empty dictionary changes nothing", () => {
  assert.deepEqual(readDictionary("# Title\n\n: x\n- A: , b ,\n-  \n"), [{ name: "A", heard: ["b"] }]);
  assert.equal(spellerOf([])("As it is (1+1)"), "As it is (1+1)");
});
