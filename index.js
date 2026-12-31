// الناجي — سيرفر اللعبة (يعمل محلياً وعلى استضافة Bot-Hosting / أي استضافة Node.js)
// Al-Naji game server: serves the game files + online rooms API (/api/rooms, /api/states).
//
// Bot-Hosting: listens on process.env.SERVER_PORT and binds 0.0.0.0 as required.
// Local Windows: run `node index.js` (or play-local/Play al-naji.bat) → http://localhost:8765/
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');

const ROOT = path.join(__dirname, 'survival-game');
// Bot-Hosting gives the port in SERVER_PORT; locally fall back to PORT or 8765
const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 8765);
const HOST = process.env.HOST || '0.0.0.0';
const IS_HOSTED = !!process.env.SERVER_PORT;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

// ===== قاعدة بيانات أون لاين بسيطة في الذاكرة (غرف + حالات لاعبين + عالم مشترك) =====
// In-memory online store: rooms by 4-char code, latest player states per room,
// and a shared world document per room (chunk changes, campfires, monsters, drops, time).
const rooms = new Map();   // CODE -> { code, seed, host, updated }
const states = new Map();  // pid  -> { room, pid, name, x, y, z, yaw, held, atk, ts }
const worlds = new Map();  // CODE -> { room, changes, campfires, monsters, drops, ahits, time, updated }
const MAX_BODY = 16 * 1024;
const ROOM_TTL = 6 * 3600 * 1000;   // الغرف تبقى 6 ساعات
const STATE_TTL = 30 * 1000;        // حالة اللاعب تعتبر منتهية بعد 30 ثانية
const WORLD_TTL = 6 * 3600 * 1000;
const MON_ALIVE_TTL = 20000;        // وحش حي بلا تحديث من صاحبه يعتبر مهجوراً
const MON_DEAD_TTL = 6000;
const DROP_TTL = 6 * 60 * 1000;
const AHIT_TTL = 5 * 60 * 1000;
const MAX_STALKERS = 4, MAX_GIANTS = 1, MAX_DROPS = 220, MAX_CAMPFIRES = 80, MAX_CHANGE_IDS = 400, MAX_AHITS = 400;

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '', n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      s += c;
    });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function pruneRooms() { const cut = Date.now() - ROOM_TTL; for (const [c, r] of rooms) if ((r.updated || 0) < cut) rooms.delete(c); }
