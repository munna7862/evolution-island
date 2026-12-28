import type { ClimateStatus, CreatureBuffer, WorldOverlayBuffer } from '@evolution-island/shared';
import { DEFAULT_CONFIG, type SimConfig } from '@evolution-island/sim-core';
import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  Fog,
  Frustum,
  Group,
  HemisphereLight,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  Plane,
  Points,
  PointsMaterial,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { TILE_WORLD_SIZE, type CameraState, type TileCoord } from './camera.js';
import { CLIMATE_COLORS, climateOverlay } from './climate-overlay.js';
import { CreatureLayer } from './creature-layer.js';
import { rayMarchHeightmap, sampleSurfaceHeight, SEA_LEVEL } from './heightmap.js';
import {
  buildTerrainDiscGeometry,
  buildTerrainRingGeometry,
  RENDER_ORDER,
  TerrainLayer,
  type RenderableMap,
} from './terrain-layer.js';

export type { RenderableMap } from './terrain-layer.js';

export type ViewMode = '3d' | 'topdown';

export interface MapViewCallbacks {
  readonly onHoverTile?: (tile: TileCoord | null) => void;
  /** A click (press and release without dragging) on a map tile (Sprint 6.2). */
  readonly onClickTile?: (tile: TileCoord) => void;
  readonly onViewChange?: () => void;
  /** Fired when user pan/reset releases follow-cam so UI checkboxes stay in sync. */
  readonly onFollowChange?: (id: number | null) => void;
}

/** A press that moves less than this is a click, not a drag (Sprint 6.2). */
const CLICK_SLOP_PX = 4;
const CAMERA_FOV_DEG = 38;
const CAMERA_FOV_RAD = (CAMERA_FOV_DEG * Math.PI) / 180;
const TAN_HALF_FOV = Math.tan(CAMERA_FOV_RAD * 0.5);

/** Default polar angle (radians from +Y vertical) for the angled 3D diorama view. */
const DEFAULT_3D_POLAR = 0.74;
/** Almost vertical polar angle for top-down mode (avoids gimbal singularity at 0). */
const TOPDOWN_POLAR = 0.015;
const MIN_POLAR = 0.015;
const MAX_POLAR = 1.32;

const NORMAL_BG = new Color(0x0b1f33);
const WINTER_BG = new Color(0x112233);
const NORMAL_FOG_COLOR = new Color(0x0e2a45);
const WINTER_FOG_COLOR = new Color(0x1a334a);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function normalizeWheelDelta(event: WheelEvent): number {
  let dy = event.deltaY;
  if (event.deltaMode === 1) {
    dy *= 32; // DOM_DELTA_LINE
  } else if (event.deltaMode === 2) {
    dy *= 240; // DOM_DELTA_PAGE
  }
  return Math.max(-240, Math.min(240, dy));
}

export class MapView {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: MapViewCallbacks;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera: PerspectiveCamera;
  private readonly fog: Fog;
  private readonly hemiLight: HemisphereLight;
  private readonly sunLight: DirectionalLight;
  private readonly rimLight: DirectionalLight;
  private readonly ambientLight: AmbientLight;

  private readonly terrainLayer = new TerrainLayer();
  private readonly creatureLayer = new CreatureLayer();
  private readonly climateGroup = new Group();
  private readonly snowGeometry: BufferGeometry;
  private readonly snowMaterial: PointsMaterial;
  private readonly snowPoints: Points;
  private readonly snowSpeeds: Float32Array;
  private readonly disposableClimateGeometries: BufferGeometry[] = [];
  private readonly disposableClimateMaterials: MeshBasicMaterial[] = [];
  private readonly resizeObserver: ResizeObserver;

  private readonly raycaster = new Raycaster();
  private readonly pointerNdc = new Vector2();
  private readonly groundPlane = new Plane(new Vector3(0, 1, 0), -SEA_LEVEL);
  private readonly frustum = new Frustum();
  private readonly projScreenMatrix = new Matrix4();
  private readonly tmpVec = new Vector3();

  private map: RenderableMap | null = null;
  private climateKey = '';
  private overlaysVisible = true;
  private visibleChunkCount = 0;
  private creatureRenderDirty = false;
  private viewMode: ViewMode = '3d';

  private targetX = 0;
  private targetZ = 0;
  private distance = 800;
  private minDistance = 40;
  private maxDistance = 8000;
  private azimuth = 0;
  private polar = DEFAULT_3D_POLAR;
  private followId: number | null = null;
  private selectedId: number | null = null;

