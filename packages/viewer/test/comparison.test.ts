import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCheckpoint } from '@evolution-island/shared';
import { it, expect } from 'vitest';
import { comparisonRows } from '../src/comparison.js';

it('joins by tribe ID and keeps missing scores and sizes distinct from zero', () => {
  const a = parseCheckpoint(
    readFileSync(
      join(import.meta.dirname, '../public/runs/medium-42/checkpoints/gen-0001/checkpoint.json'),
      'utf8',
    ),
  );
  const tribes = a.tribes
    .slice()
    .reverse()
    .filter((t) => t.tribeId !== 1)
    .map((t) => (t.tribeId === 0 ? { ...t, size: 0, hallOfFame: [] } : t));
  const rows = comparisonRows(a, { ...a, generation: 2, tribes });
  expect(rows[0]?.a).toBeCloseTo(541.96);
  expect(rows[0]?.b).toBeUndefined();
  expect(rows[1]).toMatchObject({ a: 55, b: 0 });
  expect(rows[3]?.b).toBeUndefined();
  expect(rows[4]?.b).toBe(rows[4]?.a);
});
