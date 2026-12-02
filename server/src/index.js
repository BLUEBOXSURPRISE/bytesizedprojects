// Voxee sharing API — Cloudflare Worker + D1
//
// Identity: no accounts. Each browser makes a random secret key and sends it as
// "Authorization: Bearer <key>". The server only stores a SHA-256 hash of it.

const SITE_ORIGINS = ['https://bytesizedprojects.com', 'https://www.bytesizedprojects.com'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const LIMITS = {
  code: 120_000,         // characters of .vx code (models' code and drawn particles included)
  title: 60,
  reason: 300,
  thumbBytes: 120_000,   // decoded JPEG
  body: 400_000,         // request body
  modelBytes: 10_000_000, // one .glb
  modelsPerHour: 30,
  projectsPerHour: 10,
  reportsPerHour: 20,
  namesPerIpPerHour: 5,
  pageSize: 24,
};
const RANK = { user: 0, moderator: 1, admin: 2 };
const NAME_RE = /^[A-Za-z0-9_-]{3,20}$/;
const ID_RE = /^[a-z0-9]{8}$/;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const now = () => Date.now();
const HOUR = 3600_000;

function corsHeaders(req) {
  const o = req.headers.get('Origin') || '';
  const allow = SITE_ORIGINS.includes(o) || LOCAL_ORIGIN.test(o) ? o : SITE_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Length',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function newId() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...crypto.getRandomValues(new Uint8Array(8))].map(b => abc[b % 36]).join('');
}
function bearerKey(req) {
  const m = (req.headers.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{32,128})$/);
  return m ? m[1] : null;
}
async function getUser(req, env) {
  const key = bearerKey(req);
  if (!key) return null;
  return env.DB.prepare('SELECT * FROM users WHERE token_hash = ?').bind(await sha256(key)).first();
}
async function readJson(req) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > LIMITS.body) fail(413, 'That is too big to upload');
  const text = await req.text();
  if (text.length > LIMITS.body) fail(413, 'That is too big to upload');
  try { return JSON.parse(text || '{}'); } catch { fail(400, 'Bad JSON'); }
}

const isMod = u => !!u && !u.banned && RANK[u.role] >= RANK.moderator;
const isAdmin = u => !!u && !u.banned && u.role === 'admin';
function needUser(u) {
  if (!u) fail(401, 'Pick a name first');
  if (u.banned) fail(403, 'This name has been banned');
  return u;
}
function needMod(u) { if (!isMod(u)) fail(403, 'Moderators only'); return u; }
const pubUser = u => u && { name: u.name, role: u.role, banned: !!u.banned, created: u.created };

function cleanTitle(t) {
  t = String(t ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) fail(400, 'Give your project a title');
  if (t.length > LIMITS.title) fail(400, `Titles can be up to ${LIMITS.title} characters`);
  return t;
}
function cleanCode(c) {
  c = String(c ?? '');
  if (!c.trim()) fail(400, 'There is no code to share');
  if (c.length > LIMITS.code) fail(400, `Projects can be up to ${LIMITS.code} characters`);
  return c;
}
function parseThumb(t) {
  if (t == null || t === '') return null;
  const m = String(t).match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) fail(400, 'Thumbnail must be a JPEG');
  const bin = atob(m[1]);
  if (bin.length > LIMITS.thumbBytes) fail(400, 'Thumbnail is too big');
  const bytes = Uint8Array.from(bin, ch => ch.charCodeAt(0));
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) fail(400, 'Thumbnail must be a JPEG');
  return bytes;
}
async function log(env, mod, action, target) {
  await env.DB.prepare('INSERT INTO modlog (mod_id, action, target, created) VALUES (?, ?, ?, ?)')
    .bind(mod.id, action, target, now()).run();
}
async function findUserByName(env, name) {
  const u = await env.DB.prepare('SELECT * FROM users WHERE name = ?').bind(String(name)).first();
  if (!u) fail(404, 'No one with that name');
  return u;
}

// ---------- handlers ----------

