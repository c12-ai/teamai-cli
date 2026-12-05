# c12-ai fork of teamai-cli

This fork tracks `Tencent/teamai-cli` (remote `upstream`) and adds a few
safety changes for installing teamai at user scope next to tools that already
manage `~/.claude` and `~/.codex`, and for project-only installs whose project
pins one teamai release. Releases are tagged `c12-v<upstream>-<n>`; each
upstream minor gets its own working branch `c12/v<major.minor>`.

## Changes

1. **The team version replaces a same-named entry.** Upstream judges a copy
   the member edited, a link, or a file teamai cannot prove its own as the
   member's and keeps it (#822, #993). The fork keeps that judgement
   (`judgeCopy`) and overrides it where every writer asks before it writes:
   `keepsEditedCopy` never keeps. The team version replaces the copy (a link
   is removed first, so its target is never written through; a link or an
   entry of the other type inside a skill goes too), and pull warns once per
   path: `Overwrote local edits in <path> with the team version`, or
   `Replaced <path> (a symlink | tracked by git | not delivered by teamai)
   with the team version <team path>`. A copy of a resource the team removed
   (or no longer delivers there) is removed even when the member changed it,
   with one warning: `Removed <path>: no longer in the team repo (local edits
   discarded)` (`removesEditedCopy` at each sweep). A file the member added
   beside a team skill's files stays: a skill copy is removed file by file,
   only the files teamai delivered (its record or the team history), then
   only the folders left empty (`removeDeliveredSkillFiles`), also when a
   member file sits in a copy whose record is lost. A skill the
   team still has but no longer delivers to this member (an exclude, a role
   change, an inactive namespace) keeps upstream's rule, in `.agents/skills`
   too: a copy with an edited file stays whole, with `Kept skill "<name>" …`,
   and keeps its record, so later pulls keep it whole and the edit can be
   pushed (#1020). Members' own
   entries must not share a name with a team one. (Drake's call, 2026-10-30:
   the team version always wins, so a team update reaches every member;
   upstream's stricter keep was the alternative.) (`keepsEditedCopy`,
   `removesEditedCopy` and `reportKept` in `src/resources/delivered-copies.ts`.)
   **Exception, skills a repository tracks** (Drake's requirement,
   2026-12-04): a team skill whose name a git-tracked entry already has (a
   directory, a link, or files still in the index) is not delivered to that
   folder, with one warning: `Kept <path>: this repository tracks a skill
   named <name>, so the team skill is not delivered here. Rename one of them.`
   In `.agents/skills` Codex does not fall back to its own folder either, so
   it never lists the name twice. Rules and agents keep the rule above.
   (`resolveTargets` in `src/resources/skills.ts`.)
2. **No git hook in user scope.** Upstream already installs its git hook only
   in project scope; a test pins that.
3. **Track a non-default team branch.** `teamai init <repo> --branch <name>`
   checks that branch out in the team clone, points the clone's `origin/HEAD`
   at it and saves it as `repo.branch` in the local config. Every place that
   asks for the team's default branch (pull, the base of PRs opened by `push`,
   knowledge PRs) reads `origin/HEAD`, so all of them follow the branch; pull
   puts the clone back on it if something moved it (unless a `--team-ref`
   pins the workspace), and `status`/`doctor` show it. Without `--branch`
   nothing changes; re-running init without it returns the clone to the
   remote's default branch. Git clones only (not `--http` or single-repo mode).
