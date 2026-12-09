// Each user's hidden sessions (hidden.ts): in the hub's database and in
// memory alike, per user, machine and kind, bounded, gone with the machine.
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { HIDDEN_PER_USER, MemoryHiddenSessions, SavedHiddenSessions, type HiddenSessions } from './hidden.ts';

const stores = (): Array<[string, HiddenSessions]> => [
  ['saved', new SavedHiddenSessions(join(tempDir('chat-hidden-'), 'hub.db'), () => {})],
  ['memory', new MemoryHiddenSessions()],
];

describe('hidden sessions', () => {
  for (const [name, s] of stores())
    test(`${name}: per user, machine and kind; shown again; gone with the machine`, () => {
      const ann = { user: 'ann', machine: 'gpu', kind: 'codex' };
      s.set(ann, 's1', true, 1);
      s.set(ann, 's2', true, 2);
      s.set({ ...ann, user: '' }, 's3', true, 3);
      s.set({ ...ann, kind: 'claude' }, 's4', true, 4);
      s.set({ ...ann, machine: 'box' }, 's5', true, 5);
      expect([...s.list(ann)].sort()).toEqual(['s1', 's2']);
      expect([...s.list({ ...ann, user: '' })]).toEqual(['s3']);
      s.set(ann, 's1', false);
      expect([...s.list(ann)]).toEqual(['s2']);
      s.removeMachine('gpu');
      expect(s.list(ann).size).toBe(0);
      expect([...s.list({ ...ann, machine: 'box' })]).toEqual(['s5']);
    });

  for (const [name, s] of stores())
    test(`${name}: past the bound a user's oldest are shown again`, () => {
      const k = { user: 'ann', machine: 'gpu', kind: 'codex' };
      for (let i = 0; i < HIDDEN_PER_USER + 2; i++) s.set(k, `s${i}`, true, i);
      s.set({ ...k, user: 'bob' }, 'b', true, 0);
      const mine = s.list(k);
      expect([mine.size, mine.has('s0'), mine.has('s1'), mine.has(`s${HIDDEN_PER_USER + 1}`)]).toEqual([
        HIDDEN_PER_USER,
        false,
        false,
        true,
      ]);
      expect([...s.list({ ...k, user: 'bob' })]).toEqual(['b']);
    }, 30_000);
});
