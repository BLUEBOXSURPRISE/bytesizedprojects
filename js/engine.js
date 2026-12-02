// Voxee engine: parser + 3D runtime. Used by the editor and the play page.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

export const VERSION = '1.021';

export class LangError extends Error {
  constructor(line, msg, script = null) { super(msg); this.line = line; this.script = script; }
}
// "Line 3: ..." for the world code, "car · Line 3: ..." for a model's code
export const errorText = e => `${e.script ? e.script + ' · ' : ''}${e.line ? `Line ${e.line}: ` : ''}${e.message}`;

// ---------- project files ----------
// A project is one text file. The world code comes first; each model and drawn particle
// gets a header line (a comment, so it reads fine as plain text):
//   #--- model car size=1 file=<sha256 of the .glb>
//   ...the car's own code...
//   #--- particle star data:image/png;base64,...
export const NAME_RE = /^[A-Za-z0-9_-]{1,20}$/;
const HEADER = /^#---\s+(model|particle)\s+(\S+)\s*(.*)$/;
const PNG_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
const trimEnd = s => s.replace(/\s+$/, '');

export function splitProject(text) {
  const p = { world: '', models: [], particles: [] };
  const world = [];
  let into = world;
  for (const line of String(text ?? '').split('\n')) {
    const h = line.match(HEADER);
    if (!h) { into?.push(line); continue; }
    const [, kind, name, rest] = h;
    if (kind === 'model') {
      const size = Number((rest.match(/size=([\d.]+)/) || [])[1]) || 1;
      const file = (rest.match(/file=([0-9a-f]{64})/) || [])[1] || '';
      const m = { name, size, file, lines: [] };
      p.models.push(m);
      into = m.lines;
    } else {
      const data = rest.trim();
      if (PNG_RE.test(data)) p.particles.push({ name, data });
      into = null;
    }
  }
  p.world = trimEnd(world.join('\n'));
  for (const m of p.models) { m.code = trimEnd(m.lines.join('\n')); delete m.lines; }
  return p;
}
export function joinProject(p) {
  let out = trimEnd(p.world) + '\n';
  for (const m of p.models) out += `\n#--- model ${m.name} size=${m.size} file=${m.file}\n${trimEnd(m.code)}\n`;
  for (const q of p.particles) out += `\n#--- particle ${q.name} ${q.data}\n`;
  return out;
}

// ---------- language ----------
const KNOWN = ['createmeshproperties', 'setpointproperty', 'oneventinputproperties', 'motionproperties',
               'eventfireproperties', 'fireactionproperties', 'varproperty', 'setvarproperty', 'setgravityproperties', 'meshtagproperties',
               'createelementproperties', 'animationproperties', 'particleproperties'];
const EVENT_CMDS = ['oneventinputproperties', 'eventfireproperties'];
const isEvent = c => EVENT_CMDS.includes(c.name) ||
  (c.name === 'fireactionproperties' && (c.args[0] || '').toLowerCase() === 'element');
const SHAPES = {
  sphere:   () => new THREE.SphereGeometry(0.5, 32, 16),
  cube:     () => new THREE.BoxGeometry(1, 1, 1),
  box:      () => new THREE.BoxGeometry(1, 1, 1),
  cylinder: () => new THREE.CylinderGeometry(0.5, 0.5, 1, 32),
  cone:     () => new THREE.ConeGeometry(0.5, 1, 32),
  capsule:  () => new THREE.CapsuleGeometry(0.4, 0.6, 8, 16),
  torus:    () => new THREE.TorusGeometry(0.4, 0.15, 16, 48),
  plane:    () => new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
};
const KEY_NAMES = { ' ': 'SPACE', ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT' };

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return d[a.length][b.length];
}
function suggest(word, options) {
  let best = null, bestD = 4;
  for (const o of options) { const dd = distance(word, o); if (dd < bestD) { best = o; bestD = dd; } }
  return best ? ` — did you mean "${best}"?` : '';
}

function tokenizeLine(text, line, script) {
  const re = /\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^()]*)\))?/y;
  const toks = [];
  let pos = 0;
  while (pos < text.length && !/^\s*$/.test(text.slice(pos))) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m) throw new LangError(line, `I don't understand "${text.slice(pos).trim()}"`);
    toks.push({ word: m[1], lower: m[1].toLowerCase(),
                args: m[2] === undefined ? null : m[2].split('/').map(s => s.trim()) });
    pos = re.lastIndex;
  }
  const cmds = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.lower === 'setpointproperty') {
      const cmd = { name: t.lower, args: t.args || [], axes: {}, line, script };
      while (k + 1 < toks.length && /^[xyz]$/i.test(toks[k + 1].word)) {
        const a = toks[++k];
        cmd.axes[a.lower] = a.args ? a.args.join('/') : '';
      }
      if (!Object.keys(cmd.axes).length)
        throw new LangError(line, 'setpointproperty needs X() Y() or Z() after it, like setpointproperty X(0)Y(1)Z(0)');
      cmds.push(cmd);
    } else if (KNOWN.includes(t.lower)) {
      if (t.args === null) throw new LangError(line, `${t.word} needs brackets, like ${t.word}(...)`);
      cmds.push({ name: t.lower, args: t.args, line, script });
    } else {
      throw new LangError(line, `Unknown command "${t.word}"${suggest(t.lower, KNOWN)}`);
    }
  }
  return cmds;
}

