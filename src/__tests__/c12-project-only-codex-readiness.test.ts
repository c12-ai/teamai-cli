/**
 * C12 fork: in project-only mode teamai writes no Codex hook file, because the
 * only project one (`.codex/hooks.json`) is committed (`projectOnlyToolPaths`).
 * The project commits its own SessionStart entry there instead, so the
 * instruction-channel check must read that file rather than report a missing
 * hooks file whose only suggested fix (`teamai hooks inject`) cannot work in
 * this mode, and must never write it.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fse from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelReadiness, committedSessionHookReadiness } from '../instruction-targets.js';
import { TeamaiConfigSchema, type LocalConfig } from '../types.js';

let tmp: string;
let home: string;
let project: string;
let config: LocalConfig;
const teamConfig = () => TeamaiConfigSchema.parse({ team: 'test', repo: 'https://example.invalid/x/team.git' });

/** A Claude-shaped Codex hooks file with one SessionStart command. */
function hooksFile(command: string): object {
  return {
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'python3 .codex/hooks/other.py' }] }],
      SessionStart: [{ hooks: [{ type: 'command', command, timeout: 15 }] }],
    },
  };
}

beforeEach(async () => {
  tmp = await fse.realpath(await fse.mkdtemp(path.join(os.tmpdir(), 'teamai-c12-codex-readiness-')));
  home = path.join(tmp, 'home');
  project = path.join(tmp, 'project');
  await fse.ensureDir(home);
  await fse.ensureDir(project);
  vi.stubEnv('HOME', home);
  config = {
    repo: { localPath: path.join(tmp, 'team'), remote: 'https://example.invalid/x/team.git' },
    username: 'm',
    additionalRoles: [],
    scope: 'project',
    projectRoot: project,
  } as unknown as LocalConfig;
});

/** Commit everything in `dir`, a fresh repository: the hooks file is the project's own then. */
function commit(dir: string): void {
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'ignore' }); };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'hooks');
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await fse.remove(tmp);
});

