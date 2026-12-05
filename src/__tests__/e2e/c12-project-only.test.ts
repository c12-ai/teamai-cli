/**
 * E2E (C12 fork): project-only mode (`TEAMAI_PROJECT_ONLY=1`, project scope).
 * A checkout shared through a container, whose HOME belongs to the host user,
 * gets every teamai file inside the project and untracked: hooks (built-in and
 * team) in `.claude/settings.local.json`, nothing in HOME's `.claude`/`.codex`,
 * no git hook, and no write to a file the project commits (Codex's
 * `.codex/config.toml` and `.codex/hooks.json`). Without the variable the
 * upstream behaviour stays: hooks in HOME, a git hook in the project.
 *
 * The team remote is https://github.com/acme/team, rewritten by git's
 * `insteadOf` to a local bare repo (`--provider git`). No network.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'index.js');

const TEAM_URL = 'https://github.com/acme/team';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'TeamAI CI',
  GIT_AUTHOR_EMAIL: 'ci@teamai.test',
  GIT_COMMITTER_NAME: 'TeamAI CI',
  GIT_COMMITTER_EMAIL: 'ci@teamai.test',
};

const TEAM_SKILL = '---\nname: team-skill\ndescription: team skill fixture\n---\n\n# team-skill\n';

// What the project commits in its agent dirs, as a Trellis checkout does.
const COMMITTED = {
  '.claude/settings.json': '{\n  "hooks": {\n    "SessionStart": [{ "hooks": [{ "type": "command", "command": "python3 .claude/hooks/session-start.py" }] }]\n  }\n}\n',
  '.claude/rules/project-rule.md': '# Project rule\n',
  '.codex/config.toml': '[agents]\nmax_depth = 1\n',
  '.codex/hooks.json': '{\n  "hooks": {}\n}\n',
  // The team's skill, committed under .agents and linked from .claude below.
  '.agents/skills/team-skill/SKILL.md': TEAM_SKILL,
};

let sandbox: string;
let remote: string;
let binDir: string;
let home: string;
let project: string;

function git(args: string[], cwd: string, extraEnv: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, ...extraEnv } }).trim();
}

function writeFile(root: string, relativePath: string, content: string): void {
  const file = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function read(root: string, relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

/** sha256 of every file under `dir`, by relative path. */
function hashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return out;
}

function cliEnv(projectOnly: boolean): Record<string, string | undefined> {
  return {
    ...GIT_ENV,
    HOME: home,
    USERPROFILE: home,
    // No codex on PATH: the upstream path would otherwise start it to trust hooks.
    PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    FORCE_COLOR: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    TEAMAI_NPM_REGISTRY: 'http://127.0.0.1:9',
    ...(projectOnly ? { TEAMAI_PROJECT_ONLY: '1' } : {}),
  };
}

function runCLI(args: string[], projectOnly: boolean): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [CLI, ...args], { cwd: project, env: cliEnv(projectOnly), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { output += d.toString(); });
    child.on('close', (code) => resolve({ code, output }));
  });
}

/**
 * Start the CLI under a parent that never reaps it (python's Popen without
 * wait), as a caller that drains its output may: once killed, the CLI stays a
 * zombie. Resolves with the CLI's pid and a way to end the parent.
 */
function startUnreaped(args: string[]): Promise<{ pid: number; stop: () => void }> {
  const parent = spawn('python3', ['-c', 'import subprocess,sys,time\np=subprocess.Popen(sys.argv[1:])\nprint(p.pid,flush=True)\ntime.sleep(120)', process.execPath, CLI, ...args], {
    cwd: project, env: cliEnv(true), stdio: ['ignore', 'pipe', 'ignore'],
  });
  return new Promise((resolve, reject) => {
    parent.stdout.once('data', (d: Buffer) => resolve({ pid: Number(d.toString().trim()), stop: () => parent.kill('SIGKILL') }));
    parent.once('error', reject);
  });
}

const liveOf = (pids: number[]): number[] => pids.filter((pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
});

const waitFor = async (check: () => boolean, ms: number): Promise<boolean> => {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  return check();
};

const INIT = ['init', TEAM_URL, '--provider', 'git', '--scope', 'project', '--role', 'dev', '--agent', 'claude,codex', '--force'];

function gitHookInstalled(): boolean {
  const scripts = ['post-checkout', 'post-merge', 'post-rewrite']
    .some((event) => fs.existsSync(path.join(project, '.git', 'hooks', event))
      && read(project, `.git/hooks/${event}`).includes('teamai'));
  let config = '';
  try {
    config = git(['config', '--local', '--get-regexp', '^hook\\.teamai'], project);
  } catch {
    // exit 1: no such section
  }
  return scripts || config !== '';
}

