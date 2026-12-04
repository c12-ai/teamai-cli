/**
 * `teamai pull --prepare-checkout` (c12 fork): prepare a checkout before an
 * agent starts in it, and say whether it is ready. Project-only mode installs
 * no git hook, so the project's own worktree setup calls this instead; a
 * Claude session start calls the same preparation (`prepareAndCheck`).
 *
 * It delivers from the team clone as last fetched (no network, no credential
 * helper), repairs what is missing with a forced local sync, then checks the
 * checkout against what the team delivers to each enabled tool now.
 */
import fs from 'node:fs';
import path from 'node:path';
import fse from 'fs-extra';
import type { LocalConfig } from './types.js';

export const NOT_READY_EXIT_CODE = 3;
const DEFAULT_DEADLINE_MS = 90_000;

export type Readiness = { ready: true } | { ready: false; reason: string };

const notReady = (reason: string): Readiness => ({ ready: false, reason });

/**
 * Whether the checkout of `config` holds what the team delivers now: for
 * every enabled tool, each desired skill as pull writes it, each rule with its
 * rendered bytes, each agent and instruction file present; a delivery record
 * at the team clone's revision; and, for Codex in project-only mode, the
 * committed hook that hands it the team's rules. Fails closed: a team config
 * it cannot read, or a selection conflict, is not ready. Read-only.
 */
export async function checkoutReadiness(config: LocalConfig): Promise<Readiness> {
  const { deliveringCheckoutRecord } = await import('./pull.js');
  const record = await deliveringCheckoutRecord(config);
  if (!record) return notReady('no delivery record');
  const { createGit } = await import('./utils/git.js');
  const head = (await createGit(config.repo.localPath).revparse(['HEAD']).catch(() => '')).trim();
  if (!record.rev || !head.startsWith(record.rev)) return notReady('the delivery is older than the team clone');
  const { loadTeamConfig } = await import('./config.js');
  const teamConfig = await loadTeamConfig(config.repo.localPath);
  if (!teamConfig) return notReady('the team config cannot be read');

  const { buildRolePullContext, resolveDesiredAgents, resolveDesiredRules, resolveDesiredSkills } = await import('./resources/desired.js');
  const { getHandler } = await import('./resources/index.js');
  const { contentHash, holdsTeamVersion } = await import('./resources/delivered-copies.js');
  const { fileHash } = await import('./utils/fs.js');
  const roleContext = await buildRolePullContext(config);
  const previous = record.delivered;
  const missing: string[] = [];
  const differ: string[] = [];

  const skills = await resolveDesiredSkills(teamConfig, config, roleContext);
  if (skills.kind === 'conflict') return notReady('the team skill selection conflicts');
  for (const item of skills.items) {
    for (const target of await getHandler('skills').deliveryTargets(teamConfig, config, item)) {
      if (!await holdsTeamVersion(previous, item, target.dest)) (await fse.pathExists(target.dest) ? differ : missing).push(target.dest);
    }
  }
  const { items: rules } = await resolveDesiredRules(teamConfig, config, roleContext);
  for (const item of rules) {
    for (const target of await getHandler('rules').deliveryTargets(teamConfig, config, item)) {
      const hash = await fileHash(target.dest);
      if (hash === null) missing.push(target.dest);
      else if (target.content !== undefined && hash !== contentHash(target.content)) differ.push(target.dest);
    }
  }
  const agents = await resolveDesiredAgents(teamConfig, config, roleContext);
  if (agents.kind === 'conflict') return notReady('the team agent selection conflicts');
  for (const item of agents.items) {
    // A copy's model can be held to the member's choice (#830): only presence is checked.
    for (const target of await getHandler('agents').deliveryTargets(teamConfig, config, item)) {
      if (!await fse.pathExists(target.dest)) missing.push(target.dest);
    }
  }
  // Instruction blocks (teamai-context.md) teamai last wrote for this checkout.
  for (const file of Object.keys(previous ?? {})) {
    if (path.basename(file) === 'teamai-context.md' && !await fse.pathExists(file)) missing.push(file);
  }
  if (missing.length + differ.length > 0) {
    const first = [...missing, ...differ][0];
    return notReady(`not-ready: ${missing.length} missing, ${differ.length} differ (first: ${first})`);
  }

  const { isAgentExcluded, isProjectOnly } = await import('./types.js');
  const enabled = (config.enabledAgents ?? record.targets).filter((tool) => !isAgentExcluded(config, tool));
  if (enabled.includes('codex') && isProjectOnly(config)) {
    const { committedSessionHookReadiness } = await import('./instruction-targets.js');
    if (!(await committedSessionHookReadiness('codex', { teamConfig, localConfig: config })).ready) {
      return notReady('Codex has no committed teamai SessionStart hook');
    }
  }
  return { ready: true };
}

