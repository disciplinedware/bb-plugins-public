# Contributing

Thank you for helping. A small pull request with one change is the easiest to accept. For a larger one open an issue first, so we agree on the way before you spend time on it.

## Change a plugin

You need Node 22 and, for Calls for Mac, Go 1.27. It builds and tests on Linux and on a Mac.

```bash
cd plugins/calls
npm ci
npm run check
npm test
(cd mac/listener && go test ./...)
```

To try your change in BB, on the machine of the BB server and in `plugins/calls`: `bb plugin build`, then `bb plugin install "$PWD"`. After each next change: `bb plugin build && bb plugin reload calls`.

If Calls is installed from Git already, BB refuses the second source, so the first has to go. **`bb plugin remove calls` deletes the settings of the plugin.** Save them first with `bb plugin config calls`, and set them again after the install with `bb plugin config calls set <key> <value>`. The folders of your calls stay, and each call gets a new chat when you next write to its agent.

- A change of behaviour comes with a test that fails without it.
- Use invented people and companies in tests and examples. Never put the text of a real call into the repository or an issue.
- After a change of `listener/speech-worker.ts` or `core/words/` run `npm run build-speech`.

[plugins/calls/docs/design.md](plugins/calls/docs/design.md) explains how Calls is built and which limits protect the user.

## A security problem

Do not open an issue. Use **Report a vulnerability** on the Security tab of this repository.
