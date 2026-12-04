/**
 * `teamai pull --prepare-checkout` (c12 fork): prepare a checkout before an
 * agent starts in it, and say whether it is ready. Project-only mode installs
 * no git hook, so the project's own worktree setup calls this instead.
 *
 * It delivers from the team clone as last fetched (no network, no credential
 * helper), under one deadline, then checks the checkout's delivery record
 * against the disk. Exit 0 means ready; exit 3 names why not.
 */
import path from 'node:path';
import fse from 'fs-extra';
import type { LocalConfig } from './types.js';

export const NOT_READY_EXIT_CODE = 3;
const DEFAULT_DEADLINE_MS = 90_000;

export type Readiness = { ready: true } | { ready: false; reason: string };

/**
 * Whether the checkout of `config` holds a complete delivery: a record that
 * lists files, from the team clone's current revision, for every enabled
 * tool, each file on disk with the bytes recorded; and, for Codex in
 * project-only mode, the committed hook that hands it the team's rules.
 */
export async function checkoutReadiness(config: LocalConfig): Promise<Readiness> {
  const { deliveringCheckoutRecord } = await import('./pull.js');
  const record = await deliveringCheckoutRecord(config);
  if (!record) return { ready: false, reason: 'no delivery record' };
  const delivered = Object.entries(record.delivered ?? {});
  if (delivered.length === 0) return { ready: false, reason: 'the delivery record lists no files' };
  const { createGit } = await import('./utils/git.js');
  const head = (await createGit(config.repo.localPath).revparse(['HEAD']).catch(() => '')).trim();
  if (!record.rev || !head.startsWith(record.rev)) return { ready: false, reason: 'the delivery is older than the team clone' };

  const { isAgentExcluded } = await import('./types.js');
  const enabled = (config.enabledAgents ?? record.targets).filter((tool) => !isAgentExcluded(config, tool));
  const missingTools = enabled.filter((tool) => !record.targets.includes(tool));
  if (missingTools.length > 0) return { ready: false, reason: `nothing delivered for ${missingTools.join(', ')}` };

  const { fileHash } = await import('./utils/fs.js');
  let missing = 0;
  let differ = 0;
  for (const [file, hash] of delivered) {
    const stat = await fse.lstat(file).catch(() => null);
    if (!stat?.isFile()) missing++;
    else if (await fileHash(file) !== hash) differ++;
  }
  if (missing + differ > 0) return { ready: false, reason: `not-ready: ${missing} missing, ${differ} differ` };

  const { isProjectOnly } = await import('./types.js');
  if (enabled.includes('codex') && isProjectOnly(config)) {
    const { loadTeamConfig } = await import('./config.js');
    const { committedSessionHookReadiness } = await import('./instruction-targets.js');
    const teamConfig = await loadTeamConfig(config.repo.localPath);
    if (teamConfig && !(await committedSessionHookReadiness('codex', { teamConfig, localConfig: config })).ready) {
      return { ready: false, reason: 'Codex has no committed teamai SessionStart hook' };
    }
  }
  return { ready: true };
}

/**
 * Deliver into the checkout at `cwd` from the local team clone, repairing an
 * incomplete record with a forced local sync, and report readiness. Never
 * fetches; a team `scripts.postDeploy` is not run here (it can reach the
 * network and has no deadline): the line printed names the command for it.
 * At the deadline the process stops writing and exits with the reason.
 */
export async function prepareCheckoutChecked(options: { cwd?: string; deadlineMs?: number } = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const notReady = (reason: string): number => {
    process.stderr.write(`teamai: ${cwd} is not ready: ${reason}\n`);
    return NOT_READY_EXIT_CODE;
  };
  // A deadline the work cannot stretch: the process ends here, so nothing is written after it.
  // The exit sweep releases any lock this process holds (#1027).
  let lockPath: string | undefined;
  const watchdog = setTimeout(() => {
    void (async () => {
      const { lockState } = await import('./update.js');
      const held = lockPath !== undefined && await lockState(lockPath).catch(() => 'missing') === 'live';
      process.stderr.write(`teamai: ${cwd} is not ready: ${held ? 'lock-held (another teamai pull or push is running)' : 'deadline'} (${Math.round(deadlineMs / 1000)}s)\n`);
      process.exit(NOT_READY_EXIT_CODE);
    })();
  }, deadlineMs);
  try {
    const { detectProjectConfig, loadTeamConfig } = await import('./config.js');
    const config = await detectProjectConfig(cwd);
    if (!config || config.scope !== 'project') return notReady('not-a-project-checkout');
    if (!await fse.pathExists(path.join(config.repo.localPath, '.git'))) return notReady('no-team-clone (run teamai init or ichor team)');
    const { getDataHome, SYNC_LOCK_FILENAME } = await import('./types.js');
    lockPath = path.join(getDataHome(config), SYNC_LOCK_FILENAME);

    // Offline: no fetch, and no credential helper even if something tries.
    process.env.GIT_TERMINAL_PROMPT = '0';
    const offline = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' };
    Object.assign(process.env, offline);

    const { createProjectToolRoots } = await import('./project-agent-root.js');
    await createProjectToolRoots({ cwd }).catch(() => undefined);
    const { pull } = await import('./pull.js');
    // inline + localOnly: the team clone as last fetched, never a fetch. The
    // watchdog bounds the inline lock wait (up to 60 s) with everything else.
    const deliver = (force: boolean): Promise<void> => pull({ silent: true, inline: true, localOnly: true, ...(force ? { force: true } : {}) });

    await deliver(false);
    let readiness = await checkoutReadiness(config);
    // A record left incomplete (a file deleted, an edit, a tool added) is repaired by a full local sync.
    if (!readiness.ready) {
      await deliver(true);
      readiness = await checkoutReadiness(config);
    }
    if (!readiness.ready) {
      const { lockState } = await import('./update.js');
      if (await lockState(lockPath) === 'live') return notReady('lock-held (another teamai pull or push is running)');
      return notReady(readiness.reason);
    }
    const teamConfig = await loadTeamConfig(config.repo.localPath);
    if (teamConfig?.scripts?.postDeploy) {
      process.stderr.write(`teamai: scripts.postDeploy was not run offline; run \`teamai script run postDeploy\` in ${cwd} if this checkout needs it\n`);
    }
    process.stdout.write(`teamai: ${cwd} is ready\n`);
    return 0;
  } finally {
    clearTimeout(watchdog);
  }
}
