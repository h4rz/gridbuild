# Gridbuild runner

The free, open-source (MIT) Gridbuild runner: it runs an AI engineer for a mobile app on your own machine. Given one GitHub issue or task file, it reproduces the bug, fixes it with a coding agent, runs the tests, films the change on iOS and Android, and opens a pull request with the videos and the checks. The pull request is the proof. It never merges. It also checks changes it didn't write.

This repo is public. Keep every file fit for that: no secrets, private paths, customer names, plans or internal notes.

## What it does

`gridbuild once <issue>`, `check <pull request or branch>`, `watch` (a labelled backlog shared by several machines), `--dry-run`, `doctor`, interactive `init`, `machines` (add, list, remove), `status`, `approve`, `secret` (add, list, remove), `needs-you`; iOS Simulator and Android emulator on a Mac, Android-only on Linux; Claude Code or Codex with a model per step; plan approval, stopping when a bug can't be reproduced, public-repo guard rails, spending limits, lessons and redaction.

## Language and layout

TypeScript on Node 24, run directly from a clone (Node strips the types, so there's no build step; use only erasable syntax: no enums, namespaces or parameter properties, and `import type` for types). No runtime dependencies: shell out to `git`, `gh`, `claude`, `codex`, `xcrun simctl` and `adb`/`emulator` with `child_process`, always through `src/exec.ts` with a timeout; test with `node --test`.

- `scripts/build.ts`: npm runs it when it packs Gridbuild or installs it from GitHub (`prepare`): writes `src/` as JavaScript to `dist/`, because Node won't strip types inside `node_modules`.
- `src/cli.ts`: the `gridbuild` command (`init`, `doctor`, `doctor --json`, `once <task>`, `check <change>`, `watch`, `approve`, `status`, `secret`, `needs-you`, `--dry-run`).
- `src/setup.ts`: `gridbuild init`: asks for the coding agent and platforms, installs only what the user ticks, signs in, tries the build, and writes `gridbuild.json`, but not when that build failed. Every answer can be a flag. Without a terminal it never asks: a missing answer stops it before anything changes (`--yes` takes every default).
- `src/find-app.ts`: finds the app for `init` and writes its `run` command: Expo by `package.json`, Xcode projects and schemes by reading their files, Android variants by asking Gradle. The command runs in a fresh checkout, so it can't rely on files git ignores.
- `src/trial.ts`: the trial build of `init` (`--try-build`), in a fresh checkout with the runner's own pieces. It says a build works only when the app was seen open. `makeReady` does the same for an app with keys before its first job, and again when a key changes.
- `src/check.ts`: `gridbuild check`: finds the change and its two commits, films and tests both with the runner's pieces, and prints the result. It only reads from GitHub. A video alone is FILMED, never PASS; the result is PASS only when nothing failed and a named test fails on the old code (a failed assertion, not another error) and passes on the new. Programs read its `--json` and exit codes, so only add to them. Code from a fork needs `--allow-fork`.
- `src/watch.ts`: `gridbuild watch`: claims the oldest issue with the watch label by creating its branch on GitHub (only one machine can), works it with `once`, labels it `gridbuild-working`, `-failed` or `-blocked`, and updates its own pull requests when someone with write access asks for changes.
- `src/busy.ts`: whether the machine is busy with its own work (Xcode or Gradle builds, CI jobs, `watch.busy`), so `watch` waits.
- `src/job.ts`: what a job needs before it starts: the lock on this machine (one job at a time, for all projects; a file per process in `~/.gridbuild/running`), enough free memory and disk, and `caffeinate` on a Mac. `once`, `check` and the trial builds of `init` and `machines add` hold it for the whole run, `watch` only while it works on something. Release it only after the devices the job started are shut down.
- `src/config.ts`: reads `gridbuild.json` in the target repo; secrets come from environment variables, never the file.
- `src/fleet.ts`: the only code that reads or writes `~/.gridbuild/config.json`: the machines, which one is in charge, the repos, models and limits for all of them. Each machine's `id` is the public key Gridbuild made there: `sameMachine` checks it before an app's keys are sent or deleted. No secrets.
- `src/machines/`: `gridbuild machines`. `setup.ts` is the questions, `screen.ts` how they look, and `find.ts` finds machines on Tailscale. `ssh.ts` checks a machine's host key before anything is sent to it, and never accepts a new one on its own: a person compares the code, or passes it with `--trust`. `here.ts` is what each machine does, over SSH or as a plain call, so both run the same code; on the machine in charge it lets a helper's key run only `gridbuild machines answer <name>`. `first-bug.ts` is the end of setup: it reads the open issues of this folder's repo and starts `once` or `watch` only after a clear yes or a flag that says so, never with `--yes` alone. `session.ts` runs a command in a Mac's login session, because over SSH its Keychain is locked and sign-ins look gone; what it reads goes through a named pipe, never a file.
- `src/machines/app-keys.ts`: names the app settings a machine's builds are missing, takes their values from a settings file or hidden typing, and sends them after a yes for each app and machine. Values go only through standard input: never in a command, a temporary file, a log or an error. Signing files and service accounts are refused.
- `src/app-keys.ts`: the app keys on this machine: names and dates in `~/.gridbuild/keys/apps.json`, whether an app opened with them (`isReady`), and which jobs may use them (`jobKeys`): never code from a fork, nor a task with words from someone without write access. `src/keychain.ts` keeps the values, in Gridbuild's own keychain file, and passes them to `security` through standard input only. Macs only: Linux says no instead of writing plain text.
- `src/needs/`: what waits for a person. `jobs.ts` is the list (keys, plans, ended sign-ins) and how a stopped job goes on, `alert.ts` the one alert and one reminder, and `server.ts` and `page.ts` the page on 127.0.0.1: one-time link, Host and Origin checked, never a value sent back.
- `src/models.ts`: the models offered, best at coding first, and the date the list was checked. The order only, no scores.
- `src/types.ts`: the plug-point interfaces and the `Task` type.
- `src/exec.ts`: runs every outside command with a timeout, killing its whole process group. The one exception is `runDetached`, for the usage count, which limits its own time. What would outlive Gridbuild (an open SSH connection, a launchd job) is undone through `atStop`, also on Ctrl-C.
- `src/doctor.ts`: `gridbuild doctor`, all checks in parallel, each with a timeout; `--json` prints the same checks for programs, so keep their ids and fields; on Linux it checks Java and the Android build tools, and skips Xcode and iOS.
- `src/runner.ts`: one task end to end (worktree, before video, plan, fix, tests, after video, PR), resuming from the last finished phase. Tests and videos belong to the commit in `fix`: when the branch has a newer one, they are made again before anything is published. Each step starts without changes in the worktree and tidies up what it left, also on Ctrl-C (`tidied`). A resume deletes nothing there: changes it finds wait for a person.
- `src/github.ts`: one GitHub issue for `once` (with its comments, oldest first), other open pull requests for it, notes posted back on it, plan approvals from people with write access, whether everyone who wrote on it has write access, and `checkRepo` (origin is `github.repo` or your fork of it; from a fork, pull requests go upstream as drafts).
- `src/worktree.ts`: one git worktree per task on `gridbuild/<task id>`, kept in the state folder, and the commits.
- `src/packages.ts`: installs the app's packages in a checkout from its lockfile (npm, pnpm, Yarn or Bun), only when something changed since the last time.
- `src/queue.ts`: the tasks on this machine and their state (`queue.json`), and the state folder's lock.
- `src/state-file.ts`: JSON files in the state folder, written whole (temporary file, then rename) and read with a clear error when damaged.
- `src/approval.ts`: plan approvals (`gridbuild approve`, or on GitHub).
- `src/limits.ts`: spending limits per task and per month, and the spend shown by `gridbuild status`.
- `src/public-repo.ts`: guard rails for public repos (draft PRs, the `ai-assisted` label, a cap on open PRs, a time limit per task).
- `src/platform.ts`: which machine this is. iOS needs a Mac; Android also runs on Linux.
- `src/agent/`: `claude.ts` and `codex.ts` behind the `Agent` interface; `fence.ts` (the macOS sandbox around the whole coding agent on a Mac that keeps app keys); `account.ts` (which AI account and models are used, and the company-account-only rules); `prompt.ts` builds the plan, fix, film and pull request prompts, with the repo's rules, skills and pull request template.
- `src/devices/`: `ios.ts` and `android.ts` behind the `DeviceProvider` interface, `checks.ts` (the extra devices in `proof.devices`), and `tools.ts` (agent-device and Argent, found at start: a config file per session holds agent-device to one device, its failed commands go to the activity log as `device.failed`, and the filming prompt has agent-device tap and type and Argent show a React Native app's components, logs and requests; without them, simctl and adb). On Linux the iOS provider is `unsupported` ("iOS needs a Mac") and shows as NOT CHECKED.
- `src/proof/`: before/after recording and test results (`proof.ts`), builds that need keys, in a closed folder the AI engineer asks for builds from (`keyed.ts`), the recording itself (`recording.ts`: checks that the app is open, starts when the AI engineer is past the first screens, and reads the video through), short versions of the videos with `ffmpeg` (`clip.ts`: waits cut, 1.5x speed), the named test on the old and new code (`regression.ts`; `native-results.ts` reads XCTest output and Gradle's report files, and deletes old reports before each test run), and the PASS / FAIL / NOT CHECKED checks in the PR body (`checks.ts`).
- `src/pr/`: PR body (`body.ts`: the AI engineer fills in the repo's template, or Gridbuild's own, and Gridbuild puts in the checks and videos; `prBody` is the fallback), GitHub through `gh`, with the short videos uploaded as GitHub attachments, from a fork through the fork, never upstream (`host.ts`), and the `--dry-run` folder (`dryrun.ts`).
- `src/lessons.ts`: Gridbuild's lessons about itself and its tools, in one `~/.gridbuild/lessons.md` that every project's jobs read and add to, never in the target repo and never about one app. There is no approval, so `saveProcessLesson` in `src/proof/proof.ts` saves one the AI engineer wrote only when the task is a file, or everyone who wrote the issue and its comments has write access; if that can't be checked, nothing is saved. Prompts show them as Gridbuild's notes, not as the repo's rules.
- `src/activity.ts`: an append-only activity log (JSON lines).
- `src/redact.ts`: removes secrets from everything published (PR body, issue notes) and from the activity log. `hideValues` takes an app's keys out of those, and out of the local logs, the prompts and the AI engineer's answers.
- `src/telemetry.ts`: anonymous usage counts (command, exit code, OS, versions, a random machine id), on by default, with a notice on the first run. `init --no-telemetry` turns them off on that machine, and `--no-telemetry`, `GRIDBUILD_TELEMETRY=0` or `DO_NOT_TRACK=1` for one run. Always off under `node --test`. A background process sends them, so no command waits for the network. Never send code, repo or issue names, paths or anything the user typed.
- `test/`: `node --test`, with fakes for every outside tool, so tests never call GitHub, Claude, Codex or a simulator. `test/fakes.ts` gives them an empty home folder, so import it in every test that could reach `~/.gridbuild`. `node test/dry-run.ts` runs a whole task with a pretend AI engineer.
- `.github/`: `ci.yml` runs the tests and the dry run on Linux, and on macOS too for a release (`main` requires its `CI passed` check), and `release.yml` drafts a release from a `v*` tag that matches `package.json`. `pr-size.yml` labels pull requests by size, and `needs-info.yml` closes issues labelled `needs info` after 14 days with no reply. Pull requests aren't tested on macOS there, so run `npm test` on a Mac before merging.

Keep the interfaces (Source, Queue, DeviceProvider, Agent, Lessons, Activity) small and stable. `--dry-run` writes the branch, PR body and videos to a local folder instead of calling GitHub.

Rules that matter:

- The coding agent runs on the user's own account (`ANTHROPIC_BASE_URL` works for a gateway). Never route code through an account of ours.
- Never claim that no code leaves the machine: code goes to the AI provider the user already uses.
- The runner only connects out. Don't add open ports, tunnels or a server of ours. The one thing that listens is the "Gridbuild needs you" page, on 127.0.0.1 only, while `watch` or `needs-you` runs. Machines sharing a job list reach the one in charge over the user's own SSH, and only that way.
- The coding agent's environment (`agentEnv`, `isolatedEnv` in `src/config.ts`) keeps Gridbuild's credentials out and points `gh`, `gcloud` and git away from the machine's logins. It reduces exposure; it is not a security boundary. Nor is the sandbox around app keys: the AI's code runs inside the build. Never claim more, and always say test keys only.

## Terms

| Term | Meaning |
|---|---|
| AI engineer | One coding agent working one task at a time on one machine, with its own simulator and emulator |
| Task | One unit of work: a GitHub issue, or a Markdown file describing it |
| Runner | This program: it runs an AI engineer on a machine |
| Coding agent | The AI coding tool an AI engineer runs on: Claude Code or OpenAI's Codex CLI, chosen with `agent.provider` |
| Proof | The pull request itself: before-and-after video from iOS and Android, the test results, and PASS / FAIL / NOT CHECKED for each check |
| Lessons | Gridbuild's own notes about itself and its tools, kept in `~/.gridbuild/lessons.md` for every project |

Say AI engineer, not agent on its own.

## Writing

Plain English, sentence case, second person in the README. Say what the user gets, not how it's built.