function pruneStates() { const cut = Date.now() - STATE_TTL; for (const [p, s] of states) if ((s.ts || 0) < cut) states.delete(p); }
function pruneWorlds() { const cut = Date.now() - WORLD_TTL; for (const [c, w] of worlds) if ((w.updated || 0) < cut) worlds.delete(c); }
function getWorld(room) {
  let w = worlds.get(room);
  if (!w) {
    w = { room, changes: {}, campfires: {}, monsters: {}, drops: {}, ahits: {}, time: null, updated: Date.now() };
    worlds.set(room, w);
  }
  w.updated = Date.now();
  return w;
}
function pruneWorldContent(w) {
  const now = Date.now();
  for (const id of Object.keys(w.monsters)) {
    const m = w.monsters[id];
    if ((m.hp || 0) <= 0) { if (now - (m.deadAt || m.ts || 0) > MON_DEAD_TTL) delete w.monsters[id]; }
    else if (now - (m.ts || 0) > MON_ALIVE_TTL) delete w.monsters[id];
  }
  for (const id of Object.keys(w.drops)) if (now - (w.drops[id].ts || 0) > DROP_TTL) delete w.drops[id];
  for (const id of Object.keys(w.ahits)) if (now - (w.ahits[id].ts || 0) > AHIT_TTL) delete w.ahits[id];
  const cap = (obj, max, key = 'ts') => {
    const ids = Object.keys(obj);
    if (ids.length <= max) return;
    ids.sort((a, b) => (obj[a][key] || 0) - (obj[b][key] || 0));
    for (let i = 0; i < ids.length - max; i++) delete obj[ids[i]];
  };
  cap(w.drops, MAX_DROPS); cap(w.campfires, MAX_CAMPFIRES); cap(w.ahits, MAX_AHITS);
}
function monCount(w, kind) { let n = 0; for (const m of Object.values(w.monsters)) if (m.kind === kind && m.hp > 0) n++; return n; }
function monCap(kind) { return kind === 'giant' ? MAX_GIANTS : MAX_STALKERS; }
function cleanMonster(data) {
  if (!data || typeof data.id !== 'string' || !data.id) return null;
  const kind = data.kind === 'giant' ? 'giant' : 'stalker';
  const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const maxHp = Math.max(1, Math.min(200, Math.round(num(data.maxHp, kind === 'giant' ? 50 : 20))));
  const hp = Math.max(0, Math.min(maxHp, Math.round(num(data.hp, maxHp))));
  return {
    id: data.id.slice(0, 96), kind, owner: String(data.owner || '').slice(0, 40),
    x: +num(data.x).toFixed(2), z: +num(data.z).toFixed(2), yaw: +num(data.yaw).toFixed(2), hp, maxHp,
  };
}
function applyMonster(w, rec, now) {
  if (!rec) return 'bad';
  const cur = w.monsters[rec.id];
  if (cur) {
    // الوحش الميت لا يعود للحياة، ولا ترتفع صحته أبداً (حتى لا تطمس تحديثات المالك ضربات الآخرين)
    if (cur.hp <= 0) return 'ok';
    cur.x = rec.x; cur.z = rec.z; cur.yaw = rec.yaw;
    cur.hp = Math.min(cur.hp, rec.hp); cur.maxHp = rec.maxHp; cur.ts = now;
    if (cur.hp <= 0) cur.deadAt = now;
    return 'ok';
  }
  if (monCount(w, rec.kind) >= monCap(rec.kind)) return 'full';
  w.monsters[rec.id] = { ...rec, ts: now, deadAt: rec.hp <= 0 ? now : 0 };
  return 'ok';
}
function handleWorldPost(w, data) {
  const now = Date.now();
  const op = data && data.op;
  const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  if (op === 'chg') {
    const k = String(data.k || '').slice(0, 32), set = String(data.set || ''), id = Math.round(Number(data.id));
    if (!/^-?\d+,-?\d+$/.test(k) || !['bt', 'bb', 'br', 'pb', 'ps', 'da'].includes(set) || !Number.isFinite(id)) return { ok: false, error: 'bad chg' };
    const c = w.changes[k] || (w.changes[k] = {});
    const arr = c[set] || (c[set] = []);
    if (!arr.includes(id)) { if (arr.length >= MAX_CHANGE_IDS) arr.shift(); arr.push(id); }
    return { ok: true };
  }
  if (op === 'cf.set') {
    const c = data.cf; if (!c || typeof c.id !== 'string' || !c.id) return { ok: false };
    const cleanSlot = (s) => (s && typeof s.type === 'string' && num(s.count) > 0 ? { type: s.type.slice(0, 32), count: Math.min(999, Math.round(num(s.count))) } : null);
    const id = c.id.slice(0, 96);
    const prev = w.campfires[id];
    const newHp = Math.max(0, Math.min(20, Math.round(num(c.hp, 4))));
    w.campfires[id] = {
      id, x: +num(c.x).toFixed(2), z: +num(c.z).toFixed(2), lit: !!c.lit,
      hp: prev ? Math.min(prev.hp, newHp) : newHp,
      burnTime: Math.max(0, +num(c.burnTime).toFixed(1)), burnTotal: Math.max(0, +num(c.burnTotal).toFixed(1)),
      fuelSlot: cleanSlot(c.fuelSlot), inputSlot: cleanSlot(c.inputSlot), outputSlot: cleanSlot(c.outputSlot), ts: now,
    };
    return { ok: true };
  }
  if (op === 'cf.hp') {
    const id = typeof data.id === 'string' ? data.id.slice(0, 96) : '';
    const cur = w.campfires[id];
    if (cur) { const hp = Math.round(num(data.hp, cur.hp)); cur.hp = Math.max(0, Math.min(cur.hp, hp)); cur.ts = now; }
    return { ok: true };
  }
  if (op === 'cf.del') { if (typeof data.id === 'string') delete w.campfires[data.id.slice(0, 96)]; return { ok: true }; }
  if (op === 'drop.set') {
    const d = data.d; if (!d || typeof d.id !== 'string' || !d.id || typeof d.type !== 'string') return { ok: false };
    const id = d.id.slice(0, 96);
    w.drops[id] = {
      id, type: d.type.slice(0, 32), x: +num(d.x).toFixed(2), y: +num(d.y).toFixed(2), z: +num(d.z).toFixed(2),
      vx: +num(d.vx).toFixed(2), vy: +num(d.vy).toFixed(2), vz: +num(d.vz).toFixed(2), ts: now,
    };
    return { ok: true };
  }
  if (op === 'drop.del') { if (typeof data.id === 'string') delete w.drops[data.id.slice(0, 96)]; return { ok: true }; }
  if (op === 'ahit') {
    const k = String(data.k || '').slice(0, 32), id = Math.round(Number(data.id)), hp = Number(data.hp);
    if (!/^-?\d+,-?\d+$/.test(k) || !Number.isFinite(id) || !Number.isFinite(hp)) return { ok: false };
    const key = k + '|' + id, cur = w.ahits[key];
    if (!cur || hp < cur.hp) w.ahits[key] = { k, id, hp: Math.max(0, hp), ts: now };
    return { ok: true };
  }
  if (op === 'mon.set') {
    const r = applyMonster(w, cleanMonster(data.m), now);
    return r === 'full' ? { ok: true, rejected: true } : { ok: r === 'ok', rejected: false };
  }
  if (op === 'mon.batch') {
    const rejected = [];
    for (const raw of (Array.isArray(data.ms) ? data.ms.slice(0, 12) : [])) {
      const rec = cleanMonster(raw); if (!rec) continue;
      if (applyMonster(w, rec, now) === 'full') rejected.push(rec.id);
    }
    return { ok: true, rejected };
  }
  if (op === 'mon.hit') {
    const id = typeof data.id === 'string' ? data.id.slice(0, 96) : '';
    const cur = w.monsters[id];
    if (!cur || cur.hp <= 0) return { ok: true };
    const hp = Number(data.hp);
    if (Number.isFinite(hp)) {
      cur.hp = Math.max(0, Math.min(cur.hp, Math.round(hp)));
      if (cur.hp <= 0) cur.deadAt = now;
    }
    return { ok: true };
  }
  if (op === 'mon.del') { if (typeof data.id === 'string') delete w.monsters[data.id.slice(0, 96)]; return { ok: true }; }
  if (op === 'time') {
    const v = Number(data.v);
    if (Number.isFinite(v)) w.time = { v: ((v % 1) + 1) % 1, ts: now };
    return { ok: true };
  }
  return { ok: false, error: 'unknown op' };
}

