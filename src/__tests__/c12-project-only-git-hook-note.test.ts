/**
 * C12 fork: project-only mode installs no git hook, so a new linked worktree is
 * seeded only by its first session start's pull. `doctor` says so in a note
 * (never a failing check) instead of skipping the git hook silently.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectOnlyGitHookNote } from '../doctor.js';
import type { LocalConfig } from '../types.js';

const config = (scope: 'project' | 'user') => ({
  repo: { localPath: '/tmp/team', remote: 'https://example.invalid/x/team.git' },
  username: 'm',
  additionalRoles: [],
  scope,
  ...(scope === 'project' ? { projectRoot: '/tmp/project' } : {}),
}) as unknown as LocalConfig;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('projectOnlyGitHookNote (C12 fork)', () => {
  it('in project-only mode, says worktrees are seeded only at session start and how to seed one', () => {
    vi.stubEnv('TEAMAI_PROJECT_ONLY', '1');

    const note = projectOnlyGitHookNote(config('project'));

    expect(note).toContain('No git hook in project-only mode');
    expect(note).toContain('linked worktree is not seeded when it is created');
    expect(note).toContain('run `teamai pull` in it');
  });

  it.each([
    ['project scope without the variable', 'project', undefined],
    ['user scope with the variable', 'user', '1'],
  ] as const)('no note for %s', (_name, scope, env) => {
    if (env) vi.stubEnv('TEAMAI_PROJECT_ONLY', env);

    expect(projectOnlyGitHookNote(config(scope))).toBeNull();
  });
});