describe('channelReadiness codex-hooks in project-only mode (C12 fork)', () => {
  it.each([
    ['meta repo launcher', 'codex', './.tools/bin/teamai hook-dispatch session-start --tool codex'],
    ['nested repo launcher', 'codex', '[ -x ../.tools/bin/teamai ] && ../.tools/bin/teamai hook-dispatch session-start --tool codex || true'],
    ['launcher on a later line', 'codex', 'set -e\n./.tools/bin/teamai hook-dispatch session-start --tool codex'],
    ['another codex-family id', 'codex-internal', './.tools/bin/teamai hook-dispatch session-start --tool codex-internal'],
  ])('ready with a committed SessionStart entry (%s), and leaves the file as it was', async (_name, tool, command) => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    const dir = tool === 'codex' ? '.codex' : `.${tool}`;
    const file = path.join(project, dir, 'hooks.json');
    await fse.outputJson(file, hooksFile(command), { spaces: 2 });
    commit(project);
    const before = await fse.readFile(file, 'utf8');

    const channel = await channelReadiness(tool, 'codex-hooks', { teamConfig: teamConfig(), localConfig: config });

    expect(channel.ready).toBe(true);
    expect(await fse.readFile(file, 'utf8')).toBe(before);
  });

  // c12 fork: the project's committed file, run as a command on a new session.
  it.each([
    ['an untracked hooks file', './.tools/bin/teamai hook-dispatch session-start --tool codex', false],
    ['a command that only prints the text', 'echo ./.tools/bin/teamai hook-dispatch session-start --tool codex', true],
    ['a commented-out command', '# ./.tools/bin/teamai hook-dispatch session-start --tool codex', true],
    ['a launcher commented out on its own line', 'set -e\n# ./.tools/bin/teamai hook-dispatch session-start --tool codex\ntrue', true],
    ['a launcher behind a trailing comment', 'true # ./.tools/bin/teamai hook-dispatch session-start --tool codex', true],
  ])('not ready with %s', async (_name, command, committed) => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    await fse.outputJson(path.join(project, '.codex', 'hooks.json'), hooksFile(command));
    if (committed) commit(project);
    expect((await channelReadiness('codex', 'codex-hooks', { teamConfig: teamConfig(), localConfig: config })).ready).toBe(false);
  });

  it.each([
    ['no hooks file', undefined],
    ['no teamai SessionStart entry', 'python3 .codex/hooks/session.py'],
    ['an entry for another tool', './.tools/bin/teamai hook-dispatch session-start --tool codex-internal'],
  ])('not ready with %s, and the fix names the committed file instead of `teamai hooks inject`', async (_name, command) => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    const file = path.join(project, '.codex', 'hooks.json');
    if (command !== undefined) await fse.outputJson(file, hooksFile(command));

    const channel = await channelReadiness('codex', 'codex-hooks', { teamConfig: teamConfig(), localConfig: config });

    expect(channel.ready).toBe(false);
    expect(channel.fix).toContain(file);
    expect(channel.fix).toContain('teamai hook-dispatch session-start --tool codex');
    expect(channel.fix).not.toContain('teamai hooks inject');
    if (command === undefined) expect(await fse.pathExists(file)).toBe(false);
  });

  // c12 fork: `pull --prepare-checkout` exits 4 only for an absent hook (the repository
  // commits none); one that is there but cannot run is broken, like a malformed file.
  it.each([
    ['no hooks file', undefined, true, 'absent'],
    ['no teamai SessionStart entry', 'python3 .codex/hooks/session.py', true, 'absent'],
    ['an entry for another tool', './.tools/bin/teamai hook-dispatch session-start --tool codex-internal', true, 'absent'],
    ['an untracked hooks file', './.tools/bin/teamai hook-dispatch session-start --tool codex', false, 'absent'],
    ['a commented-out launcher', '# ./.tools/bin/teamai hook-dispatch session-start --tool codex', true, 'broken'],
    ['a launcher that only prints', 'echo ./.tools/bin/teamai hook-dispatch session-start --tool codex', true, 'broken'],
    ['a committed launcher', './.tools/bin/teamai hook-dispatch session-start --tool codex', true, 'ready'],
  ])('classifies %s', async (_name, command, committed, state) => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    if (command !== undefined) await fse.outputJson(path.join(project, '.codex', 'hooks.json'), hooksFile(command));
    if (command !== undefined && committed) commit(project);
    expect((await committedSessionHookReadiness('codex', { teamConfig: teamConfig(), localConfig: config })).state).toBe(state);
  });

  // Exit 4 is only for a repository that never committed the integration; a hook the
  // repository has or had, changed or invalid here, is broken (BIC-meta#874 review, round 3).
  it.each([
    ['deleted from the working tree', async (file: string) => { await fse.remove(file); }],
    ['edited in the working tree', async (file: string) => { await fse.outputJson(file, { hooks: {} }); }],
  ])('classifies a committed launcher %s as broken', async (_name, change) => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    const file = path.join(project, '.codex', 'hooks.json');
    await fse.outputJson(file, hooksFile('./.tools/bin/teamai hook-dispatch session-start --tool codex'));
    commit(project);
    await change(file);
    expect((await committedSessionHookReadiness('codex', { teamConfig: teamConfig(), localConfig: config })).state).toBe('broken');
  });

  it('classifies a committed SessionStart that is not a list of groups as broken', async () => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    await fse.outputJson(path.join(project, '.codex', 'hooks.json'), { hooks: { SessionStart: false } });
    commit(project);
    expect((await committedSessionHookReadiness('codex', { teamConfig: teamConfig(), localConfig: config })).state).toBe('broken');
  });

  it('classifies a launcher the repository committed and later removed as broken', async () => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    const file = path.join(project, '.codex', 'hooks.json');
    await fse.outputJson(file, hooksFile('./.tools/bin/teamai hook-dispatch session-start --tool codex'));
    commit(project);
    await fse.outputJson(file, hooksFile('python3 .codex/hooks/session.py'));
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'drop teamai'], { cwd: project, stdio: 'ignore' });
    expect((await committedSessionHookReadiness('codex', { teamConfig: teamConfig(), localConfig: config })).state).toBe('broken');
  });

  it('classifies a committed hooks file that is not valid JSON as broken', async () => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');
    await fse.outputFile(path.join(project, '.codex', 'hooks.json'), '{"hooks": {"SessionStart": [\n');
    commit(project);
    expect((await committedSessionHookReadiness('codex', { teamConfig: teamConfig(), localConfig: config })).state).toBe('broken');
  });

  it('outside project-only mode, checks the HOME hooks file teamai writes, as upstream does', async () => {
    await fse.outputJson(path.join(project, '.codex', 'hooks.json'),
      hooksFile('./.tools/bin/teamai hook-dispatch session-start --tool codex'));

    const channel = await channelReadiness('codex', 'codex-hooks', { teamConfig: teamConfig(), localConfig: config });

    expect(channel.ready).toBe(false);
    expect(channel.fix).toContain(path.join(home, '.codex', 'hooks.json'));
    expect(channel.fix).toContain('teamai hooks inject');
  });
});
