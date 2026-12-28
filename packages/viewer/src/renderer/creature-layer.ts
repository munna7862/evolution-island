import type { CreatureBuffer } from '@evolution-island/shared';
import { Action } from '@evolution-island/sim-core';
import {
  BoxGeometry,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  OctahedronGeometry,
  PlaneGeometry,
  Quaternion,
  RingGeometry,
  SphereGeometry,
  Vector3,
  type BufferGeometry,
  type Raycaster,
} from 'three';
import { TILE_WORLD_SIZE } from './camera.js';
import { sampleSurfaceHeight, type Heightmap } from './heightmap.js';
import { computeInterpolationAlpha, lerp } from './interpolation.js';
import { TRIBE_SHAPES, tribeColor, tribeShape, type TribeShape } from './palette.js';
import { mergeColoredGeometries, RENDER_ORDER } from './terrain-layer.js';

const CREATURE_RADIUS = TILE_WORLD_SIZE * 0.36;
const MIN_INSTANCES_PER_TRIBE = 16;

/** One ripple (Sprint 4.3): a ring around a calling creature grows and fades over this time. */
export const RIPPLE_PERIOD_MS = 900;
/** The ring grows from the creature's size to this many times it. */
const RIPPLE_MAX_SCALE = 3.5;

/** Capped pool for lightweight 3D action burst particles (attack/share/eat/drink). */
const MAX_ACTION_PARTICLES = 64;
const PARTICLE_LIFE_MS = 440;

const HEALTH_BAR_W = TILE_WORLD_SIZE * 1.15;
const HEALTH_BAR_H = 1.15;
const HEALTH_BAR_Y_OFFSET = 8.4;

const Y_AXIS = new Vector3(0, 1, 0);

function normalizeTribeIdx(tribeId: number): number {
  const n = TRIBE_SHAPES.length;
  return ((Math.trunc(tribeId) % n) + n) % n;
}

/** Maps sim `lastMoveDir` (0=N, 1=E, 2=S, 3=W) to Three.js Y rotation (model faces +Z). */
function moveDirToYaw(dir: number): number {
  switch (dir) {
    case 0: // North (-Z)
      return Math.PI;
    case 1: // East (+X)
      return Math.PI / 2;
    case 2: // South (+Z)
      return 0;
    case 3: // West (-X)
      return -Math.PI / 2;
    default:
      return 0;
  }
}

function actionBurstColor(action: number): number | null {
  switch (action) {
    case Action.ATTACK:
      return 0xef4444; // crimson slash spark
    case Action.SHARE:
      return 0x22c55e; // emerald gift glow
    case Action.EAT:
      return 0xfacc15; // golden crumb
    case Action.DRINK:
      return 0x38bdf8; // sky droplet
    default:
      return null;
  }
}

/**
 * Builds one of 8 distinct low-poly 3D creature silhouettes matching `TRIBE_SHAPES`.
 * Bodies use white vertex color so `material.color` applies the exact Okabe-Ito tribe hue,
 * while eyes remain dark charcoal for clear facing direction.
 */
