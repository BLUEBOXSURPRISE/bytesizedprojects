// Voxee site helpers: sharing API, browser identity, nav bar, project cards.

const DEFAULT_API = 'https://voxee-api.bytesizedprojects.workers.dev';
export const API = (() => { try { return localStorage.getItem('voxee-api') || DEFAULT_API; } catch { return DEFAULT_API; } })();

// ---------- identity: a secret key kept in this browser ----------
const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
function makeKey() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
let memKey = null;
export function getKey() {
  let k = null;
  try { k = localStorage.getItem('voxee-key'); } catch {}
  if (k && KEY_RE.test(k)) return k;
  k = memKey || makeKey();
  memKey = k;
  try { localStorage.setItem('voxee-key', k); } catch {}
  return k;
}

export async function api(path, { method = 'GET', body } = {}) {
  let r;
  try {
    r = await fetch(API + path, {
      method,
      headers: { Authorization: 'Bearer ' + getKey(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Error("Couldn't reach the Voxee server. Check your internet and try again."); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(data.error || `Server error (${r.status})`); e.status = r.status; throw e; }
  return data;
}

let mePromise = null;
export function me() {
  return mePromise ??= api('/api/me').then(d => d.user).catch(() => null);
}
function setMe(u) { mePromise = Promise.resolve(u); }

// Makes sure this browser has a name; asks for one if not. Returns the user or null.
export async function ensureName() {
  const u = await me();
  if (u) return u;
  return pickName('Pick a name to share with. It shows on everything you share and is saved in this browser.\n\n3–20 letters, numbers, _ or -');
}
async function pickName(message, current = '') {
  for (;;) {
    const name = prompt(message, current);
    if (name === null) return null;
    try {
      const d = await api('/api/me', { method: 'POST', body: { name: name.trim() } });
      setMe(d.user);
      renderNav();
      return d.user;
    } catch (e) { message = e.message + '\n\nTry another name:'; current = name; }
  }
}

// ---------- small helpers ----------
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const qs = name => new URLSearchParams(location.search).get(name);
export const playLink = id => `${location.origin}/play/${id}`;
export function timeAgo(ms) {
  const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
  for (const [n, u] of [[31536000, 'year'], [2592000, 'month'], [86400, 'day'], [3600, 'hour'], [60, 'minute']])
    if (s >= n) { const v = Math.floor(s / n); return `${v} ${u}${v > 1 ? 's' : ''} ago`; }
  return 'just now';
}
export const thumbUrl = p => `${API}/api/thumb/${p.id}?v=${p.updated}`;
export const modelUrl = file => `${API}/api/models/${file}`;

// Uploads a .glb (File or ArrayBuffer). Returns its file id (SHA-256).
export async function uploadModel(data) {
  let r;
  try {
    r = await fetch(API + '/api/models', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + getKey(), 'Content-Type': 'model/gltf-binary' },
      body: data,
    });
  } catch { throw new Error("Couldn't reach the Voxee server. Check your internet and try again."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Upload failed (${r.status})`);
  return d.file;
}

export function card(p) {
  const img = p.has_thumb
    ? `<img src="${esc(thumbUrl(p))}" alt="" loading="lazy">`
    : `<div class="noimg">● ■ ▲</div>`;
  return `<a class="card" href="/play/?p=${esc(p.id)}">${img}
    <div class="ct">${esc(p.title)}</div>
    <div class="cm">by ${esc(p.author)} · ♥ ${p.loves}${p.hidden ? ' · <b class="hid">hidden</b>' : ''}</div></a>`;
}

// ---------- nav bar ----------
const ROLE_BADGE = { admin: '<span class="badge admin">admin</span>', moderator: '<span class="badge mod">mod</span>' };
let navActive = '';
export async function renderNav(active) {
  if (active !== undefined) navActive = active;
  const el = document.getElementById('nav');
  if (!el) return;
  const link = (href, label, key) => `<a href="${href}" class="${navActive === key ? 'on' : ''}">${label}</a>`;
  const base = `<a class="brand" href="/">Voxee <span>1.021</span></a>
    ${link('/editor/', 'Editor', 'editor')}${link('/explore/', 'Explore', 'explore')}`;
  el.innerHTML = base + '<span class="grow"></span>';
  const u = await me();
  el.innerHTML = base +
    (u && !u.banned && u.role !== 'user' ? link('/mod/', 'Mod', 'mod') : '') +
    '<span class="grow"></span>' +
    (u ? `<details class="menu"><summary>${esc(u.name)} ${ROLE_BADGE[u.role] || ''}</summary><div>
            <a href="/user/?u=${encodeURIComponent(u.name)}">My projects</a>
            <button data-act="rename">Change name</button>
            <button data-act="backup">Backup key</button>
            <button data-act="usekey">Use a backup key</button></div></details>`
       : `<button class="btn" data-act="pick">Pick a name</button>`);
  el.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => navAction(b.dataset.act, u)));
}
async function navAction(act, u) {
  if (act === 'pick') return pickName('Pick a name. It shows on everything you share and is saved in this browser.\n\n3–20 letters, numbers, _ or -');
  if (act === 'rename') return pickName('New name (3–20 letters, numbers, _ or -):', u.name);
  if (act === 'backup') {
    prompt('This key IS your Voxee identity. Save it somewhere safe and never share it: anyone with it can post as you.\n\nCopy it to use your name on another device, or to get it back if this browser forgets it:', getKey());
  }
  if (act === 'usekey') {
    const k = (prompt('Paste a backup key. This browser will become that name (your current key is replaced, so back it up first if you need it):') || '').trim();
    if (!k) return;
    if (!KEY_RE.test(k)) return alert("That doesn't look like a Voxee key.");
    try { localStorage.setItem('voxee-key', k); } catch { return alert("This browser won't let Voxee save the key."); }
    location.reload();
  }
}
