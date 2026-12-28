# Contributing to Gridbuild

Bug fixes, tests and clearer docs are welcome. For a new feature or a bigger change, open an issue first, so you don't spend time on something that won't be merged.

## Set up

You need Node 24.2 or newer and git. There is nothing to install.

```sh
git clone https://github.com/<you>/gridbuild.git   # your fork
cd gridbuild
npm test
npm run dry-run   # a whole task with a pretend AI engineer and devices
```

The tests use stand-ins for every outside tool, so you need no accounts, simulator or AI spend. One video test needs `ffmpeg` and is skipped without it.

## Make a change

1. Branch from `main` in your fork.
2. Keep it to one fix or feature. Leave unrelated code alone.
3. Add a test that fails without your change.
4. Run `npm test` and `npm run dry-run`.
5. Open a pull request and fill in the template.

GitHub runs the same checks on Linux. They must pass before a pull request can be merged. A maintainer also runs the tests on a Mac before merging. If it's your first one here, the checks wait until a maintainer starts them.

## House rules

- **No dependencies.** Gridbuild uses only what comes with Node, and runs tools such as `git` and `gh` through `src/exec.ts`, always with a timeout.
- **No build step.** Node runs the TypeScript directly from a clone (npm runs `scripts/build.ts` when it packs Gridbuild), so don't use enums, namespaces or parameter properties, and use `import type` for types.
- **Plain English** in messages, docs and comments.

[AGENTS.md](AGENTS.md) says what each file does and lists the rules that matter most.

## Using AI

AI-written changes are fine; this project makes them. Say so in the pull request, read every line yourself, and test it. You answer for the change, not the tool. The AI note is for outside contributors, not maintainers.

## Be kind

Be respectful and assume good faith. Harassment or insults get a comment removed, and repeated ones get the person blocked.

## Security

Report security problems privately: see [SECURITY.md](SECURITY.md).

## License

Your contribution is released under the [MIT license](LICENSE).
