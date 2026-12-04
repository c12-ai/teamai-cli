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
import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { LocalConfig } from './types.js';
import { pidNamespace } from './update.js';

export const NOT_READY_EXIT_CODE = 3;
export const DEFAULT_PREPARE_DEADLINE_MS = 90_000;

export type Readiness = { ready: true } | { ready: false; reason: string };

const notReady = (reason: string): Readiness => ({ ready: false, reason });

/**
 * Whether the checkout of `config` holds what the team delivers now, and its
 * record says so: for every enabled tool, each desired skill as pull writes
 * it, each rule and agent with its rendered bytes, every instruction file
 * current, each of those files on the checkout's record; the record at the
 * team clone's revision, naming every enabled tool; and, for Codex in
 * project-only mode, a committed hook that hands it the team's rules. Fails
 * closed: a team config it cannot read, or a selection conflict, is not
 * ready. Read-only; a skill's destination is judged with the record, as
 * delivery judges it.
 */
export async function checkoutReadiness(config: LocalConfig): Promise<Readiness> {
  const { deliveringCheckoutRecord, resolveInstructionBlocks } = await import('./pull.js');
  const record = await deliveringCheckoutRecord(config);
  if (!record) return notReady('no delivery record');
  const previous = record.delivered ?? {};
  if (Object.keys(previous).length === 0) return notReady('the delivery record lists no files');
  const { createGit } = await import('./utils/git.js');
  const head = (await createGit(config.repo.localPath).revparse(['HEAD']).catch(() => '')).trim();
  if (!record.rev || !head.startsWith(record.rev)) return notReady('the delivery is older than the team clone');
  const { loadTeamConfig } = await import('./config.js');
  const teamConfig = await loadTeamConfig(config.repo.localPath);
  if (!teamConfig) return notReady('the team config cannot be read');

  const { isAgentExcluded, isProjectOnly } = await import('./types.js');
  const { installOf, locate, writable } = await import('./locate.js');
  const install = installOf(teamConfig, config);
  const enabled = (config.enabledAgents ?? record.targets).filter((tool) => !isAgentExcluded(config, tool));
  for (const tool of enabled) {
    if (writable(await locate(tool, 'skills', install)) !== null && !record.targets.includes(tool)) return notReady(`the delivery record names no delivery for ${tool}`);
  }

  const { buildRolePullContext, resolveDesiredAgents, resolveDesiredRules, resolveDesiredSkills } = await import('./resources/desired.js');
  const { getHandler } = await import('./resources/index.js');
  const { contentHash, holdsTeamVersion, recordedUnder } = await import('./resources/delivered-copies.js');
  const { fileHash } = await import('./utils/fs.js');
  const roleContext = await buildRolePullContext(config);
  const missing: string[] = [];
  const differ: string[] = [];
  const unrecorded: string[] = [];
  const checkFile = async (dest: string, content: string | undefined): Promise<void> => {
    const hash = await fileHash(dest);
    if (hash === null) missing.push(dest);
    else if (content !== undefined && hash !== contentHash(content)) differ.push(dest);
    else if (previous[dest] === undefined) unrecorded.push(dest);
  };

  const skills = await resolveDesiredSkills(teamConfig, config, roleContext);
  if (skills.kind === 'conflict') return notReady('the team skill selection conflicts');
  const skillHandler = getHandler('skills') as import('./resources/skills.js').SkillsHandler;
  for (const item of skills.items) {
    for (const target of await skillHandler.expectedTargets(teamConfig, config, item, previous)) {
      if (!await holdsTeamVersion(previous, item, target.dest)) (await fse.pathExists(target.dest) ? differ : missing).push(target.dest);
      else if (recordedUnder(previous, target.dest).length === 0) unrecorded.push(target.dest);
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
    const { committedSessionHookReadiness } = await import('./instruction-targets.js');
    if (!(await committedSessionHookReadiness('codex', { teamConfig, localConfig: config })).ready) {
      return notReady('Codex has no committed teamai SessionStart hook');
    }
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
    deadline.holder = lockHolderNow();
    await deliver(true);
    return await checkoutReadiness(config);
  } finally {
    restoreOnlineGitEnv();
  }
}

/** What the deadline reports: the lock's holder as last read, never read again when the time is up. */
const deadline: { timer?: NodeJS.Timeout; lockPath?: string; holder?: string | null; cwd?: string; ms?: number } = {};

/** The partition lock's holder, read now; null when it is this process (by pid and PID namespace) or unreadable. */
function lockHolderNow(): string | null {
  if (deadline.lockPath === undefined) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(deadline.lockPath, 'utf-8')) as { holder?: { pid?: number; ns?: string }; pid?: number; startedAt?: string };
    const pid = parsed.holder?.pid ?? parsed.pid;
    if (pid === process.pid && parsed.holder?.ns === pidNamespace()) return null; // its own: the delivery ran past the deadline
    return `pid ${pid ?? '?'}${parsed.holder?.ns ? ` in ${parsed.holder.ns}` : ' (an older teamai)'}, since ${parsed.startedAt ?? '?'}`;
  } catch {
    return null;
  }
}

/**
 * Start the deadline of `--prepare-checkout`, once: at command entry, before
 * any migration the CLI runs first. The process ends when it passes, so
 * nothing is written after it; the exit sweep releases this process's locks (#1027).
 */
export function startPrepareDeadline(deadlineMs: number, cwd: string): void {
  if (deadline.timer) return;
  deadline.ms = deadlineMs;
  deadline.cwd = cwd;
  deadline.timer = setTimeout(() => {
    const holder = deadline.holder;
    const reason = holder
      ? `lock-held by ${holder} (another teamai pull or push; if no teamai runs on this checkout, host or container, remove ${deadline.lockPath})`
      : `deadline (${Math.round(deadlineMs / 1000)}s)`;
    process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
    process.exit(NOT_READY_EXIT_CODE);
  }, deadlineMs);
}

/** The CLI entry: `prepareAndCheck` under the deadline, with a named exit. */
export async function prepareCheckoutChecked(options: { cwd?: string; deadlineMs?: number } = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  startPrepareDeadline(options.deadlineMs ?? DEFAULT_PREPARE_DEADLINE_MS, cwd);
  const say = (reason: string): number => {
    process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
    return NOT_READY_EXIT_CODE;
  };
  try {
    const { detectProjectConfig, loadTeamConfig } = await import('./config.js');
    const config = await detectProjectConfig(cwd);
    if (config?.scope === 'project') {
      const { getDataHome, SYNC_LOCK_FILENAME } = await import('./types.js');
      deadline.lockPath = path.join(getDataHome(config), SYNC_LOCK_FILENAME);
      deadline.holder = lockHolderNow();
    }
    const readiness = await prepareAndCheck(cwd);
    if (!readiness.ready) {
      const holder = lockHolderNow();
      return say(holder ? `lock-held by ${holder}` : readiness.reason);
    }
    if (config && (await loadTeamConfig(config.repo.localPath))?.scripts?.postDeploy) {
      process.stderr.write(`teamai: scripts.postDeploy was not run offline; run \`teamai script run postDeploy\` in ${cwd} if this checkout needs it\n`);
    }
    process.stdout.write(`teamai: ${cwd} is ready\n`);
    return 0;
  } finally {
    if (deadline.timer) clearTimeout(deadline.timer);
  }
}
