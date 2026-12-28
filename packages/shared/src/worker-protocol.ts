import type { CreatureInspection } from './inspect.js';
import {
  SIM_VERSION,
  type EvolutionStart,
  type Hotspot,
  type MapPresetId,
  type Seed,
  type SpawnZone,
  type World,
  type WorldEvent,
  type LineageTree,
} from '@evolution-island/sim-core';

export const BASE_TICKS_PER_SECOND = 10;

export type SimSpeed = 1 | 2 | 5 | 20 | 'max';

export const SIM_SPEEDS: readonly SimSpeed[] = [1, 2, 5, 20, 'max'];

export function speedToTicksPerSecond(speed: SimSpeed): number {
  return speed === 'max' ? Number.POSITIVE_INFINITY : speed * BASE_TICKS_PER_SECOND;
}

export function formatSpeed(speed: SimSpeed): string {
  return speed === 'max' ? 'Max' : `${speed}×`;
}

export function isSimSpeed(value: unknown): value is SimSpeed {
  return value === 1 || value === 2 || value === 5 || value === 20 || value === 'max';
}

/**
 * Compact, single-ArrayBuffer typed-array packing of all living creatures for zero-copy
 * worker -> main thread transfer (`15` bytes per living creature).
 */
export interface CreatureBuffer {
  readonly count: number;
  readonly buffer: ArrayBuffer;
  readonly ids: Uint32Array;
  readonly prevX: Uint16Array;
  readonly prevY: Uint16Array;
  readonly x: Uint16Array;
  readonly y: Uint16Array;
  readonly tribeIds: Uint8Array;
  readonly lastMoveDir: Int8Array;
  readonly healthRatio: Uint8Array;
  /** The creature's call as allies hear it, 0..255 (0 = silent; Sprint 4.3). */
  readonly call: Uint8Array;
  /** The creature's resolved action from the last tick (Action enum 0..8). */
  readonly lastAction: Uint8Array;
}

/**
 * Optional visual-only snapshot of live per-tile territory ownership and food fullness,
 * sent at low cadence so the 3D viewer can show grazing and borders without changing sim-core.
 */
export interface WorldOverlayBuffer {
  readonly width: number;
  readonly height: number;
  /** Per tile: owning tribe id (0..7) or -1 when unowned. */
  readonly territory: Int8Array<ArrayBuffer>;
  /** Per tile: current food / maxFood mapped to 0..255. */
  readonly foodRatio: Uint8Array<ArrayBuffer>;
}

export interface TransferableMapData {
  readonly preset: MapPresetId;
  readonly seed: Seed;
  readonly width: number;
  readonly height: number;
  readonly attempt: number;
  readonly hash: string;
  readonly walkableCount: number;
  readonly biomes: Uint8Array<ArrayBuffer>;
  readonly maxFood: Float32Array<ArrayBuffer>;
  readonly spawnZones: readonly SpawnZone[];
  readonly hotspots: readonly Hotspot[];
}

export interface SimSnapshot {
  readonly runId: number;
  readonly ackSeq: number;
  readonly tick: number;
  readonly generation: number;
  readonly livingCount: number;
  readonly tribePopulations: readonly number[];
  readonly actualTicksPerSec: number;
  readonly running: boolean;
  readonly speed: SimSpeed;
  readonly tickDurationMs: number;
  readonly creatures: CreatureBuffer;
  readonly worldHash: string | null;
  /** While playing a replay (Sprint 5.2): how far it got and whether its hashes still match. */
  readonly replay: ReplayStatus | null;
  /** The inspected creature, live (Sprint 6.2), or null. */
  readonly inspection: CreatureInspection | null;
  /** Winter, droughts, floods and the food zone now (Sprint 7.2). */
  readonly climate: ClimateStatus;
  /** Throttled live territory & food fullness arrays for 3D terrain overlays (null when skipped). */
  readonly worldOverlay: WorldOverlayBuffer | null;
}

/** The climate as the viewer shows it (Sprint 7.2). */
export interface ClimateStatus {
  readonly winter: boolean;
  /** Droughts and floods in progress, oldest first. */
  readonly events: readonly {
    readonly kind: 'drought' | 'flood';
    readonly x: number;
    readonly y: number;
    readonly radius: number;
    readonly ticksLeft: number;
  }[];
  readonly foodZone: { readonly x: number; readonly y: number; readonly radius: number } | null;
}