async function handleApi(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return true;
  }
  if (url.pathname === '/api/health') {
    pruneRooms(); pruneStates(); pruneWorlds();
    json(res, 200, { ok: true, rooms: rooms.size, players: states.size, worlds: worlds.size, uptime: Math.round(process.uptime()) });
    return true;
  }
  const name = url.pathname.slice('/api/'.length);
  if (name !== 'rooms' && name !== 'states' && name !== 'world') return false;

  if (req.method === 'GET') {
    if (name === 'world') {
      pruneWorlds();
      const room = (url.searchParams.get('room') || '').toUpperCase().slice(0, 8);
      if (!room) { json(res, 400, { error: 'missing room' }); return true; }
      const w = getWorld(room);
      pruneWorldContent(w);
      json(res, 200, { ok: true, room, changes: w.changes, campfires: w.campfires, monsters: w.monsters, drops: w.drops, ahits: w.ahits, time: w.time });
      return true;
    }
    if (name === 'rooms') {
      pruneRooms();
      const rows = [...rooms.values()]
        .sort((a, b) => (b.updated || 0) - (a.updated || 0))
        .slice(0, 300)
        .map((r, i) => ({ id: 'r' + i, data: r }));
      json(res, 200, { rows });
    } else {
      pruneStates();
      const room = (url.searchParams.get('room') || '').toUpperCase();
      const rows = [...states.values()]
        .filter((s) => !room || String(s.room).toUpperCase() === room)
        .map((s, i) => ({ id: 's' + i, data: s }));
      json(res, 200, { rows });
    }
    return true;
  }

  if (req.method === 'POST') {
    let data;
    try { data = await readBody(req); } catch { json(res, 400, { error: 'bad json' }); return true; }
    if (name === 'rooms') {
      const code = String(data.code || '').toUpperCase().slice(0, 8);
      const seed = String(data.seed || '').slice(0, 64);
      if (!code || !seed) { json(res, 400, { error: 'missing code/seed' }); return true; }
      rooms.set(code, { code, seed, host: String(data.host || '').slice(0, 24), updated: Date.now() });
      json(res, 200, { ok: true, code });
    } else if (name === 'world') {
      pruneWorlds();
      const room = String(data.room || '').toUpperCase().slice(0, 8);
      if (!room) { json(res, 400, { error: 'missing room' }); return true; }
      const w = getWorld(room);
      pruneWorldContent(w);
      const out = handleWorldPost(w, data);
      json(res, 200, out);
    } else {
      const pid = String(data.pid || '').slice(0, 40);
      const room = String(data.room || '').toUpperCase().slice(0, 8);
      if (!pid || !room) { json(res, 400, { error: 'missing pid/room' }); return true; }
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      states.set(pid, {
        room, pid,
        name: String(data.name || '').slice(0, 24),
        x: num(data.x), y: num(data.y), z: num(data.z), yaw: num(data.yaw),
        held: typeof data.held === 'string' ? data.held.slice(0, 32) : '',
        atk: num(data.atk),
        ts: Date.now(),
      });
      json(res, 200, { ok: true });
    }
    return true;
  }
  json(res, 405, { error: 'method not allowed' });
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      const handled = await handleApi(req, res, url);
      if (!handled) json(res, 404, { error: 'not found' });
      return;
    }
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { rel = url.pathname; }
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.join(ROOT, path.normalize(rel).replace(/^([/\\])+/, ''));
    if (!file.startsWith(ROOT + path.sep) && file !== ROOT) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('500');
  }
});

function lanAddresses() {
  const out = [];
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const ni of list || []) if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  } catch {}
  return out;
}

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}/`;
  if (IS_HOSTED) {
    console.log(`Al-Naji server listening on ${HOST}:${PORT} (Bot-Hosting SERVER_PORT)`);
    console.log('افتح رابط الموقع (Domains → free subdomain) للعب. السيرفر جاهز.');
    return;
  }
  console.log('لعبة النجاة تعمل على: ' + url);
  for (const ip of lanAddresses()) console.log('للأصدقاء على نفس الشبكة: http://' + ip + ':' + PORT + '/');
  console.log('اترك هذه النافذة مفتوحة أثناء اللعب. لإيقاف اللعبة اضغط Ctrl+C.');
  // افتح المتصفح تلقائياً على ويندوز فقط (وليس على الاستضافة)
  if (process.platform !== 'win32' || process.env.NO_OPEN) return;
  exec(`start "" "${url}"`, () => {});
});

// إيقاف نظيف عند إعادة تشغيل الاستضافة
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); });
}