function makeEvent(cmd, line, script) {
  if (cmd.name === 'oneventinputproperties') {
    const key = (cmd.args[0] || '').toUpperCase();
    if (!/^([A-Z0-9]|SPACE|UP|DOWN|LEFT|RIGHT)$/.test(key))
      throw new LangError(line, `Unknown key "${cmd.args[0]}". Use A–Z, 0–9, SPACE, UP, DOWN, LEFT or RIGHT`);
    return { type: 'key', key, line, script };
  }
  if (cmd.name === 'fireactionproperties') {
    const tag = cmd.args[1];
    if (!tag) throw new LangError(line, 'Which button? Like fireactionproperties(element/1)');
    return { type: 'click', tag, line, script };
  }
  const [kind = '', a, b] = cmd.args;
  if (kind.toLowerCase() !== 'touching')
    throw new LangError(line, `Unknown event "${kind}"${suggest(kind.toLowerCase(), ['touching'])}. Try eventfireproperties(touching/1)`);
  // in a model's code, eventfireproperties(touching) means the model itself
  if (!a && !script) throw new LangError(line, 'touching needs a mesh tag, like eventfireproperties(touching/1)');
  return { type: 'touch', a: a || script, b: b || null, line, script, was: false };
}

// script = the model's name for a model's code, null for the world code
export function parse(src, script = null) {
  const prog = { setup: [], events: [] }, errors = [];
  let lastEvent = null;
  String(src ?? '').split('\n').forEach((raw, i) => {
    const line = i + 1;
    const text = raw.replace(/(#|\/\/).*$/, '');
    if (!text.trim()) return;
    const indented = /^\s/.test(text);
    try {
      const cmds = tokenizeLine(text, line, script);
      const evIdx = cmds.findIndex(isEvent);
      if (evIdx > 0) throw new LangError(line, `${cmds[evIdx].name}(${cmds[evIdx].args.join('/')}) must be the first command on its line`);
      if (evIdx === 0) {
        if (cmds.slice(1).some(isEvent))
          throw new LangError(line, 'Only one event per line');
        lastEvent = makeEvent(cmds[0], line, script);
        lastEvent.actions = cmds.slice(1);
        prog.events.push(lastEvent);
      } else if (indented && lastEvent) {
        lastEvent.actions.push(...cmds);
      } else {
        lastEvent = null;
        prog.setup.push(...cmds);
      }
    } catch (e) { e.script = script; errors.push(e); }
  });
  return { prog, errors };
}

// ---------- models (.glb), shared by every engine on the page ----------
const gltfLoader = new GLTFLoader();
const draco = new DRACOLoader();
draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/libs/draco/gltf/');
gltfLoader.setDRACOLoader(draco);
gltfLoader.setMeshoptDecoder(MeshoptDecoder);
const modelCache = new Map();
const FILE_RE = /^[0-9a-f]{64}$/;
// The editor hands over a just-uploaded file so it doesn't need downloading again
export function primeModel(file, arrayBuffer) {
  const p = gltfLoader.parseAsync(arrayBuffer, '');
  p.catch(() => modelCache.delete(file));
  modelCache.set(file, p);
  return p;
}
function loadModel(file, urlFor) {
  if (!FILE_RE.test(file)) return Promise.reject(new Error('missing file'));
  if (!modelCache.has(file)) {
    const p = gltfLoader.loadAsync(urlFor(file));
    p.catch(() => modelCache.delete(file));
    modelCache.set(file, p);
  }
  return modelCache.get(file);
}

// a small picture of a model, for the Models tab (PNG data URL)
let thumbRenderer = null;
export async function modelThumb(file, urlFor) {
  const gltf = await loadModel(file, urlFor);
  if (!thumbRenderer) {
    thumbRenderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    thumbRenderer.setSize(160, 160, false);
  }
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 1.4));
  const sun = new THREE.DirectionalLight(0xffffff, 1.5); sun.position.set(3, 5, 4); scene.add(sun);
  const obj = cloneSkinned(gltf.scene);
  scene.add(obj);
  const box = new THREE.Box3().setFromObject(obj);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const r = Math.max(size.x, size.y, size.z) || 1;
  const cam = new THREE.PerspectiveCamera(35, 1, r / 100, r * 100);
  cam.position.copy(center).add(new THREE.Vector3(1, 0.8, 1.3).normalize().multiplyScalar(r * 2.2));
  cam.lookAt(center);
  thumbRenderer.render(scene, cam);
  return thumbRenderer.domElement.toDataURL('image/png');
}

