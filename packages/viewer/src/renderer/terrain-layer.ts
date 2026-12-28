import type { WorldOverlayBuffer } from '@evolution-island/shared';
import {
  Biome,
  DEFAULT_CONFIG,
  type MapGenConfig,
  type SimConfig,
  type WorldMap,
} from '@evolution-island/sim-core';
import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DodecahedronGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  OctahedronGeometry,
  PlaneGeometry,
  Vector3,
} from 'three';
import { TILE_WORLD_SIZE } from './camera.js';
import { computeChunkGrid, type ChunkDescriptor } from './chunks.js';
import {
  buildHeightmap,
  createViewerRng,
  hashSeedToUint32,
  sampleHeight,
  sampleSurfaceHeight,
  SEA_LEVEL,
  type Heightmap,
} from './heightmap.js';
import { BIOME_COLORS, tileColorRgb, tribeColor } from './palette.js';

export type RenderableMap = Pick<
  WorldMap,
  | 'preset'
  | 'seed'
  | 'width'
  | 'height'
  | 'hash'
  | 'walkableCount'
  | 'biomes'
  | 'maxFood'
  | 'spawnZones'
  | 'hotspots'
>;

export interface TerrainChunkEntry {
  readonly descriptor: ChunkDescriptor;
  readonly mesh: Mesh;
  readonly bounds: Box3;
  readonly baseColors: Float32Array;
  readonly colorAttr: BufferAttribute;
}

/** Explicit draw order for transparent layers so ocean never washes over ground overlays/rings. */
export const RENDER_ORDER = {
  SEABED: 0,
  WATER: 1,
  OVERLAY: 2,
  CREATURE_RING: 3,
} as const;

/**
 * Converts a list of geometries into a single non-indexed BufferGeometry with
 * `position`, `normal`, and `color` attributes so instanced low-poly props use 1 draw call.
 */
export function mergeColoredGeometries(
  parts: readonly { readonly geometry: BufferGeometry; readonly color: number }[],
): BufferGeometry {
  let totalVerts = 0;
  const nonIndexed = parts.map(({ geometry, color }) => {
    const g = geometry.index !== null ? geometry.toNonIndexed() : geometry.clone();
    if (!g.hasAttribute('normal')) {
      g.computeVertexNormals();
    }
    const pos = g.getAttribute('position');
    totalVerts += pos.count;
    return { g, color: new Color(color), count: pos.count };
  });

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);

  let offset = 0;
  for (const part of nonIndexed) {
    const pos = part.g.getAttribute('position');
    const norm = part.g.getAttribute('normal');
    for (let i = 0; i < part.count; i++) {
      const dst = (offset + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);
      normals[dst] = norm.getX(i);
      normals[dst + 1] = norm.getY(i);
      normals[dst + 2] = norm.getZ(i);
      colors[dst] = part.color.r;
      colors[dst + 1] = part.color.g;
      colors[dst + 2] = part.color.b;
    }
    offset += part.count;
    part.g.dispose();
  }

  const merged = new BufferGeometry();
  merged.setAttribute('position', new BufferAttribute(positions, 3));
  merged.setAttribute('normal', new BufferAttribute(normals, 3));
  merged.setAttribute('color', new BufferAttribute(colors, 3));
  return merged;
}

/**
 * Builds a flat-ribbon ring whose vertices conform to `heightmap` elevation so ground rings
 * hug hillsides and coastlines cleanly without clipping under slopes.
 */
export function buildTerrainRingGeometry(
  heightmap: Heightmap | null,
  cx: number,
  cz: number,
  innerRadius: number,
  outerRadius: number,
  segments: number,
  yOffset: number,
): BufferGeometry {
  const safeInner = Math.max(0, innerRadius);
  const safeOuter = Math.max(safeInner + 0.1, outerRadius);
  const vertCount = (segments + 1) * 2;
  const positions = new Float32Array(vertCount * 3);
  const indices = new Uint16Array(segments * 6);

  for (let i = 0; i <= segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    const ix = cx + cos * safeInner;
    const iz = cz + sin * safeInner;
    const iy = (heightmap !== null ? sampleSurfaceHeight(heightmap, ix, iz) : SEA_LEVEL) + yOffset;

    const ox = cx + cos * safeOuter;
    const oz = cz + sin * safeOuter;
    const oy = (heightmap !== null ? sampleSurfaceHeight(heightmap, ox, oz) : SEA_LEVEL) + yOffset;

    const base = i * 2 * 3;
    positions[base] = ix;
    positions[base + 1] = iy;
    positions[base + 2] = iz;
    positions[base + 3] = ox;
    positions[base + 4] = oy;
    positions[base + 5] = oz;
  }

  let ptr = 0;
  for (let i = 0; i < segments; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices[ptr++] = a;
    indices[ptr++] = c;
    indices[ptr++] = b;
    indices[ptr++] = b;
    indices[ptr++] = c;
    indices[ptr++] = d;
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(positions, 3));
  geom.setIndex(new BufferAttribute(indices, 1));
  return geom;
}

