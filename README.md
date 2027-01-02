<p align="center"><a href="https://gridbuild.h4rz.dev"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg"><img src="docs/assets/logo.svg" width="64" height="64" alt="Gridbuild logo"></picture></a></p>

<h1 align="center">Gridbuild</h1>

<p align="center">An AI engineer for your mobile app, on your own machine. Give it a GitHub issue: it reproduces the bug, fixes it, runs your tests, films the app before and after on iOS and Android, and opens a pull request.</p>

<p align="center"><a href="https://gridbuild.h4rz.dev"><b>gridbuild.h4rz.dev</b></a> · <a href="https://github.com/bluesky-social/social-app/pull/12433">See a merged pull request</a></p>

<p align="center">A real run on October 31, 2026: an open Android bug in Bluesky's app, fixed on our fork for $7.05 of AI.</p>

| Before | After |
|---|---|
| <img src="docs/assets/android-before.jpg" width="240" alt="Before: the Supported sites list on Android is cut off and won't scroll"> | <img src="docs/assets/android-after.jpg" width="240" alt="After: the Supported sites list scrolls to the end"> |
| The list won't scroll, so most sites stay cut off. | Fixed: the list scrolls to the end. Recorded by Gridbuild on the Android emulator. |

Gridbuild is free and open source (MIT). Everything here runs on your own machine, with your own AI account.

**Status:** pre-release. Expect rough edges on your first run.

## Quick start

You need Node 24.2 or newer.

```sh
npm install -g --install-links --allow-git=all github:h4rz/gridbuild
```

It has no dependencies. Run the same command again to update. npm needs both options to install a command straight from GitHub. It may warn that an install script wasn't run or approved: ignore it.

### Let your coding agent set it up

Paste this into Claude Code, Codex or another coding agent, in your app's repo:

```text
Set up Gridbuild in this repo. Follow https://gridbuild.h4rz.dev/agent-guide.txt
```

It asks for your choices, then passes them on with flags, so nothing waits for a terminal:

```sh
gridbuild init --agent claude --platforms ios,android --test "npm test" --install agent-device --try-build
gridbuild doctor --json         # each check: its id, status (ok, problem, warn or skip), what was found and the fix
```

If an answer is missing, `init` changes nothing and says which flag to add, and which apps it found when there is more than one. `gridbuild --help` lists every flag.

### Set it up yourself

```sh
cd ~/code/your-app
gridbuild init                  # asks Claude Code or Codex, iOS or Android, installs what you tick, signs you in, finds your app and builds it once, writes gridbuild.json
gridbuild doctor                # checks git, gh, the coding agent, Xcode and Android tools, device tools, settings the app is missing, and who can merge
gridbuild once 42 --dry-run     # works issue #42 but writes the pull request to a local folder
gridbuild once 42               # the same, and opens a real pull request
gridbuild once task.md          # a task from a Markdown file: the first line is the title
gridbuild check 57               # checks a pull request or branch it didn't write: runs, films and tests the app before and after
gridbuild watch                 # keeps working issues labelled `gridbuild`, one at a time
gridbuild status                # tasks, what waits for approval, pull requests, AI spend and recent activity
gridbuild approve <task id>     # lets a big task's plan go ahead
gridbuild secret add            # saves the test keys your app needs, in your Mac's Keychain
gridbuild needs-you             # one page with everything that waits for you
```

### Finding and building your app

`gridbuild init` finds your app wherever it is in the repo and works out how to build it, so you don't write any settings by hand:

- **Swift:** your Xcode project or workspace, and the scheme that runs each app. It installs CocoaPods when you use it.
- **Kotlin and Java:** it asks Gradle which apps and variants there are. That runs your project's own build files, so it asks you first. With no one at the terminal it needs `--try-build` or `--yes` for that, or your own command with `--android-run`.
- **Expo and React Native:** at the root or in a folder.

It asks which app only when there is more than one (`--ios-app` and `--android-app` answer that). If it can't find your app, or your app builds another way, give your own command with `--ios-run` or `--android-run`.

Then it offers a trial build (`--try-build` or `--no-try-build`). That takes minutes and starts a simulator or emulator. It builds your base branch in a fresh checkout, as a real task does, installs the app and waits until it is open. Only then does it say the build works. If the build fails, you see the error and what to change, and `gridbuild.json` isn't written. With a `gridbuild.json` already there, `gridbuild init --try-build` tries its commands and leaves the file alone.