async function setName(req, env, user) {
  const body = await readJson(req);
  const name = String(body.name ?? '').trim();
  if (!NAME_RE.test(name)) fail(400, 'Names are 3–20 letters, numbers, _ or -');
  try {
    if (user) {
      if (user.banned) fail(403, 'This name has been banned');
      await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, user.id).run();
    } else {
      const key = bearerKey(req) || fail(400, 'Missing browser key');
      const ipHash = await sha256('voxee-ip:' + (req.headers.get('CF-Connecting-IP') || ''));
      const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE ip_hash = ? AND created > ?')
        .bind(ipHash, now() - HOUR).first('n');
      if (recent >= LIMITS.namesPerIpPerHour) fail(429, 'Too many new names from here — try again later');
      await env.DB.prepare('INSERT INTO users (id, token_hash, name, ip_hash, created) VALUES (?, ?, ?, ?, ?)')
        .bind(newId(), await sha256(key), name, ipHash, now()).run();
    }
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) fail(409, 'That name is taken');
    throw e;
  }
  return json({ user: pubUser(await getUser(req, env)) });
}

async function listProjects(url, env, user) {
  const sort = url.searchParams.get('sort') === 'loved' ? 'p.loves DESC, p.created DESC' : 'p.created DESC';
  const page = Math.max(0, parseInt(url.searchParams.get('page') || '0', 10) || 0);
  const uname = url.searchParams.get('user');
  const binds = [];
  let where = 'p.hidden = 0 AND u.banned = 0';
  if (uname) {
    const self = user && user.name.toLowerCase() === uname.toLowerCase();
    where = self || isMod(user) ? 'u.name = ?' : where + ' AND u.name = ?';
    binds.push(uname);
  }
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.title, p.loves, p.views, p.created, p.updated, p.hidden, p.remix_of,
            u.name AS author, (p.thumb IS NOT NULL) AS has_thumb
       FROM projects p JOIN users u ON u.id = p.user_id
      WHERE ${where} ORDER BY ${sort} LIMIT ? OFFSET ?`)
    .bind(...binds, LIMITS.pageSize + 1, page * LIMITS.pageSize).all();
  const more = results.length > LIMITS.pageSize;
  return json({ projects: results.slice(0, LIMITS.pageSize).map(p => ({ ...p, hidden: !!p.hidden, has_thumb: !!p.has_thumb })), more });
}

async function createProject(req, env, user) {
  needUser(user);
  const b = await readJson(req);
  const title = cleanTitle(b.title), code = cleanCode(b.code), thumb = parseThumb(b.thumb);
  let remixOf = null;
  if (b.remix_of && ID_RE.test(b.remix_of)) {
    const r = await env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(b.remix_of).first();
    if (r) remixOf = r.id;
  }
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE user_id = ? AND created > ?')
    .bind(user.id, now() - HOUR).first('n');
  if (recent >= LIMITS.projectsPerHour) fail(429, 'You have shared a lot this hour — try again later');
  const id = newId(), t = now();
  await env.DB.prepare(
    'INSERT INTO projects (id, user_id, title, code, thumb, remix_of, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, user.id, title, code, thumb, remixOf, t, t).run();
  return json({ id }, 201);
}

async function loadProject(env, id) {
  const p = await env.DB.prepare(
    `SELECT p.*, u.name AS author, u.banned AS author_banned
       FROM projects p JOIN users u ON u.id = p.user_id WHERE p.id = ?`).bind(id).first();
  if (!p) fail(404, 'Project not found');
  return p;
}
const canSee = (p, user) => (!p.hidden && !p.author_banned) || (user && user.id === p.user_id) || isMod(user);

async function getProject(env, user, id) {
  const p = await loadProject(env, id);
  if (!canSee(p, user)) fail(404, 'Project not found');
  const mine = !!user && user.id === p.user_id;
  if (!mine) await env.DB.prepare('UPDATE projects SET views = views + 1 WHERE id = ?').bind(id).run();
  const loved = user ? !!(await env.DB.prepare('SELECT 1 AS x FROM loves WHERE user_id = ? AND project_id = ?').bind(user.id, id).first()) : false;
  let remix = null;
  if (p.remix_of) {
    const r = await env.DB.prepare(
      `SELECT p.id, p.title, u.name AS author FROM projects p JOIN users u ON u.id = p.user_id
        WHERE p.id = ? AND p.hidden = 0 AND u.banned = 0`).bind(p.remix_of).first();
    if (r) remix = r;
  }
  return json({ project: {
    id: p.id, title: p.title, code: p.code, author: p.author, loves: p.loves, views: p.views + (mine ? 0 : 1),
    created: p.created, updated: p.updated, remix, hidden: !!p.hidden, has_thumb: p.thumb != null, mine, loved,
  } });
}

async function updateProject(req, env, user, id) {
  needUser(user);
  const p = await loadProject(env, id);
  if (p.user_id !== user.id) fail(403, 'You can only change your own projects');
  const b = await readJson(req);
  const title = b.title !== undefined ? cleanTitle(b.title) : p.title;
  const code = b.code !== undefined ? cleanCode(b.code) : p.code;
  const thumb = b.thumb !== undefined ? parseThumb(b.thumb) : p.thumb;
  await env.DB.prepare('UPDATE projects SET title = ?, code = ?, thumb = ?, updated = ? WHERE id = ?')
    .bind(title, code, thumb, now(), id).run();
  return json({ ok: true });
}

async function deleteProject(env, user, id) {
  needUser(user);
  const p = await loadProject(env, id);
  const mine = p.user_id === user.id;
  if (!mine && !isMod(user)) fail(403, 'You can only delete your own projects');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM loves WHERE project_id = ?').bind(id),
    env.DB.prepare('UPDATE reports SET resolved = 1 WHERE project_id = ?').bind(id),
  ]);
  if (!mine) await log(env, user, 'delete project', `${id} "${p.title}" by ${p.author}`);
  return json({ ok: true });
}

async function toggleLove(env, user, id) {
  needUser(user);
  const p = await loadProject(env, id);
  if (!canSee(p, user)) fail(404, 'Project not found');
  const had = await env.DB.prepare('SELECT 1 AS x FROM loves WHERE user_id = ? AND project_id = ?').bind(user.id, id).first();
  await env.DB.batch([
    had ? env.DB.prepare('DELETE FROM loves WHERE user_id = ? AND project_id = ?').bind(user.id, id)
        : env.DB.prepare('INSERT OR IGNORE INTO loves (user_id, project_id) VALUES (?, ?)').bind(user.id, id),
    env.DB.prepare('UPDATE projects SET loves = (SELECT COUNT(*) FROM loves WHERE project_id = ?) WHERE id = ?').bind(id, id),
  ]);
  const loves = await env.DB.prepare('SELECT loves FROM projects WHERE id = ?').bind(id).first('loves');
  return json({ loved: !had, loves });
}

async function reportProject(req, env, user, id) {
  needUser(user);
  const p = await loadProject(env, id);
  if (!canSee(p, user)) fail(404, 'Project not found');
  const b = await readJson(req);
  const reason = String(b.reason ?? '').trim();
  if (!reason) fail(400, 'Say what is wrong with it');
  if (reason.length > LIMITS.reason) fail(400, `Reports can be up to ${LIMITS.reason} characters`);
  const dup = await env.DB.prepare('SELECT 1 AS x FROM reports WHERE user_id = ? AND project_id = ? AND resolved = 0').bind(user.id, id).first();
  if (dup) return json({ ok: true });
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE user_id = ? AND created > ?').bind(user.id, now() - HOUR).first('n');
  if (recent >= LIMITS.reportsPerHour) fail(429, 'Too many reports this hour');
  await env.DB.prepare('INSERT INTO reports (project_id, user_id, reason, created) VALUES (?, ?, ?, ?)').bind(id, user.id, reason, now()).run();
  return json({ ok: true });
}

async function getThumb(env, id) {
  const p = await env.DB.prepare(
    'SELECT p.thumb, p.hidden, u.banned FROM projects p JOIN users u ON u.id = p.user_id WHERE p.id = ?').bind(id).first();
  if (!p || !p.thumb || p.hidden || p.banned) return new Response('Not found', { status: 404 });
  return new Response(new Uint8Array(p.thumb), {
    headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' },
  });
}

async function getUserProfile(env, user, name) {
  const u = await findUserByName(env, name);
  if (u.banned && !isMod(user)) return json({ user: { name: u.name, role: 'user', banned: true, created: u.created } });
  return json({ user: pubUser(u) });
}

// ---------- models (.glb files, stored in KV by SHA-256) ----------

async function uploadModel(req, env, user) {
  needUser(user);
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > LIMITS.modelBytes) fail(413, 'Models can be up to 10 MB');
  const buf = await req.arrayBuffer();
  if (buf.byteLength > LIMITS.modelBytes) fail(413, 'Models can be up to 10 MB');
  const head = new DataView(buf.byteLength >= 12 ? buf : new ArrayBuffer(12));
  // .glb files start with "glTF" then version 2
  if (head.getUint32(0, true) !== 0x46546c67 || head.getUint32(4, true) !== 2)
    fail(400, 'That is not a .glb model (glTF 2.0 binary)');
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM uploads WHERE user_id = ? AND created > ?')
    .bind(user.id, now() - HOUR).first('n');
  if (recent >= LIMITS.modelsPerHour) fail(429, 'You have uploaded a lot of models this hour — try again later');
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const key = 'm:' + hash;
  const existing = await env.MODELS.get(key, 'stream'); // same file uploaded before? keep it
  if (existing) await existing.cancel(); else await env.MODELS.put(key, buf);
  await env.DB.prepare('INSERT INTO uploads (hash, user_id, size, created) VALUES (?, ?, ?, ?)')
    .bind(hash, user.id, buf.byteLength, now()).run();
  return json({ file: hash }, 201);
}

async function getModel(env, hash) {
  const body = await env.MODELS.get('m:' + hash, 'arrayBuffer');
  if (!body) return new Response('Not found', { status: 404 });
  return new Response(body, {
    headers: { 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
}

// ---------- moderation ----------

async function modReports(env) {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.reason, r.created, r.project_id, p.title, p.hidden, a.name AS author, ru.name AS reporter
       FROM reports r
       LEFT JOIN projects p ON p.id = r.project_id
       LEFT JOIN users a ON a.id = p.user_id
       LEFT JOIN users ru ON ru.id = r.user_id
      WHERE r.resolved = 0 ORDER BY r.created DESC LIMIT 200`).all();
  return json({ reports: results });
}
async function modResolve(env, mod, id) {
  await env.DB.prepare('UPDATE reports SET resolved = 1 WHERE id = ?').bind(id).run();
  await log(env, mod, 'resolve report', String(id));
  return json({ ok: true });
}
async function modProject(req, env, mod, id) {
  const p = await loadProject(env, id);
  const b = await readJson(req);
  const hidden = b.hidden ? 1 : 0;
  await env.DB.prepare('UPDATE projects SET hidden = ? WHERE id = ?').bind(hidden, id).run();
  if (hidden) await env.DB.prepare('UPDATE reports SET resolved = 1 WHERE project_id = ?').bind(id).run();
  await log(env, mod, hidden ? 'hide project' : 'unhide project', `${id} "${p.title}" by ${p.author}`);
  return json({ ok: true });
}
async function modUser(req, env, mod, name) {
  const target = await findUserByName(env, name);
  if (target.id === mod.id) fail(400, 'You cannot do that to yourself');
  if (RANK[target.role] >= RANK[mod.role]) fail(403, `Only someone above a ${target.role} can do that`);
  const b = await readJson(req);
  if (typeof b.banned === 'boolean') {
    await env.DB.prepare('UPDATE users SET banned = ? WHERE id = ?').bind(b.banned ? 1 : 0, target.id).run();
    await log(env, mod, b.banned ? 'ban' : 'unban', target.name);
  }
  if (b.resetName) {
    const fresh = 'user-' + newId().slice(0, 6);
    await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(fresh, target.id).run();
    await log(env, mod, 'reset name', `${target.name} → ${fresh}`);
  }
  return json({ user: pubUser(await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(target.id).first()) });
}
async function modLog(env) {
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.action, l.target, l.created, u.name AS mod
       FROM modlog l LEFT JOIN users u ON u.id = l.mod_id ORDER BY l.id DESC LIMIT 200`).all();
  return json({ log: results });
}
async function modTeam(env) {
  const { results } = await env.DB.prepare(
    `SELECT name, role, created FROM users WHERE role != 'user' ORDER BY role = 'admin' DESC, name`).all();
  return json({ team: results });
}
async function adminRole(req, env, admin, name) {
  const target = await findUserByName(env, name);
  if (target.id === admin.id) fail(400, 'You cannot change your own role');
  const b = await readJson(req);
  if (!(b.role in RANK)) fail(400, 'Role must be user, moderator or admin');
  await env.DB.prepare('UPDATE users SET role = ? WHERE id = ?').bind(b.role, target.id).run();
  await log(env, admin, 'set role ' + b.role, target.name);
  return json({ ok: true });
}

// ---------- router ----------

async function route(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const M = req.method;
  let m;

  if (path === '/' || path === '/api') return json({ ok: true, service: 'voxee' });
  if ((m = path.match(/^\/api\/thumb\/([a-z0-9]{8})$/)) && M === 'GET') return getThumb(env, m[1]);
  if ((m = path.match(/^\/api\/models\/([0-9a-f]{64})$/)) && M === 'GET') return getModel(env, m[1]);

  const user = await getUser(req, env);

  if (path === '/api/me') {
    if (M === 'GET') return json({ user: pubUser(user) });
    if (M === 'POST') return setName(req, env, user);
  }
  if (path === '/api/models' && M === 'POST') return uploadModel(req, env, user);
  if (path === '/api/projects') {
    if (M === 'GET') return listProjects(url, env, user);
    if (M === 'POST') return createProject(req, env, user);
  }
  if ((m = path.match(/^\/api\/projects\/([a-z0-9]{8})$/))) {
    if (M === 'GET') return getProject(env, user, m[1]);
    if (M === 'PUT') return updateProject(req, env, user, m[1]);
    if (M === 'DELETE') return deleteProject(env, user, m[1]);
  }
  if ((m = path.match(/^\/api\/projects\/([a-z0-9]{8})\/love$/)) && M === 'POST') return toggleLove(env, user, m[1]);
  if ((m = path.match(/^\/api\/projects\/([a-z0-9]{8})\/report$/)) && M === 'POST') return reportProject(req, env, user, m[1]);
  if ((m = path.match(/^\/api\/users\/([A-Za-z0-9_-]{1,20})$/)) && M === 'GET') return getUserProfile(env, user, m[1]);

  if (path.startsWith('/api/mod/')) {
    const mod = needMod(user);
    if (path === '/api/mod/reports' && M === 'GET') return modReports(env);
    if (path === '/api/mod/log' && M === 'GET') return modLog(env);
    if (path === '/api/mod/team' && M === 'GET') return modTeam(env);
    if ((m = path.match(/^\/api\/mod\/reports\/(\d+)\/resolve$/)) && M === 'POST') return modResolve(env, mod, Number(m[1]));
    if ((m = path.match(/^\/api\/mod\/projects\/([a-z0-9]{8})$/)) && M === 'POST') return modProject(req, env, mod, m[1]);
    if ((m = path.match(/^\/api\/mod\/users\/([A-Za-z0-9_-]{1,20})$/)) && M === 'POST') return modUser(req, env, mod, m[1]);
  }
  if ((m = path.match(/^\/api\/admin\/users\/([A-Za-z0-9_-]{1,20})$/)) && M === 'POST') {
    if (!isAdmin(user)) fail(403, 'Admins only');
    return adminRole(req, env, user, m[1]);
  }
  fail(404, 'Not found');
}

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = await route(req, env);
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(e);
      res = json({ error: e instanceof HttpError ? e.message : 'Something went wrong on the server' }, e.status || 500);
    }
    res = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};
