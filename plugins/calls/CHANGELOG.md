# Changelog

## 1.3.0 - 2027-01-01

- Any model. Calls uses the default model of your BB, and in Settings, Agents and models, you choose another one: any provider, model, reasoning level, speed and profile that your BB offers, one for the time before a call and one for the call. Before, it worked only with Claude Code.
- If you did not set a model before, Calls now uses the default of your BB and no longer Claude Sonnet and Opus. Choose them in Settings to keep them.
- Calls no longer locks the agent of a call. Up to 1.2.1 a filter took links and pictures out of its answers, and it could use only the tools of Calls. Now it is an ordinary agent of your BB with the rights your agents have there; the README says how to allow less. The settings `providerVariable` and `providerProgram` are gone.
- The setting `writeResult`: turn it off if the agent should write the result of a call only when you ask.
- A call from an earlier version goes on in a new chat that knows its text; the page keeps the earlier talk.

## 1.2.1 - 2027-01-01

- The steps for Calls for Mac say that you unpack `Calls.zip` and what to do when macOS refuses the program the first time. The README has a text that lets an agent install the plugin.
- Download on the page leads straight to the file of Calls for Mac on GitHub. Before, your BB passed the file on.

## 1.2.0 - 2026-12-31

- Calls for Mac 1.4.0 lets you choose its speech model in Settings. NVIDIA Parakeet v3 is again the one from the start: in our tests it made slightly fewer mistakes in English when people spoke right after each other, and it knows Ukrainian, Czech, Swedish and twelve more languages that GigaAM does not. GigaAM Multilingual v2 stays for Russian, where it makes fewer mistakes. The README has the list. The program downloads the model you choose, up to 0.8 GB, and then deletes the other; when you go back, it downloads that one again.
- Fewer lost words with GigaAM: when a short pause stood inside one line, for example when one person ended and another began, it often left out the first words after the pause. With a pause under 0.4 seconds this can still happen.
- Without headphones the microphone hears the others too, and Calls takes that echo out. It no longer takes out an answer such as "We do not agree to Friday", said over their "We agree to Friday". An answer that only changes a word, such as "Friday" for "Monday", said while they still speak, can still go; headphones prevent that.
- When the Mac is so busy that sound is lost, the page now says it, and says after Stop how many seconds.
- The result of a call takes in the last words too: when some come in late, or you press Continue call while the agent writes, the agent gets them and writes the result again, also after a restart of BB. Until then the page marks the result as outdated. An archived call stays in the archive; its agent gets the last words when you bring the call back. A result that an earlier version wrote is marked as outdated too, because it does not say which words it is from.

## 1.1.0 - 2026-12-30

- A dictionary of names in Settings (`dictionary.md` in the folder of the calls): each new line gets your spelling instead of what speech to text wrote, and the call's agent knows the names.
- The result of a call, first on its page about a minute after Stop (`result.md`): what you take away, what you promised, what they promised, and a message to them that you can edit and copy. A next step of somebody else now begins with the name.
- Speech without a pause for 15 seconds is cut at its quietest moment, most often between two words; before, the cut came at the exact second.
- Calls for Mac 1.3.0 writes speech down with GigaAM Multilingual v2: fewer mistakes in Russian and in English words inside Russian, the same quality in English and Spanish. It knows eleven new languages, such as Kazakh and Georgian, and no longer knows fifteen, such as Ukrainian, Czech and Swedish: the README has the list. For those, listen on the page in Chrome. The program downloads the new model once, 0.8 GB, and deletes the old one.

## 1.0.0 - 2026-12-30

The first complete version: prepare a call, hear it, get hints, and keep its text in one folder. With Calls for Mac 1.2.0.
