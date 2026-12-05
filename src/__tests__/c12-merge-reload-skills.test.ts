/**
 * C12 fork: Claude rescans its skills only when the SessionStart output asks
 * (`reloadSkills`). The dispatcher merges several handlers' outputs; the ask
 * must survive whichever handler made it, or a session started in a worktree
 * teamai prepared at that moment misses the skills on its first prompt.
 */
import { describe, expect, it } from 'vitest';
import { mergeHookOutputs } from '../hook-dispatch.js';

const out = (context: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context, ...extra } });

describe('mergeHookOutputs keeps reloadSkills', () => {
  it('keeps it when a later handler asks', () => {
    const merged = JSON.parse(mergeHookOutputs([out('rules'), out('notice', { reloadSkills: true })]) ?? '{}');
    expect(merged.hookSpecificOutput).toEqual({ hookEventName: 'SessionStart', additionalContext: 'rules\nnotice', reloadSkills: true });
  });

  it('adds nothing when no handler asks', () => {
    const merged = JSON.parse(mergeHookOutputs([out('a'), out('b')]) ?? '{}');
    expect(merged.hookSpecificOutput).not.toHaveProperty('reloadSkills');
  });
});
