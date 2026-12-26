# Security

## Report a problem

[Report it privately on GitHub](https://github.com/h4rz/gridbuild/security/advisories/new). Please don't open a public issue. Say what an attacker could do, and give the steps to show it.

Fixes go to the latest version on `main`. Older versions don't get separate fixes.

## What to know first

Gridbuild runs a coding agent as your user, with permission prompts off by default. That is how it's meant to work, and it is not a security boundary. The [Security section of the README](README.md#security) says what the coding agent gets, what is kept from it, and how to limit what it can reach.

These are worth reporting:

- Someone without write access approving a plan or steering a task beyond its issue text
- Secrets showing up in a pull request, an issue note, the activity log or the usage counts
- Gridbuild's own GitHub credentials reaching the coding agent through its environment
- Code running on your machine before you start a task