export function climateStatus(world: World): ClimateStatus {
  const climate = world.climate;
  const zone = climate.foodZone();
  return {
    winter: climate.isWinter(world.generationTick),
    events: climate.activeEvents().map((e) => ({
      kind: e.kind,
      x: e.x,
      y: e.y,
      radius: e.radius,
      ticksLeft: e.endTick - world.generationTick,
    })),
    foodZone:
      zone === null ? null : { x: zone.x, y: zone.y, radius: world.config.climate.foodZoneRadius },
  };
}

/** What to inspect (Sprint 6.2): a creature by id, a tribe's current champion, or nothing. */
export type InspectTarget =
  | { readonly kind: 'creature'; readonly id: number }
  | { readonly kind: 'champion'; readonly tribeId: number }
  | null;

/** One tribe's line of a generation report (Sprint 6.1 dashboard). */
export interface TribeReport {
  readonly tribeId: number;
  /** False once eliminated (battle royale). */
  readonly alive: boolean;
  readonly population: number;
  readonly survivors: number;
  readonly avgFitness: number;
  readonly maxFitness: number;
  readonly territoryPct: number;
  readonly kills: number;
  readonly tribeScore: number;
  /** Champion's benchmark score, or null when not benchmarked that generation. */
  readonly benchmarkScore: number | null;
}

/** What every tribe did in one finished generation (from `EvolutionRun` history). */
export interface GenerationReport {
  readonly generation: number;
  readonly tribes: readonly TribeReport[];
}

/** Progress of a replay played in the worker (Sprint 5.2). */
export interface ReplayStatus {
  /** Ticks played since the replay's start, and its length. */
  readonly played: number;
  readonly ticks: number;
  /** Recorded hashes reached so far, and how many of them matched. */
  readonly checked: number;
  readonly matched: number;
  readonly total: number;
  /** The first recorded hash that differed. */
  readonly mismatch: {
    readonly tick: number;
    readonly expected: string;
    readonly actual: string;
  } | null;
}

export type MainToWorkerMessage =
  | {
      readonly type: 'init';
      readonly runId: number;
      readonly seq?: number;
      readonly preset: MapPresetId;
      readonly seed: Seed;
      readonly speed: SimSpeed;
      readonly running: boolean;
      readonly pauseAtTick: number | null;
      /**
       * Play a saved checkpoint (Sprint 3.3): an `EvolutionRun` starts from these genomes and
       * keeps evolving. Omitted: the random policy (no brains), as before.
       */
      readonly start?: EvolutionStart;
      /**
       * Play a replay file (Sprint 5.2), as its text: the worker parses it, checks every recorded
       * hash and stops at its end. `start` is then ignored.
       */
      readonly replay?: string;
    }
  | {
      readonly type: 'setRunning';
      readonly runId: number;
      readonly seq?: number;
      readonly running: boolean;
    }
  | {
      readonly type: 'setSpeed';
      readonly runId: number;
      readonly seq?: number;
      readonly speed: SimSpeed;
    }
  | {
      readonly type: 'step';
      readonly runId: number;
      readonly seq?: number;
      readonly ticks: number;
    }
  | {
      readonly type: 'setPauseAtTick';
      readonly runId: number;
      readonly seq?: number;
      readonly targetTick: number | null;
    }
  | {
      readonly type: 'requestHash';
      readonly runId: number;
      readonly requestId: number;
    }
  | {
      /** The replay of what was played since the start (checkpoint or replay mode, Sprint 5.2). */
      readonly type: 'exportReplay';
      readonly runId: number;
      readonly requestId: number;
    }
  | {
      /** A tribe's champion of the last finished generation and its ancestors (Sprint 6.3). */
      readonly type: 'requestLineage';
      readonly runId: number;
      readonly requestId: number;
      readonly tribeId: number;
      readonly depth: number;
    }
  | {
      /**
       * A spectator's world event (Sprint 7.2), applied before the next tick. Recorded for
       * "Export replay" in checkpoint mode; ignored while a replay plays (it would diverge).
       */
      readonly type: 'worldEvent';
      readonly runId: number;
      readonly seq?: number;
      readonly event: WorldEvent;
    }
  | {
      /** Inspect a creature (Sprint 6.2); its live data then rides on every snapshot. */
      readonly type: 'inspect';
      readonly runId: number;
      readonly target: InspectTarget;
    };