function createTribeCreatureGeometry(shape: TribeShape): BufferGeometry {
  const parts: { readonly geometry: BufferGeometry; readonly color: number }[] = [];
  const r = CREATURE_RADIUS;

  let body: BufferGeometry;
  switch (shape) {
    case 'circle': {
      body = new SphereGeometry(r, 10, 8);
      body.scale(1, 0.85, 1.05);
      body.translate(0, r * 0.82, 0);
      break;
    }
    case 'diamond': {
      body = new OctahedronGeometry(r * 1.08, 0);
      body.scale(0.95, 1.1, 1.1);
      body.translate(0, r * 1.05, 0);
      break;
    }
    case 'triangle': {
      body = new ConeGeometry(r * 1.02, r * 2.0, 3);
      body.translate(0, r * 1.0, 0);
      break;
    }
    case 'square': {
      body = new BoxGeometry(r * 1.65, r * 1.4, r * 1.65);
      body.translate(0, r * 0.72, 0);
      break;
    }
    case 'pentagon': {
      body = new CylinderGeometry(r * 0.88, r * 1.04, r * 1.5, 5);
      body.translate(0, r * 0.76, 0);
      break;
    }
    case 'hexagon': {
      body = new CylinderGeometry(r * 0.72, r * 1.1, r * 1.25, 6);
      body.translate(0, r * 0.63, 0);
      break;
    }
    case 'star': {
      body = new IcosahedronGeometry(r * 0.96, 0);
      body.translate(0, r * 0.92, 0);
      const crest = new OctahedronGeometry(r * 0.52, 0);
      crest.translate(0, r * 1.72, 0);
      parts.push({ geometry: crest, color: 0xf4f4f5 });
      break;
    }
    case 'cross': {
      body = new BoxGeometry(r * 1.25, r * 1.35, r * 1.25);
      body.translate(0, r * 0.68, 0);
      const horns = new BoxGeometry(r * 2.05, r * 0.45, r * 0.5);
      horns.translate(0, r * 1.42, 0);
      parts.push({ geometry: horns, color: 0xe5e7eb });
      break;
    }
  }
  parts.push({ geometry: body, color: 0xffffff });

  const eyeLeft = new BoxGeometry(r * 0.24, r * 0.24, r * 0.24);
  eyeLeft.translate(-r * 0.34, r * 1.02, r * 0.9);
  const eyeRight = new BoxGeometry(r * 0.24, r * 0.24, r * 0.24);
  eyeRight.translate(r * 0.34, r * 1.02, r * 0.9);
  parts.push({ geometry: eyeLeft, color: 0x111827 }, { geometry: eyeRight, color: 0x111827 });

  const snout = new ConeGeometry(r * 0.26, r * 0.58, 4);
  snout.rotateX(Math.PI / 2);
  snout.translate(0, r * 0.68, r * 1.12);
  parts.push({ geometry: snout, color: 0xe2e8f0 });

  const merged = mergeColoredGeometries(parts);
  for (const part of parts) {
    part.geometry.dispose();
  }
  return merged;
}

interface TribeMeshPool {
  readonly tribeId: number;
  readonly geometry: BufferGeometry;
  readonly material: MeshLambertMaterial;
  mesh: InstancedMesh;
  capacity: number;
  count: number;
}

interface RippleEntry {
  readonly mesh: Mesh;
  readonly material: MeshBasicMaterial;
}

interface ActionParticle {
  active: boolean;
  startMs: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  color: number;
}

export interface CreatureWorldState {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly tribeId: number;
  readonly healthRatio: number;
}

/**
 * 3D instanced creature renderer + ground-aligned call ripples + action bursts + floating health bar.
 * Pure Three.js with no DOM dependencies so unit tests run natively in Node.
 */
export class CreatureLayer {
  readonly container = new Group();
  readonly rippleContainer = new Group();
  readonly selectionRing: Mesh;
  readonly healthBarGroup = new Group();

  private readonly tribePools = new Map<number, TribeMeshPool>();
  private readonly ripples: RippleEntry[] = [];
  private readonly rippleGeometry: RingGeometry;
  private readonly selectionMaterial: MeshBasicMaterial;
  private readonly selectionGeometry: RingGeometry;
  private readonly healthTrackGeometry: PlaneGeometry;
  private readonly healthTrackMaterial: MeshBasicMaterial;
  private readonly healthFillGeometry: PlaneGeometry;
  private readonly healthFillMaterial: MeshBasicMaterial;
  private readonly healthFillMesh: Mesh;

  private readonly particleGeometry: OctahedronGeometry;
  private readonly particleMaterial: MeshBasicMaterial;
  private readonly particleMesh: InstancedMesh;
  private readonly particles: ActionParticle[] = [];
  private nextParticleIdx = 0;
  private activeParticleCount = 0;

