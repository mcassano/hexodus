// HexTyper server: serves the game and a small leaderboard API backed by Postgres.
//
//   GET  /api/daily              today's island seed
//   POST /api/start              begin a run -> signed run token
//   POST /api/submit             post a finished run (initials + stats + replay log)
//   GET  /api/board?scope=&cls=  top 10 (scope: today | all, cls: speed class)
//
// Anti-cheat is deliberately lightweight: a server-signed, single-use run
// token pins the real start time, impossible stat combinations are rejected,
// submissions are rate limited, and every run keeps its hop path + keystroke
// timings so suspicious entries can be audited (and replayed as ghosts later).

import http from 'node:http';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8765;
const SECRET = process.env.TOKEN_SECRET || 'dev-only-secret';
if (!process.env.TOKEN_SECRET) console.warn('TOKEN_SECRET not set; using a dev secret');
const db = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 }) : null;
if (!db) console.warn('DATABASE_URL not set; leaderboard disabled');

/* ---------- daily island ---------- */
// The island changes at midnight Mountain time.
const DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Denver', year: 'numeric', month: '2-digit', day: '2-digit' });
const today = () => DAY_FMT.format(new Date());   // YYYY-MM-DD
function seedFor(date) {
  let h = 2166136261;
  for (const c of 'hextyper:' + date) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* ---------- run tokens (stateless, HMAC-signed) ---------- */
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
function makeToken(date) {
  const body = Buffer.from(JSON.stringify({ id: crypto.randomUUID(), t: Date.now(), date })).toString('base64url');
  return body + '.' + sign(body);
}
function readToken(tok) {
  const [body, mac] = String(tok || '').split('.');
  if (!body || !mac) return null;
  const want = sign(body);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
}

/* ---------- rules ---------- */
const CLASSES = [['sprout', 0], ['runner', 30], ['blaze', 60], ['comet', 90]];
const speedClass = wpm => CLASSES.reduce((c, [name, min]) => (wpm >= min ? name : c), 'sprout');
// Three-letter combos we won't put on a board kids read.
const BLOCKED = new Set(('ASS FUK FUC FCK FKU CUM CUK COK DIK DIC DIX SEX SXY TIT TTS NIG NGR NGA FAG FGT KKK ' +
  'PIS PSS WTF STF GAY HOE HOR JIZ JAP KYS NAZ SS1 VAG XXX POO PEE PUS PUD RAP RPE SUK SUC SLT WHR GOD JEW')
  .split(' '));
const HAT_ID = /^[a-z]{2,16}$/;   // the head item shown next to your initials

function validate(run, tok) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!/^[A-Z]{3}$/.test(run.initials || '')) return 'initials must be three letters';
  if (BLOCKED.has(run.initials)) return 'please pick different initials';
  if (!int(run.score, 0, 50_000_000) || !int(run.hops, 0, 100_000)) return 'bad score';
  if (!int(run.peakWpm, 0, 250) || !int(run.avgWpm, 0, 250)) return 'implausible speed';
  if (!int(run.accuracy, 0, 100) || !int(run.kills, 0, 1000)) return 'bad stats';
  if (!int(run.durationMs, 0, 6 * 3600_000)) return 'bad duration';
  if (run.hat != null && !HAT_ID.test(run.hat)) return 'bad hat';
  const elapsed = Date.now() - tok.t;
  if (run.durationMs > elapsed + 3000) return 'run is longer than real time';
  const secs = Math.max(1, run.durationMs / 1000);
  if (run.hops / secs > 5) return 'too many hops for the time';
  if (run.score > run.hops * 6000 + run.kills * 250_000 + 5000) return 'score does not add up';
  const p = run.log?.path, k = run.log?.keys;
  if (!Array.isArray(p) || !Array.isArray(k) || p.length > 20000 || k.length > 60000) return 'bad log';
  if (Math.abs(p.length - run.hops) > 50) return 'path does not match hops';
  return null;
}

/* ---------- rate limit ---------- */
const hits = new Map();
function limited(ip, max = 12, windowMs = 60_000) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < windowMs)) hits.delete(k);
  return arr.length > max;
}