  private draggingPointerId: number | null = null;
  private dragMode: 'pan' | 'orbit' = 'pan';
  private pressX = 0;
  private pressY = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private isWinter = false;
  private lastSnowTimeMs = 0;

  private constructor(renderer: WebGLRenderer, hostEl: HTMLElement, callbacks: MapViewCallbacks) {
    this.renderer = renderer;
    this.hostEl = hostEl;
    this.callbacks = callbacks;

    const { width, height } = this.viewportSize();
    this.camera = new PerspectiveCamera(CAMERA_FOV_DEG, Math.max(0.1, width / height), 4, 30000);

    this.scene.background = NORMAL_BG.clone();
    this.fog = new Fog(NORMAL_FOG_COLOR.getHex(), 2200, 11000);
    this.scene.fog = this.fog;

    this.ambientLight = new AmbientLight(0xffffff, 0.24);
    this.hemiLight = new HemisphereLight(0x9bd0ff, 0x3b4d38, 1.05);
    this.sunLight = new DirectionalLight(0xfff5e0, 2.1);
    this.sunLight.position.set(220, 420, 180);
    this.sunLight.shadow.mapSize.set(1024, 1024);
    this.sunLight.shadow.bias = -0.0006;
    this.sunLight.shadow.normalBias = 0.25;
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 3000;

    this.rimLight = new DirectionalLight(0x7cc4ff, 0.45);
    this.rimLight.position.set(-280, 180, -240);

    // Lightweight winter snowfall points (hidden when not winter).
    const snowCount = 260;
    const snowPos = new Float32Array(snowCount * 3);
    this.snowSpeeds = new Float32Array(snowCount);
    for (let i = 0; i < snowCount; i++) {
      const s = ((i * 2654435761) >>> 0) / 4294967296;
      const t = (((i + 17) * 2246822519) >>> 0) / 4294967296;
      const u = (((i + 53) * 3266489917) >>> 0) / 4294967296;
      snowPos[i * 3] = s * 1024;
      snowPos[i * 3 + 1] = t * 180 + 10;
      snowPos[i * 3 + 2] = u * 1024;
      this.snowSpeeds[i] = 18 + s * 22;
    }
    this.snowGeometry = new BufferGeometry();
    this.snowGeometry.setAttribute('position', new BufferAttribute(snowPos, 3));
    this.snowMaterial = new PointsMaterial({
      color: 0xe8f4ff,
      size: 4.5,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.snowPoints = new Points(this.snowGeometry, this.snowMaterial);
    this.snowPoints.visible = false;
    this.snowPoints.frustumCulled = false;

    this.scene.add(
      this.ambientLight,
      this.hemiLight,
      this.sunLight,
      this.sunLight.target,
      this.rimLight,
      this.terrainLayer.root,
      this.climateGroup,
      this.creatureLayer.rippleContainer,
      this.creatureLayer.container,
      this.snowPoints,
    );

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = this.hostEl;
      if (clientWidth <= 0 || clientHeight <= 0) return;
      this.renderer.setSize(clientWidth, clientHeight, false);
      this.renderer.domElement.style.width = `${clientWidth}px`;
      this.renderer.domElement.style.height = `${clientHeight}px`;
      this.camera.aspect = Math.max(0.1, clientWidth / clientHeight);
      this.camera.updateProjectionMatrix();
      if (this.map !== null) {
        this.applyCameraAndRender();
        this.callbacks.onViewChange?.();
      }
    });
    this.resizeObserver.observe(this.hostEl);
  }

  static create(hostEl: HTMLElement, callbacks: MapViewCallbacks = {}): Promise<MapView> {
    const width = Math.max(1, hostEl.clientWidth);
    const height = Math.max(1, hostEl.clientHeight);
    const renderer = new WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    renderer.domElement.style.width = `${width}px`;
    renderer.domElement.style.height = `${height}px`;
    renderer.domElement.style.display = 'block';
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.toneMappingExposure = 1.05;

    hostEl.replaceChildren(renderer.domElement);
    return Promise.resolve(new MapView(renderer, hostEl, callbacks));
  }

