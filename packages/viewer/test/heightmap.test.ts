import { Biome, generateMap } from '@evolution-island/sim-core';
import { describe, expect, it } from 'vitest';
import { TILE_WORLD_SIZE } from '../src/renderer/camera.js';
import {
  buildHeightmap,
  createViewerRng,
  hashSeedToUint32,
  sampleHeight,
  sampleSurfaceHeight,
  SEA_LEVEL,
} from '../src/renderer/heightmap.js';
import { mergeColoredGeometries } from '../src/renderer/terrain-layer.js';
import { BoxGeometry, ConeGeometry } from 'three';

describe('heightmap & viewer 3D helpers', () => {
  it('builds a deterministic heightmap matching biome elevation ordering', () => {
    const map = generateMap({ preset: 'small', seed: 42 });
    const hmA = buildHeightmap(map);
    const hmB = buildHeightmap(map);

    expect(hmA.heights).toHaveLength((map.width + 1) * (map.height + 1));
    expect(Array.from(hmA.heights)).toEqual(Array.from(hmB.heights));
    expect(hmA.minHeight).toBeLessThan(SEA_LEVEL);
    expect(hmA.maxHeight).toBeGreaterThan(SEA_LEVEL);

    // Average sampled heights per biome should ascend: DeepWater < ShallowWater < Sand < Grass < Forest < Mountain.
    const sums = new Map<number, { sum: number; count: number }>();
    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        const b = map.biomes[y * map.width + x]!;
        const h = sampleHeight(hmA, (x + 0.5) * TILE_WORLD_SIZE, (y + 0.5) * TILE_WORLD_SIZE);
        const entry = sums.get(b) ?? { sum: 0, count: 0 };
        entry.sum += h;
        entry.count++;
        sums.set(b, entry);
      }
    }
    const mean = (b: Biome): number => {
      const e = sums.get(b);
      return e === undefined ? Number.NaN : e.sum / e.count;
    };

    expect(mean(Biome.DeepWater)).toBeLessThan(SEA_LEVEL);
    expect(mean(Biome.ShallowWater)).toBeGreaterThan(mean(Biome.DeepWater));
    expect(mean(Biome.Sand)).toBeGreaterThan(mean(Biome.ShallowWater));
    expect(mean(Biome.Grass)).toBeGreaterThan(mean(Biome.Sand));
    expect(mean(Biome.Mountain)).toBeGreaterThan(mean(Biome.Forest));
  });

  it('guards non-finite and out-of-bounds height samples cleanly', () => {
    const map = generateMap({ preset: 'small', seed: 7 });
    const hm = buildHeightmap(map);
    expect(sampleHeight(hm, Number.NaN, 10)).toBe(SEA_LEVEL);
    expect(sampleHeight(hm, 10, Number.POSITIVE_INFINITY)).toBe(SEA_LEVEL);
    expect(sampleHeight(hm, -999, -999)).toBeCloseTo(hm.heights[0]!, 5);
    expect(sampleSurfaceHeight(hm, 0, 0)).toBeGreaterThanOrEqual(SEA_LEVEL - 0.15);
  });

  it('provides deterministic viewer PRNG and merges colored geometries with normals', () => {
    const r1 = createViewerRng(hashSeedToUint32('island-seed'));
    const r2 = createViewerRng(hashSeedToUint32('island-seed'));
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()]);
    expect(hashSeedToUint32(42)).not.toBe(hashSeedToUint32(43));

    const box = new BoxGeometry(1, 1, 1);
    const cone = new ConeGeometry(1, 2, 5);
    const merged = mergeColoredGeometries([
      { geometry: box, color: 0xff0000 },
      { geometry: cone, color: 0x00ff00 },
    ]);
    expect(merged.getAttribute('position').count).toBeGreaterThan(0);
    expect(merged.getAttribute('normal').count).toBe(merged.getAttribute('position').count);
    expect(merged.getAttribute('color').count).toBe(merged.getAttribute('position').count);
    box.dispose();
    cone.dispose();
    merged.dispose();
  });
});
