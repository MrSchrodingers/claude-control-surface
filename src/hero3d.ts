import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export interface HeroHandle {
  dispose(): void;
  setButtonGlow(code: string, on: boolean): void;
  setAutoRotate(on: boolean): void;
  /** Tilt an analog stick on the model. side 'l'|'r'; ax/ay in -1..1. */
  setStick(side: 'l' | 'r', ax: number, ay: number): void;
}

// button code -> pivot-local position on the model (measured by raycasting the surface;
// shoulders/triggers estimated).
const MARKERS: Record<string, [number, number, number]> = {
  triangle: [1.17, 0.71, 0.6], circle: [1.48, 0.44, 0.59], cross: [1.15, 0.23, 0.6], square: [0.96, 0.46, 0.59],
  up: [-1.23, 0.74, 0.59], down: [-1.19, 0.27, 0.59], left: [-1.43, 0.44, 0.59], right: [-0.99, 0.45, 0.59],
  touch: [-0.04, 0.62, 0.54], ps: [-0.01, -0.05, 0.57], l3: [-0.64, -0.06, 0.72], r3: [0.6, -0.06, 0.66],
  share: [-0.69, 0.86, 0.5], options: [0.6, 0.85, 0.52],
  l1: [-1.4, 0.98, 0.22], r1: [1.4, 0.98, 0.22], l2: [-1.3, 1.05, -0.35], r2: [1.3, 1.05, -0.35],
};

const STICK_TILT = 0.34; // rad at full deflection

function glowTexture(): THREE.Texture {
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(255,255,255,0.85)');
  g.addColorStop(0.6, 'rgba(255,255,255,0.15)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const tex = new THREE.Texture(c);
  tex.needsUpdate = true;
  return tex;
}

/** Split a (baked, pivot-space) geometry into left/right halves by triangle-centroid X. */
function splitByX(geom: THREE.BufferGeometry, atX: number): [THREE.BufferGeometry, THREE.BufferGeometry] {
  const g = geom.index ? geom.toNonIndexed() : geom;
  const pos = g.getAttribute('position');
  const nor = g.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const uv = g.getAttribute('uv') as THREE.BufferAttribute | undefined;
  const L = { p: [] as number[], n: [] as number[], u: [] as number[] };
  const R = { p: [] as number[], n: [] as number[], u: [] as number[] };
  for (let t = 0; t < pos.count; t += 3) {
    const cx = (pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2)) / 3;
    const dst = cx < atX ? L : R;
    for (let k = 0; k < 3; k++) {
      dst.p.push(pos.getX(t + k), pos.getY(t + k), pos.getZ(t + k));
      if (nor) dst.n.push(nor.getX(t + k), nor.getY(t + k), nor.getZ(t + k));
      if (uv) dst.u.push(uv.getX(t + k), uv.getY(t + k));
    }
  }
  const mk = (d: typeof L): THREE.BufferGeometry => {
    const bg = new THREE.BufferGeometry();
    bg.setAttribute('position', new THREE.Float32BufferAttribute(d.p, 3));
    if (d.n.length) bg.setAttribute('normal', new THREE.Float32BufferAttribute(d.n, 3));
    if (d.u.length) bg.setAttribute('uv', new THREE.Float32BufferAttribute(d.u, 2));
    return bg;
  };
  return [mk(L), mk(R)];
}

