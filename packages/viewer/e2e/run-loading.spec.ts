// Sprint 3.3 acceptance: the viewer plays genomes loaded from a trainer run. The run folder is made
// by the built trainer CLI (two seeds → worker_threads), so this also covers the real CLI path.
// `pnpm test:e2e` builds the trainer and its dependencies before Playwright starts.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkpointStart,
  parseCheckpoint,
  parseGenome,
  parseReplay,
  playReplay,
  type LoadedGenome,
} from '@evolution-island/shared';
import {
  brainSpecFromConfig,
  createEvolutionRun,
  DEFAULT_CONFIG,
  hashConfig,
} from '@evolution-island/sim-core';
import { expect, test, type Page } from '@playwright/test';
import { DashboardData } from '../src/dashboard.js';
import type {} from '../src/debug-hook.js';
import { tribeName } from '../src/renderer/palette.js';

const TRAINER_CLI = fileURLToPath(new URL('../../trainer/dist/cli.js', import.meta.url));

let runsDir = '';

test.beforeAll(() => {
  runsDir = mkdtempSync(join(tmpdir(), 'ei-e2e-runs-'));
  const output = execFileSync(
    process.execPath,
    [
      TRAINER_CLI,
      ...['--preset', 'small', '--seeds', '1-2', '--generations', '3', '--save-every', '2'],
      ...['--out', runsDir, '--workers', '2', '--quiet'],
    ],
    { encoding: 'utf8' },
  );
  expect(output).toContain('on 2 worker threads');
  expect(output).toMatch(/\[seed 1\] done: 3 generations/);
  expect(output).toMatch(/\[seed 2\] done: 3 generations/);
});

test.afterAll(() => {
  if (runsDir !== '') rmSync(runsDir, { recursive: true, force: true });
});

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  return errors;
}

function checkpointDir(seed: number, generation: number): string {
  return join(
    runsDir,
    `small-${seed}`,
    'checkpoints',
    `gen-${String(generation).padStart(4, '0')}`,
  );
}

/** The same run Node starts from a saved checkpoint (what the viewer's worker plays). */
function nodeRunFrom(dir: string) {
  const checkpoint = parseCheckpoint(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
  const genomes = new Map<string, LoadedGenome>();
  for (const tribe of checkpoint.tribes) {
    for (const entry of tribe.hallOfFame) {
      genomes.set(entry.file, parseGenome(readFileSync(join(dir, entry.file), 'utf8')));
    }
  }
  const start = checkpointStart(checkpoint, genomes, {
    brain: brainSpecFromConfig(DEFAULT_CONFIG),
    configHash: hashConfig(DEFAULT_CONFIG),
  });
  return createEvolutionRun({ preset: checkpoint.preset, seed: checkpoint.seed, start });
}

/** What Node computes for the same checkpoint: the world hash after `ticks` ticks. */
function nodeHashAfter(dir: string, ticks: number): string {
  const run = nodeRunFrom(dir);
  for (let i = 0; i < ticks; i++) run.tick();
  return run.world.hash();
}

/** Ticks until the played generation ends (its length, or earlier when every creature died). */
function nodeTicksToGenerationEnd(dir: string): number {
  const run = nodeRunFrom(dir);
  const generation = run.generation;
  let ticks = 0;
  while (run.generation === generation) {
    run.tick();
    ticks++;
  }
  return ticks;
}

async function runTo(page: Page, tick: number): Promise<string> {
  await page.evaluate((t) => {
    window.__ei!.pauseAtTick(t);
  }, tick);
  await page.click('#play-pause-btn');
  await expect
    .poll(
      () =>
        page.evaluate((t) => {
          const s = window.__ei?.getState();
          return s !== undefined && s.tick === t && !s.running;
        }, tick),
      { timeout: 30_000 },
    )
    .toBe(true);
  const reply = await page.evaluate(() => window.__ei!.requestHash());
  expect(reply.tick).toBe(tick);
  return reply.worldHash;
}

/**
 * Waits until the checkpoint plays: the label is set at once, but the map and snapshot arrive
 * with the worker's reply, so also wait for the new world (Small preset, the saved generation).
 */
async function waitForCheckpoint(page: Page, label: string, generation: number): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const ei = window.__ei;
        if (ei?.checkpoint === null || ei?.checkpoint === undefined) return null;
        const s = ei.getState();
        return { label: ei.checkpoint.label, preset: s.preset, generation: s.generation };
      }),
    )
    .toEqual({ label, preset: 'small', generation });
}