export type WorkerToMainMessage =
  | {
      readonly type: 'ready';
      readonly runId: number;
      readonly simVersion: number;
      readonly preset: MapPresetId;
      readonly seed: Seed;
      readonly map: TransferableMapData;
      readonly snapshot: SimSnapshot;
    }
  | {
      readonly type: 'snapshot';
      readonly snapshot: SimSnapshot;
    }
  | {
      readonly type: 'hash';
      readonly runId: number;
      readonly requestId: number;
      readonly tick: number;
      readonly worldHash: string;
    }
  | {
      /** Generations that ended (Sprint 6.1): sent at each generation end, and the run's past ones at start. */
      readonly type: 'generationStats';
      readonly runId: number;
      readonly reports: readonly GenerationReport[];
    }
  | {
      readonly type: 'lineage';
      readonly runId: number;
      readonly requestId: number;
      /** Null when no generation has finished yet or nothing is recorded (random mode). */
      readonly tree: LineageTree | null;
    }
  | {
      readonly type: 'replayExport';
      readonly runId: number;
      readonly requestId: number;
      /** The replay file's text, or null with `error` when there is nothing to export. */
      readonly text: string | null;
      readonly error: string | null;
    }
  | {
      readonly type: 'error';
      readonly runId: number;
      readonly message: string;
    };

export const CREATURE_STRIDE_BYTES = 17;

function clampUint16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(65535, Math.trunc(value));
}

function packExactLiving(world: World, count: number): CreatureBuffer {
  const buffer = new ArrayBuffer(count * CREATURE_STRIDE_BYTES);

  // Stride layout keeps 4-byte alignment for Uint32Array and 2-byte alignment for Uint16Arrays.
  const ids = new Uint32Array(buffer, 0, count);
  const prevX = new Uint16Array(buffer, count * 4, count);
  const prevY = new Uint16Array(buffer, count * 6, count);
  const x = new Uint16Array(buffer, count * 8, count);
  const y = new Uint16Array(buffer, count * 10, count);
  const tribeIds = new Uint8Array(buffer, count * 12, count);
  const lastMoveDir = new Int8Array(buffer, count * 13, count);
  const healthRatio = new Uint8Array(buffer, count * 14, count);
  const call = new Uint8Array(buffer, count * 15, count);
  const lastAction = new Uint8Array(buffer, count * 16, count);

  const maxHealth = world.config.creature.maxHealth;
  let writeIdx = 0;

  for (const c of world.creatures) {
    if (!c.alive) continue;
    if (writeIdx >= count) {
      // Defensive fallback if external caller mutated world.livingCount out of sync.
      let actualAlive = 0;
      for (const entry of world.creatures) {
        if (entry.alive) actualAlive++;
      }
      return packExactLiving(world, actualAlive);
    }
    ids[writeIdx] = c.id;
    prevX[writeIdx] = clampUint16(c.prevX);
    prevY[writeIdx] = clampUint16(c.prevY);
    x[writeIdx] = clampUint16(c.x);
    y[writeIdx] = clampUint16(c.y);
    tribeIds[writeIdx] = c.tribeId;
    lastMoveDir[writeIdx] = c.lastMoveDir;
    const ratio =
      Number.isFinite(c.health) && Number.isFinite(maxHealth) && maxHealth > 0
        ? Math.round((c.health / maxHealth) * 255)
        : 0;
    healthRatio[writeIdx] = Math.max(0, Math.min(255, ratio));
    call[writeIdx] = Number.isFinite(c.call)
      ? Math.round(Math.max(0, Math.min(1, c.call)) * 255)
      : 0;
    lastAction[writeIdx] = c.lastAction;
    writeIdx++;
  }

  if (writeIdx !== count) {
    return packExactLiving(world, writeIdx);
  }

  return {
    count: writeIdx,
    buffer,
    ids,
    prevX,
    prevY,
    x,
    y,
    tribeIds,
    lastMoveDir,
    healthRatio,
    call,
    lastAction,
  };
}

