// Voxee engine: parser + 3D runtime. Used by the editor and the play page.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export const VERSION = '1.011';

export class LangError extends Error { constructor(line, msg) { super(msg); this.line = line; } }

const KNOWN = ['createmeshproperties', 'setpointproperty', 'oneventinputproperties', 'motionproperties',
               'eventfireproperties', 'fireactionproperties', 'varproperty', 'setvarproperty', 'setgravityproperties', 'meshtagproperties',
               'createelementproperties'];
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

function tokenizeLine(text, line) {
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
      const cmd = { name: t.lower, args: t.args || [], axes: {}, line };
      while (k + 1 < toks.length && /^[xyz]$/i.test(toks[k + 1].word)) {
        const a = toks[++k];
        cmd.axes[a.lower] = a.args ? a.args.join('/') : '';
      }
      if (!Object.keys(cmd.axes).length)
        throw new LangError(line, 'setpointproperty needs X() Y() or Z() after it, like setpointproperty X(0)Y(1)Z(0)');
      cmds.push(cmd);
    } else if (KNOWN.includes(t.lower)) {
      if (t.args === null) throw new LangError(line, `${t.word} needs brackets, like ${t.word}(...)`);
      cmds.push({ name: t.lower, args: t.args, line });
    } else {
      throw new LangError(line, `Unknown command "${t.word}"${suggest(t.lower, KNOWN)}`);
    }
  }
  return cmds;
}

function makeEvent(cmd, line) {
  if (cmd.name === 'oneventinputproperties') {
    const key = (cmd.args[0] || '').toUpperCase();
    if (!/^([A-Z0-9]|SPACE|UP|DOWN|LEFT|RIGHT)$/.test(key))
      throw new LangError(line, `Unknown key "${cmd.args[0]}". Use A–Z, 0–9, SPACE, UP, DOWN, LEFT or RIGHT`);
    return { type: 'key', key, line };
  }
  if (cmd.name === 'fireactionproperties') {
    const tag = cmd.args[1];
    if (!tag) throw new LangError(line, 'Which button? Like fireactionproperties(element/1)');
    return { type: 'click', tag, line };
  }
  const [kind = '', a, b] = cmd.args;
  if (kind.toLowerCase() !== 'touching')
    throw new LangError(line, `Unknown event "${kind}"${suggest(kind.toLowerCase(), ['touching'])}. Try eventfireproperties(touching/1)`);
  if (!a) throw new LangError(line, 'touching needs a mesh tag, like eventfireproperties(touching/1)');
  return { type: 'touch', a, b: b || null, line, was: false };
}