/* ---------- db ---------- */
async function migrate() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS runs (
      id          BIGSERIAL PRIMARY KEY,
      token_id    UUID UNIQUE NOT NULL,
      initials    CHAR(3) NOT NULL,
      score       INTEGER NOT NULL,
      hops        INTEGER NOT NULL,
      peak_wpm    SMALLINT NOT NULL,
      avg_wpm     SMALLINT NOT NULL,
      accuracy    SMALLINT NOT NULL,
      kills       SMALLINT NOT NULL DEFAULT 0,
      hat         TEXT,
      duration_ms INTEGER NOT NULL,
      speed_class TEXT NOT NULL,
      daily_date  DATE NOT NULL,
      log         JSONB,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS runs_daily_score ON runs (daily_date, score DESC);
    CREATE INDEX IF NOT EXISTS runs_score ON runs (score DESC);
  `);
}

// Boards list every run, so the same initials can appear more than once.
async function board(scope, cls, date, limit = 10) {
  const where = [], args = [];
  if (scope === 'today') { args.push(date); where.push(`daily_date = $${args.length}`); }
  if (cls) { args.push(cls); where.push(`speed_class = $${args.length}`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const [{ rows }, { rows: [{ n }] }] = await Promise.all([
    db.query(`SELECT id::text, initials, score, hat, peak_wpm, hops, speed_class FROM runs ${w}
              ORDER BY score DESC, created_at ASC LIMIT ${Math.min(100, Math.max(1, limit | 0))}`, args),
    db.query(`SELECT count(*)::int AS n FROM runs ${w}`, args)]);
  return { rows, count: n };
}
async function rank(score, scope, cls, date) {
  const where = [], args = [score];
  if (scope === 'today') { args.push(date); where.push(`daily_date = $${args.length}`); }
  if (cls) { args.push(cls); where.push(`speed_class = $${args.length}`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM runs ${w}${w ? ' AND' : ' WHERE'} score > $1`, args);
  return rows[0].n + 1;
}

/* ---------- http ---------- */
const send = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
};
async function readJson(req, limit = 600_000) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('too large'), { code: 413 }); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}
const clientIp = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/daily') { const date = today(); return send(res, 200, { date, seed: seedFor(date), board: !!db }); }

  if (route === 'POST /api/start') {
    if (limited('start:' + clientIp(req), 30)) return send(res, 429, { error: 'slow down' });
    const date = today();
    return send(res, 200, { token: makeToken(date), date, seed: seedFor(date) });
  }

  if (!db) return send(res, 503, { error: 'leaderboard offline' });

  if (route === 'GET /api/board') {
    const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'today';
    const cls = CLASSES.some(([c]) => c === url.searchParams.get('cls')) ? url.searchParams.get('cls') : null;
    const limit = +url.searchParams.get('limit') || 10;
    return send(res, 200, { date: today(), ...(await board(scope, cls, today(), limit)) });
  }

  // The top three runs' hop paths, replayed as ghosts in other players' runs.
  if (route === 'GET /api/ghosts') {
    const { rows } = await db.query(`SELECT initials, hat, score, log->'path' AS path FROM runs ORDER BY score DESC, created_at ASC LIMIT 3`);
    return send(res, 200, { ghosts: rows.map(r => ({ initials: r.initials, hat: r.hat, score: r.score, path: (r.path || []).slice(0, 1200) })) });
  }

  if (route === 'POST /api/submit') {
    if (limited('submit:' + clientIp(req))) return send(res, 429, { error: 'slow down' });
    const run = await readJson(req);
    const tok = readToken(run.token);
    if (!tok) return send(res, 400, { error: 'bad token' });
    const why = validate(run, tok);
    if (why) return send(res, 422, { error: why });
    const cls = speedClass(run.avgWpm);
    let runId;
    try {
      ({ rows: [{ id: runId }] } = await db.query(`
        INSERT INTO runs (token_id, initials, score, hops, peak_wpm, avg_wpm, accuracy, kills, hat, duration_ms, speed_class, daily_date, log)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id::text`,
        [tok.id, run.initials, run.score, run.hops, run.peakWpm, run.avgWpm, run.accuracy, run.kills, run.hat ?? null,
          run.durationMs, cls, tok.date, JSON.stringify(run.log)]));
    } catch (e) {
      if (e.code === '23505') return send(res, 409, { error: 'run already posted' });
      throw e;
    }
    const [rankAll, rankClass, top, todays] = await Promise.all([
      rank(run.score, 'all', null), rank(run.score, 'all', cls), board('all', null), board('today', null, tok.date)]);
    return send(res, 200, { id: runId, rankAll, rankClass, cls, rows: top.rows, count: top.count, today: todays.count });
  }
  return send(res, 404, { error: 'not found' });
}

let page = null, langs = null;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      page ??= await fs.readFile(path.join(ROOT, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(page);
    }
    if (req.method === 'GET' && url.pathname === '/langs.js') {
      langs ??= await fs.readFile(path.join(ROOT, 'langs.js'));
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(langs);
    }
    if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  } catch (e) {
    if (e.code === 413) return send(res, 413, { error: 'too large' });
    if (e instanceof SyntaxError) return send(res, 400, { error: 'bad json' });
    console.error(e);
    send(res, 500, { error: 'server error' });
  }
});

if (db) await migrate();
server.listen(PORT, () => console.log(`HexTyper on :${PORT}${db ? ' with leaderboard' : ''}`));