describe.skipIf(process.platform === 'win32')('project-only mode (C12 fork)', () => {
  beforeAll(() => {
    if (!fs.existsSync(CLI)) throw new Error(`CLI binary not found at ${CLI}. Run "npm run build" first.`);
    sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-c12-project-only-')));
    remote = path.join(sandbox, 'team.git');
    binDir = path.join(sandbox, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'teamai'), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
    // A team MCP server needs its command on PATH.
    fs.writeFileSync(path.join(binDir, 'team-mcp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const seed = path.join(sandbox, 'seed');
    writeFile(seed, 'teamai.yaml', [
      'team: project-only-e2e',
      `repo: ${TEAM_URL}`,
      'provider: git',
      'autoUpdate: false',
      'sharing:',
      '  hooks:',
      '    autoApply: true',
      '  mcp:',
      '    autoApply: true',
      '    allowedCommands: [team-mcp]',
      '',
    ].join('\n'));
    writeFile(seed, 'skills/team-skill/SKILL.md', TEAM_SKILL);
    writeFile(seed, 'rules/team-rule.md', '# Team rule\n');
    writeFile(seed, 'agents/team-agent.md', '---\nname: team-agent\ndescription: team agent fixture\n---\nTeam agent.\n');
    writeFile(seed, 'hooks/hooks.yaml', [
      'hooks:',
      '  - id: team-prompt-hook',
      '    description: Team prompt hook',
      '    event: UserPromptSubmit',
      '    command: team-prompt-hook',
      '    tools: [claude, codex]',
      '',
    ].join('\n'));
    writeFile(seed, 'mcp/mcp.yaml', [
      'servers:',
      '  - name: team-mcp',
      '    transport: stdio',
      '    command: team-mcp',
      '    requires: [team-mcp]',
      '    tools: [claude, codex]',
      '',
    ].join('\n'));
    git(['init', '-q', '-b', 'main'], seed);
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'seed'], seed);
    git(['clone', '-q', '--bare', seed, remote], sandbox);
  });

  beforeEach(() => {
    const run = Math.random().toString(36).slice(2);
    home = path.join(sandbox, `home-${run}`);
    project = path.join(sandbox, `project-${run}`);
    // The host user's own agent config, which must stay as it is.
    writeFile(home, '.claude/settings.json', '{\n  "hooks": {}\n}\n');
    writeFile(home, '.codex/config.toml', 'model = "fixture"\n');
    git(['config', '--global', `url.${remote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${remote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    for (const [file, content] of Object.entries(COMMITTED)) writeFile(project, file, content);
    fs.mkdirSync(path.join(project, '.claude/skills'), { recursive: true });
    fs.symlinkSync('../../.agents/skills/team-skill', path.join(project, '.claude/skills/team-skill'));
    // A committed dangling link where the team agent would land.
    fs.mkdirSync(path.join(project, '.claude/agents'), { recursive: true });
    fs.symlinkSync('../../no-such-agent.md', path.join(project, '.claude/agents/team-agent.md'));
    git(['init', '-q', '-b', 'main'], project);
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'project'], project);
  });

  afterAll(() => {
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps every write in the project, untracked, and HOME agent config untouched', async () => {
    const homeAgents = { ...hashes(path.join(home, '.claude')), ...hashes(path.join(home, '.codex')) };

    const init = await runCLI(INIT, true);
    expect(init.code, init.output).toBe(0);
    const pull = await runCLI(['pull'], true);
    expect(pull.code, pull.output).toBe(0);

    // HOME: the host's agent dirs are byte-for-byte unchanged, nothing added.
    expect({ ...hashes(path.join(home, '.claude')), ...hashes(path.join(home, '.codex')) }).toEqual(homeAgents);
    // Project: the team version replaces the same-named committed agent
    // symlink (even dangling), named in a warning. A committed skill is the
    // repository's (c12 fork): its link stays, with one warning. Nothing tracked changes.
    // Only the agent link changes: agents keep fork rule 1.
    expect(git(['status', '--porcelain', '--untracked-files=no'], project), pull.output).toBe('T .claude/agents/team-agent.md');
    expect(fs.lstatSync(path.join(project, '.claude/skills/team-skill')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(project, '.claude/agents/team-agent.md')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(project, 'no-such-agent.md'))).toBe(false);
    expect(read(project, '.agents/skills/team-skill/SKILL.md')).toBe(TEAM_SKILL);
    expect(init.output + pull.output).toMatch(/Replaced \S*\.claude\/agents\/team-agent\.md \(a symlink\)/);
    expect(init.output + pull.output).toMatch(/Kept \S*\.claude\/skills\/team-skill: this repository tracks a skill named team-skill/);
    for (const [file, content] of Object.entries(COMMITTED)) expect(read(project, file)).toBe(content);

    // Built-in and team hooks: in Claude's untracked project settings file.
    const local = read(project, '.claude/settings.local.json');
    expect(local).toMatch(/teamai hook-dispatch session-start --tool claude/);
    expect(local).toMatch(/team-prompt-hook/);
    // MCP: Claude's untracked .mcp.json; Codex's committed config.toml skipped.
    expect(JSON.parse(read(project, '.mcp.json')).mcpServers['team-mcp']).toBeDefined();
    // Delivered resources.
    expect(fs.existsSync(path.join(project, '.claude/rules/team-rule.md'))).toBe(true);
    expect(fs.existsSync(path.join(project, '.claude/agents/team-agent.md'))).toBe(true);
    // No git hook.
    expect(gitHookInstalled()).toBe(false);

    const doctor = await runCLI(['doctor'], true);
    expect(doctor.output).not.toMatch(/Git hook syncs/);
    // Said, not skipped: a new linked worktree waits for its first session start.
    expect(doctor.output).toMatch(/No git hook in project-only mode/);
  }, 180_000);

  it('gives Codex and Antigravity one copy in .agents/skills, and never writes a skill the repository tracks', async () => {
    // A second team skill the project does not commit, so both cases show.
    const seed = path.join(sandbox, `seed-agy-${path.basename(project)}`);
    const agyRemote = path.join(sandbox, `team-agy-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    writeFile(seed, 'skills/shared-skill/SKILL.md', '---\nname: shared-skill\ndescription: shared fixture\n---\nShared.\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'shared skill'], seed);
    git(['clone', '-q', '--bare', seed, agyRemote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${agyRemote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${agyRemote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    // The project also tracks a link and a file deleted from the work tree, under team names.
    writeFile(seed, 'skills/linked-skill/SKILL.md', '---\nname: linked-skill\ndescription: d\n---\nTeam.\n');
    writeFile(seed, 'skills/indexed-skill/SKILL.md', '---\nname: indexed-skill\ndescription: d\n---\nTeam.\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'more'], seed);
    git(['push', '-q', agyRemote, 'HEAD:main'], seed);
    fs.symlinkSync('team-skill', path.join(project, '.agents/skills/linked-skill'));
    writeFile(project, '.agents/skills/indexed-skill/SKILL.md', 'Repo copy.\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'more project skills'], project);
    fs.rmSync(path.join(project, '.agents/skills/indexed-skill'), { recursive: true });
    const before = git(['status', '--porcelain'], project);
    const homeAgents = hashes(home);

    const init = await runCLI([...INIT.slice(0, -2), 'claude,codex,agy', '--force'], true);
    expect(init.code, init.output).toBe(0);
    const pull = await runCLI(['pull', '--force'], true);
    expect(pull.code, pull.output).toBe(0);

    // One shared copy: Antigravity and Codex read .agents/skills; Codex has no second one.
    expect(fs.existsSync(path.join(project, '.agents/skills/shared-skill/SKILL.md')), pull.output).toBe(true);
    expect(fs.existsSync(path.join(project, '.codex/skills/shared-skill'))).toBe(false);
    // Tracked names: the repository's entries stay as they were, Codex gets no fallback copy.
    expect(read(project, '.agents/skills/team-skill/SKILL.md')).toBe(TEAM_SKILL);
    expect(fs.lstatSync(path.join(project, '.agents/skills/linked-skill')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(project, '.agents/skills/indexed-skill'))).toBe(false);
    for (const name of ['team-skill', 'linked-skill', 'indexed-skill']) {
      expect(fs.existsSync(path.join(project, '.codex/skills', name)), name).toBe(false);
      expect(init.output + pull.output).toMatch(new RegExp(`Kept \\S*\\.agents/skills/${name}: this repository tracks a skill named ${name}`));
    }
    const skillStatus = (): string => git(['status', '--porcelain'], project).split('\n').filter((line) => line.includes('/skills/')).join('\n');
    expect(skillStatus()).toBe(before.split('\n').filter((line) => line.includes('/skills/')).join('\n'));
    // No churn (c12 fork): two more full syncs write nothing; a deleted file comes back.
    const stamps = (): string[] => ['.agents/skills/shared-skill/SKILL.md', '.claude/skills/shared-skill/SKILL.md', '.agents/skills/teamai/SKILL.md']
      .map((file) => { const st = fs.statSync(path.join(project, file)); return `${file} ${st.ino} ${st.mtimeMs}`; });
    const stamped = stamps();
    for (let i = 0; i < 2; i++) expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    expect(stamps()).toEqual(stamped);
    fs.rmSync(path.join(project, '.agents/skills/shared-skill/SKILL.md'));
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    expect(read(project, '.agents/skills/shared-skill/SKILL.md')).toMatch(/Shared\./);
    // Nothing in HOME: no ~/.gemini, no ~/.agents.
    expect(fs.existsSync(path.join(home, '.gemini'))).toBe(false);
    expect(hashes(home)).toEqual(expect.objectContaining(homeAgents));
    expect(Object.keys(hashes(home)).some((file) => file.startsWith('.agents') || file.startsWith('.gemini'))).toBe(false);
  }, 240_000);

  it('removes only the files teamai delivered: a member\'s added files survive a team removal and the move to .agents/skills', async () => {
    const seed = path.join(sandbox, `seed-f4b-${path.basename(project)}`);
    const f4bRemote = path.join(sandbox, `team-f4b-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    for (const name of ['alpha', 'beta', 'gamma']) {
      writeFile(seed, `skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: d\n---\nTeam ${name}.\n`);
      writeFile(seed, `skills/${name}/ref/r.md`, `ref ${name}\n`);
    }
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'three skills'], seed);
    git(['clone', '-q', '--bare', seed, f4bRemote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${f4bRemote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${f4bRemote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });

    // An earlier delivery: Codex's copies in .codex/skills.
    expect((await runCLI(INIT, true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    expect(fs.existsSync(path.join(project, '.codex/skills/alpha/SKILL.md'))).toBe(true);
    // The member adds files (one nested) to Codex's alpha, edits Codex's beta, and adds to Claude's gamma.
    const memberFiles = {
      '.codex/skills/alpha/notes.md': 'member notes\n',
      '.codex/skills/alpha/ref/deep/mine.md': 'member nested\n',
      // Under a name directory comparisons skip (Codex review of PR 20).
      '.codex/skills/alpha/node_modules/local-notes.txt': 'member under an ignored name\n',
      '.claude/skills/gamma/mine.md': 'member gamma\n',
    };
    for (const [file, content] of Object.entries(memberFiles)) writeFile(project, file, content);
    fs.appendFileSync(path.join(project, '.codex/skills/beta/SKILL.md'), 'EDITED\n');
    fs.appendFileSync(path.join(project, '.claude/skills/gamma/ref/r.md'), 'EDITED\n');
    // The team removes gamma.
    fs.rmSync(path.join(seed, 'skills/gamma'), { recursive: true });
    writeFile(seed, 'skills/.removed', 'gamma\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'drop gamma'], seed);
    git(['push', '-q', f4bRemote, 'HEAD:main'], seed);

    // Antigravity is enabled: Codex's copies move to the shared .agents/skills.
    const init = await runCLI([...INIT.slice(0, -2), 'agy', '--force'], true);
    expect(init.code, init.output).toBe(0);
    const pull = await runCLI(['pull', '--force'], true);
    expect(pull.code, pull.output).toBe(0);
    const output = init.output + pull.output;

    // The member's files stay byte for byte; only delivered files went, and only emptied folders.
    for (const [file, content] of Object.entries(memberFiles)) expect(read(project, file), file).toBe(content);
    expect(fs.existsSync(path.join(project, '.codex/skills/alpha/SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.codex/skills/alpha/ref/r.md'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.claude/skills/gamma/SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.claude/skills/gamma/ref'))).toBe(false);
    // A delivered file the member edited goes with a warning (fork rule 1), with the record's proof.
    expect(fs.existsSync(path.join(project, '.codex/skills/beta'))).toBe(false);
    expect(output).toMatch(/Removed \S*\.codex\/skills\/beta: the team version is in \S*\.agents\/skills\/beta now \(local edits discarded\)/);
    expect(output).toMatch(/Removed \S*\.claude\/skills\/gamma: no longer in the team repo \(local edits discarded\)/);
    expect(output).toMatch(/Kept 3 files in \S*\.codex\/skills\/alpha that are not teamai's/);
    expect(read(project, '.agents/skills/beta/SKILL.md')).toMatch(/Team beta\./);
  }, 240_000);

  it('prepares a new linked worktree offline with pull --prepare-checkout, and says why when it is not ready', async () => {
    writeFile(project, '.codex/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"teamai hook-dispatch session-start --tool codex"}]}]}}\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'codex hook'], project);
    expect((await runCLI(INIT, true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    // Offline from here: the team remote is unreachable.
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    const worktree = path.join(sandbox, `wt-${path.basename(project)}`);
    git(['worktree', 'add', '-q', worktree, '-b', `wt-${path.basename(project)}`], project);
    const prepare = (args: string[] = []): Promise<{ code: number | null; output: string }> => {
      const saved = project;
      project = worktree;
      return runCLI(['pull', '--prepare-checkout', ...args], true).finally(() => { project = saved; });
    };

    const first = await prepare();
    expect(first.code, first.output).toBe(0);
    expect(first.output).toMatch(/is ready/);
    expect(fs.existsSync(path.join(worktree, '.claude/rules/team-rule.md'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, '.claude/agents/team-agent.md'))).toBe(true);
    // A deleted delivered file makes the checkout not ready; the next run repairs it.
    fs.rmSync(path.join(worktree, '.claude/rules/team-rule.md'));
    const repaired = await prepare();
    expect(repaired.code, repaired.output).toBe(0);
    expect(fs.existsSync(path.join(worktree, '.claude/rules/team-rule.md'))).toBe(true);
    // A delivered rule gone from disk and from the record is still expected (Codex review of PR 20).
    const stateFile = fs.readdirSync(path.join(home, '.teamai/projects')).map((slug) => path.join(home, '.teamai/projects', slug, 'state.json')).find((file) => fs.existsSync(file) && read(path.dirname(file), 'state.json').includes(worktree))!;
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const ruleFile = path.join(worktree, '.claude/rules/team-rule.md');
    for (const record of Object.values(state.lastPullByWorkspace) as Array<{ delivered?: Record<string, string> }>) delete record.delivered?.[ruleFile];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    fs.rmSync(ruleFile);
    const unrecorded = await prepare();
    expect(unrecorded.code, unrecorded.output).toBe(0);
    expect(fs.existsSync(ruleFile)).toBe(true);
    // An emptied agent and an emptied record are not ready; a run repairs both (Codex review of PR 20, round 2).
    const agentFile = path.join(worktree, '.claude/agents/team-agent.md');
    fs.writeFileSync(agentFile, '');
    const emptyAgent = await prepare();
    expect(emptyAgent.code, emptyAgent.output).toBe(0);
    expect(read(worktree, '.claude/agents/team-agent.md').length).toBeGreaterThan(0);
    const emptied = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const record of Object.values(emptied.lastPullByWorkspace) as Array<{ root?: string; delivered?: Record<string, string>; targets?: string[] }>) {
      if (record.root === worktree) { record.delivered = {}; record.targets = []; }
    }
    fs.writeFileSync(stateFile, JSON.stringify(emptied));
    const reRecorded = await prepare();
    expect(reRecorded.code, reRecorded.output).toBe(0);
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const own = (Object.values(after.lastPullByWorkspace) as Array<{ root?: string; delivered?: Record<string, string> }>).find((record) => record.root === worktree);
    expect(Object.keys(own?.delivered ?? {}).length).toBeGreaterThan(0);
    // Codex without its committed SessionStart hook is not ready, and the reason says so.
    writeFile(worktree, '.codex/hooks.json', '{"hooks":{}}\n');
    git(['add', '-A'], worktree);
    git(['commit', '-q', '-m', 'drop codex hook'], worktree);
    // A hook the repository committed and then dropped is broken, not an integration never set up.
    const noHook = await prepare(['--deadline', '30']);
    expect(noHook.code, noHook.output).toBe(3);
    expect(noHook.output).toMatch(/never runs the teamai SessionStart hook on startup/);
  }, 240_000);

  it('keeps a recorded shared skill teamai\'s with a member note beside it, honours a tracked built-in skill folder, and retires an unrecorded legacy copy file by file', async () => {
    const seed = path.join(sandbox, `seed-r2-${path.basename(project)}`);
    const r2Remote = path.join(sandbox, `team-r2-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    writeFile(seed, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: d\n---\nTeam alpha.\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'alpha'], seed);
    git(['clone', '-q', '--bare', seed, r2Remote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${r2Remote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${r2Remote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    // The project tracks a note inside the built-in teamai skill's shared folder.
    writeFile(project, '.agents/skills/teamai/NOTE.md', 'Ours.\n');
    writeFile(project, '.codex/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"teamai hook-dispatch session-start --tool codex"}]}]}}\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'tracked note'], project);

    // An older delivery to Codex's own folder, then its record lost, with a member note added.
    expect((await runCLI(INIT, true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    expect(fs.existsSync(path.join(project, '.codex/skills/alpha/SKILL.md'))).toBe(true);
    writeFile(project, '.codex/skills/alpha/notes.md', 'member notes\n');
    const stateFile = fs.readdirSync(path.join(home, '.teamai/projects')).map((slug) => path.join(home, '.teamai/projects', slug, 'state.json')).find((file) => fs.existsSync(file))!;
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const record of Object.values(state.lastPullByWorkspace) as Array<{ delivered?: Record<string, string> }>) {
      for (const file of Object.keys(record.delivered ?? {})) if (file.includes('/.codex/skills/alpha/')) delete record.delivered![file];
    }
    fs.writeFileSync(stateFile, JSON.stringify(state));

    const init = await runCLI([...INIT.slice(0, -2), 'agy', '--force'], true);
    expect(init.code, init.output).toBe(0);
    const pull = await runCLI(['pull', '--force'], true);
    expect(pull.code, pull.output).toBe(0);
    // Legacy copy: the team's unchanged file went on the history's proof, the note stayed.
    expect(fs.existsSync(path.join(project, '.codex/skills/alpha/SKILL.md')), pull.output).toBe(false);
    expect(read(project, '.codex/skills/alpha/notes.md')).toBe('member notes\n');
    // Tracked built-in folder: no stub written into it, and none in Codex's own folder either.
    expect(fs.existsSync(path.join(project, '.agents/skills/teamai/SKILL.md'))).toBe(false);
    expect(fs.existsSync(path.join(project, '.codex/skills/teamai/SKILL.md'))).toBe(false);
    // A member's note in the recorded shared copy keeps it teamai's: the checkout is ready.
    writeFile(project, '.agents/skills/alpha/my-note.md', 'Mine.\n');
    const ready = await runCLI(['pull', '--prepare-checkout'], true);
    expect(ready.code, ready.output).toBe(0);
    expect(read(project, '.agents/skills/alpha/my-note.md')).toBe('Mine.\n');
  }, 240_000);

  it('prepares only a complete checkout: a pending exclude, a partial record and a commented-out Codex launcher; its deadline ends slow git children', async () => {
    const seed = path.join(sandbox, `seed-r3-${path.basename(project)}`);
    const r3Remote = path.join(sandbox, `team-r3-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    writeFile(seed, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: d\n---\nTeam alpha.\n');
    writeFile(seed, 'skills/alpha/reference.txt', 'Team reference.\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'alpha'], seed);
    git(['clone', '-q', '--bare', seed, r3Remote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${r3Remote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${r3Remote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    writeFile(project, '.codex/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"teamai hook-dispatch session-start --tool codex"}]}]}}\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'codex hook'], project);
    expect((await runCLI([...INIT.slice(0, -2), 'claude,codex,agy', '--force'], true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    const prepare = (args: string[] = []) => runCLI(['pull', '--prepare-checkout', ...args], true);
    const stateFile = fs.readdirSync(path.join(home, '.teamai/projects')).map((slug) => path.join(home, '.teamai/projects', slug, 'state.json')).find((file) => fs.existsSync(file))!;
    const records = (): Array<{ root?: string; delivered?: Record<string, string> }> => Object.values(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastPullByWorkspace);
    const reference = path.join(project, '.agents/skills/alpha/reference.txt');

    // One team file off the record, its bytes current: the record is repaired.
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const record of Object.values(state.lastPullByWorkspace) as Array<{ delivered?: Record<string, string> }>) delete record.delivered?.[reference];
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const partial = await prepare();
    expect(partial.code, partial.output).toBe(0);
    expect(records().some((record) => record.delivered?.[reference] !== undefined)).toBe(true);

    // An exclude waits for its full sync: preparation runs it, the member's note stays.
    writeFile(project, '.agents/skills/alpha/my-note.md', 'Mine.\n');
    expect((await runCLI(['skill', 'exclude', 'add', 'alpha'], true)).code).toBe(0);
    const excluded = await prepare();
    expect(excluded.code, excluded.output).toBe(0);
    expect(fs.existsSync(path.join(project, '.agents/skills/alpha/SKILL.md')), excluded.output).toBe(false);
    expect(fs.existsSync(reference)).toBe(false);
    expect(read(project, '.agents/skills/alpha/my-note.md')).toBe('Mine.\n');

    // A launcher commented out on its own line of a multi-line command does not run.
    writeFile(project, '.codex/hooks.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'set -e\n# teamai hook-dispatch session-start --tool codex\ntrue' }] }] } }));
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'disabled codex hook'], project);
    // It names the dispatch but never runs it: a broken hook, not one the project never set up (exit 3, not 4).
    const commented = await prepare(['--deadline', '30']);
    expect(commented.code, commented.output).toBe(3);
    expect(commented.output).toMatch(/not ready: the Codex hooks file the repository commits .* never runs the teamai SessionStart hook/);
    // So is a committed hooks file that is not JSON.
    writeFile(project, '.codex/hooks.json', '{"hooks": {"SessionStart": [\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'malformed codex hook'], project);
    const malformed = await prepare(['--deadline', '30']);
    expect(malformed.code, malformed.output).toBe(3);

    // A git that hangs: the deadline holds, and no git child outlives the command.
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const marks = path.join(sandbox, `git-pids-${path.basename(project)}`);
    fs.writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\necho $$ >> "${marks}"\nsleep 30\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    try {
      const started = Date.now();
      const slow = await prepare(['--deadline', '2']);
      expect(slow.code, slow.output).toBe(3);
      expect(slow.output).toMatch(/not ready: deadline \(2s\)/);
      expect(Date.now() - started).toBeLessThan(6_000);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const pids = fs.existsSync(marks) ? fs.readFileSync(marks, 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
      const alive = pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      expect(alive).toEqual([]);

      // The supervisor killed, and left unreaped, while its child waits in a synchronous git probe: the group ends anyway.
      fs.rmSync(marks, { force: true });
      const run = await startUnreaped(['pull', '--prepare-checkout', '--deadline', '60']);
      try {
        expect(await waitFor(() => fs.existsSync(marks), 20_000)).toBe(true);
        process.kill(run.pid, 'SIGKILL');
        const gits = () => fs.readFileSync(marks, 'utf8').trim().split('\n').filter(Boolean).map(Number);
        expect(await waitFor(() => liveOf(gits()).length === 0, 1_500), String(liveOf(gits()))).toBe(true);
      } finally {
        run.stop();
      }
    } finally {
      fs.rmSync(path.join(binDir, 'git'), { force: true });
    }
  }, 240_000);

  it('keeps an edited skill whole across pulls when it is no longer selected, retires a removed one file by file, repairs wrong hashes, and releases the lock of a preparation it ends', async () => {
    const seed = path.join(sandbox, `seed-r4-${path.basename(project)}`);
    const r4Remote = path.join(sandbox, `team-r4-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    for (const name of ['alpha', 'beta']) {
      writeFile(seed, `skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: d\n---\nTeam ${name}.\n`);
      writeFile(seed, `skills/${name}/reference.txt`, `Team ${name} reference.\n`);
    }
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'alpha beta'], seed);
    git(['clone', '-q', '--bare', seed, r4Remote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${r4Remote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${r4Remote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    writeFile(project, '.codex/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"teamai hook-dispatch session-start --tool codex"}]}]}}\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'codex hook'], project);
    expect((await runCLI([...INIT.slice(0, -2), 'claude,codex,agy', '--force'], true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    const stateFile = fs.readdirSync(path.join(home, '.teamai/projects')).map((slug) => path.join(home, '.teamai/projects', slug, 'state.json')).find((file) => fs.existsSync(file))!;
    const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { lastPullByWorkspace: Record<string, { delivered?: Record<string, string> }> };
    const editState = (edit: (delivered: Record<string, string>) => void): void => {
      const state = readState();
      for (const record of Object.values(state.lastPullByWorkspace)) if (record.delivered) edit(record.delivered);
      fs.writeFileSync(stateFile, JSON.stringify(state));
    };

    // Wrong recorded hashes for a rule and an agent, files intact: repaired.
    const rule = path.join(project, '.claude/rules/team-rule.md');
    const agent = path.join(project, '.claude/agents/team-agent.md');
    const recorded = (file: string) => Object.values(readState().lastPullByWorkspace).map((record) => record.delivered?.[file]).find(Boolean);
    const good = { rule: recorded(rule), agent: recorded(agent) };
    editState((delivered) => { delivered[rule] = '0'.repeat(64); delivered[agent] = '0'.repeat(64); });
    const hashes = await runCLI(['pull', '--prepare-checkout'], true);
    expect(hashes.code, hashes.output).toBe(0);
    expect({ rule: recorded(rule), agent: recorded(agent) }).toEqual(good);

    // An edited copy of a skill the team still has stays whole when excluded, in both folders, over two more pulls.
    writeFile(project, '.agents/skills/alpha/reference.txt', 'My edit.\n');
    writeFile(project, '.agents/skills/alpha/my-note.md', 'Mine.\n');
    writeFile(project, '.claude/skills/alpha/reference.txt', 'My Claude edit.\n');
    expect((await runCLI(['skill', 'exclude', 'add', 'alpha'], true)).code).toBe(0);
    const excluded = await runCLI(['pull', '--prepare-checkout'], true);
    expect(excluded.code, excluded.output).toBe(0);
    for (let run = 0; run < 2; run++) expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    expect(read(project, '.agents/skills/alpha/reference.txt')).toBe('My edit.\n');
    expect(read(project, '.agents/skills/alpha/my-note.md')).toBe('Mine.\n');
    expect(fs.existsSync(path.join(project, '.agents/skills/alpha/SKILL.md'))).toBe(true);
    expect(read(project, '.claude/skills/alpha/reference.txt')).toBe('My Claude edit.\n');
    expect(fs.existsSync(path.join(project, '.claude/skills/alpha/SKILL.md'))).toBe(true);

    // A skill the team removes, its record lost and a member file added: its team files go, the member's stays.
    editState((delivered) => { for (const file of Object.keys(delivered)) if (file.includes('/skills/beta/')) delete delivered[file]; });
    writeFile(project, '.agents/skills/beta/member.txt', 'Member.\n');
    fs.rmSync(path.join(seed, 'skills/beta'), { recursive: true });
    writeFile(seed, 'skills/.removed', 'beta\n');
    git(['add', '-A'], seed);
    git(['commit', '-q', '-m', 'remove beta'], seed);
    git(['push', '-q', r4Remote, 'HEAD:main'], seed);
    const retired = await runCLI(['pull', '--force'], true);
    expect(retired.code, retired.output).toBe(0);
    for (const dir of ['.agents/skills/beta', '.claude/skills/beta']) {
      expect(fs.existsSync(path.join(project, dir, 'SKILL.md')), `${dir}\n${retired.output}`).toBe(false);
      expect(fs.existsSync(path.join(project, dir, 'reference.txt')), dir).toBe(false);
    }
    expect(read(project, '.agents/skills/beta/member.txt')).toBe('Member.\n');

    // A preparation ended at its deadline while it holds the partition lock leaves no lock behind.
    const lock = path.join(path.dirname(stateFile), '.sync-lock');
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.rmSync(rule);
    fs.writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\nif [ -f "${lock}" ]; then sleep 30; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    try {
      const held = await runCLI(['pull', '--prepare-checkout', '--deadline', '4'], true);
      expect(held.code, held.output).toBe(3);
      expect(fs.existsSync(lock)).toBe(false);
      // The supervisor killed, unreaped, while its child holds the lock: the watcher ends the child and releases it.
      const run = await startUnreaped(['pull', '--prepare-checkout', '--deadline', '60']);
      try {
        expect(await waitFor(() => fs.existsSync(lock), 20_000)).toBe(true);
        process.kill(run.pid, 'SIGKILL');
        expect(await waitFor(() => !fs.existsSync(lock), 6_000)).toBe(true);
      } finally {
        run.stop();
      }
      // The same with the watcher held up until the child has ended its own group on the same death (Linux /proc).
      if (process.platform === 'linux') {
        const late = await startUnreaped(['pull', '--prepare-checkout', '--deadline', '60']);
        try {
          expect(await waitFor(() => fs.existsSync(lock), 20_000)).toBe(true);
          const childPid = JSON.parse(fs.readFileSync(lock, 'utf8')).holder.pid as number;
          const parentOf = (pid: string): number => {
            try {
              const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
              return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
            } catch {
              return -1;
            }
          };
          const watcher = Number(fs.readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).find((pid) => parentOf(pid) === childPid && fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes('TEAMAI_PREPARE_WATCH=')));
          expect(watcher).toBeGreaterThan(0);
          process.kill(watcher, 'SIGSTOP');
          try {
            process.kill(late.pid, 'SIGKILL');
            expect(await waitFor(() => liveOf([childPid]).length === 0, 5_000)).toBe(true);
          } finally {
            process.kill(watcher, 'SIGCONT');
          }
          expect(await waitFor(() => !fs.existsSync(lock), 6_000)).toBe(true);
        } finally {
          late.stop();
        }
      }
    } finally {
      fs.rmSync(path.join(binDir, 'git'), { force: true });
    }
  }, 300_000);

  it('delivers a repository that never committed a Codex hook with exit 4, its own code', async () => {
    // The fixture commits `.codex/hooks.json` without any teamai entry, ever.
    expect((await runCLI(INIT, true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    const absent = await runCLI(['pull', '--prepare-checkout', '--deadline', '30'], true);
    expect(absent.code, absent.output).toBe(4);
    expect(absent.output).toMatch(/is ready except for Codex: Codex has no committed teamai SessionStart hook/);
  }, 240_000);

  it('refuses to prepare offline while the team clone is on another branch than the config, and writes nothing', async () => {
    // Why: a failed branch switch once left the clone on one team branch and the config on
    // another, and the offline prepare delivered the other branch's rules (BIC-meta#874, round 3).
    writeFile(project, '.codex/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"teamai hook-dispatch session-start --tool codex"}]}]}}\n');
    git(['add', '-A'], project);
    git(['commit', '-q', '-m', 'codex hook'], project);
    expect((await runCLI(INIT, true)).code).toBe(0);
    expect((await runCLI(['pull', '--force'], true)).code).toBe(0);
    const clone = fs.readdirSync(path.join(home, '.teamai/projects')).map((slug) => path.join(home, '.teamai/projects', slug, 'team-repo')).find((dir) => fs.existsSync(path.join(dir, '.git')))!;
    git(['checkout', '-q', '-b', 'other-team-branch'], clone);
    const rule = path.join(project, '.claude/rules/team-rule.md');
    fs.rmSync(rule);
    const refused = await runCLI(['pull', '--prepare-checkout', '--deadline', '30'], true);
    expect(refused.code, refused.output).toBe(3);
    expect(refused.output).toMatch(/not ready: team-clone-branch: the team clone is on other-team-branch/);
    expect(fs.existsSync(rule)).toBe(false);
  }, 240_000);

  it('removes the git hook an earlier run without the variable installed', async () => {
    const init = await runCLI(INIT, false);
    expect(init.code, init.output).toBe(0);
    expect(gitHookInstalled()).toBe(true);

    const pull = await runCLI(['pull', '--force'], true);
    expect(pull.code, pull.output).toBe(0);
    expect(gitHookInstalled()).toBe(false);
  }, 180_000);

  it('lists every delivered file in the delivered block by default, .mcp.json included, as deliveries come and go', async () => {
    // A team repo of its own (this test changes it), reached through the same
    // URL, that says nothing about sharing.gitExclude: on by default here.
    const seed = path.join(sandbox, `seed-exclude-${path.basename(project)}`);
    const excludeRemote = path.join(sandbox, `team-exclude-${path.basename(project)}.git`);
    git(['clone', '-q', remote, seed], sandbox);
    git(['clone', '-q', '--bare', seed, excludeRemote], sandbox);
    for (const url of [`${TEAM_URL}.git`, TEAM_URL]) git(['config', '--global', '--unset-all', `url.${remote}.insteadOf`, url], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', `url.${excludeRemote}.insteadOf`, `${TEAM_URL}.git`], sandbox, { HOME: home, USERPROFILE: home });
    git(['config', '--global', '--add', `url.${excludeRemote}.insteadOf`, TEAM_URL], sandbox, { HOME: home, USERPROFILE: home });
    const pushTeam = (message: string): void => {
      git(['add', '-A'], seed);
      git(['commit', '-q', '-m', message], seed);
      git(['push', '-q', excludeRemote, 'HEAD:main'], seed);
    };
    const block = (): string[] => {
      const text = read(project, '.git/info/exclude');
      const start = text.indexOf('# [teamai:delivered:start]');
      const end = text.indexOf('# [teamai:delivered:end]');
      if (start === -1 || end === -1) return [];
      return text.slice(start, end).split('\n').slice(1).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    };
    const untracked = (): string[] => git(['status', '--porcelain', '--untracked-files=all'], project).split('\n').filter((line) => line.startsWith('??'));

    const init = await runCLI(INIT, true);
    expect(init.code, init.output).toBe(0);
    const first = await runCLI(['pull'], true);
    expect(first.code, first.output).toBe(0);

    // Claude's servers stay in the project's .mcp.json (upstream moves them to
    // ~/.claude.json, which a project-only HOME hides from the member's tools).
    expect(JSON.parse(read(project, '.mcp.json')).mcpServers['team-mcp']).toBeDefined();
    expect(fs.existsSync(path.join(home, '.claude.json')) && read(home, '.claude.json').includes('team-mcp')).toBe(false);
    expect(block()).toEqual(expect.arrayContaining(['/.mcp.json', '/.claude/settings.local.json', '/.claude/rules/team-rule.md']));
    // A file the project tracks is never listed: an exclude line would not apply to it.
    expect(block().some((line) => line.includes('project-rule') || line.startsWith('/.agents/'))).toBe(false);
    expect(untracked(), first.output).toEqual([]);

    // A skill with extra files the team adds later, delivered by an ordinary pull (the session-start one).
    writeFile(seed, 'skills/late/SKILL.md', '---\nname: late\ndescription: late fixture\n---\nLate.\n');
    writeFile(seed, 'skills/late/SOURCE.md', 'Where it came from.\n');
    writeFile(seed, 'skills/late/agents/openai.yaml', 'name: late\n');
    pushTeam('late skill');
    const second = await runCLI(['pull'], true);
    expect(second.code, second.output).toBe(0);
    expect(fs.existsSync(path.join(project, '.claude/skills/late/agents/openai.yaml'))).toBe(true);
    expect(block()).toEqual(expect.arrayContaining([
      '/.claude/skills/late/SKILL.md', '/.claude/skills/late/SOURCE.md', '/.claude/skills/late/agents/openai.yaml',
    ]));
    expect(untracked(), second.output).toEqual([]);

    // The team removes it as `teamai remove` does (a tombstone): its copies go, and so do their lines.
    fs.rmSync(path.join(seed, 'skills/late'), { recursive: true });
    writeFile(seed, 'skills/.removed', 'late\n');
    pushTeam('drop late skill');
    const third = await runCLI(['pull'], true);
    expect(third.code, third.output).toBe(0);
    expect(fs.existsSync(path.join(project, '.claude/skills/late')), third.output).toBe(false);
    expect(block().some((line) => line.includes('/skills/late/'))).toBe(false);
    expect(untracked(), third.output).toEqual([]);
  }, 240_000);

  it('without the variable: upstream behaviour (hooks in HOME, git hook in the project)', async () => {
    const init = await runCLI(INIT, false);
    expect(init.code, init.output).toBe(0);
    expect(read(home, '.claude/settings.json')).toMatch(/teamai hook-dispatch session-start --tool claude/);
    expect(fs.existsSync(path.join(project, '.claude/settings.local.json'))
      && read(project, '.claude/settings.local.json').includes('hook-dispatch')).toBe(false);
    expect(gitHookInstalled()).toBe(true);
  }, 180_000);
});
