# How Calls is built

For people and agents who change the plugin. [README.md](../README.md) says what it does and how to use it.

## The files of a call

One folder per call in `callsFolder`, named `2026-12-26-book-fair`, or by its time when it has no name yet (`2026-12-26-11-00`). The files are the state; the plugin's storage holds only the ids of the chats, a hash of the words each call's agent got last, the last times of listening, when each sound was last heard, and the key of the output filter. A change of `callsFolder` takes effect at a reload of the plugin, and each folder has its own chats. Times in the files are in `timeZone`; in the hour that comes twice in autumn, a time read back is the first of the two.

| File | Holds | Written by |
|---|---|---|
| `plan.md` | `# title`, `When:`, `Prep note:`, `Goal:`, topics `- [ ]` | the user, any agent that prepares the call, both agents of the plugin through tools |
| `hints.md` | every hint of the call with its importance, and `liked`, `disliked`, `outdated`, `used <time>`: first what waits, then what the user used, then what the user disliked | the plugin, for the call's agent and the user |
| `outline.md` | what was discussed, bullets under bullets in the order of the talk | the plugin, for the call's agent |
| `next-steps.md` | what the user and the others promised, `- [ ]`; a step of somebody else begins with the name: `- [ ] Anna · the plan of the hall` | the plugin, the user on the page |
| `result.md` | what the user takes away and a message to the others, with the time of the last writing, when the user changed the message, and a hash of the words of the call that it was written from. The promises are not in it: the page shows them from `next-steps.md` | the plugin, for the call's agent after Stop; the user changes the message on the page |
| `transcript.md` | `## <start>` for each time of listening, then `[hh:mm:ss them 2] text`: person 2 of the others, no number while the voice is not known. It exists from the first Start on | the plugin |
| `dictionary.md`, beside the folders of the calls | how names are spelled, and as what the speech model writes them: `Globex: glow bex, globe ex`. The server puts them into each new line before it is saved; the text of earlier lines stays | the user, in Settings or in the file |
| `people.md` | the names of the others: `- 2 · Anna · agent` | the plugin, for the call's agent and the user |
| `materials/` | the brief, the prep note and what else was found, Markdown | the preparing agent through a tool, any other agent before the first Start |

## The code

- `core/`: no BB and no disk in it. `files.ts`: the form of each file. `model.ts`: triggers, echo, limits of a hint. `dictionary.ts`: the names in the user's spelling. `rules.ts`: the agents' rules and messages. `shown.ts`: joins the server's text with the page's own newest lines. `words.ts` and `words/`: the words that wake the agent sooner, one file per language.
- `filter/`: takes addresses and pictures out of texts; see below.
- `sources.ts`: the user's notes and skills for the call's agent, and every other place through the program in `sourceProgram`.
- BB fixes the tools of a chat when the chat starts. After an update that changes `CALL_TOOLS` in `server.ts`, an older call gets a new chat at its next message; it starts with the text of the call, and the page keeps showing the talk of the earlier one.
- `store.ts`: the folders on the disk. `feed.ts`: the talk as the page shows it. `after-stop.ts`: the last words for the agent after Stop. `contract.ts`: what the page and the server say to each other. `server.ts`: listening, the chats, the agent's tools, the RPC, the CLI.
- `mac/listener/`: Calls for Mac; see below.
- `listener/`: what hears on the user's computer; the sound never leaves it.
  - `program.ts`: the page's link to Calls for Mac. `use-listener.ts`: one state for the page, from the program where it runs, else from the page's own listener below.
  - `listener.ts`: records the microphone and the shared tab, gives phrases to the speech model, sends each line to the server.
  - `sound.ts`: reads a sound track and brings it to 16 kHz. `phraser.ts`: cuts the sound into phrases at pauses.
  - `speech-worker.ts`: downloads and runs the speech models. `parakeet.ts`: turns the exact model's output into words.
- `speech/worker.js`: built from `listener/speech-worker.ts` with `npm run build-speech`; a test compares the two.
- `app.tsx`, `page/`, `page.css`: the page Calls. During a call its chats leave the sidebar until Stop (`showOrHideChats` in `server.ts`), so private notes do not appear on a shared screen. The page and the menu of Calls for Mac show that it records.

## Calls for Mac

A browser page cannot hear Zoom, and a speech model in the page of BB took its memory and its smoothness. So a program in the menu bar of the Mac hears the call; Start, Stop, the text and the hints stay on the page.

```
page Calls  -- Start {callId}, Stop; the state as one open stream -->  Calls for Mac, 127.0.0.1:38957
                                                                         microphone + sound of the Mac, only between Start and Stop
                                                                         phrases -> speech process (the chosen model) -> text
                                                                         phrases of the others -> people process (Nemotron Diarization) -> who spoke when
BB server   <-- settings_get, call_start, line_add, line_label, listen_beat, listen_end --  Calls for Mac
```