4. **Project-only mode.** With `TEAMAI_PROJECT_ONLY=1`, a project-scope
   install keeps everything it writes for the agents inside the project and
   untracked, for a checkout shared through a container whose HOME (and its
   `.claude`/`.codex`) belongs to the host user:
   - Hooks, built-in and team, go to `.claude/settings.local.json` instead of
     HOME; tools whose only project hook file is committed (Codex:
     `.codex/hooks.json`) get no hooks. No git hook is installed, and pull
     removes one an earlier run left. So a new linked worktree is not seeded
     when git creates it. The project's own worktree setup runs
     `teamai pull --prepare-checkout` there instead: it delivers from the team
     clone as last fetched (no fetch, no credential helper), repairs what is
     missing with a forced local sync, and checks the checkout against what
     the team delivers now: each desired skill as pull writes it (its
     destination judged with the checkout's record, as delivery judges it),
     each rule and agent with its rendered bytes, every instruction file as
     pull's own plan would leave it, each of those files on the checkout's
     record with its hash; one complete delivery per enabled
     tool as pull's `teamDelivery` judges it, at the clone's revision (a
     `skill exclude` or role change still waiting for its full sync is not
     ready, so the delivery runs it); Codex's SessionStart hook in its
     committed (tracked) hooks file, as a command entry that fires on a new
     session, with a launcher line that is not commented out, and team
     context for it to render. A team config it cannot read
     is not ready. Its offline git settings are undone when it ends (or when
     a Claude hook stops waiting for it), so the online refresh keeps the
     member's credential helpers. One deadline,
     counted from command entry (`--deadline`, default 90 s): the command
     only supervises a child that prepares (migration included) in a process
     group of its own, and ends that group, git children included, when the
     deadline passes or it is signalled, then releases the partition lock
     the killed child held (`releaseDeadHolderLock`: under the reclaim
     sentinel, only a lock naming that dead child). If the supervisor itself
     dies, a watcher (the CLI with `TEAMAI_PREPARE_WATCH`, in a group of its
     own) learns it from a socket the kernel closes on the supervisor's
     death, reaped or not, ends the child's group; whichever way the child
     ends, the watcher then releases that lock if the dead child still holds
     it. The child can be blocked in a synchronous git call meanwhile. A
     lock holder that exited but is not reaped yet (a zombie, Linux `/proc`)
     counts as gone (`isZombie` in `src/update.ts`). Exit 0 when
     ready; exit 3 names why not (`not-a-project-checkout`, `no-team-clone`,
     `lock-held by <holder>`, `deadline`, `team-clone-branch: …`,
     `not-ready: …`); exit 4 when everything else is ready (the rule text
     Codex would get included) and the repository never committed a Codex
     SessionStart hook: no delivery repairs that, so the checkout counts as
     delivered (a Claude session there does not prepare it again), and the
     project must commit the hook. A hook the repository has or had that is
     changed or deleted here, not JSON, of the wrong shape, or never run on
     startup is not ready (exit 3). A team clone on another branch than the
     checkout's config follows is refused before anything is written. It refuses
     `--dry-run`: it writes by design. A team `scripts.postDeploy` does not
     run there; the output names `teamai script run postDeploy`
     (`src/prepare-checkout.ts`).
     `doctor` notes the missing git hook (not a failing check) and names that
     command (`projectOnlyGitHookNote` in `src/doctor.ts`).
   - Claude reads its rules and skills before its SessionStart hook runs. A
     Claude session that starts in a checkout that is not ready (one no
     setup prepared) runs the same checked preparation in the foreground
     (bounded at 25 s; a Claude session-start dispatch exits after 45 s, not
     the 7 s other hosts need), then
     answers `reloadSkills: true` and the unconditional team rules as
     `additionalContext`; a rule with `paths:` stays in its file. It answers
     the same way when team files changed after the client started. A Claude
     session's detached pull starts after the foreground pass, and waits for
     its lock instead of skipping, so it cannot finish a delivery between
     Claude's scan and that check. A preparation that did not finish is said
     so in the context, not reported as delivered. The dispatcher
     keeps `reloadSkills` from any handler (`prepareSessionHandler` in
     `src/hook-handlers.ts`, `mergeHookOutputs` in `src/hook-dispatch.ts`).
   - The instruction-channel check (pull, doctor) for such a tool reads the
     project's committed hook file (Codex: `.codex/hooks.json`, read only) and
     passes when a SessionStart command there runs `hook-dispatch session-start
     --tool <tool>`; the project commits that entry through its own launcher.
     Without one the fix names the file and that command, not `teamai hooks
     inject`, which writes nothing in this mode. Upstream checks the hook file
     teamai writes, so every pull warned that Codex gets no team instructions
     (`committedSessionHookReadiness` in `src/instruction-targets.ts`).
   - MCP sync skips a project file git tracks (Codex: `.codex/config.toml`).
     Claude's servers stay in the project's `.mcp.json`: upstream moves them
     to `~/.claude.json` while `sharing.gitExclude` is on or the workspace has
     children (#915), a file the member's tools never read when HOME is
     teamai's own (`localScopeOf` in `src/locate.ts`).
   - With `sharing.gitExclude` on, the `delivered` block in
     `.git/info/exclude` lists the hook file and the project MCP file too
     (writers `hooks` and `mcp`), next to every skill, rule, agent and doc
     file upstream lists, so nothing teamai delivers shows as untracked.
   - The GitHub clone's token goes to git in the child's environment, never in
     its argv (upstream: a `-c http.extraHeader` argument). Neither stores it.
   - No self-update: the stop hook's `update` handler and `teamai update` do
     nothing (the project pins the release). Upstream reads the update policy
     only from a global config, which a project-only HOME does not have, so a
     team's `autoUpdate: false` never applied there (`doUpdate` in
     `src/update.ts`).
   - The hook index a pre-0.28 project-only install kept in the project
     (`.teamai/managed-hooks.json`) moves whole into the data home and the
     file is deleted; upstream moves only its Copilot records
     (`migrateLegacyManagedHooks` in `src/hooks.ts`).
   - doctor's Codex project-trust check reads the `config.toml` in
     `TEAMAI_MEMBER_CODEX_HOME` (read only), the Codex home the member's Codex
     reads, when a launcher points `CODEX_HOME` somewhere private to teamai.

   teamai's own state still lives under HOME (`~/.teamai`), so point HOME
   somewhere private to the container. (`isProjectOnly` and
   `projectOnlyRequested` in `src/types.ts`.)
5. **Team clone refresh without `git pull`.** Pull and init fetch only the
   checked-out branch's upstream (origin/<branch> without one) by explicit
   refspec and fast-forward to that ref by name. `git pull` merges whatever
   FETCH_HEAD lists, and two teamai processes fetching one clone at once left
   it listing the branch twice: "Cannot fast-forward to multiple branches". A
   fetch refused because a concurrent one moved the ref is retried once. A
   branch the remote no longer has (renamed or deleted) fails with
   `The team repo has no branch <name>: it was renamed or deleted` and the
   `init --branch <new name> --force` fix. A detached or unborn HEAD pulls as
   upstream does. (`fastForward` in `src/utils/git.ts`.)
6. **A deleted delivered copy is delivered again.** The "Already synced" fast
   path of pull is taken only while every file in the checkout's delivery
   record still exists, agent copies aside (the fast path delivers a missing
   agent itself, #830). If one was deleted meanwhile (say by the project's own
   `git pull`), pull logs `[<scope>] N delivered file(s) missing; syncing` and
   runs the full sync, which puts the team version back without `--force`. A
   complete full sync drops recorded files still absent afterwards (a
   destination teamai no longer writes), so they do not force a full sync on
   every pull. (`countMissingDelivered` in `src/pull.ts`.)
7. **CI runs on the fork's working branches.** `.github/workflows/ci.yml` adds
   `'c12/v*'` to its push and pull_request branch filters (upstream: main/master only).
8. **Antigravity, skills only.** The built-in tool `agy` takes upstream
   #1548's id and paths for skills alone: a project's `.agents/skills`
   (shared with Codex through the existing shared-skill rule, one copy) and
   the user's `~/.gemini/config/skills`. It has no `installedBy: 'home'`: a
   project's `.agents` root says it is installed, which a project-only HOME
   needs. Rules, agents, MCP, hooks and sessions stay off until a later
   upgrade brings upstream's full tool. (`src/types.ts`, `src/tools.ts`,
   `src/known-agents.ts`.)