/** Drops loose files on the map, as the browser would after a drag from the file manager. */
async function dropFiles(page: Page, files: readonly { name: string; text: string }[]) {
  await page.evaluate((list) => {
    const data = new DataTransfer();
    for (const f of list) data.items.add(new File([f.text], f.name, { type: 'application/json' }));
    const target = document.querySelector('#viewport')!;
    target.dispatchEvent(
      new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }),
    );
    target.dispatchEvent(
      new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }),
    );
  }, files);
}

function filesOf(dir: string): { name: string; text: string }[] {
  return readdirSync(dir).map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}

test('the built CLI reports seeds that fail on worker threads with exit code 1', () => {
  // Same folders again without --force: each worker throws, and the CLI must report both seeds.
  let status: number | null = 0;
  let stderr = '';
  try {
    execFileSync(
      process.execPath,
      [
        TRAINER_CLI,
        ...['--preset', 'small', '--seeds', '1-2', '--generations', '3'],
        ...['--out', runsDir, '--workers', '2', '--quiet'],
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );
  } catch (error: unknown) {
    const failed = error as { status: number | null; stderr: string };
    status = failed.status;
    stderr = failed.stderr;
  }
  expect(status).toBe(1);
  expect(stderr).toMatch(/\[seed 1\] failed: .*already holds a run/);
  expect(stderr).toMatch(/\[seed 2\] failed: .*already holds a run/);
});

test.describe('Loading a trained run (Sprint 3.3)', () => {
  test('plays a run folder picked with "Load run…", exactly as Node does', async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');

    await page.locator('#run-input').setInputFiles(join(runsDir, 'small-1'));
    await waitForCheckpoint(page, 'Gen 3 · small-1', 3);
    const state = await page.evaluate(() => window.__ei!.getState());
    expect(state.mode).toBe('checkpoint');
    expect(state.checkpointOptions).toEqual([
      'Gen 1 · small-1',
      'Gen 2 · small-1',
      'Gen 3 · small-1',
    ]);
    expect(state.preset).toBe('small');
    expect(state.seed).toBe(1);
    expect(state.generation).toBe(3);
    expect(state.tribePopulations).toEqual(state.checkpoint!.tribeSizes);
    expect(state.runMessageIsError).toBe(false);
    await expect(page.locator('#run-info')).toHaveText('Watching Gen 3 · small-1 champions');
    await expect(page.locator('#hud-generation')).toHaveText('Gen 3');

    // Past the end of generation 3: breeding in the browser matches too. (Every creature of a
    // generation lives ≥ ~400 ticks, so 100 ticks later generation 4 is still running.)
    const pastEnd = nodeTicksToGenerationEnd(checkpointDir(1, 3)) + 100;
    const browserHash = await runTo(page, pastEnd);
    expect(browserHash).toBe(nodeHashAfter(checkpointDir(1, 3), pastEnd));
    expect(await page.evaluate(() => window.__ei!.generation)).toBe(4);

    // Another saved generation from the menu.
    await page.locator('#checkpoint-select').selectOption({ label: 'Gen 1 · small-1' });
    await expect.poll(() => page.evaluate(() => window.__ei?.generation)).toBe(1);
    expect(await runTo(page, 50)).toBe(nodeHashAfter(checkpointDir(1, 1), 50));

    // Generating a map leaves the run.
    await page.click('#generate-btn');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');
    expect(errors).toEqual([]);
  });

  test('run browser: pick run, generation and one tribe (Sprint 5.1)', async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');

    // The folder of both runs: the first run's latest generation plays.
    await page.locator('#run-input').setInputFiles(runsDir);
    await waitForCheckpoint(page, 'Gen 3 · small-1', 3);
    await expect(page.locator('#run-select option')).toHaveText(['small-1', 'small-2']);

    // Another run: its generations replace the menu, its latest plays.
    await page.locator('#run-select').selectOption('small-2');
    await waitForCheckpoint(page, 'Gen 3 · small-2', 3);
    expect(await page.evaluate(() => window.__ei!.checkpointOptions)).toEqual([
      'Gen 1 · small-2',
      'Gen 2 · small-2',
      'Gen 3 · small-2',
    ]);

    // One tribe alone: the other tribe's zone stays empty.
    await page.locator('#tribe-select').selectOption({ index: 2 });
    await expect
      .poll(() => page.evaluate(() => window.__ei?.runMessage))
      .toMatch(/Watching Gen 3 · small-2 champions · .+ only/);
    await expect
      .poll(() => page.evaluate(() => window.__ei!.getState().tribePopulations[0]))
      .toBe(0);
    expect(
      (await page.evaluate(() => window.__ei!.getState().tribePopulations))[1],
    ).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  test('exports a replay that Node plays back exactly, and plays it back (Sprint 5.2)', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');
    await expect(page.locator('#export-replay-btn')).toBeHidden();

    await page.locator('#run-input').setInputFiles(join(runsDir, 'small-1'));
    await waitForCheckpoint(page, 'Gen 3 · small-1', 3);
    await expect(page.locator('#export-replay-btn')).toBeVisible();
    const startTick = await page.evaluate(() => window.__ei!.tick);
    await runTo(page, startTick + 700);
    const text = await page.evaluate(() => window.__ei!.exportReplay());

    // Recorded in Chromium, checked in Node: every hash matches.
    const replay = parseReplay(text);
    expect(replay.ticks).toBe(700);
    const node = playReplay(replay);
    expect(node.mismatch).toBeNull();
    expect(node.matched).toBe(replay.hashes.length);

    // Played back in the viewer: it stops at the end with every hash matched.
    await page.locator('#replay-input').setInputFiles({
      name: 'small-1-gen3.replay.json',
      mimeType: 'application/json',
      buffer: Buffer.from(text),
    });
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('replay');
    await page.click('#play-pause-btn');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.replay?.played), { timeout: 30_000 })
      .toBe(700);
    const status = await page.evaluate(() => window.__ei!.replay!);
    expect(status).toEqual({
      played: 700,
      ticks: 700,
      checked: replay.hashes.length,
      matched: replay.hashes.length,
      total: replay.hashes.length,
      mismatch: null,
    });
    await expect(page.locator('#run-info')).toHaveText(/finished, every hash matched/);
    const progress = page.getByRole('progressbar', { name: 'Replay progress' });
    await expect(progress).toHaveJSProperty('value', 700);
    await page.click('#restart-replay');
    await expect(progress).toHaveJSProperty('value', 0);
    await page.click('#advance-replay');
    await expect(progress).toHaveJSProperty('value', 10);
    await page.locator('#replay-input').setInputFiles({
      name: 'divergent.replay.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          ...(JSON.parse(text) as object),
          ticks: 5,
          events: [],
          hashEvery: 5,
          hashes: [{ tick: 5, hash: '0000000000000000' }],
        }),
      ),
    });
    await expect(progress).toHaveJSProperty('max', 5);
    await page.click('#advance-replay');
    await expect(page.locator('#run-info')).toContainText('DIVERGED at tick 5');
    await expect(page.locator('#advance-replay')).toBeDisabled();
    await page.click('#restart-replay');
    await expect(progress).toHaveJSProperty('value', 0);
    await expect(page.locator('#advance-replay')).toBeEnabled();
    expect(errors).toEqual([]);
  });

  test('the dashboard updates at each generation end, as Node computes (Sprint 6.1)', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect(page.locator('#dashboard')).toBeHidden();
    await page.locator('#run-input').setInputFiles(join(runsDir, 'small-1'));
    await waitForCheckpoint(page, 'Gen 3 · small-1', 3);
    await expect(page.locator('#dashboard')).toBeVisible();
    await expect(page.locator('#dash-generation')).toHaveText('No generation finished yet');

    // Node: the same run, two generations on, and the ticks at each end.
    const node = nodeRunFrom(checkpointDir(1, 3));
    const start = node.world.tickCount;
    node.runGeneration();
    const firstEnd = node.world.tickCount - start;
    node.runGeneration();
    const secondEnd = node.world.tickCount - start;
    const expectedRows = (generation: number) =>
      node.tribes
        .map((t) => {
          const h = t.history.find((x) => x.generation === generation)!;
          return {
            tribeId: t.id,
            tribeScore: h.tribeScore,
            kills: h.kills,
            avgFitness: h.avgFitness,
            territoryPct: h.territoryPct,
          };
        })
        .sort((a, b) => b.tribeScore - a.tribeScore || a.tribeId - b.tribeId);
    const shownRows = () =>
      page.evaluate(() =>
        window.__ei!.dashboard.rows.map((r) => ({
          tribeId: r.tribeId,
          tribeScore: r.tribeScore,
          kills: r.kills,
          avgFitness: r.avgFitness,
          territoryPct: r.territoryPct,
        })),
      );

    await runTo(page, start + firstEnd);
    await expect.poll(() => page.evaluate(() => window.__ei!.dashboard.generation)).toBe(3);
    expect(await shownRows()).toEqual(expectedRows(3));
    await expect(page.locator('#dash-generation')).toHaveText('Generation 3 finished');
    await expect(page.locator('#dash-rows tr')).toHaveCount(2);

    await runTo(page, start + secondEnd);
    await expect.poll(() => page.evaluate(() => window.__ei!.dashboard.generation)).toBe(4);
    expect(await shownRows()).toEqual(expectedRows(4));
    await expect(page.locator('#dash-generation')).toHaveText('Generation 4 finished');

    // Events feed (Sprint 6.3): the same events Node's reports give.
    const reports = [3, 4].map((generation) => ({
      generation,
      tribes: node.tribes.map((t) => {
        const h = t.history.find((x) => x.generation === generation)!;
        return {
          tribeId: t.id,
          alive: true,
          population: h.population,
          survivors: h.survivors,
          avgFitness: h.avgFitness,
          maxFitness: h.maxFitness,
          territoryPct: h.territoryPct,
          kills: h.kills,
          tribeScore: h.tribeScore,
          benchmarkScore: h.benchmarkScore,
        };
      }),
    }));
    const expectedFeed = new DashboardData(tribeName);
    expectedFeed.add(reports);
    expect(await page.evaluate(() => window.__ei!.feed)).toEqual(expectedFeed.feed());
    await expect(page.locator('#dash-feed li')).toHaveCount(expectedFeed.feed().length);

    // Family tree (Sprint 6.3): the leader's champion of generation 4 and its parents in 3.
    const leader = expectedRows(4)[0]!.tribeId;
    const tree = node.championLineage(leader, 4)!;
    await expect
      .poll(() => page.evaluate(() => window.__ei!.familyTree?.[0]?.[0]?.generation))
      .toBe(4);
    const shownTree = (await page.evaluate(() => window.__ei!.familyTree))!;
    expect(shownTree[0]).toEqual([{ generation: 4, id: tree.id, rank: 0 }]);
    expect(shownTree[1]?.map((n) => n.id).sort((a, b) => a - b)).toEqual(
      [...new Set(tree.parents.map((n) => n.id))].sort((a, b) => a - b),
    );
    await expect(page.locator('#dash-tree-title')).toContainText(tribeName(leader));
    expect(errors).toEqual([]);
  });

  test('plays a checkpoint folder dropped on the map', async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');

    await dropFiles(page, filesOf(checkpointDir(2, 2)));
    await waitForCheckpoint(page, 'Gen 2 · small-2', 2);
    await expect(page.locator('#drop-overlay')).toBeHidden();
    expect(await runTo(page, 80)).toBe(nodeHashAfter(checkpointDir(2, 2), 80));
    expect(errors).toEqual([]);
  });

  test('refuses a checkpoint from another simulation version and keeps running', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.mode)).toBe('random');
    const mapHash = await page.evaluate(() => window.__ei!.mapHash);

    const files = filesOf(checkpointDir(1, 2)).map((f) =>
      f.name === 'checkpoint.json'
        ? { ...f, text: f.text.replace(/"simVersion": \d+/, '"simVersion": 1') }
        : f,
    );
    await dropFiles(page, files);
    await expect.poll(() => page.evaluate(() => window.__ei?.runMessageIsError)).toBe(true);
    const state = await page.evaluate(() => window.__ei!.getState());
    expect(state.runMessage).toMatch(/simVersion 1, this build is simVersion \d+.*pnpm train/);
    expect(state.mode).toBe('random');
    expect(state.mapHash).toBe(mapHash);
    await expect(page.locator('#run-info')).toHaveClass(/is-error/);
    // The refused generation is listed but not shown as the one playing.
    await expect(page.locator('#checkpoint-select')).toHaveValue('');

    await dropFiles(page, [{ name: 'notes.json', text: '{}' }]);
    await expect
      .poll(() => page.evaluate(() => window.__ei?.runMessage))
      .toMatch(/^No saved generation found/);
    expect(errors).toEqual([]);
  });
});