- **BB cannot start a recording.** Any agent on the server can call the plugin's RPC, so Start goes from the page straight to the program. The program answers only a page the user allowed in its own window, and sends the text only to the BB that page came from. A page of another BB, allowed too, sees nothing of that call, also not of lines that wait or were refused, and cannot stop it (`SeenFrom` and `StopFrom` in `listen/`). A program on the user's own Mac could pretend to be that page; the menu of Calls at the top of the screen says when it records and has Stop, and macOS shows its own mark for an open microphone.
- **The first opening opens the sound once**, after "Continue" in the program's own window, because macOS asks for permission only then. Nothing of it is kept.
- **Limits of a bad moment:** a model that does not load in `stopSeconds` is ended and tried again, three times; at most 10 minutes of sound wait for a slow model; a device that stops is opened again every 3 seconds, and the page says who is not heard. When the microphone does not open at Start, there is no call: Start ends with the reason. When the page loses its link to the program, BB ends the call only if the program itself is silent too.
- **A hash says which words a result is from.** `speechHash` in `store.ts` is a hash of what was said in `transcript.md`. After Stop the agent gets it with the words and gives it back with `write_result`, as a web client does with `ETag` and `If-Match`. With an older hash nothing is saved, and the agent gets the end of the call and the new hash. The page compares the hash in `result.md` with the call and marks the result as outdated when they differ, so nothing has to remember which line came late.
- **The agent gets the last words after Stop** (`after-stop.ts`). BB's store keeps the hash of the words that BB took for the agent last. When the call holds others - a line or the name of its speaker came late, the message of Stop failed, BB restarted, the call came back from the archive - the agent gets the end of the call. When BB does not take the message or the agent's turn fails, it goes out again after `agentAgainSeconds`, then twice as long, `agentAgainTimes` times, and at the next start of BB. An archived call stays in the archive.
- **What this does not promise:** a message holds the end of the call, at most `maxContextCharacters`, and names the tool for the rest. When somebody edits `transcript.md` by hand during the call, the agent is not told of the edit; after Stop an edit makes the result outdated.
- **An id is given once.** A new call never gets the id of one whose folder was removed by hand, so nothing of the old call can reach it.
- **The text never waits for the voices.** A line goes to BB at once; who said it follows in `line_label`, after the program heard enough of the voice (`listen/people.go`). A voice counts as a person after 1.5 s of speech with no other voice between, so a cough or noise makes no new one. When the people process fails, it stays off until the next Start: the new lines have no numbers, and the page says "New lines get no names". A model that is still downloading at Start joins when it is there.
- **A person keeps the number.** The program keeps what the voices of the last call sound like in its memory, never in a file and never for BB, so Continue goes on with the same numbers, also after the people process failed. After a restart of the program, new numbers begin above the old ones; the agent or the user gives the same name to both.
- **The user chooses the speech model, and the choice belongs to the Mac.** No model knows all languages. The page asks the program for another one (`POST /speech-model`); the choice is not a setting of the plugin, because the model is downloaded and held on that Mac, and one Mac may serve the pages of two BBs. The list is closed (`speechModels` in `mac/listener/program.json`): each entry has a pinned revision, hashes and its `family`, `gigaam` or `parakeet`, which names the code that runs it. During a call the program refuses the change. The earlier model stays until the new one is complete, so going back in the middle of a download is immediate (`speechmodels.go`). At the first start the model that tells voices apart downloads after it.
- **GigaAM hears each side of a short pause alone.** When one phrase holds two sentences with a pause of about half a second, the model often leaves out the first words of the second one; Parakeet does not. So `Recognize` in `speech/gigaam.go` cuts where at least seven chunks of 0.05 s in a row are quiet, so a pause of 0.4 s is always found. The line stays one. After a shorter pause it can still lose words. In English pairs with 0.2 s between two people it made 6.5 % errors and Parakeet 5.4 %, in Russian 2.7 and 5.1 %; so Parakeet is the model from the start, and GigaAM is the choice for Russian.
- **Each model has its own process**, from Start to Stop: the runtime does not give its memory back after a close (864 MB stayed). While people speak, both together take about 1.6 GB with Parakeet and 1.7 GB with GigaAM, measured on Linux. Two things keep that number from growing with the call: each process works on one thread of the system, because the system keeps freed memory for each thread, and phrases that wait are joined only up to `maxPhraseSeconds`. Without a call the program only finishes a download of a model and sends what BB has not taken yet; then it has nothing to do and takes about 30 MB.
- The page and the program are of one version (`mac/listener/program.json`): a page with a newer one offers the download again. The program never updates itself; that needs a signature with a key that is not on the server.
- Code: `main.go` (start), `speechmodels.go` (the choice of the speech model), `control.go` (what the page may ask), `listen/` (a call from Start to Stop, the unsent lines), `audio/` (16 kHz, phrases), `speech/` (the models and their processes), `model/` (the download, checked by its hash), `bb/` (the server's RPC), `macos/` (sound, windows and menu of macOS, without cgo), `bench_other.go` (the same program on Linux with two WAV files as its sound).
- Build: `mac/listener/build.sh`, on Linux, writes `mac/dist/Calls.zip` (not in git). The button Download on the page leads to the released file on GitHub, named in `mac/release.json`, the same for everybody. To try your own build, copy it to a Mac yourself. The program is signed ad hoc, so macOS asks for "Open Anyway" once per version, and may ask for the microphone and the sound again.
- Release: change `mac/listener/program.json`, build, attach `Calls.zip` to the release `calls-for-mac/v<version>`, and write its address and SHA-256 into `mac/release.json`. The same source always gives the same file: before the release, build once more from the last commit and compare the SHA-256, so a later change is never left out.
- Problems on the Mac: `~/Library/Logs/Calls.log`; no word of a call and no name of one is written there.
- The page without the program uses a development version of ONNX Runtime Web, because `@huggingface/transformers` pins exactly that one and both must use the same runtime.

## No address leaves a chat

BB's own chat ("Open in BB") draws pictures and diagrams, and a picture calls its address with no click, so an agent tricked by a stranger could carry private words out in it. Therefore:

- `filter/output-filter.mjs` stands between the call's agent and BB, outside the model: BB starts it in place of Claude Code (`BB_CLAUDE_CODE_EXECUTABLE`, given only to chats with the role `call`). A provider plugin that starts Claude Code through another program works too: name it in `provider`, its variable in `providerVariable` and its program in `providerProgram`. It takes addresses, pictures, links, HTML and diagrams out of everything the agent shows, and passes text only whole. A bare name such as example.com stays as plain text; do not open one you do not know, because the name itself can carry words.
- Without the filter the agent gets no message at all. The filter ends each message to the agent with a stamp; a hook in `core/agent-limits.json` refuses a message without it, and the page says so. The stamp holds a random key of this installation, so nobody passes for it by chance or by knowing this code. The agent reads the key with each message; the filter takes it out of what the agent writes into its chat and into requests to tools. An agent could still write it in pieces, so the key is no lock against the agent: the stamp shows that the filter was there, and guards against a BB that starts the agent without it. Words of the call and of files cannot carry a stamp in any case, because their angle brackets are escaped. The stamp is in the message and not in a variable, because a launcher or a sandbox may drop variables. BB keeps the program of a chat, so after a reload of the plugin a refused chat is replaced by a new one, which gets the whole call; the page still shows what was said in the earlier one. This covers a BB that starts the agent without the filter, for example because another plugin sets the same variable.
- While the filter runs, a file `<thread id>.<process id>` stands in `~/.cache/bb-plugin-calls`. Without it `search_sources` and `read_source` read nothing.
- BB draws the plugin's own messages too, so `dataBlock` in `core/rules.ts` takes pictures out of every block, and addresses out of the plan, the lines of the call and all that the call's agent reads.

The chat of the preparing agent has no filter (below). What the call's agent writes into a hint, the plan or the chat the user still sees on the user's screen: when the user shares it, others see it too.

## What the agent that hears the call may do

It hears strangers, so two limits stand around it, beside the filter:

- **Its tools.** The plugin writes `core/agent-limits.json` as `.claude/settings.json` into the folder of each call: Claude Code then refuses every tool that is not this plugin's own. The plugin starts no agent when it cannot write the file.
- **Its data.** Every text of a stranger reaches it as a block between tags with a random id, and brackets inside are escaped, so the text cannot close the block (`dataBlock` in `core/rules.ts`).

One path stays open: the agent also reads the user's plan and notes, so a stranger's order spoken in the call could change the message to the others that the agent writes after Stop. The plugin refuses addresses in it and sends it nowhere; the user reads it before copying it.

## The agent that prepares

It is an ordinary agent of the user, with the user's own tools and rights, because it must look things up. What limits it:

- **No text of a call is sent to it.** `look_up`, the tool of the call's agent that asks it for more, has no input: the server passes on only what the user typed.
- **It starts away from the calls**, in the project of `prepareProjectId`, else in `~/.cache/bb-plugin-calls/prepare`, where Claude Code's settings refuse it to read or edit files in `callsFolder` with its file tools.
- **Its rules tell it** to read, to send and change nothing, and to leave the calls alone. A rule is no lock: an agent with a shell can do what the user can.

Texts of strangers, such as a letter or a web page, reach both agents as blocks of data. The words of the user stand in a message part of their own, and BB records which plugin sent a message, so no text can pass as the user's words (`messageParts` in `core/rules.ts`, `feed.ts`).

Operating notes for agents: `skills/calls/SKILL.md`.

## Checks

- `cd mac/listener && go test -race ./...`: Calls for Mac without a Mac. `CALLS_ORT`, `CALLS_MODEL` and `CALLS_WAV` add the real model; `CALLS_ORT`, `CALLS_VOICES`, `CALLS_SOUND` and `CALLS_WHO` the one that tells people apart (`speech/voices_test.go`).
- `GOOS=darwin GOARCH=arm64 go vet ./...` there: the part that only a Mac runs.
- `npm run check` (types), `npm test` (units, and invented calls played through the real server part with real files), `bb plugin build`.
- `test/browser/`: the listener with the real models in a real Chrome, on sound files. It needs `npm install --no-save playwright-core`.
