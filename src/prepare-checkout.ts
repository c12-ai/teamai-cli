/**
 * `teamai pull --prepare-checkout` (c12 fork): prepare a checkout before an
 * agent starts in it, and say whether it is ready. Project-only mode installs
 * no git hook, so the project's own worktree setup calls this instead; a
 * Claude session start calls the same preparation (`prepareAndCheck`).
 *
 * It delivers from the team clone as last fetched (no network, no credential
 * helper), repairs what is missing with a forced local sync, then checks the
 * checkout against what the team delivers now.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { LocalConfig } from './types.js';
import { isZombie, pidNamespace } from './update.js';

export const NOT_READY_EXIT_CODE = 3;
/** Every file is delivered, but the project commits no Codex SessionStart hook at all: it must commit one. */
export const CODEX_HOOK_MISSING_EXIT_CODE = 4;
export const DEFAULT_PREPARE_DEADLINE_MS = 90_000;

/**
 * `codexGap`: the files are delivered, but Codex's rules reach it only
 * through a hook the project commits, and the project commits none. No
 * delivery can repair it, so the checkout counts as delivered. A hook that is
 * there but broken (not JSON, never run on startup) or hands Codex no rules
 * is not ready: that is a configuration to fix, not an integration not set up.
 */
export type Readiness = { ready: true; codexGap?: string } | { ready: false; reason: string };

const notReady = (reason: string): Readiness => ({ ready: false, reason });

/**
 * Whether the checkout of `config` holds what the team delivers now, and its
 * record says so: for every enabled tool, each desired skill as pull writes
 * it, each rule and agent with its rendered bytes, every instruction file
 * current, each of those files on the checkout's record with that hash; one
 * complete delivery per enabled tool, as pull judges it, at the team clone's
 * revision, with no selection change pending; and, for Codex in
 * project-only mode, a committed hook that hands it the team's rules. Fails
 * closed: a team config it cannot read, or a selection conflict, is not
 * ready. Read-only; a skill's destination is judged with the record, as
 * delivery judges it.
 */
/**
 * Why the team clone cannot be delivered from offline (c12 fork): it is on
 * another branch than this checkout's config follows (a branch switch that
 * failed half way), so its files are another team branch's. Null when they agree.
 */
