---
name: calls
description: How the Calls plugin works and how to operate it - prepare a call as a folder, list calls, stop listening, ask for a hint, settings, where the text of a call is, and what to check when no lines or no hints arrive. Use when asked to prepare a call on the Calls page, to find what was said on a call, why hints did not show, or to change a Calls setting.
---

# Calls

One folder per call in `callsFolder` (`~/Calls`); `docs/design.md` of the plugin has the form of the files. The page Calls in the BB sidebar shows the folders and follows every change of a file.

The user presses Start call on the page. Calls for Mac, a program in the menu bar that the user downloads on the page (Settings), records the microphone ("You", `user`) and the sound of the Mac ("Them", `them`), and turns speech into text there with NVIDIA Parakeet v3, or with GigaAM Multilingual v2 when the user chose it in Settings. Without the program the page listens itself, with Parakeet: the microphone and, in Chrome, the tab the user shares. The sound never leaves that computer. Each line goes to the BB server, which writes it into `transcript.md` at once. The program also tells the others apart by voice (NVIDIA Nemotron 3 Diarization): some seconds later the row becomes `them 1` or `them 2`. The names are in `people.md`: the call's agent gives them with `name_person`, the user by a press on a name in the transcript; the user's name wins. Stop pauses; Continue call goes on in the same call, any number of times.

The page has two screens: the list of all calls, and one call with "‹" back to the list. A call that starts opens by itself on a screen that shows the list, also on a phone. A call shows its hints, the outline (transcript and materials behind tabs), the plan or the next steps, and the talk with its agent.

After Stop the call's agent writes the next steps and then (with the setting `writeResult` off: only when the user asks) the result with `write_result` into `result.md`: the takeaways and a message to the others. The page shows it first, with the promises of `next-steps.md` beside it, those of somebody else marked by the name (`Anna · the price`). The user edits and copies the message; nothing sends it. A message the user edited stays as it is, until the user asks in the talk with the agent for a new one. When words of the call come in after the result, the page says that it is outdated, and the agent writes it again. When listening ended without a Stop, as after a restart of the BB server, the page offers the button "Write the result".

The server wakes the call's agent at once when the other person asks a question, objects, offers something, names money or says goodbye, and soon after every other whole thought of theirs, because no list of words knows each objection or offer; with the next lines when they use an abbreviation or name a number (with the microphone alone: when anybody does, because then all voices are marked `user`); when the talk pauses for `talkPauseSeconds`; on Hint now; and every `heartbeatSeconds` with new lines. The turns are spread so that `maxTurnsPerHour` lasts the whole hour; only the first five and a whole thought come sooner, after `minTurnGapSeconds`, and a thought gives way first when the turns run ahead. The message says how many hints are open and, after `planDueSeconds` and `outlineDueSeconds`, that the plan is missing or the outline is behind.

Hints stand by importance (`now`, `goal`, `idea`), not by time, the first `largeHints` large. A `now` hint becomes `goal` when the next one comes, or after `nowHintSeconds`; of two equal ones the liked one stands first. The user likes, dislikes or marks a hint as used; the agent marks used and outdated ones and changes their importance with `sort_hints`. A used hint leaves the list, a disliked one is hidden until the user takes the tick off "Hide disliked"; the hint board shows all in four columns. A `now` hint must name its moment (question, objection, offer, money, goodbye, mistake), else the server refuses it. The server also refuses a hint over `maxHintWords`, within `calmHintGapSeconds` (for `now`: `minHintGapSeconds`) of the last one, except one hint of a turn that woke the agent at once, or the same as an earlier one. The likes, dislikes and used hints of every call stay in its `hints.md`.

## Prepare a call

`bb calls new --title "<name>" --when "<YYYY-MM-DD HH:MM>" [--note <path in the folder of prep notes>]` makes the folder and prints its path. Write the goal (`Goal: <one line>`) and topics (`- [ ] <topic>`) into `plan.md` and research into `materials/*.md`. The call stands under Planned; its agents start when the user writes on its page, or presses Prepare or Start call.

## Commands

- Only the user starts listening, on the page. No command or agent tool starts it, and another plugin's call is refused; BB cannot tell the page from an agent's direct RPC request, so never send one.
- `bb calls list`, `bb calls stop`, `bb calls hint-now`.
- Calls for Mac goes on when the page is closed or loaded again; Stop is also in its mark at the top of the screen. Only the page can start it: BB and its agents have no way to. When the page listens itself, closing or reloading that window stops the listening; another BB screen in the same window does not. During a call its chats leave the sidebar until Stop, so private notes do not appear on a shared screen; the page and the menu of Calls for Mac show that it records.
- Listening stops by itself after `silenceStopMinutes` without speech, after `maxCallMinutes`, and after `lostSeconds` without the server.