// ---------- particles ----------
const texCache = new Map();
function procTex(kind) {
  if (texCache.has(kind)) return texCache.get(kind);
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const soft = (r, a = 1) => {
    const gr = g.createRadialGradient(32, 32, 0, 32, 32, r);
    gr.addColorStop(0, `rgba(255,255,255,${a})`); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
  };
  if (kind === 'soft') soft(32);
  if (kind === 'star') {
    soft(14);
    g.fillStyle = '#fff';
    g.beginPath(); g.moveTo(32, 0); g.lineTo(36, 28); g.lineTo(64, 32); g.lineTo(36, 36);
    g.lineTo(32, 64); g.lineTo(28, 36); g.lineTo(0, 32); g.lineTo(28, 28); g.closePath(); g.fill();
  }
  if (kind === 'square') { g.fillStyle = '#fff'; g.fillRect(14, 20, 36, 24); }
  if (kind === 'streak') {
    const gr = g.createLinearGradient(0, 0, 0, 64);
    gr.addColorStop(0, 'rgba(255,255,255,0)'); gr.addColorStop(1, 'rgba(255,255,255,1)');
    g.fillStyle = gr; g.fillRect(30, 0, 4, 64);
  }
  if (kind === 'ring') {
    g.strokeStyle = '#fff'; g.lineWidth = 4; g.beginPath(); g.arc(32, 32, 26, 0, Math.PI * 2); g.stroke();
    g.fillStyle = 'rgba(255,255,255,.25)'; g.fill();
    g.fillStyle = '#fff'; g.beginPath(); g.arc(22, 22, 5, 0, Math.PI * 2); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  texCache.set(kind, t);
  return t;
}
function drawnTex(dataUrl) {
  if (texCache.has(dataUrl)) return texCache.get(dataUrl);
  const p = new Promise((ok, bad) => {
    const img = new Image();
    img.onload = () => {
      const t = new THREE.Texture(img);
      t.magFilter = t.minFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
      t.colorSpace = THREE.SRGBColorSpace;
      t.needsUpdate = true;
      ok(t);
    };
    img.onerror = bad;
    img.src = dataUrl;
  });
  p.catch(() => texCache.delete(dataUrl));
  texCache.set(dataUrl, p);
  return p;
}

const R = (a, b) => a + Math.random() * (b - a);
const randDir = (v, s) => { v.set(R(-1, 1), R(-1, 1), R(-1, 1)); if (v.lengthSq() < 1e-4) v.set(0, 1, 0); return v.normalize().multiplyScalar(s); };
const CONFETTI = ['#ff4d6d', '#ffd23f', '#3bceac', '#4d96ff', '#c77dff', '#ff8c42'];
// loop: keeps going until turned off. Otherwise it's a one-off burst of `count`.
// spawn: point (around the mesh), sky (above it), ring (around it), bottom (at its feet)
const PRESETS = {
  fire:      { loop: true, rate: 70, life: [0.5, 1], spawn: 'point', r: 0.3, vel: v => v.set(R(-.2, .2), R(1.2, 2.2), R(-.2, .2)),
               drag: 0.5, size: [0.7, 0.15], alpha: [0.9, 0], colors: ['#ffe08a', '#ff3a00'], tex: 'soft', add: true },
  smoke:     { loop: true, rate: 14, life: [2, 3], spawn: 'point', r: 0.3, vel: v => v.set(R(-.15, .15), R(.5, .9), R(-.15, .15)),
               drag: 0.2, wobble: 0.3, size: [0.5, 1.8], alpha: [0.45, 0], colors: ['#9a9aa2', '#5c5c66'], tex: 'soft' },
  explosion: { count: 90, life: [0.4, 0.9], spawn: 'point', r: 0.2, vel: v => randDir(v, R(3, 8)),
               drag: 3, size: [0.9, 0.2], alpha: [1, 0], colors: ['#fff3b0', '#ff3c00'], tex: 'soft', add: true },
  sparkle:   { count: 30, life: [0.6, 1.1], spawn: 'point', r: 0.3, vel: v => randDir(v, R(1, 3)),
               gravity: 1.5, drag: 1, size: [0.4, 0], alpha: [1, 0.6], colors: ['#fff7c2', '#ffc93c'], tex: 'star', add: true },
  confetti:  { count: 70, life: [1.6, 2.6], spawn: 'point', r: 0.2, vel: v => v.set(R(-2, 2), R(4, 7), R(-2, 2)),
               gravity: 7, drag: 1.2, wobble: 1, size: [0.22, 0.22], alpha: [1, 0.8], colors: 'random', tex: 'square' },
  rain:      { loop: true, rate: 140, life: [0.6, 0.7], spawn: 'sky', r: 5, h: 7, vel: v => v.set(0, R(-12, -10), 0),
               size: [0.25, 0.25], alpha: [0.7, 0.7], colors: ['#a8c8ff', '#a8c8ff'], tex: 'streak' },
  snow:      { loop: true, rate: 45, life: [5, 6], spawn: 'sky', r: 6, h: 6, vel: v => v.set(R(-.2, .2), R(-1.2, -.8), R(-.2, .2)),
               wobble: 0.6, size: [0.18, 0.18], alpha: [0.95, 0.3], colors: ['#ffffff', '#ffffff'], tex: 'soft' },
  bubbles:   { loop: true, rate: 7, life: [2, 3], spawn: 'point', r: 0.4, vel: v => v.set(R(-.1, .1), R(.7, 1.2), R(-.1, .1)),
               wobble: 0.8, size: [0.3, 0.4], alpha: [0.85, 0.5], colors: ['#bfeaff', '#bfeaff'], tex: 'ring' },
  magic:     { loop: true, rate: 30, life: [1, 1.6], spawn: 'ring', r: 0.7, vel: v => v.set(0, R(.4, 1), 0),
               wobble: 0.4, size: [0.35, 0], alpha: [1, 0.3], colors: ['#f0d2ff', '#9b5cff'], tex: 'star', add: true },
  dust:      { count: 24, life: [0.5, 1], spawn: 'bottom', r: 0.3,
               vel: v => { const a = R(0, Math.PI * 2), s = R(1, 2.2); return v.set(Math.cos(a) * s, R(.1, .5), Math.sin(a) * s); },
               drag: 3, size: [0.3, 0.9], alpha: [0.6, 0], colors: ['#c9b79a', '#a8977c'], tex: 'soft' },
};
export const PARTICLE_PRESETS = Object.keys(PRESETS);

const pointScale = { value: 1 };
function particleMaterial(tex, additive) {
  return new THREE.ShaderMaterial({
    uniforms: { map: { value: tex }, uScale: pointScale },
    vertexShader: `
      attribute float psize; attribute float palpha; attribute vec3 pcolor;
      uniform float uScale; varying float vA; varying vec3 vC;
      void main() {
        vA = palpha; vC = pcolor;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_PointSize = psize * uScale / -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform sampler2D map; varying float vA; varying vec3 vC;
      void main() {
        vec4 t = texture2D(map, vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y));
        float a = t.a * vA;
        if (a < 0.01) discard;
        gl_FragColor = vec4(t.rgb * vC, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
  });
}

// Creates a Voxee world inside `view` (an element). onErrors(list) is called whenever errors change.
// modelUrl(file) gives the download address of an uploaded .glb.
export function createEngine(view, { onErrors = () => {}, modelUrl = () => '', hintText = 'Click here, then press keys to play · drag to look around' } = {}) {
  view.classList.add('vx-view');
  view.tabIndex = 0;
  const hint = document.createElement('div'); hint.className = 'vx-hint'; hint.textContent = hintText;
  const hudEl = document.createElement('div'); hudEl.className = 'vx-hud';
  const uiEl = document.createElement('div'); uiEl.className = 'vx-ui';
  view.append(uiEl, hint, hudEl);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  view.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1e2230);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.set(8, 8, 12);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(5, 10, 7);
  scene.add(sun);
  scene.add(new THREE.GridHelper(50, 50, 0x55607a, 0x2c3245));
  scene.add(new THREE.AxesHelper(2)); // red = X, green = Y, blue = Z

  const world = new THREE.Group(); // meshes and models
  const fx = new THREE.Group();    // particles
  scene.add(world, fx);

  function resize() {
    const r = view.getBoundingClientRect();
    if (!r.width || !r.height) return;
    renderer.setSize(r.width, r.height);
    camera.aspect = r.width / r.height;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(view);

  // ---------- runtime state ----------
  let meshes = new Map(), last = null, events = [];
  let models = new Map();     // model name -> object; a model's code acts on it when no tag is given
  let curSelf = null;         // the model whose code is running right now
  let elements = new Map(), lastThing = null; // on-screen buttons; lastThing = last mesh or button made
  let vars = new Map(), lastVar = null;
  let drawn = new Map();      // drawn particle name -> texture
  let emitters = [];
  let parseErrors = [];
  const runtimeErrors = new Map();

  const report = () => onErrors([...parseErrors, ...runtimeErrors.values()]
    .sort((a, b) => (a.script || '').localeCompare(b.script || '') || a.line - b.line));
  const updateHud = () => { hudEl.textContent = [...vars].map(([k, v]) => `${k} = ${v}`).join('\n'); };

  function resolve(v, line, what) {
    v = (v ?? '').trim();
    if (v === '') return 0;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    if (vars.has(v)) return vars.get(v);
    throw new LangError(line, `${what}: "${v}" isn't a number or a variable${suggest(v, [...vars.keys()])}`);
  }
  function getMesh(tag, line) {
    if (tag === undefined || tag === '') {
      if (curSelf) return curSelf;
      if (!last) throw new LangError(line, 'No mesh yet — use createmeshproperties first');
      return last;
    }
    const m = meshes.get(tag);
    if (!m) throw new LangError(line, `No mesh or model called "${tag}"${suggest(tag, [...meshes.keys()])}`);
    return m;
  }
  function parseColor(name, line) {
    const c = name.trim();
    if (/^#?[0-9a-f]{6}$/i.test(c)) return new THREE.Color(c.startsWith('#') ? c : '#' + c);
    const key = c.toLowerCase();
    if (key in THREE.Color.NAMES) return new THREE.Color(THREE.Color.NAMES[key]);
    throw new LangError(line, `Unknown color "${name}"${suggest(key, Object.keys(THREE.Color.NAMES))}`);
  }
  function initThing(m) {
    Object.assign(m.userData, { target: m.position.clone(), prev: m.position.clone(), gravity: 0, vy: 0,
      grounded: false, ground: null, solid: false, anims: {} });
  }
  function makeModel(def, gltf) {
    const inner = new THREE.Group();
    inner.add(cloneSkinned(gltf.scene));
    const box = new THREE.Box3().setFromObject(inner);
    const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
    const s = Math.min(Math.max(def.size || 1, 0.05), 100) / Math.max(size.x, size.y, size.z, 1e-6);
    inner.scale.setScalar(s);
    inner.position.copy(center).multiplyScalar(-s);
    const g = new THREE.Group();
    g.add(inner);
    g.userData.isModel = true;
    g.userData.bb = new THREE.Box3(size.clone().multiplyScalar(-s / 2), size.clone().multiplyScalar(s / 2));
    g.position.y = size.y * s / 2; // stands on the floor
    initThing(g);
    return g;
  }

  // ---------- particle emitters ----------
  const WHITE = new THREE.Color(1, 1, 1);
  function lookFor(P, look, line) {
    if (!look) {
      if (P.colors === 'random') return { tex: procTex(P.tex), random: true, add: P.add };
      return { tex: procTex(P.tex), c0: new THREE.Color(P.colors[0]), c1: new THREE.Color(P.colors[1]), add: P.add };
    }
    if (drawn.has(look)) return { tex: drawn.get(look), c0: WHITE, c1: WHITE, add: false };
    let c;
    try { c = parseColor(look, line); }
    catch { throw new LangError(line, `"${look}" isn't a drawn particle or a colour${suggest(look, [...drawn.keys(), ...Object.keys(THREE.Color.NAMES)])}`); }
    return { tex: procTex(P.tex), c0: c.clone().lerp(WHITE, P.add ? 0.6 : 0.25), c1: c, add: P.add };
  }
  function makeEmitter(mesh, key, P, look) {
    const cap = P.loop ? Math.ceil(P.rate * P.life[1] * 1.15) + 4 : P.count;
    const geo = new THREE.BufferGeometry();
    const attr = (name, n) => { const a = new THREE.BufferAttribute(new Float32Array(cap * n), n); a.setUsage(THREE.DynamicDrawUsage); geo.setAttribute(name, a); return a; };
    const e = {
      mesh, key, P, look, cap, n: 0, on: true, acc: 0,
      pos: attr('position', 3), col: attr('pcolor', 3), size: attr('psize', 1), alpha: attr('palpha', 1),
      vel: new Float32Array(cap * 3), age: new Float32Array(cap), life: new Float32Array(cap),
      seed: new Float32Array(cap), c0: new Float32Array(cap * 3), c1: new Float32Array(cap * 3),
    };
    geo.setDrawRange(0, 0);
    e.points = new THREE.Points(geo, particleMaterial(look.tex, look.add));
    e.points.frustumCulled = false;
    fx.add(e.points);
    if (!P.loop) { for (let i = 0; i < P.count; i++) spawn(e); e.on = false; }
    return e;
  }
  const tmpV = new THREE.Vector3(), tmpC = new THREE.Color();
  function spawn(e) {
    if (e.n >= e.cap) return;
    const i = e.n++, P = e.P, m = e.mesh, p = m.position;
    let x = p.x, y = p.y, z = p.z;
    if (P.spawn === 'point') { randDir(tmpV, Math.random() * P.r); x += tmpV.x; y += tmpV.y; z += tmpV.z; }
    else if (P.spawn === 'sky') { x += R(-P.r, P.r); z += R(-P.r, P.r); y += P.h; }
    else if (P.spawn === 'ring') { const a = R(0, Math.PI * 2); x += Math.cos(a) * P.r; z += Math.sin(a) * P.r; y += R(-.4, .2); }
    else if (P.spawn === 'bottom') { x += R(-P.r, P.r); z += R(-P.r, P.r); y += m.userData.bb.min.y + 0.05; }
    e.pos.array.set([x, y, z], i * 3);
    P.vel(tmpV);
    e.vel.set([tmpV.x, tmpV.y, tmpV.z], i * 3);
    e.age[i] = 0; e.life[i] = R(P.life[0], P.life[1]); e.seed[i] = Math.random() * 10;
    if (e.look.random) {
      tmpC.set(CONFETTI[(Math.random() * CONFETTI.length) | 0]);
      e.c0.set([tmpC.r, tmpC.g, tmpC.b], i * 3); e.c1.set([tmpC.r, tmpC.g, tmpC.b], i * 3);
    } else {
      e.c0.set([e.look.c0.r, e.look.c0.g, e.look.c0.b], i * 3); e.c1.set([e.look.c1.r, e.look.c1.g, e.look.c1.b], i * 3);
    }
  }
  function copyParticle(e, from, to) {
    for (const a of [e.pos.array, e.vel, e.c0, e.c1]) { a[to * 3] = a[from * 3]; a[to * 3 + 1] = a[from * 3 + 1]; a[to * 3 + 2] = a[from * 3 + 2]; }
    e.age[to] = e.age[from]; e.life[to] = e.life[from]; e.seed[to] = e.seed[from];
  }
  function stepEmitter(e, dt) {
    const P = e.P;
    if (e.on && (e.mesh.visible || P.spawn === 'sky')) { // weather keeps going on a hidden mesh
      e.acc += P.rate * dt;
      while (e.acc >= 1) { spawn(e); e.acc--; }
    }
    const pos = e.pos.array, col = e.col.array, size = e.size.array, alpha = e.alpha.array;
    const drag = Math.exp(-(P.drag || 0) * dt), g = (P.gravity || 0) * dt, wob = P.wobble || 0;
    for (let i = 0; i < e.n; i++) {
      e.age[i] += dt;
      if (e.age[i] >= e.life[i]) { copyParticle(e, --e.n, i); i--; continue; }
      const j = i * 3, v = e.vel, a = e.age[i];
      v[j + 1] -= g;
      v[j] *= drag; v[j + 1] *= drag; v[j + 2] *= drag;
      pos[j] += (v[j] + Math.sin(a * 4 + e.seed[i]) * wob) * dt;
      pos[j + 1] += v[j + 1] * dt;
      pos[j + 2] += (v[j + 2] + Math.cos(a * 3 + e.seed[i]) * wob) * dt;
      const f = a / e.life[i];
      size[i] = P.size[0] + (P.size[1] - P.size[0]) * f;
      alpha[i] = (P.alpha[0] + (P.alpha[1] - P.alpha[0]) * f) * Math.min(1, a / 0.08);
      for (let c = 0; c < 3; c++) col[j + c] = e.c0[j + c] + (e.c1[j + c] - e.c0[j + c]) * f;
    }
    e.points.geometry.setDrawRange(0, e.n);
    e.pos.needsUpdate = e.col.needsUpdate = e.size.needsUpdate = e.alpha.needsUpdate = true;
  }
  function disposeEmitter(e) { fx.remove(e.points); e.points.geometry.dispose(); e.points.material.dispose(); }

  function exec(cmd) {
    const { line, args } = cmd;
    curSelf = cmd.script ? models.get(cmd.script) || null : null;
    switch (cmd.name) {
      case 'createmeshproperties': {
        const [shape = '', color = 'white', tag] = args;
        const make = SHAPES[shape.toLowerCase()];
        if (!make) throw new LangError(line, `Unknown shape "${shape}"${suggest(shape.toLowerCase(), Object.keys(SHAPES)) || '. Try: ' + Object.keys(SHAPES).join(', ')}`);
        if (tag && (meshes.has(tag) || elements.has(tag))) throw new LangError(line, `Tag "${tag}" is already used`);
        const m = new THREE.Mesh(make(), new THREE.MeshStandardMaterial({ color: parseColor(color, line), roughness: 0.45 }));
        m.geometry.computeBoundingBox();
        m.userData.bb = m.geometry.boundingBox;
        initThing(m);
        world.add(m);
        if (tag) meshes.set(tag, m);
        last = m;
        lastThing = m;
        break;
      }
      case 'createelementproperties': {
        const [tag, kind = 'box', ...rest] = args;
        if (!tag) throw new LangError(line, 'createelementproperties needs a tag, like createelementproperties(1/box)');
        if (meshes.has(tag) || elements.has(tag)) throw new LangError(line, `Tag "${tag}" is already used`);
        if (kind.toLowerCase() !== 'box')
          throw new LangError(line, `Unknown element "${kind}"${suggest(kind.toLowerCase(), ['box'])}. Try createelementproperties(1/box)`);
        const label = rest.join('/') || tag;
        const b = document.createElement('button');
        b.className = 'vx-btn';
        b.type = 'button';
        b.tabIndex = -1;
        b.textContent = label;
        // default spot: a row along the bottom
        const i = elements.size;
        b.style.left = (12 + (i % 6) * 15) + '%';
        b.style.top = (88 - Math.floor(i / 6) * 12) + '%';
        b.addEventListener('pointerdown', e => { e.preventDefault(); view.focus(); }); // keep keys working
        b.addEventListener('click', () => {
          for (const ev of events) if (ev.type === 'click' && ev.tag === tag) runActions(ev);
        });
        uiEl.append(b);
        elements.set(tag, b);
        lastThing = b;
        break;
      }
      case 'setpointproperty': {
        const tag = args[0];
        const el = tag ? elements.get(tag) : (!curSelf && lastThing instanceof HTMLElement ? lastThing : null);
        if (el) {
          for (const [axis, raw] of Object.entries(cmd.axes)) {
            const v = resolve(raw, line, axis.toUpperCase() + '()');
            if (axis === 'x') el.style.left = v + '%';
            else if (axis === 'y') el.style.top = v + '%';
            else throw new LangError(line, 'Buttons only use X and Y (percent across and down the screen)');
          }
          break;
        }
        const m = getMesh(tag, line);
        for (const [axis, raw] of Object.entries(cmd.axes)) {
          const v = resolve(raw, line, axis.toUpperCase() + '()');
          m.position[axis] = v; m.userData.target[axis] = v;
          delete m.userData.anims[axis];
          if (axis === 'y') { m.userData.vy = 0; m.userData.grounded = false; }
        }
        break;
      }
      case 'motionproperties': {
        let tag, axis, amount;
        if (args.length === 3) [tag, axis, amount] = args;
        else if (args.length === 2) [axis, amount] = args;
        else throw new LangError(line, 'motionproperties needs (tag/axis/amount), like motionproperties(1/X/5)');
        axis = axis.toLowerCase();
        if (!/^[xyz]$/.test(axis)) throw new LangError(line, `Axis must be X, Y or Z, got "${axis}"`);
        const m = getMesh(tag, line), amt = resolve(amount, line, 'motionproperties amount');
        const g = m.userData.gravity;
        if (axis === 'y' && g > 0) {
          // with gravity, Y motion is a jump that peaks about `amt` units up (only from the ground)
          if (amt > 0 && m.userData.grounded) { m.userData.vy = Math.sqrt(2 * g * amt); m.userData.grounded = false; }
          else if (amt < 0) m.userData.vy = -Math.sqrt(2 * g * -amt);
        } else m.userData.target[axis] += amt;
        break;
      }
      case 'animationproperties': {
        // animationproperties(tag/axis/amount/seconds): glide that far over that many seconds
        let tag, axis, amount, secs;
        if (args.length === 4) [tag, axis, amount, secs] = args;
        else if (args.length === 3) [axis, amount, secs] = args;
        else throw new LangError(line, 'animationproperties needs (tag/axis/amount/seconds), like animationproperties(door/Y/3/1)');
        axis = axis.toLowerCase();
        if (!/^[xyz]$/.test(axis)) throw new LangError(line, `Axis must be X, Y or Z, got "${axis}"`);
        const m = getMesh(tag, line);
        const amt = resolve(amount, line, 'animationproperties amount');
        const dur = Math.max(0, resolve(secs, line, 'animationproperties seconds'));
        const running = m.userData.anims[axis];
        const from = m.position[axis];
        m.userData.anims[axis] = { from, to: (running ? running.to : from) + amt, t: 0, dur };
        if (axis === 'y') { m.userData.vy = 0; m.userData.grounded = false; }
        break;
      }
      case 'particleproperties': {
        // (tag/effect), (tag/effect/look), (tag/off), (tag/effect/off) — tag can be left out in a model's code
        const isP = s => !!s && (s.toLowerCase() in PRESETS || s.toLowerCase() === 'off');
        let tag, name, look;
        if (args.length === 3) [tag, name, look] = args;
        else if (args.length === 2) { if (isP(args[0]) && !isP(args[1])) [name, look] = args; else [tag, name] = args; }
        else if (args.length === 1) [name] = args;
        else throw new LangError(line, 'particleproperties needs (tag/effect), like particleproperties(1/fire)');
        const m = getMesh(tag, line);
        const key = (name || '').toLowerCase();
        if (key === 'off') { for (const e of emitters) if (e.mesh === m) e.on = false; break; }
        const P = PRESETS[key];
        if (!P) throw new LangError(line, `Unknown effect "${name}"${suggest(key, PARTICLE_PRESETS)}. Effects: ${PARTICLE_PRESETS.join(', ')}`);
        if ((look || '').toLowerCase() === 'off') { for (const e of emitters) if (e.mesh === m && e.key === key) e.on = false; break; }
        const lk = lookFor(P, look, line);
        if (P.loop) for (const e of emitters) if (e.mesh === m && e.key === key) e.on = false; // replace the old one
        emitters.push(makeEmitter(m, key, P, lk));
        break;
      }
      case 'meshtagproperties': {
        // meshtagproperties(interactable/1) — property first, like fireactionproperties(hide/1).
        // The old order (1/interactable) and (interactable) for the last mesh still work.
        const PROPS = ['interactable'];
        let tag, prop;
        if (args.length === 2) {
          [prop, tag] = args;
          if (!PROPS.includes(prop.toLowerCase()) && PROPS.includes(tag.toLowerCase())) [prop, tag] = [tag, prop];
        } else if (args.length === 1) [prop] = args;
        else throw new LangError(line, 'meshtagproperties needs (property/tag), like meshtagproperties(interactable/1)');
        prop = (prop || '').toLowerCase();
        if (!PROPS.includes(prop))
          throw new LangError(line, `Unknown mesh property "${prop}"${suggest(prop, PROPS)}. Try meshtagproperties(interactable/1)`);
        const m = getMesh(tag, line);
        if (prop === 'interactable') m.userData.solid = true;
        break;
      }
      case 'setgravityproperties': {
        let tag, g;
        if (args.length === 2) [tag, g] = args;
        else if (args.length === 1) [g] = args;
        else throw new LangError(line, 'setgravityproperties needs (tag/intensity), like setgravityproperties(1/9.8)');
        const m = getMesh(tag, line);
        m.userData.gravity = resolve(g, line, 'gravity intensity');
        if (!m.userData.gravity) { m.userData.vy = 0; m.userData.target.y = m.position.y; }
        break;
      }
      case 'varproperty': {
        const [kind = '', tag] = args;
        if (kind.toLowerCase() !== 'editable')
          throw new LangError(line, `Unknown variable kind "${kind}"${suggest(kind.toLowerCase(), ['editable'])}. Try varproperty(editable/velocity)`);
        if (!tag) throw new LangError(line, 'varproperty needs a name, like varproperty(editable/velocity)');
        if (vars.has(tag)) throw new LangError(line, `Variable "${tag}" already exists`);
        vars.set(tag, 0);
        lastVar = tag;
        updateHud();
        break;
      }
      case 'setvarproperty': {
        let tag, value;
        if (args.length === 1) {
          if (lastVar === null) throw new LangError(line, 'No variable yet — use varproperty(editable/name) first');
          [tag, value] = [lastVar, args[0]];
        } else if (args.length === 2) [tag, value] = args;
        else throw new LangError(line, 'setvarproperty needs (value) or (name/value), like setvarproperty(velocity/5)');
        if (!vars.has(tag)) throw new LangError(line, `No variable "${tag}"${suggest(tag, [...vars.keys()])}`);
        vars.set(tag, resolve(value, line, 'setvarproperty'));
        updateHud();
        break;
      }
      case 'fireactionproperties': {
        const [action = '', tag] = args;
        const act = action.toLowerCase();
        if (tag && elements.has(tag) && (act === 'hide' || act === 'show')) {
          elements.get(tag).style.display = act === 'hide' ? 'none' : '';
          break;
        }
        const m = getMesh(tag, line);
        if (act === 'hide') m.visible = false;
        else if (act === 'show') m.visible = true;
        else throw new LangError(line, `Unknown action "${action}"${suggest(act, ['hide', 'show', 'element'])}. Try hide or show`);
        break;
      }
      case 'oneventinputproperties':
      case 'eventfireproperties':
        throw new LangError(line, `${cmd.name} can only start a line`);
    }
  }
  function tryExec(cmd, errs) {
    try { exec(cmd); return true; }
    catch (e) {
      const err = e instanceof LangError ? e : new LangError(cmd.line, e.message);
      err.script = cmd.script;
      errs(err);
      return false;
    } finally { curSelf = null; }
  }

  // run(text) — the whole project file (world code + models + drawn particles)
  let runId = 0;
  async function run(input) {
    const id = ++runId;
    const proj = typeof input === 'string' ? splitProject(input) : input;
    const errs = [];
    const all = { setup: [], events: [] };
    const seen = new Set();
    for (const s of [{ name: null, code: proj.world }, ...proj.models.map(m => ({ name: m.name, code: m.code }))]) {
      if (s.name !== null) {
        if (!NAME_RE.test(s.name)) { errs.push(new LangError(0, 'Model names can only use letters, numbers, _ and -', s.name)); continue; }
        if (seen.has(s.name)) { errs.push(new LangError(0, 'Two models have this name', s.name)); continue; }
        seen.add(s.name);
      }
      const { prog, errors } = parse(s.code, s.name);
      all.setup.push(...prog.setup); all.events.push(...prog.events); errs.push(...errors);
    }
    // load models and drawn particles before building the world
    const loaded = await Promise.all(proj.models.map(m =>
      loadModel(m.file, modelUrl).then(g => ({ m, g }), () => ({ m, g: null }))));
    const textures = await Promise.all(proj.particles.map(q =>
      drawnTex(q.data).then(t => [q.name, t], () => null)));
    if (id !== runId) return; // a newer run started while loading

    for (const m of [...world.children]) {
      world.remove(m);
      if (!m.userData.isModel) { m.geometry.dispose(); m.material.dispose(); }
    }
    for (const e of emitters) disposeEmitter(e);
    emitters = [];
    meshes = new Map(); models = new Map(); last = null; runtimeErrors.clear();
    uiEl.replaceChildren(); elements = new Map(); lastThing = null;
    vars = new Map(); lastVar = null; updateHud();
    drawn = new Map(textures.filter(Boolean));

    for (const { m, g } of loaded) {
      if (!seen.has(m.name) || models.has(m.name)) continue;
      if (!g) { errs.push(new LangError(0, "Couldn't load this model's .glb file", m.name)); continue; }
      const obj = makeModel(m, g);
      world.add(obj);
      models.set(m.name, obj);
      meshes.set(m.name, obj); // other code can use the model's name like a tag
    }
    for (const cmd of all.setup) tryExec(cmd, e => errs.push(e));
    events = all.events;
    for (const ev of events) {
      if (ev.type === 'click' && !elements.has(ev.tag))
        errs.push(new LangError(ev.line, `No button with tag "${ev.tag}"${suggest(ev.tag, [...elements.keys()])} — make one with createelementproperties(${ev.tag}/box)`, ev.script));
      if (ev.type !== 'touch') continue;
      for (const tag of [ev.a, ev.b]) {
        if (tag && !meshes.has(tag))
          errs.push(new LangError(ev.line, `No mesh or model called "${tag}"${suggest(tag, [...meshes.keys()])}`, ev.script));
      }
    }
    parseErrors = errs;
    report();
  }

  function runActions(ev) {
    for (const cmd of ev.actions) {
      const key = `${cmd.script}|${cmd.line}`;
      if (tryExec(cmd, e => runtimeErrors.set(key, e))) runtimeErrors.delete(key);
    }
    report();
  }

  // ---------- touching ----------
  const boxA = new THREE.Box3(), boxB = new THREE.Box3();
  function touching(a, b) {
    return a !== b && a.visible && b.visible &&
           boxA.setFromObject(a).expandByScalar(0.02).intersectsBox(boxB.setFromObject(b));
  }
  function checkTouches() {
    for (const ev of events) {
      if (ev.type !== 'touch') continue;
      const a = meshes.get(ev.a);
      if (!a) continue;
      const others = ev.b ? [meshes.get(ev.b)].filter(Boolean) : world.children;
      const now = others.some(o => touching(a, o));
      if (now && !ev.was) runActions(ev);
      ev.was = now;
    }
  }

  // ---------- input ----------
  view.addEventListener('pointerdown', () => view.focus());
  view.addEventListener('keydown', e => {
    if (e.repeat) return;
    const key = KEY_NAMES[e.key] || e.key.toUpperCase();
    let handled = false;
    for (const ev of events) {
      if (ev.type !== 'key' || ev.key !== key) continue;
      handled = true;
      runActions(ev);
    }
    if (handled) e.preventDefault();
  });

  // ---------- physics ----------
  // gravity meshes fall and land on the floor (Y = 0) or on top of interactable meshes
  const pBox = new THREE.Box3();
  function stepGravity(m, dt) {
    const ud = m.userData, bb = ud.bb;
    const prevBottom = m.position.y + bb.min.y;
    ud.vy -= ud.gravity * dt;
    m.position.y += ud.vy * dt;
    const bottom = m.position.y + bb.min.y;
    ud.grounded = false;
    ud.ground = null;
    if (ud.vy > 0) { ud.target.y = m.position.y; return; }
    const minX = m.position.x + bb.min.x + 0.05, maxX = m.position.x + bb.max.x - 0.05;
    const minZ = m.position.z + bb.min.z + 0.05, maxZ = m.position.z + bb.max.z - 0.05;
    let floor = 0, under = null;
    for (const o of world.children) {
      if (o === m || !o.visible || !o.userData.solid) continue;
      boxOf(o, pBox);
      if (pBox.max.x < minX || pBox.min.x > maxX || pBox.max.z < minZ || pBox.min.z > maxZ) continue;
      if (pBox.max.y <= prevBottom + 0.05 && pBox.max.y > floor) { floor = pBox.max.y; under = o; }
    }
    if (bottom <= floor) {
      m.position.y += floor - bottom;
      ud.vy = 0;
      ud.grounded = true;
      ud.ground = under;
    }
    ud.target.y = m.position.y;
  }

  // interactable meshes are solid: anything moving into them stops at their edge
  const mBox = new THREE.Box3(), oBox = new THREE.Box3(), EPS = 0.01;
  function boxOf(m, out) {
    const bb = m.userData.bb;
    out.min.copy(bb.min).add(m.position); out.max.copy(bb.max).add(m.position);
    return out;
  }
  function overlaps(a, b) {
    return a.min.x < b.max.x - EPS && a.max.x > b.min.x + EPS &&
           a.min.y < b.max.y - EPS && a.max.y > b.min.y + EPS &&
           a.min.z < b.max.z - EPS && a.max.z > b.min.z + EPS;
  }
  function moveAxis(m, axis, to) {
    const from = m.position[axis];
    if (to === from) return;
    const bb = m.userData.bb;
    for (const o of world.children) {
      if (o === m || !o.visible || !o.userData.solid) continue;
      boxOf(o, oBox);
      if (overlaps(boxOf(m, mBox), oBox)) continue; // already inside it: don't trap
      m.position[axis] = to;
      if (overlaps(boxOf(m, mBox), oBox)) {
        to = to > from ? oBox.min[axis] - bb.max[axis] : oBox.max[axis] - bb.min[axis];
        m.userData.target[axis] = to;
      }
      m.position[axis] = from;
    }
    m.position[axis] = to;
  }
  // smooth moves from animationproperties: eased glide, then done
  function stepAnim(m, axis, dt) {
    const a = m.userData.anims[axis];
    a.t += dt;
    const f = a.dur > 0 ? Math.min(a.t / a.dur, 1) : 1, e = f * f * (3 - 2 * f);
    moveAxis(m, axis, a.from + (a.to - a.from) * e);
    m.userData.target[axis] = m.position[axis];
    if (f >= 1) delete m.userData.anims[axis];
  }
  function stepThing(m, dt, k) {
    const ud = m.userData, t = ud.target, p = m.position;
    ud.prev.copy(p);
    for (const axis of ['x', 'z']) {
      if (ud.anims[axis]) stepAnim(m, axis, dt);
      else moveAxis(m, axis, p[axis] + (t[axis] - p[axis]) * k);
    }
    if (ud.anims.y) { stepAnim(m, 'y', dt); ud.vy = 0; ud.grounded = false; }
    else if (ud.gravity) stepGravity(m, dt);
    else moveAxis(m, 'y', p.y + (t.y - p.y) * k);
  }
  // things standing on a moving platform ride along with it
  const dv = new THREE.Vector3();
  function carry(m) {
    const ud = m.userData, o = ud.ground;
    if (!ud.gravity || !ud.grounded || !o || !o.visible || o.parent !== world) return;
    dv.subVectors(o.position, o.userData.prev);
    if (dv.x) { ud.target.x += dv.x; moveAxis(m, 'x', m.position.x + dv.x); }
    if (dv.z) { ud.target.z += dv.z; moveAxis(m, 'z', m.position.z + dv.z); }
    if (dv.y) { m.position.y += dv.y; ud.target.y = m.position.y; }
  }

  // ---------- loop ----------
  const clock = new THREE.Clock();
  const isPlatform = m => m.userData.solid && !m.userData.gravity;
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    const k = 1 - Math.exp(-dt * 14);
    const things = world.children;
    // platforms first, then whatever stands on them
    for (const m of things) if (isPlatform(m)) stepThing(m, dt, k);
    for (const m of things) if (!isPlatform(m)) { carry(m); stepThing(m, dt, k); }
    checkTouches();
    for (const e of emitters) stepEmitter(e, dt);
    emitters = emitters.filter(e => {
      if (e.on || e.n > 0) return true;
      disposeEmitter(e);
      return false;
    });
    controls.update();
    pointScale.value = renderer.domElement.height * 0.5 * camera.projectionMatrix.elements[5];
    renderer.render(scene, camera);
  });
  resize();

  // a 480×270 JPEG of the current view, for thumbnails
  function capture() {
    renderer.render(scene, camera);
    const src = renderer.domElement, out = document.createElement('canvas');
    out.width = 480; out.height = 270;
    const s = Math.max(out.width / src.width, out.height / src.height);
    const w = src.width * s, h = src.height * s;
    out.getContext('2d').drawImage(src, (out.width - w) / 2, (out.height - h) / 2, w, h);
    return out.toDataURL('image/jpeg', 0.8);
  }

  return { run, capture, focus: () => view.focus() };
}
