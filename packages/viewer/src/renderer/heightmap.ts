import { Biome, type Seed, type WorldMap } from '@evolution-island/sim-core';
import { TILE_WORLD_SIZE } from './camera.js';

/** Sea level in Three.js world units (Y axis). */
export const SEA_LEVEL = 0;

/** Base target elevation per biome in world units (before smoothing & detail noise). */
export const BIOME_BASE_HEIGHT: Readonly<Record<Biome, number>> = {
  [Biome.DeepWater]: -10.5,
  [Biome.ShallowWater]: -1.8,
  [Biome.Sand]: 1.1,
  [Biome.Grass]: 4.8,
  [Biome.Forest]: 7.8,
  [Biome.Mountain]: 22.0,
};

/** Height amplitude of deterministic decorative micro-noise per biome. */
const BIOME_NOISE_AMP: Readonly<Record<Biome, number>> = {
  [Biome.DeepWater]: 1.6,
  [Biome.ShallowWater]: 0.5,
  [Biome.Sand]: 0.65,
  [Biome.Grass]: 2.4,
  [Biome.Forest]: 3.4,
  [Biome.Mountain]: 12.0,
};

const BASE_HEIGHT_BY_BIOME = [
  BIOME_BASE_HEIGHT[Biome.DeepWater],
  BIOME_BASE_HEIGHT[Biome.ShallowWater],
  BIOME_BASE_HEIGHT[Biome.Sand],
  BIOME_BASE_HEIGHT[Biome.Grass],
  BIOME_BASE_HEIGHT[Biome.Forest],
  BIOME_BASE_HEIGHT[Biome.Mountain],
] as const;

const NOISE_AMP_BY_BIOME = [
  BIOME_NOISE_AMP[Biome.DeepWater],
  BIOME_NOISE_AMP[Biome.ShallowWater],
  BIOME_NOISE_AMP[Biome.Sand],
  BIOME_NOISE_AMP[Biome.Grass],
  BIOME_NOISE_AMP[Biome.Forest],
  BIOME_NOISE_AMP[Biome.Mountain],
] as const;

/**
 * Small deterministic PRNG (mulberry32) strictly for decorative 3D placement (trees, rocks,
 * terrain micro-detail). Never used inside sim-core.
 */