export function parse(src) {
  const prog = { setup: [], events: [] }, errors = [];
  let lastEvent = null;
  src.split('\n').forEach((raw, i) => {
    const line = i + 1;
    const text = raw.replace(/(#|\/\/).*$/, '');
    if (!text.trim()) return;
    const indented = /^\s/.test(text);
    try {
      const cmds = tokenizeLine(text, line);
      const evIdx = cmds.findIndex(isEvent);
      if (evIdx > 0) throw new LangError(line, `${cmds[evIdx].name}(${cmds[evIdx].args.join('/')}) must be the first command on its line`);
      if (evIdx === 0) {
        if (cmds.slice(1).some(isEvent))
          throw new LangError(line, 'Only one event per line');
        lastEvent = makeEvent(cmds[0], line);
        lastEvent.actions = cmds.slice(1);
        prog.events.push(lastEvent);
      } else if (indented && lastEvent) {
        lastEvent.actions.push(...cmds);
      } else {
        lastEvent = null;
        prog.setup.push(...cmds);
      }
    } catch (e) { errors.push(e); }
  });
  return { prog, errors };
}

// Creates a Voxee world inside `view` (an element). onErrors(list) is called whenever errors change.
export function createEngine(view, { onErrors = () => {}, hintText = 'Click here, then press keys to play · drag to look around' } = {}) {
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

  const world = new THREE.Group();
  scene.add(world);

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
  let elements = new Map(), lastThing = null; // on-screen buttons; lastThing = last mesh or button made
  let vars = new Map(), lastVar = null;
  let parseErrors = [];
  const runtimeErrors = new Map();

  const report = () => onErrors([...parseErrors, ...runtimeErrors.values()].sort((a, b) => a.line - b.line));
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
      if (!last) throw new LangError(line, 'No mesh yet — use createmeshproperties first');
      return last;
    }
    const m = meshes.get(tag);
    if (!m) throw new LangError(line, `No mesh with tag "${tag}"${suggest(tag, [...meshes.keys()])}`);
    return m;
  }
  function parseColor(name, line) {
    const c = name.trim();
    if (/^#?[0-9a-f]{6}$/i.test(c)) return new THREE.Color(c.startsWith('#') ? c : '#' + c);
    const key = c.toLowerCase();
    if (key in THREE.Color.NAMES) return new THREE.Color(THREE.Color.NAMES[key]);
    throw new LangError(line, `Unknown color "${name}"${suggest(key, Object.keys(THREE.Color.NAMES))}`);
  }

  function exec(cmd) {
    const { line, args } = cmd;
    switch (cmd.name) {
      case 'createmeshproperties': {
        const [shape = '', color = 'white', tag] = args;
        const make = SHAPES[shape.toLowerCase()];
        if (!make) throw new LangError(line, `Unknown shape "${shape}"${suggest(shape.toLowerCase(), Object.keys(SHAPES)) || '. Try: ' + Object.keys(SHAPES).join(', ')}`);
        if (tag && (meshes.has(tag) || elements.has(tag))) throw new LangError(line, `Tag "${tag}" is already used`);
        const m = new THREE.Mesh(make(), new THREE.MeshStandardMaterial({ color: parseColor(color, line), roughness: 0.45 }));
        m.userData.target = m.position.clone();
        m.userData.gravity = 0; m.userData.vy = 0; m.userData.grounded = false; m.userData.solid = false;
        m.geometry.computeBoundingBox();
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
        const el = tag ? elements.get(tag) : (lastThing instanceof HTMLElement ? lastThing : null);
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

  function run(code) {
    for (const m of [...world.children]) { world.remove(m); m.geometry.dispose(); m.material.dispose(); }
    meshes = new Map(); last = null; runtimeErrors.clear();
    uiEl.replaceChildren(); elements = new Map(); lastThing = null;
    vars = new Map(); lastVar = null; updateHud();
    const { prog, errors } = parse(code);
    parseErrors = errors;
    for (const cmd of prog.setup) {
      try { exec(cmd); } catch (e) { parseErrors.push(e instanceof LangError ? e : new LangError(cmd.line, e.message)); }
    }
    events = prog.events;
    for (const ev of events) {
      if (ev.type === 'click' && !elements.has(ev.tag))
        parseErrors.push(new LangError(ev.line, `No button with tag "${ev.tag}"${suggest(ev.tag, [...elements.keys()])} — make one with createelementproperties(${ev.tag}/box)`));
      if (ev.type !== 'touch') continue;
      for (const tag of [ev.a, ev.b]) {
        if (tag && !meshes.has(tag))
          parseErrors.push(new LangError(ev.line, `No mesh with tag "${tag}"${suggest(tag, [...meshes.keys()])}`));
      }
    }
    report();
  }

  function runActions(ev) {
    for (const cmd of ev.actions) {
      try { exec(cmd); runtimeErrors.delete(cmd.line); }
      catch (err) { runtimeErrors.set(cmd.line, err instanceof LangError ? err : new LangError(cmd.line, err.message)); }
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
    const ud = m.userData, bb = m.geometry.boundingBox;
    const prevBottom = m.position.y + bb.min.y;
    ud.vy -= ud.gravity * dt;
    m.position.y += ud.vy * dt;
    const bottom = m.position.y + bb.min.y;
    ud.grounded = false;
    if (ud.vy > 0) { ud.target.y = m.position.y; return; }
    const minX = m.position.x + bb.min.x + 0.05, maxX = m.position.x + bb.max.x - 0.05;
    const minZ = m.position.z + bb.min.z + 0.05, maxZ = m.position.z + bb.max.z - 0.05;
    let floor = 0;
    for (const o of world.children) {
      if (o === m || !o.visible || !o.userData.solid) continue;
      pBox.setFromObject(o);
      if (pBox.max.x < minX || pBox.min.x > maxX || pBox.max.z < minZ || pBox.min.z > maxZ) continue;
      if (pBox.max.y <= prevBottom + 0.05 && pBox.max.y > floor) floor = pBox.max.y;
    }
    if (bottom <= floor) {
      m.position.y += floor - bottom;
      ud.vy = 0;
      ud.grounded = true;
    }
    ud.target.y = m.position.y;
  }

  // interactable meshes are solid: anything moving into them stops at their edge
  const mBox = new THREE.Box3(), oBox = new THREE.Box3(), EPS = 0.01;
  function boxOf(m, out) {
    const bb = m.geometry.boundingBox;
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
    const bb = m.geometry.boundingBox;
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

  // ---------- loop ----------
  const clock = new THREE.Clock();
  renderer.setAnimationLoop(() => {
    const dt = Math.min(clock.getDelta(), 0.05);
    const k = 1 - Math.exp(-dt * 14);
    for (const m of world.children) {
      const t = m.userData.target, p = m.position;
      moveAxis(m, 'x', p.x + (t.x - p.x) * k);
      moveAxis(m, 'z', p.z + (t.z - p.z) * k);
      if (m.userData.gravity) stepGravity(m, dt);
      else moveAxis(m, 'y', p.y + (t.y - p.y) * k);
    }
    checkTouches();
    controls.update();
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
