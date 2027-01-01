// Builds the speech worker into speech/worker.js. Run after a change of listener/speech-worker.ts or of the library.
// With --print the result goes to stdout and nothing is written: the test compares it with the file.
import { writeFileSync } from "node:fs";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["listener/speech-worker.ts"], bundle: true, format: "esm", platform: "browser", target: "es2022",
  minify: true, conditions: ["browser"], legalComments: "inline", write: false,
});
if (process.argv.includes("--print")) process.stdout.write(outputFiles[0].text);
else writeFileSync("speech/worker.js", outputFiles[0].text);