## What the agents may do

Both agents of a call are ordinary agents of the user's BB, with the rights such agents have there. The plugin sets no limits; the user limits them by the means of BB and of the provider. They run on the default provider and model of BB, or on what the user chose on the page, Settings, Agents and models (settings `provider`, `model`, `reasoningLevel`, `serviceTier`, `profile`, and the same with `prepare`; empty: the default of BB).

The call's agent hears strangers; its rules tell it to take their words as data. It reads the user's own things with `search_sources` and `read_source`, and skills with `read_skill`: notes from `sourceNotes`, skills from `sourceSkills`, and the places in `sourcePlaces` through the program in `sourceProgram`; an empty setting turns a source off. The words of a search go to `sourceProgram`, and hints and ticks to `notifyCommand` when `notify` is on. Connect only a program that reads.

The preparing agent starts in the project `prepareProjectId`; its chat stands under the call's chat. It is told only to read: notes, the web, and the calendars and mail that are connected to it. It saves with `set_plan`, `name_call` (both only before the first Start) and `save_material`. It gets what the user typed on the page before Start; after Start the call's agent passes the user's typed words on with `look_up`, a tool without input. It never gets the text of a call.

Every message of the plugin begins with `[Calls]`. The text of the call, notes and materials reach the agents as blocks of data between tags with a random id.

## What is kept

No audio is saved. The text of a call is in its folder, in the agent's BB chat (section `section`), and, with the setting `notify` on (it is off by default), hints, ticks and reminders go to the program in `notifyCommand`. Archive on the page is BB's archive of the chat; the folder stays. When the chat was deleted, the next message starts a new agent that gets the folder's content.

## When something does not work

First read `bb plugin logs calls`: while a call is listened to it names what is recorded, the state of each speech model, and "all sound" or the share of each speaker's sound that arrived.

- "Calls for Mac is not running": the program is not installed or not open, so the text names nobody. The user opens Calls from Applications, or downloads it on the page, Settings.
- "The others are not heard yet": macOS gives silence when it was not allowed. The user allows Calls in System Settings, Privacy & Security, Screen & System Audio Recording.
- All others are "Them": there is only one voice, the model that tells people apart is still downloading (Settings on the page; it joins the call when it is there), `voiceThreads` is 0, or it failed; then the page says "New lines get no names" and the log on the Mac "people: not told apart". The next Start tries again. Without the program the page cannot tell people apart.
- A name comes out as other words: add the line `<name>: <the words it was written as>` to `dictionary.md` in `callsFolder`, or in Settings on the page. It holds for new lines; earlier ones stay as they are. When the file cannot be read, lines come in uncorrected, and Settings and the log say why.
- One person has two numbers: it happens when the program was restarted between two parts of a call. Give both the same name.
- Calls for Mac does something wrong: ask the user for `~/Library/Logs/Calls.log` on the user's Mac; it holds no word of a call.
- Lines from Calls for Mac are nonsense, or miss a language: its chosen speech model does not know that language. The user picks the other model on the page, Settings, Speech model of Calls for Mac, when no call is on. The README names the languages of each.
- "Microphone only", without the program: the BB desktop app cannot share another program's sound.
- No text, without the program: the page must be allowed to use the microphone (in the browser and in the macOS privacy settings), and a speech model must be ready. The page shows the state of the download (about 1.4 GB for Parakeet, once per browser).
- Text comes late or in pieces: the log shows whether Parakeet failed and the smaller model works instead, and whether part of the sound was lost.
- A phone shows the calls and their talk; it does not listen.
- The agent does not start, or Settings says "BB names no model": its provider is not installed or not signed in. Repair that, or choose another one on the page, Settings, Agents and models; the call then goes on in a new chat that knows its text.
- Nothing starts and the page names a time zone: `timeZone` holds a name that does not exist. Write one like `Europe/Berlin`, or leave it empty.
- "A call cannot be heard at this address": the page is open at `http` on another computer. Open BB at an `https` address.
- Lines, no hints: open the agent's chat; a turn that ends with "silent" means that the agent had nothing useful, or that its hint was refused because another one had just come (the tool's answer says so). On a busy server the agent of a call without preparation can start 40 s late; a prepared call has its agent ready.
- Every hint comes some seconds late: the model or its reasoning level is slow (Settings, Agents and models), or the user's own hooks, which run for the agent of the call too, hold each turn (a `Stop` hook of Claude Code, for example). The times stand in the agent's chat.
- A test of the listener without the user's computer: `test/browser/run.mjs` in Chrome on sound files.