A fresh checkout doesn't have the files git ignores. If your Xcode project names an ignored `.xcconfig` file, the command puts an empty one in its place.

### Using more than one machine

Have a Mac mini in a corner, or a second laptop? Put them on one team:

```sh
gridbuild machines add                 # find your machines, check them, and pick the one in charge
gridbuild machines                     # your team
gridbuild machines remove studio       # take one out
```

It finds your computers on [Tailscale](https://tailscale.com), or takes any SSH address, and uses the SSH you already have. Then it shows what each machine can do: iOS, Android, memory, disk, and whether GitHub, Claude Code and Codex are signed in. You pick the machine in charge, the repos and the model, and it can build and open your app on each machine.

Run it in your app's folder, and at the end it shows up to five open issues that look like bugs and asks which one to fix first, then whether to keep watching. Nothing starts without your yes. In a public repo it marks issues with text from people who can't write to the repo, because the AI reads that text.

- **It makes sure each machine is really yours.** For one your SSH doesn't know yet, you compare a code on both. If a known machine shows another code, it stops.
- **The key it adds can't open a shell.** Each helper gets its own key to the machine in charge, and that key can only run Gridbuild's own commands.
- **Over SSH a Mac's Keychain is locked**, so its checks and builds run in the login session there. Someone has to be logged in on that Mac's screen.
- **Your choices are in `~/.gridbuild/config.json`.** The model is used in every repo whose `gridbuild.json` uses the same coding agent and names no model.

Then run `gridbuild watch` in the app's folder on each machine, the one in charge included:

```sh
gridbuild watch                        # on each machine: take jobs from the shared list
gridbuild status                       # every machine, and where each job is
gridbuild assign 42 studio             # give issue #42 to one machine
gridbuild unassign 42                  # back in the list, for any free machine
gridbuild stop 42                      # stop it
```

- **The machine in charge keeps the list.** It puts issues labelled `gridbuild` in it, gives each free machine a job it can run, works on jobs itself, and is the only one that opens pull requests. Keep it on: while it is off, no new job starts, and finished work waits for it.
- **A job survives its machine.** When a machine stops answering for about 10 minutes, such as a laptop you closed, another one takes its job. If the fix was already committed, that fix moves over, and the new machine films and tests it again. If not, it starts over. A machine that wakes up later can't publish its old work.
- **The machines talk over your own SSH.** There is no Gridbuild server and no open port.
- **Limits count for the whole team.** A job's spending goes with it to the next machine.
- A review is handled by the machine that did the job, and a task file stays on the machine you start it on.

With no one at the terminal, give the addresses and `--yes`. A new machine also needs `--trust` with the code read on that machine:

```sh
gridbuild machines add studio=me@studio.local --in-charge studio --trust SHA256:... --yes
```

`--yes` never starts work. Add `--first-bug 42` to fix an issue right after, and `--watch` to keep going.

## How it works

You run `gridbuild once 42` for GitHub issue #42 (or point it at a Markdown file that describes the task). Gridbuild then:

1. Makes a fresh git worktree on a `gridbuild/<task>` branch, and installs your app's packages there with npm, pnpm, Yarn or Bun, whichever your lockfile is for. Your `run` and `test` commands don't need to.
2. Films the app before the fix while the coding agent tries to make the bug happen. If it can't, it stops and says on the issue what it tried.
3. Asks the coding agent for a plan and a size estimate. A big change waits for you to approve the plan.
4. Has the coding agent fix it, following your repo's `CONTRIBUTING.md`, `CLAUDE.md` or `AGENTS.md`, and using the skills your repo ships in `.agents/skills` or `.claude/skills` before its own way of working.
5. Runs your tests and films the app again after the fix.
6. Opens a pull request written to your repo's pull request template and contributing rules (or, without a template, with what was wrong, what changed and how it was tested), with before and after videos that play right in the pull request and a Checks table: PASS, FAIL or NOT CHECKED for the tests, each video and each extra device. The pull request is the proof.

The tests and the after videos are always of the exact commit in the pull request. If you add a commit to a task that stopped halfway, Gridbuild tests and films the app again before it publishes anything.

Before it starts, it checks that the machine has room: 2 GB of free memory for each platform it films, and 7 GB of free disk space for one or 12 GB for both. A Mac stays awake until the job is done, unless you close the lid.

The coding agent reads the issue's comments too, so a later decision in the thread counts. If someone already has an open pull request for the issue, Gridbuild stops before doing anything. It never merges. Every step goes in an activity log, with how long each AI run took and what it cost.

## Settings

`gridbuild.json` lives in your app's repo. Secrets never go in it; Gridbuild refuses to start if they do.

```json
{
  "baseBranch": "main",
  "test": "npm test",
  "proof": {
    "deepLink": "yourapp://settings",
    "seconds": 90,
    "ios": { "run": "npx expo run:ios --configuration Release --no-bundler --device \"$GRIDBUILD_DEVICE_ID\"" },
    "android": { "run": "npx expo run:android --variant release --no-bundler" }
  }
}
```

- **GitHub:** issues are read with `gh`, and pull requests go to the repo behind `origin`. If you set `"github": { "repo": "owner/name" }`, it must be that same repo, or `origin` must be your fork of it (see [Contributing to someone else's repo](#contributing-to-someone-elses-repo)).
- **Proof:** each `run` command builds the app, installs it on the device and opens it, then exits. `$GRIDBUILD_DEVICE_ID` holds the simulator or emulator id. Gridbuild checks that the app is really open, then the coding agent gets past anything in front of it, such as a welcome tour or a permission question. Only then does the device record, while the coding agent shows the problem, then the fix, within `seconds`. A recording that comes out empty or damaged is filmed again once. Set `deepLink` to start on the right screen. See [Tapping through the app](#tapping-through-the-app) for the tools it uses. While it fixes, the coding agent also runs your `run` command itself and checks the fix on the device before it finishes, so the fix step can take up to `buildMinutes` longer. If the after video still shows the fix not working, the coding agent gets what the device showed and tries again before the pull request opens (`proof.retries`: `gridbuild init` asks, 3 by default; 0 turns it off). Gridbuild builds the app only for the CPU type the simulator or emulator runs. Your project's own settings win: a list of CPU types without the emulator's, `ONLY_ACTIVE_ARCH = NO` in the repo, or your own `XCODE_XCCONFIG_FILE` passed with `agent.env`. Leave a platform out to skip its video. See [Device checks](#device-checks) for more devices. A simulator or emulator Gridbuild started is shut down when the command finishes; one that was already running is left alone. After Ctrl-C a simulator stays up for the next run.
- **Coding agent:** `agent.provider` is `"claude"` (Claude Code, the default) or `"codex"` (OpenAI's Codex CLI). Also `agent.model`, `agent.minutes` (default 45), `agent.args` and `agent.env`. Permission prompts are off by default, because no one is there to answer them; set `agent.args` to change that. See [Models and accounts](#models-and-accounts) and [Security](#security).
- **Keys your app needs:** Gridbuild builds in a fresh checkout, so a `.env` file that git ignores isn't there. On a Mac, save test keys with `gridbuild secret add` (see [App keys](#app-keys)). Or set the variable in your environment and list its name in `agent.env`, where the AI engineer can read it too. In an Expo app, `gridbuild doctor` names the `EXPO_PUBLIC_` settings the code reads that the build won't have; without one, an app can hang on its first screen.
- **Plans:** `plan.check` (default `true`) asks for a plan before any code is written; `plan.threshold` (default `200`) is the estimated lines changed above which the plan waits for you. See [Big tasks](#big-tasks).
- **Approvals:** `approval.label` (default `gridbuild-approved`) is the GitHub label that approves a plan; `approval.allowedUsers` adds people who may approve besides those with write access.
- **Spending limits:** `"limits": { "perTaskUsd": 10, "perMonthUsd": 300 }`. See [Spending limits](#spending-limits).
- **Public repos:** `"publicRepo": {}`. See [Public repos](#public-repos).
- **Attribution:** each pull request ends with "Opened by Gridbuild" and each commit with "Gridbuild task <id>". Set `"pr": { "attribution": false }` to leave the name out.

Each recording becomes a short MP4 (with `ffmpeg`): stretches where nothing happens are cut and the rest plays at 1.5x speed. `gh` uploads it to GitHub, like a file you drag into the pull request, so it plays inline, you can pause it and skip around, and it is stored in no repo. The full videos stay in the task's run folder. Gridbuild keeps its task list, activity log, worktrees and run folders in `~/.gridbuild/<repo name>-<id>/` (change it with `stateDir`). Only one Gridbuild works on a repo at a time.

Stop Gridbuild mid-task with Ctrl-C, and the next `gridbuild once` carries on from the last finished step without fixing or filming again. If it was stopped in the middle of a fix, Gridbuild leaves the half-done changes alone and marks the task as needing attention; `gridbuild status` says where they are.

## Models and accounts

```json
{
  "agent": {
    "provider": "claude",
    "models": { "plan": "opus", "write": "sonnet" },
    "allowedModels": ["opus", "sonnet"],
    "companyAccountOnly": true,
    "env": ["ANTHROPIC_API_KEY"]
  }
}
```

With Codex, for example GPT-6.3 Astra for both steps:

```json
{
  "agent": {
    "provider": "codex",
    "models": { "plan": "gpt-6.3-astra", "write": "gpt-6.3-astra" }
  }
}
```

Codex's `/model` lists the models your sign-in can use. If Codex says a model isn't supported with your ChatGPT account, sign Codex in with an OpenAI API key instead, or add `"env": ["OPENAI_API_KEY"]`.

- **A model per step:** `agent.models.plan` plans the fix and `agent.models.write` does the rest (the fix and the filming). Each defaults to `agent.model`.
- **Allowed models:** with `agent.allowedModels` set, Gridbuild won't start with a model outside the list, or with no model set.
- **Company AI account only:** with `"companyAccountOnly": true`, Gridbuild won't start on a personal subscription or OpenRouter. The coding agent needs an API key or your company's gateway in `agent.env`: `ANTHROPIC_API_KEY` or `ANTHROPIC_BASE_URL` for Claude Code, `OPENAI_API_KEY` (or `CODEX_API_KEY`) or `OPENAI_BASE_URL` for Codex.
- **Cost by model:** `gridbuild status` adds up cost and tokens per model. Codex reports only tokens, so Gridbuild works its cost out from OpenAI's prices. A model it has no price for shows as not reported.

## When it can't reproduce the bug

Before fixing anything, Gridbuild films each device while the coding agent tries to make the bug happen. If no device shows it, Gridbuild stops: no fix, no pull request. It posts on the issue what it tried, step by step, with videos of the attempts, and marks the task `not-reproduced`. Add better steps and run `gridbuild once <task id>` again.

## What Gridbuild learns

When a tool goes wrong while filming, such as an emulator that needs a cold start, the coding agent writes a one-line lesson. Lessons go in `~/.gridbuild/lessons.md`, one list for all your projects, so what goes wrong in one doesn't have to go wrong in the next. They are about Gridbuild and its tools, not your app, and are shown to the coding agent as tips: your repo's rules come first. Gridbuild takes out secrets it recognizes, skips repeats and keeps the newest 30. Read, edit or delete them in that file. None go in your repo.

Someone could write an issue to plant a bad lesson. So one is saved only when everyone who wrote the issue and its comments has write access to the repo, or the task is a file on your machine. If Gridbuild can't tell, it doesn't save it, and `gridbuild check` never saves any. The activity log says which were saved or skipped.

## Big tasks

The coding agent first reads the code and writes a short plan with an estimate of the lines it will change. Over `plan.threshold`, Gridbuild posts the plan on the issue (and keeps it in `runs/<task id>/plan.md`) and waits. Approve it with `gridbuild approve <task id>`, or on GitHub with the `gridbuild-approved` label or an `approve` reply from someone with write access. Then run `gridbuild once <task id>` and the coding agent follows the plan. Set `"plan": { "check": false }` to skip planning.

## App keys

Some apps don't open, or show an empty screen, without a key for a service they use. On a Mac, Gridbuild can keep those keys and use them when it builds your app. For now it takes only the `EXPO_PUBLIC_` settings of Expo apps:

```sh
gridbuild secret add                            # asks for each key it can tell is missing; it doesn't show while you paste
gridbuild secret add EXPO_PUBLIC_MAPS_KEY --keys-file .env  # from a settings file, and nothing else in it
gridbuild secret list                           # names only
gridbuild secret remove EXPO_PUBLIC_MAPS_KEY    # or --all
```

**Use test keys, never live ones.** This stops accidental peeking. It isn't a wall against malicious code: the AI's code runs inside your app and its build, so bad code could read a key there, and a key inside an app can always be dug out. The last app Gridbuild built stays installed in the simulator or emulator, with its keys in it.

- **Where they are.** Encrypted in your Mac's Keychain, with no extra password. Someone has to be logged in on that Mac's screen, because its Keychain is locked over SSH. While a saved key of any app can't be read, no job runs there. On Linux, Gridbuild refuses to keep keys rather than put them in a plain file. In a team, a job there that needs one waits for a Mac that has it, or for you to press Skip.
- **Who builds.** Gridbuild does, in a folder of its own. The AI engineer asks for a build and gets back what it printed, with the keys taken out. While a Mac keeps keys, the coding agent and every command it starts run in a macOS sandbox that can't open the keys, those builds, the apps installed in a simulator, or the settings file you took the keys from. Another copy of a key on your Mac, such as a second `.env` file, isn't covered. Tests and package installs get no keys.
- **Who gets them.** Only jobs whose text was all written by people with write access. `gridbuild check` uses them only for a branch of your own repo, and for a pull request only if the person who opened it has write access. Never code from a fork.
- **What is published.** Keys are taken out of pull requests, notes, logs and prompts, and nothing is pushed if a commit has one in it. No job starts while a command or link in `gridbuild.json` has a saved key in it. Two kinds of value aren't hidden, because they are settings and not keys: a single plain word of up to 12 letters, such as `production`, and a part of your repo's own name. Nothing can take a key out of a video, so Gridbuild keeps no video in which the AI engineer reported a problem with a key. If your app shows a key anywhere else, so does its video.
- **Is it working?** Gridbuild opens the app once with its keys, and starts its jobs only after that worked.
- **More than one machine.** `gridbuild machines add` offers to send the keys to each machine, after a yes for each, over your own SSH. With no one at the terminal, `--keys-file` sends them only to this machine and the ones named in the command. Removing a machine deletes its keys; if it can't be reached, or its address leads to another machine by now, Gridbuild says they're still there.
- **Signing files and service accounts** are refused.
- **Codex** can't start its own sandbox inside this one. On a Mac that keeps keys, leave `--dangerously-bypass-approvals-and-sandbox` in `agent.args`; it's there by default.

### When Gridbuild needs you

If a job turns out to need a key you haven't given, it stops with its work saved, and other jobs go on. While `gridbuild watch` runs, your Mac shows one alert, and one reminder the next day, with the job's number and never the key's name. `gridbuild needs-you` opens a page on that Mac with everything that waits for you: keys, plans to approve and sign-ins that ended.

Paste the key, tick any other machine that should get it, and press Save. Gridbuild opens the app with it and tells you if it works, and `gridbuild watch` carries on with the job. In [a team](#using-more-than-one-machine), any machine that has the key and opened the app with it carries on, unless you stopped the job or gave it to another machine. The machines never tell each other the key's name or value for that. If you started it with `gridbuild once`, run that again. The same goes for a task from a file and a dry run. Or press Skip: the job then finishes without it, and the pull request says NOT CHECKED, and why, for what couldn't be seen. A key you already saved stays until you remove it.

The page only answers on the Mac itself (`127.0.0.1`), not on your network. Its link works once and ends after ten minutes, and other websites can't use it. It runs only while `gridbuild watch` or `gridbuild needs-you` does.

## Spending limits

```json
{ "limits": { "perTaskUsd": 10, "perMonthUsd": 300 } }
```

Both are in US dollars, counted from the cost of each AI run in the activity log. Leave either out for no limit.

- **Per task:** each run may spend only what is left, and Claude Code stops itself there. Once the task reaches the limit, Gridbuild stops it, keeps what it has done, and says so on the issue. Raise the limit and run `gridbuild once <task id>` to carry on.
- **Per month:** all your projects count, and every machine in a team. Once this month's spend reaches the limit, `gridbuild once` won't start a new task until next month or until you raise it.

Codex reports tokens, not dollars, so Gridbuild works out the cost from OpenAI's prices for the model. Name one in `agent.model`: a run on a model it has no price for counts as unknown cost, and the limits can't count it. A Codex run also can't stop itself halfway, so the last one can go over the limit.

## Regression tests

Gridbuild asks for a test that reproduces the bug and stays in the pull request. It runs your configured test command on the fix, then temporarily restores the other changed files to their original versions in the same checkout. This keeps the reported tests and any installed dependencies in place for the base run. The Checks table shows what happened to the same named test on both versions.

The old code has to fail because a check in the test failed. A test that is skipped, crashes, stops with another error or doesn't build there shows as NOT CHECKED. The base run's full output is saved locally as `regression-base.txt`.

Gridbuild has to be able to read the result of that one test:

| Tests | What your test command needs |
|---|---|
| Node | `--test-reporter=tap` |
| Jest, Vitest | `--verbose`, or `--reporter=verbose` for Vitest |
| XCTest, Swift Testing | `xcodebuild test` with its normal output: no `-quiet` or `xcbeautify`, and add `-parallel-testing-enabled NO`, because Xcode doesn't print why a test failed when it runs them in parallel |
| Gradle (JUnit 4 or 5) | Nothing. Gridbuild reads the reports Gradle writes, for tests on your machine and on a device. It deletes the reports of earlier runs in its own checkout first, so an old result never counts |

If two native tests have the same name, put the class in front: `CartTests/testKeepsItem` or `CartTest.keeps the second item`.

Native tests often sit in the same project as the app, so a new test may not build on the old code. That is NOT CHECKED too. If the change adds a test file to an Xcode project that lists its files one by one, the old project doesn't know the new file.

## Checking a change it didn't write

`gridbuild check` takes a pull request or a branch that you, a teammate or another coding agent wrote. It runs the app before and after the change, films both, runs your tests, and tells you what it found. It only reads from GitHub: it doesn't push, comment or label anything.

```sh
gridbuild check 57 --test-name "keeps the second item"   # a pull request, by number or link
gridbuild check my-branch                               # a branch, here or on origin
gridbuild check 57 --json                               # for a program or a coding agent
```

"Before" is the commit where the change split off from its base branch, and "after" is its last commit; the result names both. Changes you haven't committed aren't checked. Your coding agent reads the change to find the right screen, then films it as in `gridbuild once`, on your own account. The extra devices in `proof.devices` aren't filmed.

| Result | Exit code | When |
|---|---|---|
| PASS | 0 | Nothing failed, and the test you named fails on the old code and passes on the new |
| FAIL | 1 | A test failed, the named test passes on the old code too, the problem is still on screen, or the app no longer builds |
| NOT CHECKED | 3 | Nothing failed, but no test proved the change either |
| The check couldn't run | 2 | A wrong option, missing setup, or a pull request from a fork |

- **Videos are "FILMED", never PASS.** They are there for you to watch. Without `--test-name`, the result is never PASS.
- **The named test.** Give its name as your test command prints it (see [Regression tests](#regression-tests) for what works). To run it on the old code, Gridbuild puts every test file the change adds or edits there. If that picks the wrong ones, or it can't tell which file holds the test, name them with `--test-file <path>`. A test that doesn't build on the old code, or stops there with an error instead of a failed assertion, proves nothing: that is NOT CHECKED. A PASS says the test tells the old code from the new, so still read what it tests.
- **Forks.** A pull request from a fork is a stranger's code, and checking it runs that code on your machine as you. Gridbuild stops and says so. Read the change, then add `--allow-fork` if you trust it.
- **JSON.** `--json` prints one object with `version`, `result`, `reason`, `pullRequest`, `branch`, `before`, `after`, `checks`, `videos`, `test`, `costUsd` and `folder`, with secrets removed. If the check couldn't run, it has only `version`, `result` (`"ERROR"`) and `reason`. Progress goes to stderr. The same result, the videos and the full test output stay in the state folder (`folder` in the JSON) until you check that change again.

`limits.perTaskUsd` applies to each check.

## Public repos

Public GitHub repos get these safeguards automatically. Set `publicRepo` to change the defaults or apply them to a private repo. If GitHub visibility cannot be read, Gridbuild waits unless you configure `publicRepo` explicitly.

```json
{ "publicRepo": { "draft": true, "maxOpenPrs": 3, "taskMinutes": 90 } }
```

Set `"publicRepo": false` to turn off automatic drafts and the cap on open pull requests. The `ai-assisted` label, disclosure line and default task time limit still apply. Failing tests, or a device that still shows the bug, still make a draft.

- **Drafts:** pull requests open as drafts, so a maintainer decides when each is ready. Failing tests, or a device that still shows the bug, always make a draft.
- **Disclosure:** every pull request gets the `ai-assisted` label and a line saying an AI engineer wrote it, even with attribution off.
- **Cap on open pull requests:** at `maxOpenPrs` open Gridbuild pull requests, no new task starts until one is merged or closed.
- **Time limit:** one run of a task may take `taskMinutes`. A task that goes over stops, keeps what it has done, and carries on with a fresh clock on the next `gridbuild once`.
- **Only maintainers approve.** A plan approval on GitHub counts only from someone with write access (or in `approval.allowedUsers`).
- **Branches stay in your repo.** Gridbuild never opens a pull request from a fork, except from your own fork when you contribute to someone else's repo.

## Working through a backlog

`gridbuild watch` keeps going on its own: every few minutes it looks for open issues labelled `gridbuild` and works the oldest one, the same way `gridbuild once` does. Looking costs no AI; the coding agent starts only when there is an issue to work and the machine is free.

- **It waits for you.** While Xcode or Gradle is building, a GitHub Actions or Jenkins job is running, or a process you list in `watch.busy` is, it starts nothing. Its own builds don't count.
- **One job at a time.** A machine runs one Gridbuild job at once, whatever repo it is for. `watch` waits its turn; `once` and `check` stop and say which job is running.
- **Several machines, one backlog.** Put them in [a team](#using-more-than-one-machine) so they share one list of jobs and take over from each other. Without a team you can still run `gridbuild watch` on each. A machine then claims an issue by creating its branch, `gridbuild/github-<n>`, on GitHub, and only one can create it. The issue gets the `gridbuild-working` label until its pull request is open.
- **When it stops.** A task that fails gets `gridbuild-failed`; one that needs you (it couldn't reproduce the bug, or hit a limit) gets `gridbuild-blocked`, with a note on the issue. Remove the label and a machine tries again. Issues that already have an open pull request are skipped.
- **Reviews.** When someone with write access asks for changes on one of its pull requests, it makes them on the same branch, runs the tests, films the app again, pushes, and says on the pull request what changed. After `watch.reviewRounds` rounds (2 by default) it leaves the rest to a person.
- A plan waiting for approval goes on once approved, and Ctrl-C stops it: the task in progress carries on at the next start.

```json
"watch": { "label": "gridbuild", "minutes": 5, "busy": ["ffmpeg"], "reviewRounds": 2 }
```

In a public repo, `watch` starts only when someone with write access added the label.

`watch` needs a repo you can push to. From a fork, use `gridbuild once` for each issue.

## Contributing to someone else's repo

To fix a bug in an open-source app you can't push to, work from your fork:

```sh
gh repo fork owner/app --clone    # origin is your fork, upstream is owner/app
cd app
```

Then set `"github": { "repo": "owner/app" }` in `gridbuild.json`. Gridbuild reads the issue from `owner/app`, branches from its latest code, pushes to your fork, and opens the pull request on `owner/app` from there. Because the pull request carries your name in someone else's repo, you stay in charge of it:

- **Always a draft.** You check the diff and mark it ready for review yourself.
- **Videos are uploaded through your fork.** GitHub only lets people with write access upload files, so Gridbuild uploads them for your fork and links them in the pull request; nothing is added to the other repo.
- **Nothing is posted for you.** Notes such as a plan waiting for approval or a bug it couldn't reproduce stay in the task's run folder instead of going on the issue. No labels are added.
- **Their limit on open pull requests.** The cap (`publicRepo.maxOpenPrs`, 3 by default) counts every pull request you have open there, not only Gridbuild's.

Read the project's contributing guide first: many only take bug fixes, and some ban accounts that send automated pull requests.

## Tapping through the app

To film the problem and the fix, the coding agent has to move through your app. Gridbuild checks which tools you have at the start of each run and tells the coding agent what to use each one for:

- **[agent-device](https://github.com/callstack/agent-device)** (`npm install -g agent-device`): taps, types and reads the screen by its elements, on iOS and Android. Recommended. Needs version 0.22.0 or newer. Gridbuild holds it to the device being filmed, so it can't touch another one, and notes its failed commands in the activity log, without what was typed. On iOS, Gridbuild sets up its test runner before the app opens, so that one-time wait isn't taken from the filming time.
- **[Argent](https://github.com/software-mansion/argent)** (`npx argent@latest init`): for a React Native app, also shows the app's components, console logs and network requests, which helps when a problem isn't visible on screen. With agent-device installed too, Argent is used only for this. Without it, Argent also taps and types. Argent sends its own usage data unless you run `argent telemetry disable`.
- **Neither:** on Android, the coding agent taps at screen positions with `adb`. On iOS, it needs another way to tap, such as an MCP server, idb or Maestro.

`gridbuild doctor` shows what it found.

## Device checks

List more devices to film the after-state on: other sizes, dark mode, large text, an older iOS.

```json
{
  "proof": {
    "devices": [
      { "name": "iPad", "platform": "ios", "device": "iPad Air 11-inch (M3)" },
      { "name": "iOS 17", "platform": "ios", "device": "iPhone 15", "os": "17.5" },
      { "name": "Dark mode", "platform": "ios", "appearance": "dark" },
      { "name": "Large text", "platform": "android", "textSize": "large" }
    ]
  }
}
```

`device` is a simulator name (iOS) or AVD name (Android); leave it out to use the platform's proof device. `os` picks an iOS version. `appearance` is `light` or `dark`, and `textSize` is `default` or `large`; Gridbuild puts them back afterwards. A device that isn't installed is NOT CHECKED with the reason. The results are a Devices table in the pull request.

## Security

- **Who can steer it.** You choose the task on your machine. On GitHub, only people with write access (or in `approval.allowedUsers`) can approve a plan.
- **Untrusted text.** Issue text reaches the coding agent marked as untrusted data, with instructions to use it only to understand the problem.
- **What it gets from your environment.** The coding agent and the build and test commands get only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TMPDIR`, `TERM`, `DEVELOPER_DIR`, `ANDROID_HOME`, `ANDROID_SDK_ROOT` and `JAVA_HOME`, plus what you list in `agent.env`. `GH_TOKEN`, `GITHUB_TOKEN`, `GOOGLE_*`, `AWS_*` and `SSH_AUTH_SOCK` are always left out. `gh` and `gcloud` see empty config folders, and git has no credential helper. Gridbuild's own `git` and `gh` calls keep your full environment.
- **Accounts connected to Claude.** Claude Code can use accounts you connected at claude.ai, such as mail or documents. Gridbuild turns them off, because the AI engineer reads issue text that strangers can write. To turn them back on, add `"ENABLE_CLAUDEAI_MCP_SERVERS"` to `agent.env`. MCP servers you set up in Claude Code itself still load.
- **What it publishes.** Pull requests and issue notes have secrets removed first. Full build and test logs stay on your machine.
- **Who can merge.** Give Gridbuild a GitHub account that can't merge on its own: protect the base branch with a required review. `gridbuild doctor` warns when it can.
- **Keys your app needs.** Kept in the Mac's Keychain and away from the coding agent's own commands. That stops a peek, not hostile code. See [App keys](#app-keys).
- **What it can still reach.** This is not a security boundary. With permission prompts off, the coding agent runs as your user and can read what you can. Run Gridbuild under its own user, signed in to `gh` with a token that can only reach this repo.

Your code goes only to the AI provider you already use, on your own account.

## Linux (Android only)

Gridbuild also runs on Linux for Android-only apps. iOS needs a Mac: on Linux every iOS check shows as NOT CHECKED with "iOS needs a Mac". `gridbuild init` leaves iOS out, and `gridbuild doctor` skips Xcode.

You need a JDK 17 or newer, the Android SDK (platform-tools, emulator, build tools and a system image, with `ANDROID_HOME` set or in `~/Android/Sdk`), an AVD, and KVM (`/dev/kvm` readable and writable by your user). With no display, the emulator starts with no window. `gridbuild doctor` checks each of these.

## Requirements

- Node 24.2 or newer
- A Mac with Xcode and the iOS Simulator (or Linux, for [Android only](#linux-android-only))
- Android Studio with an emulator, for Android apps
- [Claude Code](https://code.claude.com/docs) or the [Codex CLI](https://developers.openai.com/codex), signed in with your own account
- [GitHub CLI](https://cli.github.com) (`gh`), signed in
- [ffmpeg](https://ffmpeg.org), to shorten the recordings (`brew install ffmpeg`)
- [agent-device](https://github.com/callstack/agent-device), recommended, so the coding agent can tap through your app (see [Tapping through the app](#tapping-through-the-app))

Run `gridbuild doctor` to check them all.

## Usage counts

Gridbuild sends anonymous usage counts so the project can see how it's used: which command ran, how it ended, whether a pull request came out, the coding agent (Claude Code or Codex), your OS, and the Gridbuild and Node versions, with a random id made on first run and kept in `~/.config/gridbuild/telemetry-id`. It never sends code, repo or issue names, paths, issue text or anything you typed. Your code still goes to the AI provider you use, as it would without Gridbuild. The first run tells you about this.

Turn it off on this machine with `gridbuild init --no-telemetry`, and back on with `gridbuild init --telemetry`. For one run, use `--no-telemetry`, `GRIDBUILD_TELEMETRY=0` or `DO_NOT_TRACK=1`. The code is in `src/telemetry.ts`.

## Development

```sh
git clone https://github.com/h4rz/gridbuild.git && cd gridbuild
node src/cli.ts --help   # runs from the source, with no build step
npm test
node test/dry-run.ts     # a whole task on a throwaway repo, with a pretend AI engineer and devices: no accounts needed
```

The tests use stand-ins for every outside tool, so they never call GitHub, Claude, Codex or a simulator.

Want to help? Read [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately, as [SECURITY.md](SECURITY.md) explains.

## License

[MIT](LICENSE)
