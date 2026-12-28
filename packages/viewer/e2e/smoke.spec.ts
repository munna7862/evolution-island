import { expect, test, type Page } from '@playwright/test';
import { GOLDEN } from '../../sim-core/test/golden-hashes.js';
import type {} from '../src/debug-hook.js';

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  return errors;
}

test.describe('Viewer v1', () => {
  test('loads, initializes medium world with 200 creatures in Web Worker, and exposes window.__ei', async ({
    page,
  }) => {
    const errors = trackErrors(page);

    await page.goto('/?paused=1');
    await expect(page).toHaveTitle('Evolution Island');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Evolution Island');
    await expect(page.getByText(/sim v\d+/)).toBeVisible();

    const canvas = page.locator('#viewport canvas');
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(200);
    expect(box!.height).toBeGreaterThan(200);

    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(1);

    const state = await page.evaluate(() => window.__ei?.getState());
    expect(state).toBeDefined();
    expect(state!.preset).toBe('medium');
    expect(state!.seed).toBe(42);
    expect(state!.mapHash).toMatch(/^[0-9a-f]{16}$/);
    expect(state!.mapWidth).toBe(128);
    expect(state!.mapHeight).toBe(128);
    expect(state!.tribeCount).toBe(4);
    expect(state!.tick).toBe(0);
    expect(state!.generation).toBe(1);
    expect(state!.population).toBe(200);
    expect(state!.tribePopulations).toEqual([50, 50, 50, 50]);
    expect(state!.renderedCreatureCount).toBe(200);
    expect(state!.running).toBe(false);
    expect(state!.speed).toBe(1);
    expect(state!.chunkCount).toBe(4);
    expect(state!.visibleChunkCount).toBeGreaterThan(0);
    expect(['webgl', 'webgpu']).toContain(state!.rendererType);
    expect(state!.overlaysVisible).toBe(true);

    await expect(page.locator('#hud-tick')).toHaveText('Tick 0');
    await expect(page.locator('#hud-generation')).toHaveText('Gen 1');
    await expect(page.locator('#hud-population')).toHaveText('Pop 200');
    await expect(page.locator('#hud-tribes')).toContainText('Amber 50');
    expect(errors).toEqual([]);
  });

  test('switching presets re-renders chunked textures, spawns expected tribe pops, and culls off-screen chunks', async ({
    page,
  }) => {
    const errors = trackErrors(page);

    await page.goto('/?paused=1');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(1);

    const initialHash = await page.evaluate(() => window.__ei!.mapHash);

    await page.selectOption('#preset-select', 'small');
    await expect.poll(() => page.evaluate(() => window.__ei?.preset)).toBe('small');
    const smallState = await page.evaluate(() => window.__ei!.getState());
    expect(smallState.mapWidth).toBe(64);
    expect(smallState.chunkCount).toBe(1);
    expect(smallState.population).toBe(50);
    expect(smallState.mapHash).not.toBe(initialHash);

    await page.selectOption('#preset-select', 'large');
    await expect.poll(() => page.evaluate(() => window.__ei?.preset)).toBe('large');
    const largeState = await page.evaluate(() => window.__ei!.getState());
    expect(largeState.mapWidth).toBe(256);
    expect(largeState.chunkCount).toBe(16);
    expect(largeState.population).toBe(480);
    expect(largeState.mapHash).not.toBe(smallState.mapHash);

    await page.selectOption('#preset-select', 'huge');
    await expect.poll(() => page.evaluate(() => window.__ei?.preset)).toBe('huge');
    const hugeState = await page.evaluate(() => window.__ei!.getState());
    expect(hugeState.mapWidth).toBe(512);
    expect(hugeState.chunkCount).toBe(64);
    expect(hugeState.visibleChunkCount).toBe(64);
    expect(hugeState.population).toBe(1200);
    expect(hugeState.renderCount).toBeGreaterThanOrEqual(4);

    // Zoom deeply into the Huge map and verify off-screen chunk culling engages.
    const box = (await page.locator('#viewport canvas').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 12; i++) {
      await page.mouse.wheel(0, -240);
    }
    await expect.poll(() => page.evaluate(() => window.__ei!.visibleChunkCount)).toBeLessThan(64);
    const culledVisible = await page.evaluate(() => window.__ei!.visibleChunkCount);
    expect(culledVisible).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  test('reproduces identical map hashes for UI seeds, Random button, and URL query params', async ({
    page,
  }) => {
    const errors = trackErrors(page);

    await page.goto('/?preset=small&seed=42&paused=1');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(1);

    const numericSeedState = await page.evaluate(() => window.__ei!.getState());
    expect(numericSeedState.preset).toBe('small');
    expect(numericSeedState.seed).toBe(42);

    await page.fill('#seed-input', 'sprint-2-3-seed');
    await page.click('#generate-btn');
    await expect.poll(() => page.evaluate(() => window.__ei?.seed)).toBe('sprint-2-3-seed');
    const firstHash = await page.evaluate(() => window.__ei!.mapHash);

    await page.fill('#seed-input', 'other-seed');
    await page.click('#generate-btn');
    await expect.poll(() => page.evaluate(() => window.__ei?.seed)).toBe('other-seed');
    const otherHash = await page.evaluate(() => window.__ei!.mapHash);
    expect(otherHash).not.toBe(firstHash);

    await page.click('#random-btn');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(4);

    await page.goto('/?preset=small&seed=sprint-2-3-seed&paused=1');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(1);
    const urlReplay = await page.evaluate(() => window.__ei!.getState());
    expect(urlReplay.mapHash).toBe(firstHash);
    expect(errors).toEqual([]);
  });

  test('supports pan, wheel zoom, hover tile readout, overlays toggle, and reset view', async ({
    page,
  }) => {
    const errors = trackErrors(page);

    await page.goto('/?paused=1');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0))
      .toBeGreaterThanOrEqual(1);

    const initialCam = await page.evaluate(() => window.__ei!.camera);
    const canvas = page.locator('#viewport canvas');
    const box = (await canvas.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;

    // Hover over the center tile and check the status readout updates.
    await page.mouse.move(cx, cy);
    await expect(page.locator('#hover-info')).toContainText(/\(\d+, \d+\) · .+ · max food \d+/);

    // Drag to pan.
    await page.mouse.down();
    await page.mouse.move(cx + 120, cy + 80, { steps: 5 });
    await page.mouse.up();

    const pannedCam = await page.evaluate(() => window.__ei!.camera);
    expect(pannedCam.x).not.toBeCloseTo(initialCam.x, 2);
    expect(pannedCam.y).not.toBeCloseTo(initialCam.y, 2);

    // Wheel zoom.
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -240);
    await expect
      .poll(() => page.evaluate(() => window.__ei!.camera.zoom))
      .toBeGreaterThan(initialCam.zoom);

    // Horizontal wheel (deltaY === 0) must not alter zoom.
    const zoomBeforeHoriz = await page.evaluate(() => window.__ei!.camera.zoom);
    await page.mouse.wheel(180, 0);
    const zoomAfterHoriz = await page.evaluate(() => window.__ei!.camera.zoom);
    expect(zoomAfterHoriz).toBeCloseTo(zoomBeforeHoriz, 6);

    // Double-click resets view.
    await page.mouse.dblclick(cx, cy);
    await expect
      .poll(() => page.evaluate(() => window.__ei!.camera.zoom))
      .toBeCloseTo(initialCam.zoom, 4);

    // Toggle overlays off and back on.
    await page.uncheck('#overlays-toggle');
    await expect.poll(() => page.evaluate(() => window.__ei!.overlaysVisible)).toBe(false);
    await page.check('#overlays-toggle');
    await expect.poll(() => page.evaluate(() => window.__ei!.overlaysVisible)).toBe(true);

    // Reset button also restores camera.
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -240);
    await expect
      .poll(() => page.evaluate(() => window.__ei!.camera.zoom))
      .toBeGreaterThan(initialCam.zoom);
    await page.click('#reset-view-btn');
    const resetCam = await page.evaluate(() => window.__ei!.camera);
    expect(resetCam.x).toBeCloseTo(initialCam.x, 4);
    expect(resetCam.y).toBeCloseTo(initialCam.y, 4);
    expect(resetCam.zoom).toBeCloseTo(initialCam.zoom, 4);
    expect(errors).toEqual([]);
  });

  test('runs live Web Worker simulation, updates HUD, and supports Play/Pause/Step/Speed controls', async ({
    page,
  }) => {
    const errors = trackErrors(page);

    await page.goto('/?preset=medium&seed=42');
    await expect
      .poll(() => page.evaluate(() => window.__ei?.tick ?? 0), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(4);
    await expect
      .poll(() => page.evaluate(() => window.__ei?.actualTicksPerSec ?? 0))
      .toBeGreaterThan(0);

    const liveState = await page.evaluate(() => window.__ei!.getState());
    expect(liveState.running).toBe(true);
    expect(liveState.population).toBe(200);
    expect(liveState.renderedCreatureCount).toBe(liveState.population);

    await expect(page.locator('#hud-tick')).toContainText(/^Tick \d+$/);
    await expect(page.locator('#hud-generation')).toHaveText('Gen 1');
    await expect(page.locator('#hud-population')).toHaveText('Pop 200');
    await expect(page.locator('#hud-tribes')).toContainText('Amber 50');

    // Pause stops tick progression.
    await page.click('#play-pause-btn');
    await expect.poll(() => page.evaluate(() => window.__ei!.running)).toBe(false);
    const pausedTick = await page.evaluate(() => window.__ei!.tick);
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => window.__ei!.tick)).toBe(pausedTick);

    // Step advances exactly +1 tick.
    await page.click('#step-btn');
    await expect.poll(() => page.evaluate(() => window.__ei!.tick)).toBe(pausedTick + 1);
    const steppedHash = await page.evaluate(() => window.__ei!.worldHash);
    expect(steppedHash).toMatch(/^[0-9a-f]{16}$/);

    // Switch to 5x then Max speed, and verify Space toggles Play/Pause while ignoring inputs.
    const speed5Btn = page.locator('#speed-controls button[data-speed="5"]');
    await speed5Btn.click();
    await expect(speed5Btn).toHaveAttribute('aria-pressed', 'true');
    const speed1Btn = page.locator('#speed-controls button[data-speed="1"]');
    await expect(speed1Btn).toHaveAttribute('aria-pressed', 'false');

    // Space toggles Play cleanly after clicking a toolbar button.
    await page.keyboard.press('Space');
    await expect.poll(() => page.evaluate(() => window.__ei!.running)).toBe(true);
    await expect
      .poll(() => page.evaluate(() => window.__ei!.tick))
      .toBeGreaterThanOrEqual(pausedTick + 5);

    // Space inside #seed-input must type into input rather than pausing simulation.
    await page.focus('#seed-input');
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.__ei!.running)).toBe(true);

    // Switch to Max speed and verify live preset switch while running.
    const maxBtn = page.locator('#speed-controls button[data-speed="max"]');
    await maxBtn.click();
    await expect(maxBtn).toHaveAttribute('aria-pressed', 'true');
    await expect
      .poll(() => page.evaluate(() => window.__ei!.tick))
      .toBeGreaterThanOrEqual(pausedTick + 25);

    await page.selectOption('#preset-select', 'small');
    await expect.poll(() => page.evaluate(() => window.__ei!.preset)).toBe('small');
    expect(await page.evaluate(() => window.__ei!.running)).toBe(true);
    expect(await page.evaluate(() => window.__ei!.population)).toBeLessThanOrEqual(50);

    // Verify requestHash() works on demand and matches /^[0-9a-f]{16}$/.
    await page.keyboard.press('Space');
    await expect.poll(() => page.evaluate(() => window.__ei!.running)).toBe(false);
    const reqHash = await page.evaluate(() => window.__ei!.requestHash());
    expect(reqHash.worldHash).toMatch(/^[0-9a-f]{16}$/);
    expect(reqHash.tick).toBe(await page.evaluate(() => window.__ei!.tick));

    expect(errors).toEqual([]);
  });

  test('changing speed mid-run produces identical worldHash at tick 60', async ({ page }) => {
    const errors = trackErrors(page);

    // Run A: straight to tick 60 at Max speed.
    await page.goto('/?preset=small&seed=42&paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei !== undefined)).toBe(true);
    await page.evaluate(() => {
      window.__ei!.pauseAtTick(60);
    });
    await page.click('#play-pause-btn');

    await expect
      .poll(() =>
        page.evaluate(() => {
          const s = window.__ei?.getState();
          return s !== undefined && s.tick === 60 && !s.running;
        }),
      )
      .toBe(true);
    const hashA = await page.evaluate(() => window.__ei!.worldHash);
    expect(hashA).toMatch(/^[0-9a-f]{16}$/);

    // Clicking Play after pauseAtTick must stay paused and reset button to Play.
    await page.click('#play-pause-btn');
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.__ei!.running)).toBe(false);
    await expect(page.locator('#play-pause-btn')).toHaveText('Play');

    // Run B: change speed 2x -> 20x -> Max mid-run to tick 60.
    await page.goto('/?preset=small&seed=42&paused=1');
    await expect.poll(() => page.evaluate(() => window.__ei !== undefined)).toBe(true);
    await page.evaluate(() => {
      window.__ei!.pauseAtTick(60);
    });
    await page.click('#speed-controls button[data-speed="2"]');
    await page.click('#play-pause-btn');

    await expect.poll(() => page.evaluate(() => window.__ei!.tick)).toBeGreaterThanOrEqual(10);
    await page.click('#speed-controls button[data-speed="20"]');
    await expect.poll(() => page.evaluate(() => window.__ei!.tick)).toBeGreaterThanOrEqual(30);
    await page.click('#speed-controls button[data-speed="max"]');

    await expect
      .poll(() =>
        page.evaluate(() => {
          const s = window.__ei?.getState();
          return s !== undefined && s.tick === 60 && !s.running;
        }),
      )
      .toBe(true);
    const hashB = await page.evaluate(() => window.__ei!.worldHash);
    expect(hashB).toBe(hashA);
    expect(errors).toEqual([]);
  });

  test('browser simulation reproduces the Node golden hashes', async ({ page }) => {
    const errors = trackErrors(page);

    await page.goto(`/?preset=${GOLDEN.preset}&seed=${GOLDEN.seed}&paused=1&speed=max`);
    await expect.poll(() => page.evaluate(() => window.__ei?.mapHash)).toBe(GOLDEN.mapHash);
    expect(await page.evaluate(() => window.__ei!.simVersion)).toBe(GOLDEN.simVersion);

    const ticks = Object.keys(GOLDEN.randomPolicy)
      .map(Number)
      .sort((a, b) => a - b);
    const actual: Record<number, string> = {};
    for (const target of ticks) {
      if (target > 0) {
        await page.evaluate((t) => {
          window.__ei!.pauseAtTick(t);
        }, target);
        await page.click('#play-pause-btn');
        await expect
          .poll(() =>
            page.evaluate((t) => {
              const s = window.__ei?.getState();
              return s !== undefined && s.tick === t && !s.running;
            }, target),
          )
          .toBe(true);
      }
      const reply = await page.evaluate(() => window.__ei!.requestHash());
      expect(reply.tick).toBe(target);
      actual[target] = reply.worldHash;
    }
    expect(actual).toEqual(GOLDEN.randomPolicy);
    expect(errors).toEqual([]);
  });

  test('clicking a creature opens the inspector with live values; follow-cam keeps it centred (Sprint 6.2)', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await page.goto('/?preset=small&seed=42&paused=1&speed=max');
    await expect.poll(() => page.evaluate(() => window.__ei?.creatureTiles().length ?? 0)).toBe(50);
    await expect(page.locator('#inspector')).toBeHidden();

    /** Screen point of a tile's centre, projected by the 3D camera. */
    const screenOf = async (tx: number, ty: number) => {
      const box = (await page.locator('#viewport').boundingBox())!;
      const p = await page.evaluate(([x, y]) => window.__ei!.projectTile(x, y), [tx, ty] as const);
      return {
        x: box.x + p.x,
        y: box.y + p.y,
      };
    };
    const runTicks = async (target: number) => {
      await page.evaluate((t) => {
        window.__ei!.pauseAtTick(t);
      }, target);
      await page.click('#play-pause-btn');
      await expect
        .poll(
          () => page.evaluate((t) => window.__ei!.tick === t && !window.__ei!.running, target),
          {
            timeout: 30_000,
          },
        )
        .toBe(true);
    };

    const [first] = await page.evaluate(() => window.__ei!.creatureTiles());
    const at = await screenOf(first!.x, first!.y);
    await page.mouse.click(at.x, at.y);
    await expect(page.locator('#inspector')).toBeVisible();
    await expect(page.locator('#insp-title')).toContainText(`#${first!.id}`);
    await expect.poll(() => page.evaluate(() => window.__ei!.inspection?.id)).toBe(first!.id);
    expect(await page.evaluate(() => window.__ei!.inspection!.inputs.length)).toBe(18);

    // Live: the inspected creature's age follows the ticks.
    await runTicks(12);
    await expect.poll(() => page.evaluate(() => window.__ei!.inspection?.age)).toBe(12);

    // Follow-cam: after more ticks the camera is centred on the creature.
    await page.locator('#insp-follow').check();
    await runTicks(40);
    await expect
      .poll(async () => {
        const { inspection, camera } = await page.evaluate(() => window.__ei!.getState());
        const cx = (inspection!.x + 0.5) * 8;
        const cy = (inspection!.y + 0.5) * 8;
        return Math.abs(camera.x - cx) < 0.5 && Math.abs(camera.y - cy) < 0.5;
      })
      .toBe(true);
    expect(await page.evaluate(() => window.__ei!.following)).toBe(first!.id);

    // Clicking a tile with nobody on it closes the inspector.
    await page.locator('#insp-follow').uncheck();
    const occupied = new Set(
      (await page.evaluate(() => window.__ei!.creatureTiles())).map((c) => `${c.x},${c.y}`),
    );
    const cam = await page.evaluate(() => window.__ei!.camera);
    const tx = Math.floor(cam.x / 8);
    const ty = Math.floor(cam.y / 8);
    let free = { x: tx, y: ty };
    for (let d = 1; occupied.has(`${free.x},${free.y}`); d++) free = { x: tx + d, y: ty };
    const empty = await screenOf(free.x, free.y);
    await page.mouse.click(empty.x, empty.y);
    await expect(page.locator('#inspector')).toBeHidden();
    expect(errors).toEqual([]);
  });

  test('world events: place a flood on the map, start a winter, cancel with Escape (Sprint 7.2)', async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1');
    await expect.poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0)).toBeGreaterThan(0);
    const box = (await page.locator('#viewport canvas').boundingBox())!;
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

    // A plain click inspects; it never drops an event.
    await page.mouse.click(centre.x, centre.y);
    expect(await page.evaluate(() => window.__ei!.climate!.events)).toEqual([]);

    await page.click('.event-btn[data-event="flood"]');
    expect(await page.evaluate(() => window.__ei!.armedEvent)).toBe('flood');
    await expect(page.locator('#hud-climate')).toContainText('Click the map to place the flood');
    await page.mouse.click(centre.x, centre.y);
    await expect.poll(() => page.evaluate(() => window.__ei!.climate!.events.length)).toBe(1);
    const flood = await page.evaluate(() => window.__ei!.climate!.events[0]!);
    expect(flood.kind).toBe('flood');
    // Near the map's centre (Medium is 128 × 128, fitted to the view).
    expect(Math.abs(flood.x - 64)).toBeLessThan(8);
    expect(Math.abs(flood.y - 64)).toBeLessThan(8);
    expect(await page.evaluate(() => window.__ei!.armedEvent)).toBeNull();
    await expect(page.locator('#hud-climate')).toHaveText('1 flood');

    await page.click('.event-btn[data-event="winter"]');
    await expect.poll(() => page.evaluate(() => window.__ei!.climate!.winter)).toBe(true);
    await expect(page.locator('#hud-climate')).toHaveText('Winter · 1 flood');

    await page.click('.event-btn[data-event="drought"]');
    expect(await page.evaluate(() => window.__ei!.armedEvent)).toBe('drought');
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => window.__ei!.armedEvent)).toBeNull();
    expect(errors).toEqual([]);
  });

  test('supports 3D / Top-down camera toggle, V hotkey, and right-drag orbit', async ({ page }) => {
    const errors = trackErrors(page);
    await page.goto('/?paused=1');
    await expect.poll(() => page.evaluate(() => window.__ei?.renderCount ?? 0)).toBeGreaterThan(0);

    expect(await page.evaluate(() => window.__ei!.viewMode)).toBe('3d');
    await expect(page.locator('#view-mode-btn')).toHaveText('3D');
    await expect(page.locator('#view-mode-btn')).toHaveAttribute('aria-pressed', 'true');

    // Toggle to top-down via button.
    await page.click('#view-mode-btn');
    await expect.poll(() => page.evaluate(() => window.__ei!.viewMode)).toBe('topdown');
    await expect(page.locator('#view-mode-btn')).toHaveText('Top-down');
    await expect(page.locator('#view-mode-btn')).toHaveAttribute('aria-pressed', 'false');

    // Right-drag orbit from top-down tilts back into 3D mode.
    const box = (await page.locator('#viewport canvas').boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(cx + 80, cy - 120, { steps: 6 });
    await page.mouse.up({ button: 'right' });
    await expect.poll(() => page.evaluate(() => window.__ei!.viewMode)).toBe('3d');

    // V hotkey toggles back to top-down and again to 3D.
    await page.keyboard.press('KeyV');
    await expect.poll(() => page.evaluate(() => window.__ei!.viewMode)).toBe('topdown');
    await page.keyboard.press('KeyV');
    await expect.poll(() => page.evaluate(() => window.__ei!.viewMode)).toBe('3d');
    expect(errors).toEqual([]);
  });
});