/**
 * Builds a subdivided disc conforming to `heightmap` elevation (plus optional minimum Y floor
 * for floods so flooded terrain sits above water and hugs raised ground cleanly).
 */
export function buildTerrainDiscGeometry(
  heightmap: Heightmap | null,
  cx: number,
  cz: number,
  radius: number,
  radialSegments: number,
  ringCount: number,
  yOffset: number,
  minY = Number.NEGATIVE_INFINITY,
): BufferGeometry {
  const safeRings = Math.max(1, ringCount);
  const safeSegs = Math.max(6, radialSegments);
  const vertCount = 1 + safeRings * (safeSegs + 1);
  const positions = new Float32Array(vertCount * 3);
  const indices = new Uint16Array(safeSegs * 3 + (safeRings - 1) * safeSegs * 6);

  const sampleY = (x: number, z: number): number => {
    const base = heightmap !== null ? sampleSurfaceHeight(heightmap, x, z) : SEA_LEVEL;
    return Math.max(minY, base + yOffset);
  };

  positions[0] = cx;
  positions[1] = sampleY(cx, cz);
  positions[2] = cz;

  let vIdx = 1;
  for (let r = 1; r <= safeRings; r++) {
    const rad = (r / safeRings) * radius;
    for (let s = 0; s <= safeSegs; s++) {
      const angle = (s / safeSegs) * Math.PI * 2;
      const x = cx + Math.cos(angle) * rad;
      const z = cz + Math.sin(angle) * rad;
      const off = vIdx * 3;
      positions[off] = x;
      positions[off + 1] = sampleY(x, z);
      positions[off + 2] = z;
      vIdx++;
    }
  }

  let ptr = 0;
  // Inner fan.
  for (let s = 0; s < safeSegs; s++) {
    indices[ptr++] = 0;
    indices[ptr++] = 1 + s + 1;
    indices[ptr++] = 1 + s;
  }
  // Outer rings.
  const stride = safeSegs + 1;
  for (let r = 1; r < safeRings; r++) {
    const innerStart = 1 + (r - 1) * stride;
    const outerStart = 1 + r * stride;
    for (let s = 0; s < safeSegs; s++) {
      const a = innerStart + s;
      const b = innerStart + s + 1;
      const c = outerStart + s;
      const d = outerStart + s + 1;
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = c;
    }
  }

  const geom = new BufferGeometry();
  geom.setAttribute('position', new BufferAttribute(positions, 3));
  geom.setIndex(new BufferAttribute(indices, 1));
  return geom;
}

function createTreeGeometry(): BufferGeometry {
  const trunk = new CylinderGeometry(0.45, 0.7, 3.6, 5);
  trunk.translate(0, 1.8, 0);
  const crownLow = new ConeGeometry(2.6, 4.4, 6);
  crownLow.translate(0, 4.8, 0);
  const crownHigh = new ConeGeometry(1.9, 3.8, 6);
  crownHigh.translate(0, 7.2, 0);
  const merged = mergeColoredGeometries([
    { geometry: trunk, color: 0x6b4c35 },
    { geometry: crownLow, color: 0x2f7d41 },
    { geometry: crownHigh, color: 0x3e9b52 },
  ]);
  trunk.dispose();
  crownLow.dispose();
  crownHigh.dispose();
  return merged;
}

function createRockGeometry(): BufferGeometry {
  const rock = new DodecahedronGeometry(2.2, 0);
  rock.scale(1.15, 0.78, 1.0);
  rock.translate(0, 0.9, 0);
  const merged = mergeColoredGeometries([{ geometry: rock, color: 0x7c8594 }]);
  rock.dispose();
  return merged;
}