/** Git settings for this process's children: no credential helper, kept after whatever the caller set. */
function withoutCredentialHelper(): void {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? '0');
  const index = Number.isInteger(count) && count >= 0 ? count : 0;
  process.env[`GIT_CONFIG_KEY_${index}`] = 'credential.helper';
  process.env[`GIT_CONFIG_VALUE_${index}`] = '';
  process.env.GIT_CONFIG_COUNT = String(index + 1);
  process.env.GIT_TERMINAL_PROMPT = '0';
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
  withoutCredentialHelper();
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
  // A record left incomplete (a file deleted, an edit, a tool added) is repaired by a full local sync.
  await deliver(true);
  return checkoutReadiness(config);
}

/** The partition lock's holder as its file names it, read synchronously (the watchdog must not wait on I/O it cannot bound). */
function lockHolder(lockPath: string | undefined): string | null {
  if (lockPath === undefined) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { holder?: { pid?: number; ns?: string }; pid?: number; startedAt?: string };
    const pid = parsed.holder?.pid ?? parsed.pid;
    if (pid === process.pid) return null; // its own: the delivery itself ran past the deadline
    return `pid ${pid ?? '?'}${parsed.holder?.ns ? ` in ${parsed.holder.ns}` : ''}, since ${parsed.startedAt ?? '?'}`;
  } catch {
    return null;
  }
}

/** The CLI entry: `prepareAndCheck` under one deadline, with a named exit. */
export async function prepareCheckoutChecked(options: { cwd?: string; deadlineMs?: number; startedAt?: number } = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const say = (reason: string): number => {
    process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
    return NOT_READY_EXIT_CODE;
  };
  let lockPath: string | undefined;
  // A deadline the work cannot stretch, counted from command entry: the
  // process ends here, so nothing is written after it, and the exit sweep
  // releases any lock this process holds (#1027).
  const startedAt = options.startedAt ?? Date.now() - process.uptime() * 1000;
  const left = Math.max(0, deadlineMs - (Date.now() - startedAt));
  const watchdog = setTimeout(() => {
    const holder = lockHolder(lockPath);
    say(holder
      ? `lock-held by ${holder} (another teamai pull or push; if no teamai runs on this checkout, host or container, remove ${lockPath})`
      : `deadline (${Math.round(deadlineMs / 1000)}s)`);
    process.exit(NOT_READY_EXIT_CODE);
  }, left);
  try {
    const { detectProjectConfig } = await import('./config.js');
    const config = await detectProjectConfig(cwd);
    if (config?.scope === 'project') {
      const { getDataHome, SYNC_LOCK_FILENAME } = await import('./types.js');
      lockPath = path.join(getDataHome(config), SYNC_LOCK_FILENAME);
    }
    const readiness = await prepareAndCheck(cwd);
    if (!readiness.ready) {
      const holder = lockHolder(lockPath);
      return say(holder ? `lock-held by ${holder}` : readiness.reason);
    }
    if (config) {
      const { loadTeamConfig } = await import('./config.js');
      if ((await loadTeamConfig(config.repo.localPath))?.scripts?.postDeploy) {
        process.stderr.write(`teamai: scripts.postDeploy was not run offline; run \`teamai script run postDeploy\` in ${cwd} if this checkout needs it\n`);
      }
    }
    process.stdout.write(`teamai: ${cwd} is ready\n`);
    return 0;
  } finally {
    clearTimeout(watchdog);
  }
}
