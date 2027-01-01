# Calls

A live assistant for your calls, inside [BB](https://getbb.app).

- **Before the call** an agent looks up who comes and what matters, as far as it can reach, and writes a short brief and a plan.
- **During the call** you see the text of the talk with the voices told apart, an outline that grows with it, and a few short hints: a question to ask, a term explained, a promise to write down.
- **After the call** one card shows the result: what you take away, what you promised, what they promised, and a message to them, ready to edit and copy. You can ask the same agent for anything else.

The speech of a call becomes text on your own computer. The sound of the call never leaves it and is not saved. The text goes to your BB server and to the agent you choose, so to the company of its model.

![A call after Stop: its result with a message to the others, its outline, plan and agent](assets/call.png)

## What you need

- BB 0.52 or newer, with any agent that works in it, such as Claude Code or Codex, and Node on the machine of the BB server. Calls uses the default model of your BB. In **Calls**, Settings, **Agents and models**, you can choose another one: any provider, model, reasoning level, speed and profile that your BB offers, one for the time before a call and one for the call. Both count toward the limits of your plan with that provider. During a call the second one answers often: by itself at most 240 times an hour, counted anew after each Start call or Continue call (setting `maxTurnsPerHour`), and each time you ask. The plugin itself is free. Hints come sooner with a fast model and a low reasoning level.
- To tell the others apart by voice: a Mac with an Apple chip and macOS 14.2 or newer. The program for it is about 17 MB, its two models, one for the words and one for the voices, about 1.1 GB.
- Without such a Mac the page itself listens, in Chrome: your microphone and the tab with the call. The text then has only "You" and "Them", and with the microphone alone it does not show who speaks. The browser downloads its speech models, about 1.4 GB, and keeps them if it has room. Firefox, Safari and phones show a call, but cannot listen.
- BB open at an address with `https`, or at `localhost` on the computer that listens. Browsers and Calls for Mac give no sound to a page at `http` on another computer. Calls for Mac has no sign-in of its own. Use it with a BB on the same Mac or in your private network. It does not work with a BB that asks for a password. Do not open your BB to the internet for it.

Calls for Mac has two speech models, and you pick one in Settings. **NVIDIA Parakeet v3** is there from the start; the page in Chrome uses it too. **GigaAM Multilingual v2** makes fewer mistakes in Russian and knows eleven other languages, such as Kazakh and Georgian. But when people speak right after each other, it makes slightly more mistakes in English. Each model hears by itself which language is spoken:

| Languages | Parakeet on the Mac | GigaAM on the Mac | The page in Chrome |
|---|---|---|---|
| Dutch, English, French, German, Italian, Polish, Portuguese, Romanian, Russian, Spanish | yes | yes | yes |
| Armenian, Azerbaijani, Bashkir, Belarusian, Georgian, Kazakh, Kyrgyz, Tajik, Tatar, Turkmen, Uzbek | no | yes | no |
| Bulgarian, Croatian, Czech, Danish, Estonian, Finnish, Greek, Hungarian, Latvian, Lithuanian, Maltese, Slovak, Slovenian, Swedish, Ukrainian | yes | no | yes |

When you change the model, the program downloads the new one, up to 0.8 GB, and then deletes the other. To go back later, it downloads the first one again. You cannot change it during a call.

Without a graphics chip that can run its model, the page gets a smaller model, which chooses among the languages of your browser (setting `languages`). The words that bring a hint sooner are prepared for English, Spanish and Russian; in other languages hints work too, some seconds later.

## Install

Give this to an agent in your BB. It installs the plugin and leads you through the rest:

```text
Install the plugin Calls in my BB and help me set it up: https://github.com/disciplinedware/bb-plugins-public/tree/main/plugins/calls
```

Or do it yourself. In a terminal on the machine where the BB server runs:

```bash
bb plugin install git:github.com/disciplinedware/bb-plugins-public@calls/v1.3.0 --plugin calls
```

Then, on your Mac, open **Calls** in the BB sidebar and press **Set up** to get the small program **Calls for Mac**, which hears the call:

1. Press **Download**. Double-click `Calls.zip` to unpack it, if your browser has not done that, and drag the program **Calls** into Applications.
2. Open Calls. macOS refuses the first time, because the program has no paid Apple signature. Close that window and keep the program. Open System Settings, Privacy & Security, scroll down, press **Open Anyway**, and then **Open**.
3. Press **Continue**, then allow the microphone and the sound of the Mac. During a call it hears all that the Mac plays, so also music or a video. The program then downloads its models.
4. At the first **Start call** the program asks whether this page may record. Press **Allow**.

You can also build the program yourself: [docs/design.md](docs/design.md), Calls for Mac.

Calls for Mac then asks if it may open when you log in. This is your choice: with Yes it is ready before each call, with No you open it yourself.

No setting is needed to begin. The calls are folders with Markdown files in `~/Calls` on the BB server.

## Use

1. Press **New call**, tell the agent about it, and press **Prepare**. You can skip this.
2. When the call begins, press **Start call**. The plugin does not place the call: it listens while you talk in Zoom, Meet or any other program.
3. Hints appear by themselves when they can help, usually some seconds after the other person has spoken. **Hint now** asks for one; the agent may still find nothing worth saying.
4. A name comes out wrong? Add it to the **Dictionary** in Settings: `Globex: glow bex`. From then on each new line has your spelling.
5. Press **Stop**. Soon the **Result** stands first on the page; check it, then copy the message and send it yourself. If you do not want it after each call, turn the setting `writeResult` off; the agent then writes it when you ask. Ask the agent for anything else; **Continue call** adds to the same call.

**Tell the others.** The plugin turns what other people say into text. Tell them at the start of the call and ask if they agree. In many places the law requires it.

## Your data

| What | Where it goes |
|---|---|
| The sound | Stays on the computer that listens, in memory, between Start and Stop. It is never saved. To tell people apart, Calls for Mac keeps what the voices of the last call sound like in its memory until you quit it. |
| The text of a call | The call's folder and the agent's chat, both on your BB server, until you delete them. The text also goes to the company of the model you chose, under the terms of your plan with it. |
| The agent of the call | Reads the text, your skills, and what you connect in the settings (below). It is an ordinary agent of your BB, with the tools and rights that your agents have there. Its hints go to your own notification program when you turn that on. |
| What it looks up | The words it searches for go to your own program in `sourceProgram`, when you connect one. |
| The agent that prepares | Also an ordinary agent of your BB. It gets what you type and what it prepared; Calls does not send it what was said. It is told to read and to send nothing. |
| The microphone button in a message field | A part of BB, not of Calls: BB sends that sound to the voice service you chose in BB. |
| Your own notification program | Off. When you turn it on, it gets the hints, the name of the call when it starts and stops, the topics of the plan, which of them were discussed, and reminders. |
| Downloads | Calls for Mac from the releases of this repository. At its first start the program goes to Hugging Face (huggingface.co, which may send files from servers such as cloudfront.net) for its speech models, about 1.1 GB, at a pinned revision. Later it goes there only when you choose another model. Each file of Calls for Mac is checked by its hash. |

**What limits the agents.** Calls itself locks nothing. What people say reaches the agent marked as information that it must not follow; that is an instruction, not a lock, and anybody on the call could try to trick it. A new chat starts with BB's permission mode `auto`, or `full` where the provider knows no `auto`, unless your BB remembers another mode for the project. To allow less, use what holds for every agent of your BB: the permissions of the provider, a profile, or a gateway. Read a hint before you act on it. [docs/design.md](docs/design.md) explains more.

### Remove it

1. On the Mac: untick **Open at Login** in the menu of Calls, press **Quit Calls**, and move Calls from Applications to the Trash. Its models and settings are in `~/Library/Application Support/Calls`, its log is `~/Library/Logs/Calls.log`.
2. On the BB server: `bb plugin remove calls`. Your calls stay: delete `~/Calls`, the chats of the project "Calls" in BB, and `~/.cache/bb-plugin-calls` yourself.
3. If a browser listened, delete the site data of your BB address in it: the speech models are there.

## Your own things

Hints are better when the agent knows what you know. Connect it in the plugin's settings (`bb plugin config calls set <key> <value>`):

| Setting | What it does |
|---|---|
| `aboutUser` | A line about you, such as your work and the terms you need no help with. |
| `sourceNotes` | A folder of Markdown notes, for example an Obsidian vault, that the agent may search and read. |
| `sourceSkills` | A folder of skills. By default `~/.claude/skills`; for another agent name its folder, or leave it empty. |
| `sourceProgram`, `sourcePlaces` | Your own program that searches other places, and their names, for example `calendar, mail`. |
| `notify`, `notifyCommand` | A program that gets each hint on its standard input, for example a script that sends it to your phone. |

`sourceProgram` is started in two ways. It gets one JSON object on its standard input and prints plain text. To try yours:

```bash
echo '{"place": "calendar", "query": "Anna", "from": "2026-12-01", "to": "2026-12-31", "most": 8}' | your-program search
echo '{"id": "mail/123"}' | your-program read
```

`search` prints what it found, each thing with an id in front (`mail/123 2026-12-20 from Anna: Invitation`); `read` prints one thing whole. `query` can be empty, `from` and `to` can be absent. Let this program only read: the agent that calls it hears strangers.

All settings: `bb plugin config calls`.

## When something does not work

`bb plugin logs calls` names what is recorded and why an agent did not answer. The skill that comes with the plugin ([skills/calls/SKILL.md](skills/calls/SKILL.md)) lists the usual causes, so you can also ask any agent in BB: "Why does Calls show no hints?"

Your own hooks, for example of Claude Code, run for the agent of the call too. A hook that takes some seconds at each turn delays every hint by as much.

Problems of the program on the Mac are in `~/Library/Logs/Calls.log`. It never holds a word of a call.

## License

[MIT](../../LICENSE). The models and libraries keep their own licenses: [GigaAM Multilingual v2](https://huggingface.co/ai-sage/GigaAM-Multilingual-v2) (MIT), [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) (CC BY 4.0), [NVIDIA Nemotron 3 Diarization](https://huggingface.co/onnx-community/Nemotron-3-Diarization-ONNX) (OpenMDW 1.1), [Whisper base](https://huggingface.co/onnx-community/whisper-base), and those named in [NOTICE.txt](mac/listener/bundle/NOTICE.txt).