  setMap(map: RenderableMap, config: SimConfig = DEFAULT_CONFIG, renderImmediately = true): void {
    this.clearClimateMeshes();
    this.creatureLayer.clear();
    this.creatureRenderDirty = false;
    this.climateKey = '';
    this.selectedId = null;
    this.followId = null;
    this.isWinter = false;
    this.applyAtmosphere(false);
    this.map = map;

    const totalTiles = map.width * map.height;
    // Enable crisp shadows on Small/Medium; skip shadow pass on Large/Huge to keep high FPS.
    const shadowsEnabled = totalTiles <= 128 * 128;
    this.renderer.shadowMap.enabled = shadowsEnabled;
    this.sunLight.castShadow = shadowsEnabled;

    this.terrainLayer.setMap(map, config);
    this.terrainLayer.setOverlaysVisible(this.overlaysVisible);
    this.terrainLayer.setWinter(false);
    this.creatureLayer.setHeightmap(this.terrainLayer.heightmap);

    const worldW = map.width * TILE_WORLD_SIZE;
    const worldH = map.height * TILE_WORLD_SIZE;
    const snowPos = this.snowGeometry.getAttribute('position') as BufferAttribute;
    for (let i = 0; i < snowPos.count; i++) {
      const s = ((i * 2654435761) >>> 0) / 4294967296;
      const t = (((i + 17) * 2246822519) >>> 0) / 4294967296;
      const u = (((i + 53) * 3266489917) >>> 0) / 4294967296;
      snowPos.setXYZ(i, s * worldW, t * 180 + 12, u * worldH);
    }
    snowPos.needsUpdate = true;
    this.snowPoints.visible = false;
    this.lastSnowTimeMs = 0;

    const halfSpan = Math.max(worldW, worldH) * 0.65;
    this.sunLight.shadow.camera.left = -halfSpan;
    this.sunLight.shadow.camera.right = halfSpan;
    this.sunLight.shadow.camera.top = halfSpan;
    this.sunLight.shadow.camera.bottom = -halfSpan;
    this.sunLight.shadow.camera.far = Math.max(2500, halfSpan * 5);
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.sunLight.target.position.set(worldW * 0.5, 0, worldH * 0.5);
    this.sunLight.position.set(
      worldW * 0.5 + halfSpan * 0.75,
      Math.max(280, halfSpan * 1.15),
      worldH * 0.5 + halfSpan * 0.65,
    );

    const maxExtent = Math.max(worldW, worldH);
    this.fog.near = Math.max(1500, maxExtent * 1.55);
    this.fog.far = Math.max(6000, maxExtent * 5.2);

    this.camera.far = Math.max(20000, maxExtent * 10);
    this.camera.updateProjectionMatrix();

    this.resetView(renderImmediately);
  }