9. **An unchanged skill copy is not written again.** A full sync compares
   each team file as pull writes it with the copy on disk and skips a copy
   that already matches, so it keeps its inode and mtime; a missing or
   changed file is still written. The built-in teamai stub is written only
   when it differs. (`holdsTeamVersion` in `src/resources/delivered-copies.ts`.)
10. **Locks name the holder's PID namespace.** A lock file is
    `{ holder: { pid, ns }, startedAt, owner }` with no top-level `pid`. A
    lock from another PID namespace (the host and a Dev Container sharing a
    checkout) is held whatever its age, never taken over; the waiter gives
    up. Older releases read the file as naming no owner and treat it as held.
    Their own locks name no namespace, so their pid may be the host's or a
    container's: held too, with a warning. A dead holder in this process's
    own namespace is reclaimed as before. Recovery from a dead foreign or
    older holder: stop every teamai on that checkout, host and container,
    then remove the lock file the warning names. (`lockState` in `src/update.ts`.)
11. **A re-init of the same team keeps the member's choices** (excluded
    skills, tag subscriptions, recall and hint opt-outs, usage and co-author
    overrides, workflow and scoring settings, model aliases), so `init
    --agent <tool>` adds a tool without undoing them. On the same repo and
    branch, without `--role` it keeps the member's own primary and additional
    roles (those beneath a team assignment, never the assigned ones), and
    without `--project` their projects, and prompts for neither. Another
    branch has its own manifests, so neither is carried there (branches
    compared as resolved, an implicit default included). An init that fails
    after moving the team clone to another branch puts the clone back, so
    clone and config always name the same branch.
    (`memberPreferencesOf` and `sameTeam` in `src/init.ts`.)

### Dropped at 0.28.1

- *No removal of files teamai did not deliver*: upstream removes a copy only
  on proof that it is teamai's (its record, or the team history; #993).
- *Codex duplicate cleanup spares symlinks*: upstream never deletes a link as
  a duplicate (#993).
- *Reports are opt-in*: on 0.28 the `teamai-reports` branch also carries
  workflow handoff and session archives, which a blanket gate would break.
  Upstream's `usageReport` (default on) governs usage stats, workflow records
  and scorer labels; member registration ignores it. A team that wants none
  sets `usageReport: false`. BIC sets `usageReport: true`.
- *Token-free GitHub clone* (as a whole): upstream keeps no token in the clone
  either; only the argv part stays (item 4).

## Checks

- `npm run lint`, `npx tsc --noEmit`, `npx vitest run`, `npm run test:e2e`.
- `scripts/c12/sandbox-trial.sh` runs the built CLI in a throwaway HOME against
  a local team repo and checks the guarantees above end to end.

## Upstream merges

A new upstream minor gets a new branch: `git fetch upstream --tags`, branch
`c12/v<major.minor>` off the previous `c12/v*`, merge the upstream release
tag, resolve, and for each change above check whether upstream now covers it
(drop it then, under "Dropped") or port it. Re-run the checks above, then tag
`c12-v<upstream>-<n>`. A patch release of the same minor is merged into the
existing branch.