  private heightmap: Heightmap | null = null;
  private snapshot: CreatureBuffer | null = null;
  private snapshotReceivedAtMs = 0;
  private tickDurationMs = 100;
  private running = false;
  private lastRenderedAlpha = -1;
  private positionChanged = false;
  private rippleCount = 0;
  private rippleTimeMs = 0;
  private rippleOriginMs: number | null = null;
  private selectedId: number | null = null;

  private worldX = new Float32Array(0);
  private worldY = new Float32Array(0);
  private worldZ = new Float32Array(0);
  private yawByIndex = new Float32Array(0);
  private readonly idToIndex = new Map<number, number>();
  private readonly perTribeIndices: number[][] = [];
  private readonly tribeCounts = new Int32Array(TRIBE_SHAPES.length);
  private readonly visibleTribeMeshes: InstancedMesh[] = [];

  private readonly tmpMatrix = new Matrix4();
  private readonly tmpPos = new Vector3();
  private readonly tmpQuat = new Quaternion();
  private readonly tmpScale = new Vector3();
  private readonly tmpColor = new Color();

  constructor() {
    this.rippleGeometry = new RingGeometry(0.84, 1.0, 28);
    this.rippleGeometry.rotateX(-Math.PI / 2);

    this.selectionGeometry = new RingGeometry(TILE_WORLD_SIZE * 0.56, TILE_WORLD_SIZE * 0.72, 28);
    this.selectionGeometry.rotateX(-Math.PI / 2);
    this.selectionMaterial = new MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.92,
      side: DoubleSide,
      depthWrite: false,
    });
    this.selectionRing = new Mesh(this.selectionGeometry, this.selectionMaterial);
    this.selectionRing.visible = false;
    this.selectionRing.renderOrder = RENDER_ORDER.CREATURE_RING;
    this.container.add(this.selectionRing);

    // Floating billboard health bar above the selected creature.
    this.healthTrackGeometry = new PlaneGeometry(HEALTH_BAR_W + 0.5, HEALTH_BAR_H + 0.4);
    this.healthTrackMaterial = new MeshBasicMaterial({
      color: 0x0f172a,
      transparent: true,
      opacity: 0.88,
      side: DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    const track = new Mesh(this.healthTrackGeometry, this.healthTrackMaterial);
    track.renderOrder = RENDER_ORDER.CREATURE_RING;

    this.healthFillGeometry = new PlaneGeometry(HEALTH_BAR_W, HEALTH_BAR_H);
    this.healthFillMaterial = new MeshBasicMaterial({
      color: 0x22c55e,
      transparent: true,
      opacity: 1,
      side: DoubleSide,
      depthTest: false,
      depthWrite: false,
    });
    this.healthFillMesh = new Mesh(this.healthFillGeometry, this.healthFillMaterial);
    this.healthFillMesh.position.z = 0.05;
    this.healthFillMesh.renderOrder = RENDER_ORDER.CREATURE_RING + 1;

    this.healthBarGroup.add(track, this.healthFillMesh);
    this.healthBarGroup.visible = false;
    this.container.add(this.healthBarGroup);

    // Pooled 3D action burst sparks.
    this.particleGeometry = new OctahedronGeometry(0.62, 0);
    this.particleMaterial = new MeshBasicMaterial({ color: 0xffffff });
    this.particleMesh = new InstancedMesh(
      this.particleGeometry,
      this.particleMaterial,
      MAX_ACTION_PARTICLES,
    );
    this.particleMesh.name = 'actionParticles';
    this.particleMesh.count = 0;
    this.particleMesh.visible = false;
    this.particleMesh.frustumCulled = false;
    this.particleMesh.renderOrder = RENDER_ORDER.CREATURE_RING;
    this.container.add(this.particleMesh);
    for (let i = 0; i < MAX_ACTION_PARTICLES; i++) {
      this.particles.push({
        active: false,
        startMs: 0,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        color: 0xffffff,
      });
    }
  }

  setHeightmap(heightmap: Heightmap | null): void {
    this.heightmap = heightmap;
    if (this.snapshot !== null) {
      this.applySnapshotAtAlpha(Math.max(0, this.lastRenderedAlpha), this.rippleTimeMs);
    }
  }

  setSelectedId(id: number | null): void {
    this.selectedId = id;
    this.updateSelectionIndicators();
  }

  /** Keeps the selected creature's floating health bar facing the 3D camera. */
  setCameraQuaternion(quaternion: Quaternion): void {
    this.healthBarGroup.quaternion.copy(quaternion);
  }

  setSnapshot(
    snapshot: CreatureBuffer,
    receivedAtMs: number,
    tickDurationMs: number,
    running: boolean,
  ): void {
    this.snapshot = snapshot;
    this.snapshotReceivedAtMs = receivedAtMs;
    this.tickDurationMs = tickDurationMs;
    this.running = running;
    this.rippleTimeMs = receivedAtMs;
    this.lastRenderedAlpha = -1;

    const count = snapshot.count;
    this.ensureIndexBuffers(count);
    this.idToIndex.clear();
    this.tribeCounts.fill(0);

    for (let i = 0; i < count; i++) {
      const tribeIdx = normalizeTribeIdx(snapshot.tribeIds[i]!);
      this.tribeCounts[tribeIdx] = this.tribeCounts[tribeIdx]! + 1;
      this.idToIndex.set(snapshot.ids[i]!, i);
    }

    for (let tribeIdx = 0; tribeIdx < TRIBE_SHAPES.length; tribeIdx++) {
      const needed = this.tribeCounts[tribeIdx]!;
      if (needed > 0) {
        this.ensureTribePool(tribeIdx, needed);
      }
    }

    const alpha = computeInterpolationAlpha(0, tickDurationMs, running);
    this.applySnapshotAtAlpha(alpha, receivedAtMs);
    if (running) {
      this.spawnActionParticles(snapshot, receivedAtMs);
      this.updateParticles(receivedAtMs);
    }
    this.lastRenderedAlpha = alpha;
    this.positionChanged = true;
  }

  updateInterpolation(nowMs: number): boolean {
    if (this.snapshot === null) {
      this.positionChanged = false;
      return false;
    }

    const hasRipples = this.rippleCount > 0;
    const elapsedMs = nowMs - this.snapshotReceivedAtMs;
    const alpha = computeInterpolationAlpha(elapsedMs, this.tickDurationMs, this.running);

    if (alpha === this.lastRenderedAlpha) {
      let animating = false;
      if (hasRipples) {
        this.updateRipples(nowMs);
        this.rippleTimeMs = nowMs;
        animating = true;
      }
      if (this.activeParticleCount > 0) {
        this.updateParticles(nowMs);
        animating = true;
      }
      this.positionChanged = animating;
      return animating || this.activeParticleCount > 0;
    }

    this.applySnapshotAtAlpha(alpha, nowMs);
    this.updateParticles(nowMs);
    this.lastRenderedAlpha = alpha;
    this.rippleTimeMs = nowMs;
    this.positionChanged = true;
    return (this.running && alpha < 1) || hasRipples || this.activeParticleCount > 0;
  }

  /** Direct 3D raycast against creature bodies so angled clicks hit creatures accurately. */
  pickCreatureTile(raycaster: Raycaster): { readonly x: number; readonly y: number } | null {
    if (this.snapshot === null || this.snapshot.count === 0) return null;
    this.visibleTribeMeshes.length = 0;
    for (const pool of this.tribePools.values()) {
      if (pool.mesh.visible && pool.count > 0) {
        this.visibleTribeMeshes.push(pool.mesh);
      }
    }
    if (this.visibleTribeMeshes.length === 0) return null;

    const hits = raycaster.intersectObjects(this.visibleTribeMeshes, false);
    if (hits.length === 0) return null;

    const hit = hits[0]!;
    if (hit.instanceId === undefined) return null;
    for (const [tribeIdx, pool] of this.tribePools) {
      if (pool.mesh === hit.object) {
        const snapshotIdx = this.perTribeIndices[tribeIdx]?.[hit.instanceId];
        if (snapshotIdx === undefined) return null;
        return {
          x: this.snapshot.x[snapshotIdx]!,
          y: this.snapshot.y[snapshotIdx]!,
        };
      }
    }
    return null;
  }

  didPositionChange(): boolean {
    return this.positionChanged;
  }

  getRenderedCount(): number {
    return this.snapshot?.count ?? 0;
  }

  getRippleCount(): number {
    return this.rippleCount;
  }

  getActiveParticleCount(): number {
    return this.activeParticleCount;
  }

  getCreatureWorldPosition(
    id: number,
  ): { readonly x: number; readonly y: number; readonly z: number } | null {
    const idx = this.idToIndex.get(id);
    if (idx === undefined || this.snapshot === null || idx >= this.snapshot.count) {
      return null;
    }
    return {
      x: this.worldX[idx]!,
      y: this.worldY[idx]!,
      z: this.worldZ[idx]!,
    };
  }

  getCreatureState(index: number): CreatureWorldState | null {
    if (this.snapshot === null || index < 0 || index >= this.snapshot.count) {
      return null;
    }
    return {
      id: this.snapshot.ids[index]!,
      x: this.worldX[index]!,
      y: this.worldY[index]!,
      z: this.worldZ[index]!,
      tribeId: this.snapshot.tribeIds[index]!,
      healthRatio: this.snapshot.healthRatio[index]! / 255,
    };
  }

  clear(): void {
    this.snapshot = null;
    this.lastRenderedAlpha = -1;
    this.positionChanged = false;
    this.rippleCount = 0;
    this.rippleOriginMs = null;
    this.selectedId = null;
    this.idToIndex.clear();
    this.selectionRing.visible = false;
    this.healthBarGroup.visible = false;

    for (const p of this.particles) p.active = false;
    this.activeParticleCount = 0;
    this.particleMesh.count = 0;
    this.particleMesh.visible = false;

    for (const pool of this.tribePools.values()) {
      pool.count = 0;
      pool.mesh.count = 0;
      pool.mesh.visible = false;
    }
    for (const ripple of this.ripples) {
      ripple.mesh.visible = false;
    }
  }

  destroy(): void {
    this.clear();
    for (const pool of this.tribePools.values()) {
      this.container.remove(pool.mesh);
      pool.mesh.dispose();
      pool.geometry.dispose();
      pool.material.dispose();
    }
    this.tribePools.clear();

    for (const ripple of this.ripples) {
      this.rippleContainer.remove(ripple.mesh);
      ripple.material.dispose();
    }
    this.ripples.length = 0;
    this.rippleGeometry.dispose();

    this.container.remove(this.selectionRing);
    this.selectionGeometry.dispose();
    this.selectionMaterial.dispose();

    this.container.remove(this.healthBarGroup);
    this.healthTrackGeometry.dispose();
    this.healthTrackMaterial.dispose();
    this.healthFillGeometry.dispose();
    this.healthFillMaterial.dispose();

    this.container.remove(this.particleMesh);
    this.particleMesh.dispose();
    this.particleGeometry.dispose();
    this.particleMaterial.dispose();
  }

  private ensureIndexBuffers(count: number): void {
    if (this.worldX.length >= count) return;
    const cap = Math.max(count, this.worldX.length * 2, 64);
    this.worldX = new Float32Array(cap);
    this.worldY = new Float32Array(cap);
    this.worldZ = new Float32Array(cap);
    this.yawByIndex = new Float32Array(cap);
  }

  private ensureTribePool(tribeIdx: number, needed: number): TribeMeshPool {
    const existing = this.tribePools.get(tribeIdx);
    if (existing !== undefined && existing.capacity >= needed) {
      return existing;
    }

    const capacity = Math.max(
      MIN_INSTANCES_PER_TRIBE,
      needed,
      existing !== undefined ? existing.capacity * 2 : 0,
    );

    const geometry =
      existing !== undefined
        ? existing.geometry
        : createTribeCreatureGeometry(tribeShape(tribeIdx));
    const material =
      existing !== undefined
        ? existing.material
        : new MeshLambertMaterial({
            color: tribeColor(tribeIdx),
            vertexColors: true,
            flatShading: true,
          });

    if (existing !== undefined) {
      this.container.remove(existing.mesh);
      existing.mesh.dispose();
    }

    const mesh = new InstancedMesh(geometry, material, capacity);
    mesh.count = 0;
    mesh.visible = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.container.add(mesh);

    const pool: TribeMeshPool = { tribeId: tribeIdx, geometry, material, mesh, capacity, count: 0 };
    this.tribePools.set(tribeIdx, pool);
    return pool;
  }

  private ensureRipplePool(needed: number): void {
    while (this.ripples.length < needed) {
      const material = new MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        side: DoubleSide,
        depthWrite: false,
      });
      const mesh = new Mesh(this.rippleGeometry, material);
      mesh.visible = false;
      mesh.renderOrder = RENDER_ORDER.CREATURE_RING;
      this.rippleContainer.add(mesh);
      this.ripples.push({ mesh, material });
    }
  }

  private spawnActionParticles(snapshot: CreatureBuffer, nowMs: number): void {
    const count = snapshot.count;
    // Prioritize combat & share sparks over eating/drinking so big battles pop.
    let spawned = 0;
    for (let i = 0; i < count && spawned < 16; i++) {
      const action = snapshot.lastAction[i]!;
      const color = actionBurstColor(action);
      if (color === null) continue;
      if ((action === Action.EAT || action === Action.DRINK) && (snapshot.ids[i]! + i) % 3 !== 0) {
        continue;
      }

      const p = this.particles[this.nextParticleIdx]!;
      this.nextParticleIdx = (this.nextParticleIdx + 1) % MAX_ACTION_PARTICLES;
      const angle = (snapshot.ids[i]! * 1.618 + nowMs * 0.01) % 6.28318;
      p.active = true;
      p.startMs = nowMs;
      p.x = this.worldX[i]!;
      p.y = this.worldY[i]! + 3.4;
      p.z = this.worldZ[i]!;
      p.vx = Math.cos(angle) * (action === Action.ATTACK ? 8 : 3.5);
      p.vy = action === Action.ATTACK ? 13 : action === Action.SHARE ? 11 : 7;
      p.vz = Math.sin(angle) * (action === Action.ATTACK ? 8 : 3.5);
      p.color = color;
      spawned++;
    }
  }

  private updateParticles(nowMs: number): void {
    let active = 0;
    for (let i = 0; i < MAX_ACTION_PARTICLES; i++) {
      const p = this.particles[i]!;
      if (!p.active) continue;
      const age = nowMs - p.startMs;
      if (age >= PARTICLE_LIFE_MS) {
        p.active = false;
        continue;
      }
      const t = Math.max(0, age / PARTICLE_LIFE_MS);
      const sec = Math.max(0, age / 1000);
      const scale = Math.max(0.05, 1.15 * (1 - t));
      this.tmpPos.set(p.x + p.vx * sec, p.y + p.vy * sec - 9 * sec * sec, p.z + p.vz * sec);
      this.tmpQuat.setFromAxisAngle(Y_AXIS, t * 4);
      this.tmpScale.set(scale, scale, scale);
      this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.particleMesh.setMatrixAt(active, this.tmpMatrix);
      this.tmpColor.setHex(p.color);
      this.particleMesh.setColorAt(active, this.tmpColor);
      active++;
    }

    this.activeParticleCount = active;
    this.particleMesh.count = active;
    this.particleMesh.visible = active > 0;
    if (active > 0) {
      this.particleMesh.instanceMatrix.needsUpdate = true;
      if (this.particleMesh.instanceColor !== null) {
        this.particleMesh.instanceColor.needsUpdate = true;
      }
    }
  }

  private applySnapshotAtAlpha(alpha: number, nowMs: number): void {
    const snapshot = this.snapshot;
    if (snapshot === null) return;

    const count = snapshot.count;
    for (const list of this.perTribeIndices) list.length = 0;
    while (this.perTribeIndices.length < TRIBE_SHAPES.length) {
      this.perTribeIndices.push([]);
    }

    for (let i = 0; i < count; i++) {
      const px = (snapshot.prevX[i]! + 0.5) * TILE_WORLD_SIZE;
      const pz = (snapshot.prevY[i]! + 0.5) * TILE_WORLD_SIZE;
      const tx = (snapshot.x[i]! + 0.5) * TILE_WORLD_SIZE;
      const tz = (snapshot.y[i]! + 0.5) * TILE_WORLD_SIZE;

      const wx = lerp(px, tx, alpha);
      const wz = lerp(pz, tz, alpha);
      const moved = px !== tx || pz !== tz;
      const hop = this.running && moved && alpha < 1 ? Math.sin(alpha * Math.PI) * 1.45 : 0;
      const groundY = this.heightmap !== null ? sampleSurfaceHeight(this.heightmap, wx, wz) : 0;

      this.worldX[i] = wx;
      this.worldY[i] = groundY + hop;
      this.worldZ[i] = wz;

      const dir = snapshot.lastMoveDir[i]!;
      this.yawByIndex[i] = dir >= 0 && dir <= 3 ? moveDirToYaw(dir) : 0;

      const tribeIdx = normalizeTribeIdx(snapshot.tribeIds[i]!);
      this.perTribeIndices[tribeIdx]!.push(i);
    }

    const pulse = this.running && alpha < 1 ? Math.sin(alpha * Math.PI) : 0;

    for (const [tribeIdx, pool] of this.tribePools) {
      const indices = this.perTribeIndices[tribeIdx]!;
      pool.count = indices.length;
      pool.mesh.count = indices.length;
      pool.mesh.visible = indices.length > 0;
      if (indices.length === 0) continue;

      for (let instanceIdx = 0; instanceIdx < indices.length; instanceIdx++) {
        const i = indices[instanceIdx]!;
        const hp = snapshot.healthRatio[i]! / 255;
        const action = snapshot.lastAction[i]!;
        const yaw = this.yawByIndex[i]!;
        const baseScale = 0.8 + hp * 0.25;

        let ox = 0;
        let oy = 0;
        let oz = 0;
        let sx = baseScale;
        let sy = baseScale;
        let sz = baseScale;
        const brightness = 0.52 + hp * 0.48;

        if (pulse > 0) {
          if (action === Action.ATTACK) {
            const lunge = pulse * 1.9;
            ox = Math.sin(yaw) * lunge;
            oz = Math.cos(yaw) * lunge;
            sx *= 1.12;
            sz *= 1.12;
          } else if (action === Action.EAT) {
            sy *= 1 - pulse * 0.2;
            sx *= 1 + pulse * 0.14;
            sz *= 1 + pulse * 0.14;
          } else if (action === Action.DRINK) {
            oy -= pulse * 0.45;
            sy *= 1 - pulse * 0.12;
          } else if (action === Action.SHARE) {
            oy += pulse * 1.3;
            sx *= 1 + pulse * 0.12;
            sy *= 1 + pulse * 0.12;
            sz *= 1 + pulse * 0.12;
          }
        }

        this.tmpPos.set(this.worldX[i]! + ox, this.worldY[i]! + oy, this.worldZ[i]! + oz);
        this.tmpQuat.setFromAxisAngle(Y_AXIS, yaw);
        this.tmpScale.set(sx, sy, sz);
        this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        pool.mesh.setMatrixAt(instanceIdx, this.tmpMatrix);

        if (pulse > 0 && action === Action.ATTACK) {
          this.tmpColor.setRGB(
            Math.min(1, brightness + pulse * 0.35),
            brightness * 0.65,
            brightness * 0.65,
          );
        } else {
          this.tmpColor.setRGB(brightness, brightness, brightness);
        }
        pool.mesh.setColorAt(instanceIdx, this.tmpColor);
      }
      pool.mesh.instanceMatrix.needsUpdate = true;
      if (pool.mesh.instanceColor !== null) pool.mesh.instanceColor.needsUpdate = true;
    }

    this.updateRipples(nowMs);
    this.updateSelectionIndicators();
  }

  private updateRipples(nowMs: number): void {
    const snapshot = this.snapshot;
    if (snapshot === null) return;
    const count = snapshot.count;

    let calling = 0;
    for (let i = 0; i < count; i++) {
      if (snapshot.call[i]! > 0) calling++;
    }
    if (calling === 0) {
      this.rippleOriginMs = null;
    } else if (this.rippleOriginMs === null) {
      this.rippleOriginMs = nowMs;
    }

    this.ensureRipplePool(calling);
    let rIdx = 0;
    const baseRadius = TILE_WORLD_SIZE * 0.48;
    const originMs = this.rippleOriginMs ?? nowMs;
    for (let i = 0; i < count; i++) {
      const strength = snapshot.call[i]! / 255;
      if (strength <= 0) continue;

      const elapsed = nowMs - originMs;
      const phase = ((elapsed % RIPPLE_PERIOD_MS) + RIPPLE_PERIOD_MS) % RIPPLE_PERIOD_MS;
      const t = phase / RIPPLE_PERIOD_MS;
      const radius = baseRadius * (1 + t * (RIPPLE_MAX_SCALE - 1));
      const ripple = this.ripples[rIdx++]!;
      ripple.mesh.visible = true;
      ripple.mesh.position.set(this.worldX[i]!, this.worldY[i]! + 0.55, this.worldZ[i]);
      ripple.mesh.scale.set(radius, 1, radius);
      ripple.material.color.setHex(tribeColor(snapshot.tribeIds[i]!));
      ripple.material.opacity = strength * (1 - t);
    }
    for (let i = rIdx; i < this.ripples.length; i++) {
      this.ripples[i]!.mesh.visible = false;
    }
    this.rippleCount = rIdx;
  }

  private updateSelectionIndicators(): void {
    if (this.selectedId === null || this.snapshot === null) {
      this.selectionRing.visible = false;
      this.healthBarGroup.visible = false;
      return;
    }
    const idx = this.idToIndex.get(this.selectedId);
    if (idx === undefined || idx >= this.snapshot.count) {
      this.selectionRing.visible = false;
      this.healthBarGroup.visible = false;
      return;
    }
    const x = this.worldX[idx]!;
    const y = this.worldY[idx]!;
    const z = this.worldZ[idx]!;

    this.selectionRing.visible = true;
    this.selectionRing.position.set(x, y + 0.5, z);

    const hp = Math.max(0, Math.min(1, this.snapshot.healthRatio[idx]! / 255));
    this.healthBarGroup.visible = true;
    this.healthBarGroup.position.set(x, y + HEALTH_BAR_Y_OFFSET, z);
    this.healthFillMesh.scale.x = Math.max(0.02, hp);
    this.healthFillMesh.position.x = -HEALTH_BAR_W * 0.5 * (1 - Math.max(0.02, hp));
    this.healthFillMaterial.color.setHex(hp > 0.55 ? 0x22c55e : hp > 0.28 ? 0xf59e0b : 0xef4444);
  }
}