export function packCreatureSnapshot(world: World): CreatureBuffer {
  const hintCount = Number.isFinite(world.livingCount)
    ? Math.max(0, Math.trunc(world.livingCount))
    : 0;
  return packExactLiving(world, hintCount);
}

/**
 * Packs live territory ownership (-1..7) and food fullness (0..255) into transferable typed arrays.
 */
export function packWorldOverlay(world: World): WorldOverlayBuffer {
  const { width, height, food, maxFood } = world.map;
  const total = width * height;
  const territory = new Int8Array(new ArrayBuffer(total));
  const foodRatio = new Uint8Array(new ArrayBuffer(total));
  const owners = world.territoryOwner;
  const decayTicks = world.config.territory.decayTicks;
  const stamps = world.territoryStamp;
  const nowTick = world.tickCount;

  for (let i = 0; i < total; i++) {
    const owner = owners[i]!;
    if (owner >= 0 && nowTick - stamps[i]! <= decayTicks) {
      territory[i] = owner > 127 ? 127 : owner;
    } else {
      territory[i] = -1;
    }
    const max = maxFood[i]!;
    if (max > 0) {
      const ratio = Math.round((food[i]! / max) * 255);
      foodRatio[i] = ratio <= 0 ? 0 : ratio >= 255 ? 255 : ratio;
    } else {
      foodRatio[i] = 0;
    }
  }

  return { width, height, territory, foodRatio };
}

export function countTribePopulations(world: World): number[] {
  const counts = new Array<number>(world.map.spawnZones.length).fill(0);
  for (const c of world.creatures) {
    if (!c.alive) continue;
    if (c.tribeId >= 0 && c.tribeId < counts.length) {
      counts[c.tribeId] = counts[c.tribeId]! + 1;
    }
  }
  return counts;
}

/**
 * Clones static map terrain arrays before transferring so the worker keeps its own map intact.
 */
export function extractTransferableMapData(world: World): TransferableMapData {
  const { map } = world;
  return {
    preset: map.preset,
    seed: map.seed,
    width: map.width,
    height: map.height,
    attempt: map.attempt,
    hash: map.hash,
    walkableCount: map.walkableCount,
    biomes: new Uint8Array(map.biomes),
    maxFood: new Float32Array(map.maxFood),
    spawnZones: map.spawnZones,
    hotspots: map.hotspots,
  };
}

export interface SnapshotMeta {
  readonly runId: number;
  readonly ackSeq?: number;
  readonly actualTicksPerSec: number;
  readonly running: boolean;
  readonly speed: SimSpeed;
  readonly tickDurationMs: number;
  readonly includeHash: boolean;
  readonly includeOverlay?: boolean;
  readonly replay?: ReplayStatus | null;
  readonly inspection?: CreatureInspection | null;
}

export function buildSimSnapshot(world: World, meta: SnapshotMeta): SimSnapshot {
  const creatures = packCreatureSnapshot(world);
  return {
    runId: meta.runId,
    ackSeq: meta.ackSeq ?? 0,
    tick: world.tickCount,
    generation: world.generation,
    livingCount: creatures.count,
    tribePopulations: countTribePopulations(world),
    actualTicksPerSec: meta.actualTicksPerSec,
    running: meta.running,
    speed: meta.speed,
    tickDurationMs: meta.tickDurationMs,
    creatures,
    worldHash: meta.includeHash ? world.hash() : null,
    replay: meta.replay ?? null,
    inspection: meta.inspection ?? null,
    climate: climateStatus(world),
    worldOverlay: meta.includeOverlay ? packWorldOverlay(world) : null,
  };
}

export function buildReadyMessage(
  world: World,
  meta: SnapshotMeta,
): Extract<WorkerToMainMessage, { type: 'ready' }> {
  return {
    type: 'ready',
    runId: meta.runId,
    simVersion: SIM_VERSION,
    preset: world.preset,
    seed: world.seed,
    map: extractTransferableMapData(world),
    snapshot: buildSimSnapshot(world, { ...meta, includeOverlay: true }),
  };
}