function createHotspotCrystalGeometry(): BufferGeometry {
  const crystal = new OctahedronGeometry(2.6, 0);
  crystal.scale(0.85, 1.55, 0.85);
  crystal.translate(0, 5.2, 0);
  const merged = mergeColoredGeometries([{ geometry: crystal, color: 0xfacc15 }]);
  crystal.dispose();
  return merged;
}

function createBannerGeometry(flagColor: number): BufferGeometry {
  const pole = new CylinderGeometry(0.28, 0.34, 11, 6);
  pole.translate(0, 5.5, 0);
  const flag = new ConeGeometry(2.2, 4.2, 3);
  flag.rotateZ(-Math.PI / 2);
  flag.translate(2.1, 9.2, 0);
  const merged = mergeColoredGeometries([
    { geometry: pole, color: 0xcbd5e1 },
    { geometry: flag, color: flagColor },
  ]);
  pole.dispose();
  flag.dispose();
  return merged;
}

/** Writes smooth biome-weighted linear RGB for corner vertex `(vx, vy)` directly into `colors`. */
function writeCornerVertexColor(
  map: RenderableMap,
  height: number,
  vx: number,
  vy: number,
  mapConfig: MapGenConfig,
  colors: Float32Array,
  outIdx: number,
  scratch: Color,
): void {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let wSum = 0;

  for (let dy = -1; dy <= 0; dy++) {
    const ty = vy + dy;
    if (ty < 0 || ty >= map.height) continue;
    const rowOff = ty * map.width;
    for (let dx = -1; dx <= 0; dx++) {
      const tx = vx + dx;
      if (tx < 0 || tx >= map.width) continue;
      const idx = rowOff + tx;
      const biome = map.biomes[idx]!;
      const rgb = tileColorRgb(biome, map.maxFood[idx]!, mapConfig);
      const weight =
        biome === Biome.Mountain
          ? 1.35
          : biome === Biome.Sand
            ? 1.2
            : biome === Biome.DeepWater
              ? 0.75
              : 1.0;
      rSum += rgb[0] * weight;
      gSum += rgb[1] * weight;
      bSum += rgb[2] * weight;
      wSum += weight;
    }
  }

  let r = wSum > 0 ? rSum / wSum : BIOME_COLORS[Biome.DeepWater][0];
  let g = wSum > 0 ? gSum / wSum : BIOME_COLORS[Biome.DeepWater][1];
  let b = wSum > 0 ? bSum / wSum : BIOME_COLORS[Biome.DeepWater][2];

  // Snow-capped high mountain peaks for crisp low-poly silhouette.
  if (height > 23.5) {
    const t = Math.max(0, Math.min(1, (height - 23.5) / 6.5));
    r = r + (236 - r) * t;
    g = g + (242 - g) * t;
    b = b + (250 - b) * t;
  } else if (height > 15.0) {
    const t = Math.max(0, Math.min(1, (height - 15.0) / 8.0)) * 0.35;
    r = r + (125 - r) * t;
    g = g + (131 - g) * t;
    b = b + (142 - b) * t;
  } else if (height < -1.0) {
    // Deeper seabed blends gently toward the seamless ocean floor color.
    const t = Math.max(0, Math.min(1, (-height - 1.0) / 10.0)) * 0.5;
    r = r + (BIOME_COLORS[Biome.DeepWater][0] - r) * t;
    g = g + (BIOME_COLORS[Biome.DeepWater][1] - g) * t;
    b = b + (BIOME_COLORS[Biome.DeepWater][2] - b) * t;
  }

  scratch.setRGB(r / 255, g / 255, b / 255).convertSRGBToLinear();
  colors[outIdx] = scratch.r;
  colors[outIdx + 1] = scratch.g;
  colors[outIdx + 2] = scratch.b;
}