export function hashSeedToUint32(seed: Seed): number {
  const str = String(seed);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function createViewerRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashGrid2D(ix: number, iy: number, seedHash: number): number {
  let h = seedHash ^ Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function smoothValueNoise(x: number, y: number, seedHash: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);

  const n00 = hashGrid2D(x0, y0, seedHash);
  const n10 = hashGrid2D(x0 + 1, y0, seedHash);
  const n01 = hashGrid2D(x0, y0 + 1, seedHash);
  const n11 = hashGrid2D(x0 + 1, y0 + 1, seedHash);

  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

/** 2-octave smooth noise in [-1, 1] for decorative terrain relief. */
function reliefNoise(vx: number, vy: number, seedHash: number): number {
  const low = smoothValueNoise(vx * 0.14, vy * 0.14, seedHash);
  const high = smoothValueNoise(vx * 0.37 + 19.3, vy * 0.37 - 7.1, seedHash ^ 0x9e3779b9);
  return (low * 0.68 + high * 0.32) * 2 - 1;
}

export interface Heightmap {
  readonly width: number;
  readonly height: number;
  /** Vertex grid of length (width + 1) * (height + 1). Vertex (vx, vy) sits at tile corner (vx, vy). */
  readonly heights: Float32Array;
  readonly maxHeight: number;
  readonly minHeight: number;
}

/**
 * Derives a smooth corner vertex heightfield purely from the map's discrete `biomes` array and
 * deterministic viewer-side noise so sim-core stays untouched.
 */
export function buildHeightmap(
  map: Pick<WorldMap, 'width' | 'height' | 'biomes' | 'seed'>,
): Heightmap {
  const { width, height, biomes } = map;
  const cols = width + 1;
  const rows = height + 1;
  const raw = new Float32Array(cols * rows);
  const amps = new Float32Array(cols * rows);
  const isMountain = new Uint8Array(cols * rows);
  const seedHash = hashSeedToUint32(map.seed);

  for (let vy = 0; vy < rows; vy++) {
    for (let vx = 0; vx < cols; vx++) {
      let sumBase = 0;
      let sumAmp = 0;
      let count = 0;
      let touchMountain = false;

      // Average up to 4 incident tiles around corner (vx, vy) with zero allocations.
      for (let dy = -1; dy <= 0; dy++) {
        const ty = vy + dy;
        if (ty < 0 || ty >= height) continue;
        const rowOff = ty * width;
        for (let dx = -1; dx <= 0; dx++) {
          const tx = vx + dx;
          if (tx < 0 || tx >= width) continue;
          const biome = biomes[rowOff + tx]!;
          sumBase += BASE_HEIGHT_BY_BIOME[biome] ?? BIOME_BASE_HEIGHT[Biome.DeepWater];
          sumAmp += NOISE_AMP_BY_BIOME[biome] ?? BIOME_NOISE_AMP[Biome.DeepWater];
          if (biome === Biome.Mountain) touchMountain = true;
          count++;
        }
      }

      const idx = vy * cols + vx;
      if (count === 0) {
        raw[idx] = BIOME_BASE_HEIGHT[Biome.DeepWater];
        amps[idx] = BIOME_NOISE_AMP[Biome.DeepWater];
      } else {
        raw[idx] = sumBase / count;
        amps[idx] = sumAmp / count;
      }
      isMountain[idx] = touchMountain ? 1 : 0;
    }
  }

  // Two gentle box-blur passes give organic coastlines and rolling hills while preserving peaks.
  let src = raw;
  let dst = new Float32Array(cols * rows);
  for (let pass = 0; pass < 2; pass++) {
    for (let vy = 0; vy < rows; vy++) {
      const yMin = Math.max(0, vy - 1);
      const yMax = Math.min(rows - 1, vy + 1);
      for (let vx = 0; vx < cols; vx++) {
        const xMin = Math.max(0, vx - 1);
        const xMax = Math.min(cols - 1, vx + 1);
        let sum = 0;
        let wSum = 0;
        for (let ny = yMin; ny <= yMax; ny++) {
          const rowOff = ny * cols;
          for (let nx = xMin; nx <= xMax; nx++) {
            const w = nx === vx && ny === vy ? 4 : nx === vx || ny === vy ? 2 : 1;
            sum += src[rowOff + nx]! * w;
            wSum += w;
          }
        }
        const idx = vy * cols + vx;
        const smoothed = sum / wSum;
        dst[idx] = isMountain[idx] === 1 ? src[idx]! * 0.45 + smoothed * 0.55 : smoothed;
      }
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }

  const heights = src;
  let minHeight = Number.POSITIVE_INFINITY;
  let maxHeight = Number.NEGATIVE_INFINITY;

  for (let vy = 0; vy < rows; vy++) {
    for (let vx = 0; vx < cols; vx++) {
      const idx = vy * cols + vx;
      const n = reliefNoise(vx, vy, seedHash);
      const noiseDelta =
        isMountain[idx] === 1 ? (n * 0.5 + 0.5) * amps[idx]! : n * amps[idx]! * 0.65;
      const h = heights[idx]! + noiseDelta;
      heights[idx] = h;
      if (h < minHeight) minHeight = h;
      if (h > maxHeight) maxHeight = h;
    }
  }

  return {
    width,
    height,
    heights,
    minHeight: Number.isFinite(minHeight) ? minHeight : 0,
    maxHeight: Number.isFinite(maxHeight) ? maxHeight : 0,
  };
}

/** Bilinear terrain elevation sample at Three.js world coordinate `(wx, wz)`. */
export function sampleHeight(
  heightmap: Heightmap,
  wx: number,
  wz: number,
  tileWorldSize = TILE_WORLD_SIZE,
): number {
  if (
    heightmap.width <= 0 ||
    heightmap.height <= 0 ||
    !Number.isFinite(wx) ||
    !Number.isFinite(wz) ||
    tileWorldSize <= 0
  ) {
    return SEA_LEVEL;
  }
  const gx = Math.max(0, Math.min(heightmap.width, wx / tileWorldSize));
  const gz = Math.max(0, Math.min(heightmap.height, wz / tileWorldSize));
  const x0 = Math.min(heightmap.width - 1, Math.floor(gx));
  const z0 = Math.min(heightmap.height - 1, Math.floor(gz));
  const fx = gx - x0;
  const fz = gz - z0;
  const cols = heightmap.width + 1;

  const h00 = heightmap.heights[z0 * cols + x0]!;
  const h10 = heightmap.heights[z0 * cols + x0 + 1]!;
  const h01 = heightmap.heights[(z0 + 1) * cols + x0]!;
  const h11 = heightmap.heights[(z0 + 1) * cols + x0 + 1]!;

  const hx0 = h00 + (h10 - h00) * fx;
  const hx1 = h01 + (h11 - h01) * fx;
  return hx0 + (hx1 - hx0) * fz;
}

/** Surface height for walking/floating objects: never sinks below shallow-water floor. */
export function sampleSurfaceHeight(
  heightmap: Heightmap,
  wx: number,
  wz: number,
  tileWorldSize = TILE_WORLD_SIZE,
): number {
  return Math.max(SEA_LEVEL - 0.15, sampleHeight(heightmap, wx, wz, tileWorldSize));
}

/**
 * Fast allocation-free ray march against the heightmap grid (replaces scanning 500k+ triangles
 * on hover/wheel events). Returns the world hit point `(x, y, z)` or null when the ray misses.
 */
export function rayMarchHeightmap(
  heightmap: Heightmap,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  tileWorldSize = TILE_WORLD_SIZE,
): { readonly x: number; readonly y: number; readonly z: number } | null {
  if (heightmap.width <= 0 || heightmap.height <= 0 || dy === 0) return null;

  const worldW = heightmap.width * tileWorldSize;
  const worldH = heightmap.height * tileWorldSize;
  const yMax = Math.max(SEA_LEVEL + 1, heightmap.maxHeight + 1);
  const yMin = Math.min(SEA_LEVEL - 1, heightmap.minHeight - 1);

  // Intersect ray with vertical slab [yMin, yMax] first.
  const tA = (yMax - oy) / dy;
  const tB = (yMin - oy) / dy;
  const tStart = Math.max(0, Math.min(tA, tB));
  const tEnd = Math.max(tA, tB);
  if (tEnd < 0 || tEnd <= tStart) return null;

  const sampleBounded = (wx: number, wz: number): number =>
    wx >= 0 && wx < worldW && wz >= 0 && wz < worldH
      ? sampleSurfaceHeight(heightmap, wx, wz, tileWorldSize)
      : SEA_LEVEL - 1;

  // Clip against XZ bounds with small margin.
  const span = tEnd - tStart;
  const step = Math.max(tileWorldSize * 0.45, span / 220);
  let prevT = tStart;
  let prevDiff = oy + dy * prevT - sampleBounded(ox + dx * prevT, oz + dz * prevT);

  for (let t = tStart + step; t <= tEnd + step; t += step) {
    const curT = Math.min(t, tEnd);
    const wx = ox + dx * curT;
    const wz = oz + dz * curT;
    const wy = oy + dy * curT;
    const h = sampleBounded(wx, wz);
    const diff = wy - h;

    if (diff <= 0) {
      // Binary refine between prevT and curT for crisp mountain peak picking.
      let lo = prevT;
      let hi = curT;
      if (prevDiff > 0) {
        for (let iter = 0; iter < 6; iter++) {
          const mid = (lo + hi) * 0.5;
          const my = oy + dy * mid;
          const mh = sampleBounded(ox + dx * mid, oz + dz * mid);
          if (my > mh) lo = mid;
          else hi = mid;
        }
      }
      const hitT = (lo + hi) * 0.5;
      const hx = ox + dx * hitT;
      const hz = oz + dz * hitT;
      if (hx < 0 || hx >= worldW || hz < 0 || hz >= worldH) {
        prevT = curT;
        prevDiff = diff;
        continue;
      }
      return { x: hx, y: oy + dy * hitT, z: hz };
    }
    prevT = curT;
    prevDiff = diff;
  }

  // Fallback: intersect y = SEA_LEVEL plane.
  const tSea = (SEA_LEVEL - oy) / dy;
  if (tSea < 0) return null;
  const sx = ox + dx * tSea;
  const sz = oz + dz * tSea;
  if (sx < 0 || sx >= worldW || sz < 0 || sz >= worldH) return null;
  return { x: sx, y: SEA_LEVEL, z: sz };
}
