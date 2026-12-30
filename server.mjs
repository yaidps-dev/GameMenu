import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOCS = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8160);
const HOST = '127.0.0.1';

function exec(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || '').trim(), err: (stderr || err?.message || '').trim() });
    });
  });
}

async function listGames() {
  let entries;
  try { entries = await fsp.readdir(DOCS, { withFileTypes: true }); }
  catch (e) { return { error: String(e), games: [] }; }
  const games = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(DOCS, ent.name);
    const gitDir = path.join(dir, '.git');
    if (!fs.existsSync(gitDir)) continue;
    const hasIndex = fs.existsSync(path.join(dir, 'index.html'));
    const remoteR = await exec('git', ['-C', dir, 'remote', 'get-url', 'origin'], dir);
    const branchR = await exec('git', ['-C', dir, 'branch', '--format=%(refname:short)%09%(HEAD)'], dir);
    const statusR = await exec('git', ['-C', dir, 'status', '--porcelain'], dir);
    const branches = [];
    if (branchR.ok && branchR.out) {
      for (const line of branchR.out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [name, head] = line.split('\t');
        branches.push({ name: name.trim(), current: (head || '').trim() === '*' });
      }
    }
    // also include remote branches not present locally? no, keep local as "ветки которые есть в гите" locally.
    games.push({
      name: ent.name,
      dir,
      rel: ent.name,
      remote: remoteR.ok ? remoteR.out : '',
      branches,
      currentBranch: (branches.find(b => b.current) || {}).name || '',
      hasIndex,
      dirty: statusR.ok ? statusR.out.length > 0 : false,
    });
  }
  games.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return { root: DOCS, games };
}

function safeGamePath(relUrlPath) {
  // /game/<encodedRel>/rest...
  const prefix = '/game/';
  if (!relUrlPath.startsWith(prefix)) return null;
  const rest = relUrlPath.slice(prefix.length);
  const slash = rest.indexOf('/');
  const relName = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
  const inner = slash === -1 ? '/index.html' : decodeURIComponent(rest.slice(slash));
  const base = path.resolve(DOCS, relName);
  if (!base.startsWith(path.resolve(DOCS) + path.sep)) return null;
  const target = path.resolve(base, '.' + inner.replace(/\//g, path.sep));
  if (!target.startsWith(base + path.sep) && target !== base) return null;
  return { base, target, relName, inner };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': buf.length, ...headers });
  res.end(buf);
}
function sendJson(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) { chunks.push(c); if (chunks.reduce((n,b)=>n+b.length,0) > 1e6) break; }
  return Buffer.concat(chunks).toString('utf8');
}

async function handleLaunch(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { ok: false, error: 'Invalid JSON' }); }
  const rel = String(body.rel || '');
  const branch = String(body.branch || '');
  const dir = path.resolve(DOCS, rel);
  if (!rel || !dir.startsWith(path.resolve(DOCS) + path.sep) || !fs.existsSync(path.join(dir, '.git'))) {
    return sendJson(res, 400, { ok: false, error: 'Unknown game' });
  }
  if (branch) {
    const cur = await exec('git', ['-C', dir, 'branch', '--show-current'], dir);
    const current = cur.ok ? cur.out : '';
    if (current !== branch) {
      const st = await exec('git', ['-C', dir, 'status', '--porcelain'], dir);
      if (st.ok && st.out.length > 0) {
        return sendJson(res, 409, { ok: false, error: 'В репозитории есть незакоммиченные изменения. Переключение ветки отменено, чтобы их не затронуть.', current });
      }
      const co = await exec('git', ['-C', dir, 'checkout', branch], dir);
      if (!co.ok) return sendJson(res, 500, { ok: false, error: co.err || 'Не удалось переключить ветку' });
    }
  }
  const indexPath = path.join(dir, 'index.html');
  if (!fs.existsSync(indexPath)) return sendJson(res, 404, { ok: false, error: 'В этой папке нет index.html' });
  const url = `/game/${encodeURIComponent(rel)}/index.html`;
  return sendJson(res, 200, { ok: true, url });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || HOST}`);
    const pathname = u.pathname;
    if (req.method === 'GET' && pathname === '/api/games') {
      return sendJson(res, 200, await listGames());
    }
    if (req.method === 'POST' && pathname === '/api/launch') {
      return await handleLaunch(req, res);
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const file = path.join(__dirname, 'index.html');
      const data = await fsp.readFile(file);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      return res.end(data);
    }
    if (req.method === 'GET' && pathname.startsWith('/game/')) {
      const loc = safeGamePath(pathname);
      if (!loc) return send(res, 403, 'Forbidden');
      let target = loc.target;
      try {
        const st = await fsp.stat(target);
        if (st.isDirectory()) target = path.join(target, 'index.html');
      } catch { return send(res, 404, 'Not found'); }
      const data = await fsp.readFile(target);
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': data.length });
      return res.end(data);
    }
    return send(res, 404, 'Not found');
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e && e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Меню игр: http://${HOST}:${PORT}/`);
  console.log(`Корень проектов: ${DOCS}`);
});