  /** Draws droughts, floods, the food zone and winter (Sprint 7.2) as terrain-conforming 3D overlays. */
  setClimate(status: ClimateStatus, renderImmediately = true): void {
    const overlay = climateOverlay(status);
    if (overlay.key === this.climateKey) return;
    this.climateKey = overlay.key;

    this.isWinter = overlay.winter;
    this.terrainLayer.setWinter(overlay.winter);
    this.applyAtmosphere(overlay.winter);

    this.clearClimateMeshes();
    const hm = this.terrainLayer.heightmap;

    for (const shape of overlay.shapes) {
      const wx = shape.x * TILE_WORLD_SIZE;
      const wz = shape.y * TILE_WORLD_SIZE;
      const r = Math.max(TILE_WORLD_SIZE, shape.radius * TILE_WORLD_SIZE);

      if (shape.kind === 'foodZone') {
        const ringGeom = buildTerrainRingGeometry(hm, wx, wz, r - 1.5, r, 48, 1.3);
        const fillGeom = buildTerrainDiscGeometry(hm, wx, wz, r, 36, 5, 1.0);
        const ringMat = new MeshBasicMaterial({
          color: CLIMATE_COLORS.foodZone,
          transparent: true,
          opacity: 0.88,
          side: DoubleSide,
          depthWrite: false,
        });
        const fillMat = new MeshBasicMaterial({
          color: CLIMATE_COLORS.foodZone,
          transparent: true,
          opacity: 0.16,
          side: DoubleSide,
          depthWrite: false,
        });
        this.disposableClimateGeometries.push(ringGeom, fillGeom);
        this.disposableClimateMaterials.push(ringMat, fillMat);

        const ring = new Mesh(ringGeom, ringMat);
        ring.renderOrder = RENDER_ORDER.OVERLAY;
        const fill = new Mesh(fillGeom, fillMat);
        fill.renderOrder = RENDER_ORDER.OVERLAY;
        this.climateGroup.add(ring, fill);
      } else {
        const color = CLIMATE_COLORS[shape.kind];
        const minY = shape.kind === 'flood' ? SEA_LEVEL + 1.3 : Number.NEGATIVE_INFINITY;
        const yOff = shape.kind === 'flood' ? 1.0 : 0.85;
        const fillGeom = buildTerrainDiscGeometry(hm, wx, wz, r, 36, 6, yOff, minY);
        const ringGeom = buildTerrainRingGeometry(hm, wx, wz, r - 1.6, r, 48, yOff + 0.35);
        const fillMat = new MeshBasicMaterial({
          color,
          transparent: true,
          opacity: shape.kind === 'flood' ? 0.42 : 0.3,
          side: DoubleSide,
          depthWrite: false,
        });
        const ringMat = new MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.9,
          side: DoubleSide,
          depthWrite: false,
        });
        this.disposableClimateGeometries.push(fillGeom, ringGeom);
        this.disposableClimateMaterials.push(fillMat, ringMat);

        const fill = new Mesh(fillGeom, fillMat);
        fill.renderOrder = RENDER_ORDER.OVERLAY;
        const ring = new Mesh(ringGeom, ringMat);
        ring.renderOrder = RENDER_ORDER.OVERLAY;
        this.climateGroup.add(fill, ring);
      }
    }

    if (renderImmediately) {
      this.renderNow();
    } else {
      this.creatureRenderDirty = true;
    }
  }

  setCreatureSnapshot(
    snapshot: CreatureBuffer,
    receivedAtMs: number,
    tickDurationMs: number,
    running: boolean,
    renderNow = false,
  ): void {
    this.creatureLayer.setSnapshot(snapshot, receivedAtMs, tickDurationMs, running);
    this.creatureRenderDirty = true;
    const followed = this.followFollowedCreature();
    if (renderNow) {
      this.terrainLayer.updateAnimation(receivedAtMs);
      this.updateChunkCullingAndRender();
      this.creatureRenderDirty = false;
      if (followed) this.callbacks.onViewChange?.();
    }
  }

  /** Applies throttled live territory & grazing food overlays onto the 3D terrain. */
  setWorldOverlay(overlay: WorldOverlayBuffer | null, renderImmediately = true): void {
    const changed = this.terrainLayer.applyWorldOverlay(overlay);
    if (!changed) return;
    if (renderImmediately) {
      this.renderNow();
    } else {
      this.creatureRenderDirty = true;
    }
  }

  /** Lock the camera onto a creature (null stops following) with a closer 3D chase-cam angle. */
  setFollow(id: number | null): void {
    const newlyLocked = id !== null && this.followId !== id;
    this.followId = id;
    this.creatureLayer.setSelectedId(id ?? this.selectedId);
    if (newlyLocked && this.map !== null && this.viewMode === '3d') {
      const chaseDistance = Math.max(this.minDistance, this.computeFitDistance() * 0.28);
      this.distance = Math.min(this.distance, chaseDistance);
      this.polar = Math.max(this.polar, 0.86);
    }
    const followed = this.followFollowedCreature();
    if (followed || newlyLocked) {
      this.applyCameraAndRender();
      this.callbacks.onViewChange?.();
    }
  }

  /** Highlight a creature with the ground ring (even without locking the camera). */
  setSelected(id: number | null, renderImmediately = true): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.creatureLayer.setSelectedId(this.followId ?? id);
    if (renderImmediately) {
      this.renderNow();
    } else {
      this.creatureRenderDirty = true;
    }
  }

  getFollow(): number | null {
    return this.followId;
  }

  getViewMode(): ViewMode {
    return this.viewMode;
  }

  setViewMode(mode: ViewMode): void {
    if (this.viewMode === mode && this.map !== null) {
      this.polar = mode === 'topdown' ? TOPDOWN_POLAR : DEFAULT_3D_POLAR;
      if (mode === 'topdown') this.azimuth = 0;
      this.applyCameraAndRender();
      this.callbacks.onViewChange?.();
      return;
    }
    this.viewMode = mode;
    if (mode === 'topdown') {
      this.polar = TOPDOWN_POLAR;
      this.azimuth = 0;
    } else {
      this.polar = DEFAULT_3D_POLAR;
    }
    this.recomputeFitDistanceLimits();
    this.distance = clamp(this.distance, this.minDistance, this.maxDistance);
    this.applyCameraAndRender();
    this.callbacks.onViewChange?.();
  }

  toggleViewMode(): ViewMode {
    const next: ViewMode = this.viewMode === '3d' ? 'topdown' : '3d';
    this.setViewMode(next);
    return next;
  }

  renderInterpolatedFrame(nowMs: number): {
    readonly rendered: boolean;
    readonly needsMoreFrames: boolean;
  } {
    const needsMoreFrames = this.creatureLayer.updateInterpolation(nowMs);
    const shouldRender = this.creatureRenderDirty || this.creatureLayer.didPositionChange();
    if (!shouldRender && !this.isWinter) {
      return { rendered: false, needsMoreFrames };
    }
    if (this.isWinter) {
      this.updateSnowfall(nowMs);
    }
    this.terrainLayer.updateAnimation(nowMs);
    const followed = this.followFollowedCreature();
    if (followed) {
      this.updateCameraTransform();
      this.callbacks.onViewChange?.();
    }
    this.updateChunkCullingAndRender();
    this.creatureRenderDirty = false;
    return { rendered: true, needsMoreFrames: needsMoreFrames || this.isWinter };
  }

  setOverlaysVisible(visible: boolean, renderImmediately = true): void {
    this.overlaysVisible = visible;
    this.terrainLayer.setOverlaysVisible(visible);
    if (renderImmediately) {
      this.renderNow();
    } else {
      this.creatureRenderDirty = true;
    }
  }

  getOverlaysVisible(): boolean {
    return this.overlaysVisible;
  }

  getRenderedCreatureCount(): number {
    return this.creatureLayer.getRenderedCount();
  }

  resetView(renderImmediately = true): void {
    if (this.map === null) return;
    if (this.followId !== null) {
      this.followId = null;
      this.callbacks.onFollowChange?.(null);
    }
    const worldW = this.map.width * TILE_WORLD_SIZE;
    const worldH = this.map.height * TILE_WORLD_SIZE;
    this.targetX = worldW * 0.5;
    this.targetZ = worldH * 0.5;
    this.azimuth = 0;
    this.polar = this.viewMode === 'topdown' ? TOPDOWN_POLAR : DEFAULT_3D_POLAR;
    this.distance = this.computeFitDistance();
    this.recomputeFitDistanceLimits();
    if (renderImmediately) {
      this.applyCameraAndRender();
    } else {
      this.updateCameraTransform();
      this.creatureRenderDirty = true;
    }
    this.callbacks.onViewChange?.();
  }

  getCamera(): CameraState {
    const { height } = this.viewportSize();
    const zoom = height / Math.max(1e-4, 2 * this.distance * TAN_HALF_FOV);
    const minZoom = height / Math.max(1e-4, 2 * this.maxDistance * TAN_HALF_FOV);
    const maxZoom = height / Math.max(1e-4, 2 * this.minDistance * TAN_HALF_FOV);
    return {
      x: this.targetX,
      y: this.targetZ,
      zoom,
      minZoom,
      maxZoom,
    };
  }

  getChunkCount(): number {
    return this.terrainLayer.getChunkCount();
  }

  getVisibleChunkCount(): number {
    return this.visibleChunkCount;
  }

  getRendererType(): string {
    return 'webgl';
  }

  /**
   * Projects a tile's center `(tx, ty)` onto viewport CSS pixels relative to `#viewport`.
   * Handy for deterministic pointer clicks in E2E tests under 3D perspective.
   */
  projectTileToViewport(tx: number, ty: number): { readonly x: number; readonly y: number } {
    const wx = (tx + 0.5) * TILE_WORLD_SIZE;
    const wz = (ty + 0.5) * TILE_WORLD_SIZE;
    const hm = this.terrainLayer.heightmap;
    const wy = hm !== null ? sampleSurfaceHeight(hm, wx, wz) : SEA_LEVEL;
    this.tmpVec.set(wx, wy, wz).project(this.camera);
    const { width, height } = this.viewportSize();
    return {
      x: (this.tmpVec.x * 0.5 + 0.5) * width,
      y: (-this.tmpVec.y * 0.5 + 0.5) * height,
    };
  }

  destroy(): void {
    this.unbindEvents();
    this.resizeObserver.disconnect();
    this.clearClimateMeshes();
    this.snowGeometry.dispose();
    this.snowMaterial.dispose();
    this.terrainLayer.destroy();
    this.creatureLayer.destroy();
    this.renderer.dispose();
  }

  private viewportSize(): { readonly width: number; readonly height: number } {
    return {
      width: Math.max(1, this.hostEl.clientWidth || this.renderer.domElement.width),
      height: Math.max(1, this.hostEl.clientHeight || this.renderer.domElement.height),
    };
  }

  private computeFitDistance(): number {
    if (this.map === null) return 800;
    const { width, height } = this.viewportSize();
    const worldW = this.map.width * TILE_WORLD_SIZE;
    const worldH = this.map.height * TILE_WORLD_SIZE;
    const aspect = Math.max(0.25, width / height);

    const effectiveH = worldH * Math.max(0.42, Math.cos(this.polar)) + worldW * 0.1;
    const fitV = (effectiveH * 0.52) / TAN_HALF_FOV;
    const fitH = (worldW * 0.52) / (TAN_HALF_FOV * aspect);
    return Math.max(fitV, fitH) + Math.max(worldW, worldH) * Math.sin(this.polar) * 0.25;
  }

  private recomputeFitDistanceLimits(): void {
    const fit = this.computeFitDistance();
    this.minDistance = Math.max(28, fit * 0.045);
    this.maxDistance = Math.max(fit * 2.1, this.minDistance * 10);
  }

  private followFollowedCreature(): boolean {
    if (this.followId === null || this.map === null) return false;
    const pos = this.creatureLayer.getCreatureWorldPosition(this.followId);
    if (pos === null) return false;
    if (pos.x === this.targetX && pos.z === this.targetZ) return false;
    this.targetX = pos.x;
    this.targetZ = pos.z;
    return true;
  }

  private updateCameraTransform(): void {
    const hm = this.terrainLayer.heightmap;
    const lookY =
      hm !== null
        ? clamp(sampleSurfaceHeight(hm, this.targetX, this.targetZ), SEA_LEVEL, 18)
        : SEA_LEVEL;

    const sinPolar = Math.sin(this.polar);
    const cosPolar = Math.cos(this.polar);
    const sinAz = Math.sin(this.azimuth);
    const cosAz = Math.cos(this.azimuth);

    const camX = this.targetX + this.distance * sinPolar * sinAz;
    const camZ = this.targetZ + this.distance * sinPolar * cosAz;
    const terrainAtCam = hm !== null ? sampleSurfaceHeight(hm, camX, camZ) : SEA_LEVEL;
    const camY = Math.max(terrainAtCam + 8, SEA_LEVEL + 6, lookY + this.distance * cosPolar);

    this.camera.position.set(camX, camY, camZ);
    this.camera.lookAt(this.targetX, lookY, this.targetZ);
    this.camera.updateMatrixWorld();
    this.creatureLayer.setCameraQuaternion(this.camera.quaternion);
  }

  private applyCameraAndRender(): void {
    this.updateCameraTransform();
    this.updateChunkCullingAndRender();
  }

  private updateChunkCullingAndRender(): void {
    this.projScreenMatrix.multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    let visible = 0;
    for (const entry of this.terrainLayer.chunks) {
      const inView = this.frustum.intersectsBox(entry.bounds);
      entry.mesh.visible = inView;
      if (inView) visible++;
    }
    this.visibleChunkCount = visible;

    this.renderer.render(this.scene, this.camera);
  }

  private renderNow(): void {
    this.updateChunkCullingAndRender();
  }

  private applyAtmosphere(winter: boolean): void {
    const bg = this.scene.background;
    if (bg instanceof Color) {
      bg.copy(winter ? WINTER_BG : NORMAL_BG);
    }
    this.fog.color.copy(winter ? WINTER_FOG_COLOR : NORMAL_FOG_COLOR);
    this.hemiLight.color.setHex(winter ? 0xc8e4ff : 0x9bd0ff);
    this.hemiLight.groundColor.setHex(winter ? 0x456078 : 0x3b4d38);
    this.hemiLight.intensity = winter ? 1.1 : 1.05;
    this.sunLight.color.setHex(winter ? 0xe0f2fe : 0xfff5e0);
    this.sunLight.intensity = winter ? 1.95 : 2.1;
    this.snowPoints.visible = winter;
    if (!winter) this.lastSnowTimeMs = 0;
  }

  private updateSnowfall(nowMs: number): void {
    if (this.map === null) return;
    if (this.lastSnowTimeMs === 0) {
      this.lastSnowTimeMs = nowMs;
      return;
    }
    const dt = Math.min(0.1, Math.max(0, (nowMs - this.lastSnowTimeMs) / 1000));
    this.lastSnowTimeMs = nowMs;
    if (dt === 0) return;

    const pos = this.snowGeometry.getAttribute('position') as BufferAttribute;
    const worldW = this.map.width * TILE_WORLD_SIZE;
    const worldH = this.map.height * TILE_WORLD_SIZE;
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i) + Math.sin(nowMs * 0.0007 + i) * 6 * dt;
      let y = pos.getY(i) - this.snowSpeeds[i]! * dt;
      let z = pos.getZ(i) + Math.cos(nowMs * 0.0005 + i) * 3.5 * dt;
      if (y < SEA_LEVEL + 2) y = 185;
      if (x < 0) x += worldW;
      else if (x > worldW) x -= worldW;
      if (z < 0) z += worldH;
      else if (z > worldH) z -= worldH;
      pos.setXYZ(i, x, y, z);
    }
    pos.needsUpdate = true;
  }

  private clearClimateMeshes(): void {
    this.climateGroup.clear();
    for (const g of this.disposableClimateGeometries) g.dispose();
    for (const m of this.disposableClimateMaterials) m.dispose();
    this.disposableClimateGeometries.length = 0;
    this.disposableClimateMaterials.length = 0;
  }

  private prepareRayAtClient(clientX: number, clientY: number): boolean {
    const rect = this.hostEl.getBoundingClientRect();
    const { width, height } = this.viewportSize();
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    if (localX < 0 || localY < 0 || localX > width || localY > height) return false;
    this.pointerNdc.set((localX / width) * 2 - 1, -(localY / height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    return true;
  }

  private pickTileAtClient(
    clientX: number,
    clientY: number,
    includeCreatures = false,
  ): TileCoord | null {
    if (this.map === null) return null;
    if (!this.prepareRayAtClient(clientX, clientY)) return null;

    if (includeCreatures) {
      const creatureTile = this.creatureLayer.pickCreatureTile(this.raycaster);
      if (creatureTile !== null) return creatureTile;
    }

    const hm = this.terrainLayer.heightmap;
    const ray = this.raycaster.ray;
    let hitPoint: { readonly x: number; readonly z: number } | null = null;
    if (hm !== null) {
      hitPoint = rayMarchHeightmap(
        hm,
        ray.origin.x,
        ray.origin.y,
        ray.origin.z,
        ray.direction.x,
        ray.direction.y,
        ray.direction.z,
      );
    }
    if (hitPoint === null) {
      const planeHit = ray.intersectPlane(this.groundPlane, this.tmpVec);
      if (planeHit !== null) hitPoint = planeHit;
    }
    if (hitPoint === null) return null;

    const tileX = Math.floor(hitPoint.x / TILE_WORLD_SIZE);
    const tileY = Math.floor(hitPoint.z / TILE_WORLD_SIZE);
    if (tileX < 0 || tileX >= this.map.width || tileY < 0 || tileY >= this.map.height) {
      return null;
    }
    return { x: tileX, y: tileY };
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (this.draggingPointerId !== null) return;
    if (event.button !== 0 && event.button !== 1 && event.button !== 2) return;
    this.draggingPointerId = event.pointerId;
    this.dragMode = event.button === 2 || event.button === 1 || event.shiftKey ? 'orbit' : 'pan';
    this.pressX = event.clientX;
    this.pressY = event.clientY;
    this.lastPointerX = event.clientX;
    this.lastPointerY = event.clientY;
    this.hostEl.classList.add('is-dragging');
    this.hostEl.setPointerCapture(event.pointerId);
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.map === null) return;

    if (this.draggingPointerId === event.pointerId) {
      const dx = event.clientX - this.lastPointerX;
      const dy = event.clientY - this.lastPointerY;
      this.lastPointerX = event.clientX;
      this.lastPointerY = event.clientY;

      if (this.dragMode === 'orbit') {
        this.azimuth -= dx * 0.0065;
        this.polar = clamp(this.polar - dy * 0.0055, MIN_POLAR, MAX_POLAR);
        if ((this.polar > 0.14 || Math.abs(this.azimuth) > 0.04) && this.viewMode !== '3d') {
          this.viewMode = '3d';
        }
      } else {
        if (
          this.followId !== null &&
          Math.hypot(event.clientX - this.pressX, event.clientY - this.pressY) > CLICK_SLOP_PX
        ) {
          this.followId = null;
          this.callbacks.onFollowChange?.(null);
        }
        const { height } = this.viewportSize();
        const unitsPerPx = (2 * this.distance * TAN_HALF_FOV) / height;
        const cosAz = Math.cos(this.azimuth);
        const sinAz = Math.sin(this.azimuth);
        const forwardScale = unitsPerPx / Math.max(0.32, Math.cos(this.polar));

        const moveRight = -dx * unitsPerPx;
        const moveBack = -dy * forwardScale;
        const worldW = this.map.width * TILE_WORLD_SIZE;
        const worldH = this.map.height * TILE_WORLD_SIZE;

        this.targetX = clamp(this.targetX + moveRight * cosAz + moveBack * sinAz, 0, worldW);
        this.targetZ = clamp(this.targetZ - moveRight * sinAz + moveBack * cosAz, 0, worldH);
      }

      this.applyCameraAndRender();
      this.callbacks.onViewChange?.();
      return;
    }

    this.callbacks.onHoverTile?.(this.pickTileAtClient(event.clientX, event.clientY, false));
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.draggingPointerId !== event.pointerId) return;
    const wasPanButton = this.dragMode === 'pan';
    this.draggingPointerId = null;
    const moved = Math.hypot(event.clientX - this.pressX, event.clientY - this.pressY);
    if (wasPanButton && moved <= CLICK_SLOP_PX && this.map !== null) {
      const tile = this.pickTileAtClient(event.clientX, event.clientY, true);
      if (tile !== null) this.callbacks.onClickTile?.(tile);
    }
    this.hostEl.classList.remove('is-dragging');
    if (this.hostEl.hasPointerCapture(event.pointerId)) {
      this.hostEl.releasePointerCapture(event.pointerId);
    }
  };

  private readonly handlePointerLeave = (): void => {
    this.callbacks.onHoverTile?.(null);
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    if (this.map === null || event.deltaY === 0) return;
    event.preventDefault();

    const delta = normalizeWheelDelta(event);
    const scale = Math.pow(1.0012, delta);
    const prevDistance = this.distance;
    const nextDistance = clamp(prevDistance * scale, this.minDistance, this.maxDistance);
    if (nextDistance === prevDistance) return;

    this.distance = nextDistance;
    // Zoom gently toward cursor only when zooming in and not locked on a followed creature.
    if (nextDistance < prevDistance && this.followId === null) {
      const anchor = this.pickTileAtClient(event.clientX, event.clientY, false);
      if (anchor !== null) {
        const blend = clamp(1 - nextDistance / prevDistance, 0, 0.45);
        const ax = (anchor.x + 0.5) * TILE_WORLD_SIZE;
        const az = (anchor.y + 0.5) * TILE_WORLD_SIZE;
        const worldW = this.map.width * TILE_WORLD_SIZE;
        const worldH = this.map.height * TILE_WORLD_SIZE;
        this.targetX = clamp(this.targetX + (ax - this.targetX) * blend, 0, worldW);
        this.targetZ = clamp(this.targetZ + (az - this.targetZ) * blend, 0, worldH);
      }
    }

    this.applyCameraAndRender();
    this.callbacks.onViewChange?.();
  };

  private readonly handleContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly handleDoubleClick = (): void => {
    this.resetView();
  };

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    console.warn('Evolution Island: WebGL context lost.');
  };

  private bindEvents(): void {
    this.hostEl.addEventListener('pointerdown', this.handlePointerDown);
    this.hostEl.addEventListener('pointermove', this.handlePointerMove);
    this.hostEl.addEventListener('pointerup', this.handlePointerUp);
    this.hostEl.addEventListener('pointercancel', this.handlePointerUp);
    this.hostEl.addEventListener('pointerleave', this.handlePointerLeave);
    this.hostEl.addEventListener('wheel', this.handleWheel, { passive: false });
    this.hostEl.addEventListener('contextmenu', this.handleContextMenu);
    this.hostEl.addEventListener('dblclick', this.handleDoubleClick);
    this.renderer.domElement.addEventListener('webglcontextlost', this.handleContextLost);
  }

  private unbindEvents(): void {
    this.hostEl.removeEventListener('pointerdown', this.handlePointerDown);
    this.hostEl.removeEventListener('pointermove', this.handlePointerMove);
    this.hostEl.removeEventListener('pointerup', this.handlePointerUp);
    this.hostEl.removeEventListener('pointercancel', this.handlePointerUp);
    this.hostEl.removeEventListener('pointerleave', this.handlePointerLeave);
    this.hostEl.removeEventListener('wheel', this.handleWheel);
    this.hostEl.removeEventListener('contextmenu', this.handleContextMenu);
    this.hostEl.removeEventListener('dblclick', this.handleDoubleClick);
    this.renderer.domElement.removeEventListener('webglcontextlost', this.handleContextLost);
  }
}