export function createHero(canvas: HTMLCanvasElement, onInfo?: (msg: string) => void): HeroHandle {
  const calibrate = location.search.includes('cal');
  const litAll = location.search.includes('lit');

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 100);
  camera.position.set(0, 0.5, 6.4);

  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.02).texture;

  const key = new THREE.DirectionalLight(0xffffff, 2.4); key.position.set(3, 6, 5); scene.add(key);
  const rim = new THREE.DirectionalLight(0x8fd6ff, 1.9); rim.position.set(-5, 1.5, -4); scene.add(rim);
  const fill = new THREE.DirectionalLight(0xffd9a8, 0.5); fill.position.set(-2, -3, 4); scene.add(fill);
  scene.add(new THREE.AmbientLight(0x182334, 0.7));

  const controls = new OrbitControls(camera, canvas);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.autoRotate = false; // still by default; the user drags to rotate
  controls.autoRotateSpeed = 0.5;
  controls.minPolarAngle = Math.PI * 0.30;
  controls.maxPolarAngle = Math.PI * 0.66;

  const pivot = new THREE.Group();
  scene.add(pivot);
  pivot.rotation.x = -0.55;

  if (calibrate) {
    const ray = new THREE.Raycaster();
    (window as unknown as { __hits: number[][] }).__hits = [];
    canvas.addEventListener('click', (e) => {
      const r = canvas.getBoundingClientRect();
      const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
      const ny = -((e.clientY - r.top) / r.height) * 2 + 1;
      ray.setFromCamera(new THREE.Vector2(nx, ny), camera);
      const hits = ray.intersectObject(pivot, true);
      if (hits.length) {
        const p = pivot.worldToLocal(hits[0].point.clone());
        (window as unknown as { __hits: number[][] }).__hits.push([+p.x.toFixed(2), +p.y.toFixed(2), +p.z.toFixed(2)]);
      }
    });
  }

  const markerTex = glowTexture();
  const markers = new Map<string, THREE.Sprite>();
  const target = new Map<string, number>();
  function buildMarkers() {
    for (const [code, pos] of Object.entries(MARKERS)) {
      const mat = new THREE.SpriteMaterial({
        map: markerTex, color: 0x8fe3ff, transparent: true, opacity: 0,
        blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false,
      });
      const spr = new THREE.Sprite(mat);
      spr.position.set(pos[0], pos[1], pos[2]);
      spr.scale.setScalar(0.36);
      spr.renderOrder = 999;
      pivot.add(spr);
      markers.set(code, spr);
      target.set(code, litAll ? 1 : 0);
    }
  }

  // analog sticks split out of the merged Joysticks mesh, each on its own base pivot
  const stickPivots: { l: THREE.Group | null; r: THREE.Group | null } = { l: null, r: null };
  const stickTarget = { l: new THREE.Vector2(), r: new THREE.Vector2() };
  function setupSticks(model: THREE.Object3D) {
    let mesh: THREE.Mesh | null = null;
    model.traverse((o) => { if ((o as THREE.Mesh).isMesh && /joystick/i.test(o.name)) mesh = o as THREE.Mesh; });
    if (!mesh) return;
    const jm = mesh as THREE.Mesh;
    pivot.updateMatrixWorld(true);
    jm.updateMatrixWorld(true);
    // bake mesh geometry into pivot-local space
    const toPivot = new THREE.Matrix4().copy(pivot.matrixWorld).invert().multiply(jm.matrixWorld);
    const baked = jm.geometry.clone();
    baked.applyMatrix4(toPivot);
    const [gl, gr] = splitByX(baked, 0);
    const mat = jm.material as THREE.Material;
    for (const [side, geo] of [['l', gl] as const, ['r', gr] as const]) {
      geo.computeBoundingBox();
      const bb = geo.boundingBox!;
      const c = bb.getCenter(new THREE.Vector3());
      const base = new THREE.Vector3(c.x, c.y, bb.min.z); // pivot at the stick base (low z)
      geo.translate(-base.x, -base.y, -base.z);
      const m = new THREE.Mesh(geo, mat);
      const grp = new THREE.Group();
      grp.position.copy(base);
      grp.add(m);
      pivot.add(grp);
      stickPivots[side] = grp;
    }
    jm.parent?.remove(jm); // drop the original merged sticks
  }

  const loader = new GLTFLoader();
  loader.loadAsync('/ds4.glb').then((gltf) => {
    const model = gltf.scene;
    model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(model);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scl = 3.7 / Math.max(size.x, size.y, size.z);
    model.scale.setScalar(scl);
    model.position.copy(center).multiplyScalar(-scl);
    pivot.add(model);
    buildMarkers();
    setupSticks(model);

    const meshes: string[] = [];
    model.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o.name || '(unnamed)'); });
    onInfo?.(`loaded ds4.glb | ${meshes.length} meshes: ${meshes.join(', ')}`);
  }).catch((err) => {
    onInfo?.(`ERRO load ds4.glb: ${err?.message ?? err}`);
  });

  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  let raf = 0;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    for (const [code, spr] of markers) {
      const t = target.get(code) ?? 0;
      const m = spr.material as THREE.SpriteMaterial;
      m.opacity += (t - m.opacity) * 0.25;
      const wantScale = 0.36 + (t > 0.5 ? 0.14 : 0);
      spr.scale.setScalar(spr.scale.x + (wantScale - spr.scale.x) * 0.25);
    }
    for (const side of ['l', 'r'] as const) {
      const grp = stickPivots[side];
      if (!grp) continue;
      const tg = stickTarget[side];
      const rx = tg.y * STICK_TILT; // up/down tilt (around X)
      const ry = tg.x * STICK_TILT; // left/right tilt (around vertical Y, not the stick's own Z axis)
      grp.rotation.x += (rx - grp.rotation.x) * 0.3;
      grp.rotation.y += (ry - grp.rotation.y) * 0.3;
    }
    controls.update();
    renderer.render(scene, camera);
  };
  tick();

  return {
    dispose() { cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); renderer.dispose(); },
    setButtonGlow(code, on) { if (markers.has(code)) target.set(code, on ? 1 : 0); },
    setAutoRotate(on) { controls.autoRotate = on; },
    setStick(side, ax, ay) { stickTarget[side].set(ax, ay); },
  };
}
