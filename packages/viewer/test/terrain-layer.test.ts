import { generateMap } from '@evolution-island/sim-core';
import { describe, expect, it } from 'vitest';
import { TILE_WORLD_SIZE } from '../src/renderer/camera.js';
import {
  buildHeightmap,
  rayMarchHeightmap,
  sampleSurfaceHeight,
  SEA_LEVEL,
} from '../src/renderer/heightmap.js';
import {
  buildTerrainDiscGeometry,
  buildTerrainRingGeometry,
  TerrainLayer,
} from '../src/renderer/terrain-layer.js';

describe('TerrainLayer (3D)', () => {
  it('replaces water and seabed planes cleanly across repeated setMap calls without leaking children', () => {
    const layer = new TerrainLayer();
    const small = generateMap({ preset: 'small', seed: 1 });
    const medium = generateMap({ preset: 'medium', seed: 2 });

    layer.setMap(small);
    const initialRootChildren = layer.root.children.length;
    expect(layer.getChunkCount()).toBe(1);

    layer.setMap(medium);
    expect(layer.root.children.length).toBe(initialRootChildren);
    expect(layer.getChunkCount()).toBe(4);

    layer.setMap(small);
    expect(layer.root.children.length).toBe(initialRootChildren);
    expect(layer.getChunkCount()).toBe(1);

    layer.setWinter(true);
    layer.setOverlaysVisible(false);
    expect(layer.overlayGroup.visible).toBe(false);

    layer.clear();
    expect(layer.getChunkCount()).toBe(0);
    // Only the three persistent groups remain: terrainGroup, propsGroup, overlayGroup.
    expect(layer.root.children).toHaveLength(3);

    layer.destroy();
  });

  it('builds terrain-conforming ring and disc geometries respecting surface height and minY floor', () => {
    const map = generateMap({ preset: 'small', seed: 42 });
    const hm = buildHeightmap(map);
    const cx = 32 * TILE_WORLD_SIZE;
    const cz = 32 * TILE_WORLD_SIZE;

    const ring = buildTerrainRingGeometry(hm, cx, cz, 40, 42, 24, 0.8);
    const rPos = ring.getAttribute('position');
    expect(rPos.count).toBe(50);
    for (let i = 0; i < rPos.count; i++) {
      const expectedY = sampleSurfaceHeight(hm, rPos.getX(i), rPos.getZ(i)) + 0.8;
      expect(rPos.getY(i)).toBeCloseTo(expectedY, 4);
    }
    ring.dispose();

    const floorY = SEA_LEVEL + 2.0;
    const disc = buildTerrainDiscGeometry(hm, cx, cz, 48, 24, 4, 1.0, floorY);
    const dPos = disc.getAttribute('position');
    for (let i = 0; i < dPos.count; i++) {
      expect(dPos.getY(i)).toBeGreaterThanOrEqual(floorY - 1e-4);
    }
    disc.dispose();
  });

  it('ray-marches onto the heightmap cleanly and rejects empty grids or out-of-bounds rays', () => {
    const map = generateMap({ preset: 'small', seed: 42 });
    const hm = buildHeightmap(map);
    const targetX = 32.5 * TILE_WORLD_SIZE;
    const targetZ = 32.5 * TILE_WORLD_SIZE;
    const expectedY = sampleSurfaceHeight(hm, targetX, targetZ);

    // Cast straight down from above the map center.
    const hit = rayMarchHeightmap(hm, targetX, 200, targetZ, 0, -1, 0);
    expect(hit).not.toBeNull();
    expect(hit!.x).toBeCloseTo(targetX, 1);
    expect(hit!.z).toBeCloseTo(targetZ, 1);
    expect(hit!.y).toBeCloseTo(expectedY, 0);

    // Ray entirely outside map bounds returns null.
    expect(rayMarchHeightmap(hm, -500, 200, -500, 0, -1, 0)).toBeNull();
    // Empty heightmap never returns NaN.
    expect(
      rayMarchHeightmap(
        { width: 0, height: 0, heights: new Float32Array(0), minHeight: 0, maxHeight: 0 },
        10,
        50,
        10,
        0,
        -1,
        0,
      ),
    ).toBeNull();
  });

  it('tints vertex colors for live grazing and territory borders and restores base colors', () => {
    const layer = new TerrainLayer();
    const map = generateMap({ preset: 'small', seed: 42 });
    layer.setMap(map);

    const chunk = layer.chunks[0]!;
    const initial = new Float32Array(chunk.colorAttr.array as Float32Array);
    const total = map.width * map.height;
    const territory = new Int8Array(new ArrayBuffer(total)).fill(-1);
    const foodRatio = new Uint8Array(new ArrayBuffer(total)).fill(255);

    // Paint a small owned territory patch and graze food on grass/forest tiles.
    for (let y = 20; y < 30; y++) {
      for (let x = 20; x < 30; x++) {
        const idx = y * map.width + x;
        territory[idx] = 0;
        foodRatio[idx] = 10;
      }
    }

    expect(
      layer.applyWorldOverlay({ width: map.width, height: map.height, territory, foodRatio }),
    ).toBe(true);
    const tinted = chunk.colorAttr.array as Float32Array;
    let diffCount = 0;
    for (let i = 0; i < initial.length; i++) {
      if (Math.abs(tinted[i]! - initial[i]!) > 0.01) diffCount++;
    }
    expect(diffCount).toBeGreaterThan(0);

    // Re-applying identical overlay reports no change (skips GPU upload).
    expect(
      layer.applyWorldOverlay({ width: map.width, height: map.height, territory, foodRatio }),
    ).toBe(false);

    // Clearing overlay restores exact base colors.
    expect(layer.applyWorldOverlay(null)).toBe(true);
    const restored = chunk.colorAttr.array as Float32Array;
    for (let i = 0; i < initial.length; i++) {
      expect(restored[i]).toBeCloseTo(initial[i]!, 5);
    }

    layer.destroy();
  });
});