async function teamCloneBranchGap(config: LocalConfig): Promise<string | null> {
  const { createGit } = await import('./utils/git.js');
  const git = createGit(config.repo.localPath);
  const read = async (ref: string): Promise<string> => (await git.revparse(['--abbrev-ref', ref]).catch(() => '')).trim();
  const head = await read('HEAD');
  const want = config.repo.branch || (await read('origin/HEAD')).replace(/^origin\//, '');
  if (!want || head === want) return null;
  return `team-clone-branch: the team clone is on ${head || 'no branch'}, but this checkout follows ${want}; `
    + 'run `teamai pull` with network access, which puts the clone back on that branch';
}

export async function checkoutReadiness(config: LocalConfig): Promise<Readiness> {
  const branchGap = await teamCloneBranchGap(config);
  if (branchGap) return notReady(branchGap);
  const { deliveringCheckoutRecord, resolveInstructionBlocks, teamDelivery } = await import('./pull.js');
  const record = await deliveringCheckoutRecord(config);
  if (!record) return notReady('no delivery record');
  const previous = record.delivered ?? {};
  if (Object.keys(previous).length === 0) return notReady('the delivery record lists no files');
  const { createGit } = await import('./utils/git.js');
  const head = (await createGit(config.repo.localPath).revparse(['HEAD']).catch(() => '')).trim();
  const { loadTeamConfig } = await import('./config.js');
  const teamConfig = await loadTeamConfig(config.repo.localPath);
  if (!teamConfig) return notReady('the team config cannot be read');

  const { isAgentExcluded, isProjectOnly } = await import('./types.js');
  const { installOf, locate, writable } = await import('./locate.js');
  const install = installOf(teamConfig, config);
  const enabled = (config.enabledAgents ?? record.targets).filter((tool) => !isAgentExcluded(config, tool));
  // Pull's own judgement of one complete delivery per tool: a selection change
  // (an exclude, a role) still waiting for its full sync is a gap (#1176).
  for (const tool of enabled) {
    if (writable(await locate(tool, 'skills', install)) === null) continue;
    const delivery = await teamDelivery(config, tool);
    if (!delivery.complete) return notReady(`the delivery for ${tool} is incomplete (${delivery.gap})`);
    if (delivery.commit !== head) return notReady('the delivery is older than the team clone');
  }

  const { buildRolePullContext, resolveDesiredAgents, resolveDesiredRules, resolveDesiredSkills } = await import('./resources/desired.js');
  const { getHandler } = await import('./resources/index.js');
  const { contentHash, holdsTeamVersion, recordsTeamVersion } = await import('./resources/delivered-copies.js');
  const { fileHash } = await import('./utils/fs.js');
  const roleContext = await buildRolePullContext(config);
  const missing: string[] = [];
  const differ: string[] = [];
  const unrecorded: string[] = [];
  const checkFile = async (dest: string, content: string | undefined): Promise<void> => {
    const hash = await fileHash(dest);
    if (hash === null) missing.push(dest);
    else if (content !== undefined && hash !== contentHash(content)) differ.push(dest);
    else if (previous[dest] !== hash) unrecorded.push(dest);
  };

  const skills = await resolveDesiredSkills(teamConfig, config, roleContext);
  if (skills.kind === 'conflict') return notReady('the team skill selection conflicts');
  const skillHandler = getHandler('skills') as import('./resources/skills.js').SkillsHandler;
  for (const item of skills.items) {
    for (const target of await skillHandler.expectedTargets(teamConfig, config, item, previous)) {
      if (!await holdsTeamVersion(previous, item, target.dest)) (await fse.pathExists(target.dest) ? differ : missing).push(target.dest);
      else if (!await recordsTeamVersion(previous, item, target.dest)) unrecorded.push(target.dest);
    }
  }
  const { items: rules } = await resolveDesiredRules(teamConfig, config, roleContext);
  for (const item of rules) {
    for (const target of await getHandler('rules').deliveryTargets(teamConfig, config, item)) await checkFile(target.dest, target.content);
  }
  const agents = await resolveDesiredAgents(teamConfig, config, roleContext);
  if (agents.kind === 'conflict') return notReady('the team agent selection conflicts');
  const agentHandler = getHandler('agents') as import('./resources/agents.js').AgentsHandler;
  for (const item of agents.items) {
    // Rendered with the model the last pull recorded for each copy (#830).
    for (const target of await agentHandler.recordedDeliveryTargets(teamConfig, config, item)) await checkFile(target.dest, target.content);
  }
  // Instruction blocks: pull's own plan says which file it would still change.
  const { planInstructionFiles, resolveInstructionTargets } = await import('./instruction-targets.js');
  const { blocks } = await resolveInstructionBlocks(teamConfig, config, roleContext);
  const plan = await planInstructionFiles((await resolveInstructionTargets(teamConfig, config)).targets, blocks);
  for (const file of plan.files) if (file.status !== 'current') differ.push(file.path);

  if (missing.length + differ.length + unrecorded.length > 0) {
    const first = [...missing, ...differ, ...unrecorded][0];
    return notReady(`not-ready: ${missing.length} missing, ${differ.length} differ, ${unrecorded.length} not on the record (first: ${first})`);
  }
  if (enabled.includes('codex') && isProjectOnly(config)) {
    // What the hook hands Codex, rendered as the team-rules handler renders it:
    // checked first, so exit 4 (no hook) is only ever the sole gap.
    const { committedSessionHookReadiness, deliversInstructionsByHook, instructionHookTextFor } = await import('./instruction-targets.js');
    const { teamRulesContext } = await import('./resources/rules.js');
    const text = deliversInstructionsByHook('codex', config.scope) ? await instructionHookTextFor(teamConfig, config, 'codex') : '';
    if ((rules.length > 0 || Object.values(blocks).some(Boolean)) && !text && (await teamRulesContext(teamConfig, config)) === null) {
      return notReady('the Codex SessionStart hook would hand it no team rules or instructions');
    }
    const hook = await committedSessionHookReadiness('codex', { teamConfig, localConfig: config });
    if (hook.state === 'broken') {
      return notReady('the Codex hooks file the repository commits (or once committed) is changed, deleted, not valid JSON, of the wrong shape, or never runs the teamai SessionStart hook on startup');
    }
    if (hook.state === 'absent') return { ready: true, codexGap: 'Codex has no committed teamai SessionStart hook' };
  }
  return { ready: true };
}

const OFFLINE_KEYS = ['GIT_CONFIG_COUNT', 'GIT_TERMINAL_PROMPT'] as const;

/**
 * Give this process's git children no credential helper, after whatever the
 * caller set, and return how to undo it: the hook process that prepares a
 * checkout later spawns the online refresh, which needs the member's helpers.
 */
function withoutCredentialHelper(): () => void {
  const saved = new Map<string, string | undefined>(OFFLINE_KEYS.map((key) => [key, process.env[key]]));
  const count = Number(process.env.GIT_CONFIG_COUNT ?? '0');
  const index = Number.isInteger(count) && count >= 0 ? count : 0;
  const added = [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`];
  for (const key of added) saved.set(key, process.env[key]);
  process.env[added[0]] = 'credential.helper';
  process.env[added[1]] = '';
  process.env.GIT_CONFIG_COUNT = String(index + 1);
  process.env.GIT_TERMINAL_PROMPT = '0';
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

let restoreOffline: (() => void) | undefined;

/** Undo the offline git settings of a preparation still running (a Claude hook that stopped waiting for it). */
export function restoreOnlineGitEnv(): void {
  restoreOffline?.();
  restoreOffline = undefined;
}

/**
 * Deliver into the checkout at `cwd` from the local team clone, repair an
 * incomplete one with a forced local sync, and say whether it is ready.
 * Never fetches. A team `scripts.postDeploy` does not run here.
 */
export async function prepareAndCheck(cwd: string): Promise<Readiness> {
  const { detectProjectConfig } = await import('./config.js');
  const config = await detectProjectConfig(cwd);
  if (!config || config.scope !== 'project') return notReady('not-a-project-checkout');
  if (!await fse.pathExists(path.join(config.repo.localPath, '.git'))) return notReady('no-team-clone (run teamai init or ichor team)');
  // Nothing is written from a clone on another team branch than the config follows.
  const branchGap = await teamCloneBranchGap(config);
  if (branchGap) return notReady(branchGap);
  restoreOffline = withoutCredentialHelper();
  try {
    const { createProjectToolRoots } = await import('./project-agent-root.js');
    await createProjectToolRoots({ cwd }).catch(() => undefined);
    const { pull } = await import('./pull.js');
    // inline + localOnly: the team clone as last fetched, never a fetch.
    const deliver = (force: boolean): Promise<void> => pull({ silent: true, inline: true, localOnly: true, ...(force ? { force: true } : {}) });
    let readiness = await checkoutReadiness(config);
    if (readiness.ready) return readiness;
    await deliver(false);
    readiness = await checkoutReadiness(config);
    if (readiness.ready) return readiness;
    // An incomplete delivery or record (a file deleted or edited, a tool added) is repaired by a full local sync.
    noteHolder();
    await deliver(true);
    return await checkoutReadiness(config);
  } finally {
    restoreOnlineGitEnv();
  }
}

/** The partition lock of the checkout being prepared, and its holder as last read. */
const lock: { path?: string; holder?: string | null } = {};

/** Note the lock's holder, and tell a supervising parent (`superviseCheckoutPreparation`), which never reads the lock itself. */
function noteHolder(): void {
  lock.holder = lockHolderNow();
  process.send?.({ holder: lock.holder, lockPath: lock.path });
  if (lock.path !== undefined) watcherInput?.write(`${lock.path}\n`);
}

/** The partition lock's holder, read now; null when it is this process (by pid and PID namespace) or unreadable. */
function lockHolderNow(): string | null {
  if (lock.path === undefined) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lock.path, 'utf-8')) as { holder?: { pid?: number; ns?: string }; pid?: number; startedAt?: string };
    const pid = parsed.holder?.pid ?? parsed.pid;
    if (pid === process.pid && parsed.holder?.ns === pidNamespace()) return null; // its own: the delivery ran past the deadline
    return `pid ${pid ?? '?'}${parsed.holder?.ns ? ` in ${parsed.holder.ns}` : ' (an older teamai)'}, since ${parsed.startedAt ?? '?'}`;
  } catch {
    return null;
  }
}

/** Set in the child that prepares a checkout for a supervising parent. */
const CHILD_ENV = 'TEAMAI_PREPARE_CHILD';

export function isPrepareChild(): boolean {
  return process.env[CHILD_ENV] === '1';
}

/** End this process group: the child and every git process it started. */
function endGroup(pid: number): void {
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** The child's descriptor for its supervisor's lifetime: a socket only the supervisor holds the other end of. */
const LIFETIME_FD = 4;
/** Set in the watcher of a preparation (`watchPreparation`): its child's pid. */
export const WATCH_ENV = 'TEAMAI_PREPARE_WATCH';

/** The watcher's stdin, where the child names the partition lock it will take. */
let watcherInput: import('node:stream').Writable | undefined;

/**
 * In the child: end its own group when the supervising parent goes (killed by
 * its caller's own bound), so no preparation outlives the command that asked
 * for it. Its channel does not keep the child alive. The child's own event
 * loop can be blocked (a synchronous git probe), so a watcher in a group of
 * its own does it too, and also releases the lock the child held.
 */
export function followSupervisor(): void {
  process.channel?.unref();
  process.once('disconnect', () => {
    if (process.platform === 'win32') process.exit(NOT_READY_EXIT_CODE);
    endGroup(process.pid);
  });
  if (process.platform === 'win32') return;
  const watcher = spawn(process.execPath, [...process.execArgv, process.argv[1]], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore', LIFETIME_FD],
    env: { ...process.env, [WATCH_ENV]: String(process.pid) },
  });
  watcher.unref();
  (watcher.stdin as (import('node:stream').Writable & { unref?: () => void }) | null)?.unref?.();
  watcherInput = watcher.stdin ?? undefined;
}

/**
 * The watcher of a preparation's child (`TEAMAI_PREPARE_WATCH=<pid>`). Its fd 3
 * is the child's end of a socket only the supervisor holds the other end of:
 * the kernel closes it when the supervisor dies, reaped or not. Then it ends
 * the child's group. Either way the child ends (its stdin closing), it then
 * releases the partition lock the child named, if the dead child still holds
 * it: the child may have ended its group itself on the same death, and a
 * normal end or the supervisor's own cleanup leaves nothing to release.
 */
export async function watchPreparation(childPid: number): Promise<void> {
  const net = await import('node:net');
  let lockPath: string | undefined;
  let cleanup: Promise<void> | undefined;
  const release = (): Promise<void> => cleanup ??= (async () => {
    const until = Date.now() + 5_000;
    while (Date.now() < until && processAlive(childPid)) await new Promise((done) => setTimeout(done, 100));
    if (lockPath === undefined) return;
    const { releaseDeadHolderLock } = await import('./update.js');
    await releaseDeadHolderLock(lockPath, childPid);
  })();
  await new Promise<void>((resolve) => {
    let pending = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) if (line) lockPath = line;
    });
    process.stdin.on('end', () => void release().then(resolve));
    process.stdin.on('error', () => undefined);
    const supervisor = new net.Socket({ fd: 3, readable: true, writable: false });
    supervisor.on('data', () => undefined);
    supervisor.on('error', () => undefined);
    supervisor.on('close', () => {
      endGroup(childPid);
      void release().then(resolve);
    });
  });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Run this `pull --prepare-checkout` again as a child in a process group of
 * its own, and end that group, git children included, when `deadlineMs`
 * passes or this process is signalled. This process does nothing
 * synchronous, so the deadline holds whatever the child blocks on: a git
 * probe, a migration, a held lock. Nothing is written after it. Resolves to
 * the exit code: the child's, or NOT_READY_EXIT_CODE.
 */
export function superviseCheckoutPreparation(deadlineMs: number, cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      cwd,
      detached: true,
      windowsHide: true,
      // fd 4: the child's watcher learns from it that this process is gone (`watchPreparation`).
      stdio: ['inherit', 'inherit', 'inherit', 'ipc', 'pipe'],
      env: { ...process.env, [CHILD_ENV]: '1' },
    });
    let holder: string | null = null;
    let lockPath: string | undefined;
    child.on('message', (message: { holder?: string | null; lockPath?: string }) => {
      holder = message.holder ?? null;
      lockPath = message.lockPath ?? lockPath;
    });
    const exited = new Promise<void>((done) => child.once('exit', () => done()));
    let stopping = false;
    const stop = (reason: string): void => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      if (child.pid !== undefined) endGroup(child.pid);
      process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
      // Once the child is gone (a SIGKILL cannot be caught), its lock is released here.
      void Promise.race([exited, new Promise((done) => setTimeout(done, 2_000))]).then(async () => {
        if (lockPath !== undefined && child.pid !== undefined) {
          const { releaseDeadHolderLock } = await import('./update.js');
          await releaseDeadHolderLock(lockPath, child.pid);
        }
        resolve(NOT_READY_EXIT_CODE);
      });
    };
    const timer = setTimeout(() => stop(holder
      ? `lock-held by ${holder} (another teamai pull or push; if no teamai runs on this checkout, host or container, remove ${lockPath})`
      : `deadline (${Math.round(deadlineMs / 1000)}s)`), deadlineMs);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => stop(`stopped by ${signal}`));
    child.on('error', (err) => {
      clearTimeout(timer);
      stop(`could not start the preparation (${err.message})`);
    });
    child.on('exit', (code) => {
      if (stopping) return;
      clearTimeout(timer);
      resolve(code ?? NOT_READY_EXIT_CODE);
    });
  });
}

/** The CLI entry: `prepareAndCheck`, with a named exit. Its deadline is the supervising parent's. */
export async function prepareCheckoutChecked(options: { cwd?: string } = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const say = (reason: string): number => {
    process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
    return NOT_READY_EXIT_CODE;
  };
  const { detectProjectConfig, loadTeamConfig } = await import('./config.js');
  const config = await detectProjectConfig(cwd);
  if (config?.scope === 'project') {
    const { getDataHome, SYNC_LOCK_FILENAME } = await import('./types.js');
    lock.path = path.join(getDataHome(config), SYNC_LOCK_FILENAME);
    noteHolder();
  }
  const readiness = await prepareAndCheck(cwd);
  if (!readiness.ready) {
    const holder = lockHolderNow();
    return say(holder ? `lock-held by ${holder}` : readiness.reason);
  }
  if (config && (await loadTeamConfig(config.repo.localPath))?.scripts?.postDeploy) {
    process.stderr.write(`teamai: scripts.postDeploy was not run offline; run \`teamai script run postDeploy\` in ${cwd} if this checkout needs it\n`);
  }
  if (readiness.codexGap !== undefined) {
    process.stderr.write(`teamai: ${cwd} is ready except for Codex: ${readiness.codexGap}, so Codex sessions here get no team rules. `
      + 'Commit a SessionStart hook in .codex/hooks.json that runs `teamai hook-dispatch session-start --tool codex` through the project\'s teamai launcher.\n');
    return CODEX_HOOK_MISSING_EXIT_CODE;
  }
  process.stdout.write(`teamai: ${cwd} is ready\n`);
  return 0;
}
