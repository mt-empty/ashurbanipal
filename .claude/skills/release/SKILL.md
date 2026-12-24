---
name: release
description: Release a new X.Y.0 of every Ashurbanipal port — changelogs, release PR, tags and publish runs. Started only by the user typing /release, optionally with a version.
argument-hint: "[X.Y.0]"
disable-model-invocation: true
---

Release every port at one new version. `docs/publishing-checklist.md`
("Cutting a release") is the source of truth: read that section first.

The user acts twice: they approve the notes and version in step 3, and they
approve the publish runs on GitHub in step 5. Do everything else without
asking, unless a check fails for a reason you can't fix inside the release.

**Never approve a publish run yourself**, through `gh api` or any other way.
Never move or delete a pushed tag without asking.

## 1. Check that `main` can be released

- Run `git fetch origin --tags` and list the commits since the last
  `ashurbanipal-v*` tag. If none of them changes what a host or user gets, say
  so and stop.
- Look at CI on `origin/main`, open Dependabot alerts and open pull requests.
  Report a red check or an open alert before going on.
- The version is the argument. Without one, raise the minor version by one.

## 2. Prepare

Work in a new worktree, because other sessions share the main checkout:

```sh
git worktree add -b chore/release-X.Y.0 .claude/worktrees/release-X.Y.0 origin/main
cd .claude/worktrees/release-X.Y.0 && mise trust -q
mise run release:prepare X.Y.0
```

Then correct the seven changelogs by hand. Work through the list the task
prints at the end, and read the pull request when a line is unclear:

- **Missing:** a feature, fix or breaking change that is only in a squash body.
- **Missing:** a dependency change that fixes an advisory. The generator skips
  `build` and `chore` commits, which the list marks `dependencies:`. Add it under Security in the ports it affects.
- **Wrong group:** an entry under Security only because its body uses the word.
- **Wrong mark:** `[**breaking**]` on the wrong entry of a squashed pull request.

Run `mise run changelog`, `cargo check --locked --workspace --all-features` in
`implementations/rust`, and `uv lock --check` in `implementations/flask-python`.

## 3. Ask for approval, then stop

Show the version, what's new in plain words, breaking changes first, each
changelog line you changed by hand, and the check results. Say that approving
covers the commit, the pull request, the merge and the seven tags.

## 4. Merge

- Commit as `chore(release): X.Y.0 across all seven ports`, push, and open a
  pull request with that title. List the hand-made changelog changes in its body.
- Wait in the background for every check. `docs:check-versions` stays red until
  the tags exist, so don't run `mise run check` and expect it to pass.
- Before you merge, fetch again. If `main` has new commits that belong in the
  notes, start again from step 2 and ask for approval again.
- Let running checks on `main` finish first, because a merge cancels them.
- Squash-merge with `--match-head-commit` once everything is green.

## 5. Tag and watch

- Run `mise run release:tag X.Y.0` and check the plan. Then run it with `--push`
  as a background command. It stays running until the core is on crates.io.
- Run `mise run -q release:watch X.Y.0 2>&1` under Monitor with the longest
  timeout, and start it again each time it expires. It notices approvals by itself, so
  don't ask the user to report them.
- When a port waits for approval, give its link. Send a push notification when
  the first group is ready, and again when axum and actix-web are ready.
- If a run fails, read its log and follow the checklist's recovery steps.
  Maven Central can take several minutes to show a published version.

## 6. Finish

When the watch says all seven ports are live, run `mise run docs:check-versions`,
remove the release worktree and its local branch, and report the release with
anything unusual that happened.