function buildChunkGeometry(
  map: RenderableMap,
  heightmap: Heightmap,
  chunk: ChunkDescriptor,
  mapConfig: MapGenConfig,
  scratchColor: Color,
): {
  readonly geometry: BufferGeometry;
  readonly bounds: Box3;
  readonly baseColors: Float32Array;
  readonly colorAttr: BufferAttribute;
} {
  const vxCount = chunk.tilesW + 1;
  const vzCount = chunk.tilesH + 1;
  const vertCount = vxCount * vzCount;
  const positions = new Float32Array(vertCount * 3);
  const colors = new Float32Array(vertCount * 3);
  const hmCols = heightmap.width + 1;

  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (let lz = 0; lz < vzCount; lz++) {
    const vz = chunk.tileY + lz;
    const wz = vz * TILE_WORLD_SIZE;
    for (let lx = 0; lx < vxCount; lx++) {
      const vx = chunk.tileX + lx;
      const wx = vx * TILE_WORLD_SIZE;
      const h = heightmap.heights[vz * hmCols + vx]!;
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;

      const out = (lz * vxCount + lx) * 3;
      positions[out] = wx;
      positions[out + 1] = h;
      positions[out + 2] = wz;

      writeCornerVertexColor(map, h, vx, vz, mapConfig, colors, out, scratchColor);
    }
  }

  const quadCount = chunk.tilesW * chunk.tilesH;
  const indices = new Uint16Array(quadCount * 6);
  let iPtr = 0;
  for (let lz = 0; lz < chunk.tilesH; lz++) {
    for (let lx = 0; lx < chunk.tilesW; lx++) {
      const a = lz * vxCount + lx;
      const b = a + 1;
      const c = a + vxCount;
      const d = c + 1;
      if (((chunk.tileX + lx + chunk.tileY + lz) & 1) === 0) {
        indices[iPtr++] = a;
        indices[iPtr++] = c;
        indices[iPtr++] = b;
        indices[iPtr++] = b;
        indices[iPtr++] = c;
        indices[iPtr++] = d;
      } else {
        indices[iPtr++] = a;
        indices[iPtr++] = c;
        indices[iPtr++] = d;
        indices[iPtr++] = a;
        indices[iPtr++] = d;
        indices[iPtr++] = b;
      }
    }
  }

  const baseColors = new Float32Array(colors);
  const colorAttr = new BufferAttribute(colors, 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setAttribute('color', colorAttr);
  geometry.setIndex(new BufferAttribute(indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();

  const bounds = new Box3();
  bounds.min.set(
    chunk.tileX * TILE_WORLD_SIZE,
    Math.min(minY, SEA_LEVEL),
    chunk.tileY * TILE_WORLD_SIZE,
  );
  bounds.max.set(
    (chunk.tileX + chunk.tilesW) * TILE_WORLD_SIZE,
    Math.max(maxY, SEA_LEVEL) + 12,
    (chunk.tileY + chunk.tilesH) * TILE_WORLD_SIZE,
  );

  return { geometry, bounds, baseColors, colorAttr };
}

export class TerrainLayer {
  readonly root = new Group();
  readonly terrainGroup = new Group();
  readonly propsGroup = new Group();
  readonly overlayGroup = new Group();

  chunks: readonly TerrainChunkEntry[] = [];
  heightmap: Heightmap | null = null;

  private readonly terrainMaterial: MeshLambertMaterial;
  private readonly seabedMaterial: MeshLambertMaterial;
  private readonly waterMaterial: MeshLambertMaterial;
  private readonly propMaterial: MeshLambertMaterial;
  private readonly hotspotMaterial: MeshLambertMaterial;
  private seabedMesh: Mesh | null = null;
  private waterMesh: Mesh | null = null;
  private hotspotCrystals: InstancedMesh | null = null;
  private currentMap: RenderableMap | null = null;
  private latestOverlay: WorldOverlayBuffer | null = null;
  private overlaysVisible = true;
  private readonly tribeLinearRgb = new Float32Array(24);
  private readonly disposableGeometries: BufferGeometry[] = [];
  private readonly disposableMaterials: (MeshLambertMaterial | MeshBasicMaterial)[] = [];
  private readonly baseTerrainColor = new Color(0xffffff);
  private readonly winterTerrainColor = new Color(0xd8ecff);
  private readonly baseSeabedColor = new Color(
    BIOME_COLORS[Biome.DeepWater][0] / 255,
    BIOME_COLORS[Biome.DeepWater][1] / 255,
    BIOME_COLORS[Biome.DeepWater][2] / 255,
  ).convertSRGBToLinear();
  private readonly winterSeabedColor = new Color(0x163857);
  private readonly baseWaterColor = new Color(0x1e6fa0);
  private readonly winterWaterColor = new Color(0x3a7ca5);
  private readonly grazedColor = new Color(0.56, 0.45, 0.26).convertSRGBToLinear();
  private readonly tmpColor = new Color();

  constructor() {
    for (let t = 0; t < 8; t++) {
      this.tmpColor.setHex(tribeColor(t));
      this.tribeLinearRgb[t * 3] = this.tmpColor.r;
      this.tribeLinearRgb[t * 3 + 1] = this.tmpColor.g;
      this.tribeLinearRgb[t * 3 + 2] = this.tmpColor.b;
    }

    this.terrainMaterial = new MeshLambertMaterial({
      vertexColors: true,
      flatShading: true,
    });
    this.seabedMaterial = new MeshLambertMaterial({
      color: this.baseSeabedColor.clone(),
    });
    this.waterMaterial = new MeshLambertMaterial({
      color: this.baseWaterColor.clone(),
      transparent: true,
      opacity: 0.68,
      depthWrite: false,
    });
    this.propMaterial = new MeshLambertMaterial({
      vertexColors: true,
      flatShading: true,
    });
    this.hotspotMaterial = new MeshLambertMaterial({
      vertexColors: true,
      flatShading: true,
      emissive: new Color(0xf59e0b),
      emissiveIntensity: 0.5,
    });

    this.root.add(this.terrainGroup, this.propsGroup, this.overlayGroup);
  }

  setMap(map: RenderableMap, config: SimConfig = DEFAULT_CONFIG): void {
    this.clear();

    this.currentMap = map;
    const heightmap = buildHeightmap(map);
    this.heightmap = heightmap;
    const descriptors = computeChunkGrid(map.width, map.height);
    const builtChunks: TerrainChunkEntry[] = [];

    for (const descriptor of descriptors) {
      const { geometry, bounds, baseColors, colorAttr } = buildChunkGeometry(
        map,
        heightmap,
        descriptor,
        config.map,
        this.tmpColor,
      );
      this.disposableGeometries.push(geometry);
      const mesh = new Mesh(geometry, this.terrainMaterial);
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.terrainGroup.add(mesh);
      builtChunks.push({ descriptor, mesh, bounds, baseColors, colorAttr });
    }
    this.chunks = builtChunks;

    this.buildOceanPlanes(map.width, map.height);
    this.buildProps(map, heightmap);
    this.buildOverlays(map, heightmap);
  }

  setOverlaysVisible(visible: boolean): void {
    this.overlaysVisible = visible;
    this.overlayGroup.visible = visible;
    if (this.latestOverlay !== null) {
      this.reapplyOverlayColors();
    }
  }

  /**
   * Blends live grazing (foodRatio) and tribe territory tint/borders directly into chunk vertex
   * colors. Only marks `colorAttr.needsUpdate` on chunks that actually changed.
   */
  applyWorldOverlay(overlay: WorldOverlayBuffer | null): boolean {
    this.latestOverlay = overlay;
    if (this.currentMap === null || this.chunks.length === 0) return false;
    return this.reapplyOverlayColors();
  }

  private reapplyOverlayColors(): boolean {
    const map = this.currentMap;
    if (map === null) return false;
    const overlay = this.latestOverlay;
    const showTerritory = this.overlaysVisible && overlay !== null;
    const width = map.width;
    const height = map.height;
    const biomes = map.biomes;
    const maxFood = map.maxFood;
    const gR = this.grazedColor.r;
    const gG = this.grazedColor.g;
    const gB = this.grazedColor.b;
    let anyChanged = false;

    for (const entry of this.chunks) {
      const { descriptor, baseColors, colorAttr } = entry;
      const arr = colorAttr.array as Float32Array;
      if (overlay === null) {
        let changed = false;
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] !== baseColors[i]) {
            arr[i] = baseColors[i]!;
            changed = true;
          }
        }
        if (changed) {
          colorAttr.needsUpdate = true;
          anyChanged = true;
        }
        continue;
      }

      const vxCount = descriptor.tilesW + 1;
      const vzCount = descriptor.tilesH + 1;
      const territory = overlay.territory;
      const foodRatio = overlay.foodRatio;
      let changed = false;

      for (let lz = 0; lz < vzCount; lz++) {
        const vy = descriptor.tileY + lz;
        for (let lx = 0; lx < vxCount; lx++) {
          const vx = descriptor.tileX + lx;
          let foodSum = 0;
          let foodCount = 0;
          let firstOwner = -2;
          let ownerCount = 0;
          let hasEdge = false;

          for (let dy = -1; dy <= 0; dy++) {
            const ty = vy + dy;
            if (ty < 0 || ty >= height) continue;
            const rowOff = ty * width;
            for (let dx = -1; dx <= 0; dx++) {
              const tx = vx + dx;
              if (tx < 0 || tx >= width) continue;
              const idx = rowOff + tx;
              const biome = biomes[idx]!;
              if ((biome === Biome.Grass || biome === Biome.Forest) && maxFood[idx]! > 0) {
                foodSum += foodRatio[idx]! / 255;
                foodCount++;
              }
              if (showTerritory) {
                const owner = territory[idx]!;
                if (owner >= 0) {
                  if (firstOwner === -2) firstOwner = owner;
                  else if (owner !== firstOwner) hasEdge = true;
                  ownerCount++;
                } else {
                  hasEdge = true;
                }
              }
            }
          }

          const out = (lz * vxCount + lx) * 3;
          let r = baseColors[out]!;
          let g = baseColors[out + 1]!;
          let b = baseColors[out + 2]!;

          if (foodCount > 0) {
            const fullness = foodSum / foodCount;
            if (fullness < 0.92) {
              const dry = (1 - fullness) * 0.42;
              r += (gR - r) * dry;
              g += (gG - g) * dry;
              b += (gB - b) * dry;
            }
          }

          if (showTerritory && ownerCount > 0 && firstOwner >= 0) {
            const tIdx = (firstOwner % 8) * 3;
            const tr = this.tribeLinearRgb[tIdx]!;
            const tg = this.tribeLinearRgb[tIdx + 1]!;
            const tb = this.tribeLinearRgb[tIdx + 2]!;
            const mix = hasEdge ? 0.42 : 0.14;
            r += (tr - r) * mix;
            g += (tg - g) * mix;
            b += (tb - b) * mix;
          }

          if (
            Math.abs(arr[out]! - r) > 0.002 ||
            Math.abs(arr[out + 1]! - g) > 0.002 ||
            Math.abs(arr[out + 2]! - b) > 0.002
          ) {
            arr[out] = r;
            arr[out + 1] = g;
            arr[out + 2] = b;
            changed = true;
          }
        }
      }

      if (changed) {
        colorAttr.needsUpdate = true;
        anyChanged = true;
      }
    }

    return anyChanged;
  }

  setWinter(winter: boolean): void {
    this.terrainMaterial.color.copy(winter ? this.winterTerrainColor : this.baseTerrainColor);
    this.seabedMaterial.color.copy(winter ? this.winterSeabedColor : this.baseSeabedColor);
    this.waterMaterial.color.copy(winter ? this.winterWaterColor : this.baseWaterColor);
  }

  /** Subtle living animation when frames are rendering (water shimmer + hotspot crystal bob). */
  updateAnimation(nowMs: number): void {
    if (this.waterMesh !== null) {
      this.waterMesh.position.y = SEA_LEVEL + Math.sin(nowMs * 0.0012) * 0.14;
    }
    if (this.hotspotCrystals !== null) {
      this.hotspotCrystals.position.y = Math.sin(nowMs * 0.0024) * 0.7;
    }
  }

  getChunkCount(): number {
    return this.chunks.length;
  }

  clear(): void {
    this.terrainGroup.clear();
    this.propsGroup.clear();
    this.overlayGroup.clear();
    if (this.seabedMesh !== null) {
      this.root.remove(this.seabedMesh);
      this.seabedMesh = null;
    }
    if (this.waterMesh !== null) {
      this.root.remove(this.waterMesh);
      this.waterMesh = null;
    }
    this.chunks = [];
    this.heightmap = null;
    this.currentMap = null;
    this.latestOverlay = null;
    this.hotspotCrystals = null;

    for (const geom of this.disposableGeometries) geom.dispose();
    for (const mat of this.disposableMaterials) mat.dispose();
    this.disposableGeometries.length = 0;
    this.disposableMaterials.length = 0;
  }

  destroy(): void {
    this.clear();
    this.terrainMaterial.dispose();
    this.seabedMaterial.dispose();
    this.waterMaterial.dispose();
    this.propMaterial.dispose();
    this.hotspotMaterial.dispose();
  }

  /**
   * Adds a deep endless seabed matching `DeepWater` underneath the chunked island plus a
   * translucent ocean plane above it so there is no visible rectangular cutoff at the map border.
   * Water has `receiveShadow = false` so directional shadow frustum edges never split the ocean.
   */
  private buildOceanPlanes(widthTiles: number, heightTiles: number): void {
    const worldW = widthTiles * TILE_WORLD_SIZE;
    const worldH = heightTiles * TILE_WORLD_SIZE;
    const extent = Math.max(worldW, worldH) * 8;

    const seabedGeom = new PlaneGeometry(extent, extent, 1, 1);
    seabedGeom.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(seabedGeom);
    const seabed = new Mesh(seabedGeom, this.seabedMaterial);
    seabed.position.set(worldW * 0.5, -10.8, worldH * 0.5);
    seabed.receiveShadow = false;
    seabed.renderOrder = RENDER_ORDER.SEABED;
    this.seabedMesh = seabed;
    this.root.add(seabed);

    const waterGeom = new PlaneGeometry(extent, extent, 1, 1);
    waterGeom.rotateX(-Math.PI / 2);
    this.disposableGeometries.push(waterGeom);
    const water = new Mesh(waterGeom, this.waterMaterial);
    water.position.set(worldW * 0.5, SEA_LEVEL, worldH * 0.5);
    water.receiveShadow = false;
    water.renderOrder = RENDER_ORDER.WATER;
    this.waterMesh = water;
    this.root.add(water);
  }

  private buildProps(map: RenderableMap, heightmap: Heightmap): void {
    const rng = createViewerRng(hashSeedToUint32(map.seed) ^ 0xa53a9b17);
    const totalTiles = map.width * map.height;
    const maxTrees = totalTiles <= 128 * 128 ? 900 : totalTiles <= 256 * 256 ? 1200 : 1400;
    const maxRocks = totalTiles <= 128 * 128 ? 220 : totalTiles <= 256 * 256 ? 300 : 360;

    const forestTiles: number[] = [];
    const mountainTiles: number[] = [];
    for (let i = 0; i < totalTiles; i++) {
      const b = map.biomes[i]!;
      if (b === Biome.Forest) forestTiles.push(i);
      else if (b === Biome.Mountain) mountainTiles.push(i);
    }

    const mat = new Matrix4();
    const tmpScale = new Vector3();

    if (forestTiles.length > 0) {
      const treeStride = Math.max(1, Math.ceil(forestTiles.length / maxTrees));
      const treeGeom = createTreeGeometry();
      this.disposableGeometries.push(treeGeom);
      const chosen: number[] = [];
      for (let i = 0; i < forestTiles.length; i += treeStride) {
        if (rng() < 0.72) chosen.push(forestTiles[i]!);
      }
      if (chosen.length > 0) {
        const trees = new InstancedMesh(treeGeom, this.propMaterial, chosen.length);
        trees.castShadow = totalTiles <= 64 * 64;
        trees.receiveShadow = true;
        for (let i = 0; i < chosen.length; i++) {
          const tileIdx = chosen[i]!;
          const tx = tileIdx % map.width;
          const ty = Math.floor(tileIdx / map.width);
          const px = (tx + 0.2 + rng() * 0.6) * TILE_WORLD_SIZE;
          const pz = (ty + 0.2 + rng() * 0.6) * TILE_WORLD_SIZE;
          const py = sampleHeight(heightmap, px, pz) - 0.35;
          const scale = 0.68 + rng() * 0.55;
          mat.makeRotationY(rng() * Math.PI * 2);
          tmpScale.set(scale, scale * (0.9 + rng() * 0.3), scale);
          mat.scale(tmpScale);
          mat.setPosition(px, py, pz);
          trees.setMatrixAt(i, mat);
          const tint = 0.78 + rng() * 0.22;
          this.tmpColor.setRGB(tint, tint, tint);
          trees.setColorAt(i, this.tmpColor);
        }
        trees.instanceMatrix.needsUpdate = true;
        if (trees.instanceColor !== null) trees.instanceColor.needsUpdate = true;
        this.propsGroup.add(trees);
      }
    }

    if (mountainTiles.length > 0) {
      const rockStride = Math.max(1, Math.ceil(mountainTiles.length / maxRocks));
      const rockGeom = createRockGeometry();
      this.disposableGeometries.push(rockGeom);
      const chosen: number[] = [];
      for (let i = 0; i < mountainTiles.length; i += rockStride) {
        if (rng() < 0.6) chosen.push(mountainTiles[i]!);
      }
      if (chosen.length > 0) {
        const rocks = new InstancedMesh(rockGeom, this.propMaterial, chosen.length);
        for (let i = 0; i < chosen.length; i++) {
          const tileIdx = chosen[i]!;
          const tx = tileIdx % map.width;
          const ty = Math.floor(tileIdx / map.width);
          const px = (tx + 0.2 + rng() * 0.6) * TILE_WORLD_SIZE;
          const pz = (ty + 0.2 + rng() * 0.6) * TILE_WORLD_SIZE;
          const py = sampleHeight(heightmap, px, pz) - 0.8;
          const scale = 0.6 + rng() * 0.75;
          mat.makeRotationY(rng() * Math.PI * 2);
          tmpScale.set(scale, scale * (0.7 + rng() * 0.6), scale);
          mat.scale(tmpScale);
          mat.setPosition(px, py, pz);
          rocks.setMatrixAt(i, mat);
          const shade = 0.76 + rng() * 0.24;
          this.tmpColor.setRGB(shade, shade, shade);
          rocks.setColorAt(i, this.tmpColor);
        }
        rocks.instanceMatrix.needsUpdate = true;
        if (rocks.instanceColor !== null) rocks.instanceColor.needsUpdate = true;
        this.propsGroup.add(rocks);
      }
    }
  }

  private buildOverlays(map: RenderableMap, heightmap: Heightmap): void {
    // Spawn zone terrain-conforming rings & tribe banners.
    for (const zone of map.spawnZones) {
      const cx = (zone.x + 0.5) * TILE_WORLD_SIZE;
      const cz = (zone.y + 0.5) * TILE_WORLD_SIZE;
      const color = tribeColor(zone.tribeId);

      const radius = Math.max(TILE_WORLD_SIZE, zone.radius * TILE_WORLD_SIZE);
      const ringGeom = buildTerrainRingGeometry(heightmap, cx, cz, radius - 1.1, radius, 48, 0.75);
      this.disposableGeometries.push(ringGeom);
      const ringMat = new MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.78,
        side: DoubleSide,
        depthWrite: false,
      });
      this.disposableMaterials.push(ringMat);
      const ring = new Mesh(ringGeom, ringMat);
      ring.renderOrder = RENDER_ORDER.OVERLAY;
      this.overlayGroup.add(ring);

      const bannerGeom = createBannerGeometry(color);
      this.disposableGeometries.push(bannerGeom);
      const banner = new Mesh(bannerGeom, this.propMaterial);
      banner.position.set(cx, Math.max(SEA_LEVEL, sampleHeight(heightmap, cx, cz)), cz);
      this.overlayGroup.add(banner);
    }

    // Food hotspot glowing crystals & terrain-conforming golden auras.
    if (map.hotspots.length > 0) {
      const crystalGeom = createHotspotCrystalGeometry();
      this.disposableGeometries.push(crystalGeom);
      const crystals = new InstancedMesh(crystalGeom, this.hotspotMaterial, map.hotspots.length);
      const mat = new Matrix4();

      for (let i = 0; i < map.hotspots.length; i++) {
        const spot = map.hotspots[i]!;
        const cx = (spot.x + 0.5) * TILE_WORLD_SIZE;
        const cz = (spot.y + 0.5) * TILE_WORLD_SIZE;
        const cy = Math.max(SEA_LEVEL, sampleHeight(heightmap, cx, cz));
        mat.makeTranslation(cx, cy, cz);
        crystals.setMatrixAt(i, mat);

        const radius = Math.max(TILE_WORLD_SIZE, spot.radius * TILE_WORLD_SIZE);
        const auraGeom = buildTerrainRingGeometry(
          heightmap,
          cx,
          cz,
          radius - 0.9,
          radius,
          40,
          0.85,
        );
        this.disposableGeometries.push(auraGeom);
        const auraMat = new MeshBasicMaterial({
          color: 0xfacc15,
          transparent: true,
          opacity: 0.6,
          side: DoubleSide,
          depthWrite: false,
        });
        this.disposableMaterials.push(auraMat);
        const aura = new Mesh(auraGeom, auraMat);
        aura.renderOrder = RENDER_ORDER.OVERLAY;
        this.overlayGroup.add(aura);
      }
      crystals.instanceMatrix.needsUpdate = true;
      this.hotspotCrystals = crystals;
      this.overlayGroup.add(crystals);
    }
  }
}
