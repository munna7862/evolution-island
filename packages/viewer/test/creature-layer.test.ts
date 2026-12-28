import { packCreatureSnapshot } from '@evolution-island/shared';
import { createWorld } from '@evolution-island/sim-core';
import { type InstancedMesh, type Mesh, type MeshBasicMaterial } from 'three';
import { describe, expect, it } from 'vitest';
import { TILE_WORLD_SIZE } from '../src/renderer/camera.js';
import { CreatureLayer, RIPPLE_PERIOD_MS } from '../src/renderer/creature-layer.js';
import { buildHeightmap, sampleSurfaceHeight } from '../src/renderer/heightmap.js';

describe('CreatureLayer (3D)', () => {
  it('pools per-tribe InstancedMeshes, interpolates 3D positions onto heightmap, and cleans up', () => {
    const layer = new CreatureLayer();
    const world = createWorld({ preset: 'small', seed: 42 }); // 50 creatures, 2 tribes
    const hm = buildHeightmap(world.map);
    layer.setHeightmap(hm);

    const snap1 = packCreatureSnapshot(world);
    layer.setSnapshot(snap1, 1000, 100, true);
    expect(layer.getRenderedCount()).toBe(50);

    // Expect 2 tribe InstancedMeshes (excluding the actionParticles pool).
    const instanced = layer.container.children.filter(
      (c): c is InstancedMesh =>
        'isInstancedMesh' in c && Boolean(c.isInstancedMesh) && c.name !== 'actionParticles',
    );
    expect(instanced).toHaveLength(2);
    expect(instanced.reduce((sum, m) => sum + m.count, 0)).toBe(50);

    // Move first creature and verify smooth XZ interpolation + Y terrain grounding.
    const c0 = world.creatures[0]!;
    c0.prevX = 10;
    c0.prevY = 20;
    c0.x = 11;
    c0.y = 20;
    c0.lastMoveDir = 1; // East
    c0.health = world.config.creature.maxHealth * 0.5;
    const snap2 = packCreatureSnapshot(world);
    layer.setSnapshot(snap2, 1100, 100, true);

    const s0 = layer.getCreatureState(0)!;
    expect(s0.x).toBeCloseTo(10.5 * TILE_WORLD_SIZE, 4);
    expect(s0.z).toBeCloseTo(20.5 * TILE_WORLD_SIZE, 4);
    expect(s0.y).toBeCloseTo(sampleSurfaceHeight(hm, s0.x, s0.z), 4);
    expect(s0.healthRatio).toBeCloseTo(0.5, 2);

    const needsMore = layer.updateInterpolation(1150);
    expect(needsMore).toBe(true);
    expect(layer.didPositionChange()).toBe(true);
    const sMid = layer.getCreatureState(0)!;
    expect(sMid.x).toBeCloseTo(11.0 * TILE_WORLD_SIZE, 4);
    // Moving creatures hop slightly above the ground mid-tick.
    expect(sMid.y).toBeGreaterThan(sampleSurfaceHeight(hm, sMid.x, sMid.z));

    const done = layer.updateInterpolation(1200);
    expect(done).toBe(false); // interpolation complete; no extra frame needed
    expect(layer.didPositionChange()).toBe(true); // final snap moved creature to target
    expect(layer.getCreatureState(0)!.x).toBeCloseTo(11.5 * TILE_WORLD_SIZE, 4);
    expect(layer.updateInterpolation(1216)).toBe(false);
    expect(layer.didPositionChange()).toBe(false);

    // Selection ring follows the selected creature.
    layer.setSelectedId(c0.id);
    expect(layer.selectionRing.visible).toBe(true);
    expect(layer.selectionRing.position.x).toBeCloseTo(11.5 * TILE_WORLD_SIZE, 4);
    layer.setSelectedId(null);
    expect(layer.selectionRing.visible).toBe(false);

    // Grow pool (200 creatures, 4 tribes) then shrink back to 0.
    const mediumWorld = createWorld({ preset: 'medium', seed: 42 });
    layer.setSnapshot(packCreatureSnapshot(mediumWorld), 1300, 0, false);
    expect(layer.getRenderedCount()).toBe(200);
    const medInstanced = layer.container.children.filter(
      (c): c is InstancedMesh =>
        'isInstancedMesh' in c && Boolean(c.isInstancedMesh) && c.name !== 'actionParticles',
    );
    expect(medInstanced).toHaveLength(4);
    expect(medInstanced.reduce((sum, m) => sum + m.count, 0)).toBe(200);

    const emptyWorld = createWorld({ preset: 'small', seed: 1, populate: false });
    layer.setSnapshot(packCreatureSnapshot(emptyWorld), 1400, 0, false);
    expect(layer.getRenderedCount()).toBe(0);
    expect(medInstanced.every((m) => !m.visible && m.count === 0)).toBe(true);

    layer.destroy();
    expect(layer.container.children).toHaveLength(0);
  });

  it('draws a fading, growing 3D ripple ring around each calling creature (Sprint 4.3)', () => {
    const layer = new CreatureLayer();
    const world = createWorld({ preset: 'small', seed: 42 });
    world.creatures[3]!.call = 1;
    world.creatures[7]!.call = 0.5;
    layer.setSnapshot(packCreatureSnapshot(world), 1000, 100, false);
    expect(layer.getRippleCount()).toBe(2);

    const rings = layer.rippleContainer.children.filter((r): r is Mesh => r.visible);
    expect(rings).toHaveLength(2);
    const c3 = layer.getCreatureState(3)!;
    expect(rings[0]!.position.x).toBe(c3.x);
    expect(rings[0]!.position.z).toBe(c3.z);
    const startScale = rings[0]!.scale.x;
    expect((rings[0]!.material as MeshBasicMaterial).opacity).toBeCloseTo(1, 6);
    expect((rings[1]!.material as MeshBasicMaterial).opacity).toBeCloseTo(128 / 255, 6);

    // Half a period later: bigger and half faded; ripples keep asking for frames even when paused.
    expect(layer.updateInterpolation(1000 + RIPPLE_PERIOD_MS / 2)).toBe(true);
    expect(layer.didPositionChange()).toBe(true);
    expect((rings[0]!.material as MeshBasicMaterial).opacity).toBeCloseTo(0.5, 6);
    expect(rings[0]!.scale.x).toBeGreaterThan(startScale);

    // Silent again: no ripples, no extra frames.
    world.creatures[3]!.call = 0;
    world.creatures[7]!.call = 0;
    layer.setSnapshot(packCreatureSnapshot(world), 2000, 100, false);
    expect(layer.getRippleCount()).toBe(0);
    expect(layer.rippleContainer.children.every((r) => !r.visible)).toBe(true);
    expect(layer.updateInterpolation(2050)).toBe(false);
    layer.destroy();
    expect(layer.rippleContainer.children).toHaveLength(0);
  });

  it('spawns pooled 3D action particles while running and shows a floating health bar when selected', () => {
    const layer = new CreatureLayer();
    const world = createWorld({ preset: 'small', seed: 42 });
    world.creatures[0]!.lastAction = 7; // ATTACK
    world.creatures[1]!.lastAction = 8; // SHARE
    world.creatures[0]!.health = world.config.creature.maxHealth * 0.2;

    layer.setSnapshot(packCreatureSnapshot(world), 1000, 100, true);
    expect(layer.getActiveParticleCount()).toBeGreaterThanOrEqual(2);

    layer.setSelectedId(world.creatures[0]!.id);
    expect(layer.healthBarGroup.visible).toBe(true);
    layer.setSelectedId(null);
    expect(layer.healthBarGroup.visible).toBe(false);

    // Particles expire cleanly after their lifetime.
    layer.updateInterpolation(1600);
    expect(layer.getActiveParticleCount()).toBe(0);
    layer.destroy();
  });
});
