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

// ===== قاعدة بيانات أون لاين بسيطة في الذاكرة (غرف + حالات لاعبين) =====
// In-memory online store: rooms by 4-char code + latest player states per room.
const rooms = new Map();   // CODE -> { code, seed, host, updated }
const states = new Map();  // pid  -> { room, pid, name, x, y, z, yaw, ts }
const MAX_BODY = 16 * 1024;
const ROOM_TTL = 6 * 3600 * 1000;   // الغرف تبقى 6 ساعات
const STATE_TTL = 30 * 1000;        // حالة اللاعب تعتبر منتهية بعد 30 ثانية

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
    pruneRooms(); pruneStates();
    json(res, 200, { ok: true, rooms: rooms.size, players: states.size, uptime: Math.round(process.uptime()) });
    return true;
  }
  const name = url.pathname.slice('/api/'.length);
  if (name !== 'rooms' && name !== 'states') return false;

  if (req.method === 'GET') {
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
    } else {
      const pid = String(data.pid || '').slice(0, 40);
      const room = String(data.room || '').toUpperCase().slice(0, 8);
      if (!pid || !room) { json(res, 400, { error: 'missing pid/room' }); return true; }
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      states.set(pid, {
        room, pid,
        name: String(data.name || '').slice(0, 24),
        x: num(data.x), y: num(data.y), z: num(data.z), yaw: num(data.yaw),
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
