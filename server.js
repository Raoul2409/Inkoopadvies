'use strict';
/* David's Bar & restaurant — inkoopbudget: server voor Scalingo.
   - serveert public/index.html
   - API voor de tabel `docs` (lezen: iedereen; schrijven: zie canWrite/canDelete)
   - live-updates via server-sent events (/api/events), gevoed door PostgreSQL LISTEN/NOTIFY */
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Pool, poolConfig, ensureSchema } = require('./db');
const { analyseCsv, importDocs } = require('./lib/import-docs');
const { repairDocs } = require('./lib/repair-mojibake');
const pg = require('pg');

const PORT = +process.env.PORT || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '').trim();
if (!ADMIN_PIN) console.warn('[let op] ADMIN_PIN is niet ingesteld: beheer en beheerwijzigingen zijn uitgeschakeld.');

const pool = new Pool(poolConfig());
pool.on('error', e => console.error('[db] pool-fout:', e.message));

/* ---------- regels ---------- */
/* Zelfde regels als in de Supabase-versie:
   - bestellingen/…, voorraad/…, adviezen/… mag iedereen schrijven
   - bestellingen/… mag iedereen verwijderen
   - al het andere alleen met de juiste pincode */
const STAFF_WRITE = /^(bestellingen|voorraad|adviezen)\//;
const STAFF_DELETE = /^bestellingen\//;
const PATH_OK = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)+$/;
const validPath = p => typeof p === 'string' && p.length <= 300 && PATH_OK.test(p) && !p.split('/').some(s => s === '.' || s === '..');

/* pincode vergelijken in constante tijd */
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
function pinMatches(pin) {
  if (!ADMIN_PIN || typeof pin !== 'string' || !pin) return false;
  return crypto.timingSafeEqual(sha(pin), sha(ADMIN_PIN));
}

/* raden van de pincode afremmen: na 8 foute pogingen binnen 15 minuten 15 minuten blokkeren (per IP) */
const FAIL_MAX = 8, FAIL_WINDOW = 15 * 60e3;
const fails = new Map();
function blocked(ip) {
  const f = fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > FAIL_WINDOW) { fails.delete(ip); return false; }
  return f.n >= FAIL_MAX;
}
function noteFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > FAIL_WINDOW) fails.set(ip, { n: 1, first: Date.now() });
  else f.n++;
}
setInterval(() => { const t = Date.now(); for (const [ip, f] of fails) if (t - f.first > FAIL_WINDOW) fails.delete(ip); }, 60e3).unref();

/* controleert de pincode uit de header; geeft null terug als het mag, anders [status, code] */
function adminCheck(req) {
  const ip = req.ip;
  if (blocked(ip)) return [429, 'too_many'];
  const pin = req.get('x-admin-pin');
  if (!pin) return [403, 'no_pin'];
  if (!pinMatches(pin)) { noteFail(ip); return [403, 'bad_pin']; }
  fails.delete(ip);
  return null;
}

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1); /* Scalingo zet een router voor de app */
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

app.get('/healthz', async (req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); }
  catch (e) { res.status(503).json({ ok: false }); }
});

const api = express.Router();
api.use(express.json({ limit: '15mb' }));
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

/* alle documenten */
api.get('/docs', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT path, data FROM docs ORDER BY path');
    res.json({ docs: rows });
  } catch (e) { next(e); }
});

/* één document opslaan */
api.put('/docs/*', async (req, res, next) => {
  const p = req.params[0];
  if (!validPath(p)) return res.status(400).json({ error: 'bad_path' });
  const data = req.body && req.body.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return res.status(400).json({ error: 'bad_body' });
  if (!STAFF_WRITE.test(p)) { const no = adminCheck(req); if (no) return res.status(no[0]).json({ error: no[1] }); }
  try {
    await pool.query(
      `INSERT INTO docs (path, data, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [p, JSON.stringify(data)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* één document verwijderen */
api.delete('/docs/*', async (req, res, next) => {
  const p = req.params[0];
  if (!validPath(p)) return res.status(400).json({ error: 'bad_path' });
  if (!STAFF_DELETE.test(p)) { const no = adminCheck(req); if (no) return res.status(no[0]).json({ error: no[1] }); }
  try {
    await pool.query('DELETE FROM docs WHERE path = $1', [p]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* Supabase CSV-export overzetten (Beheer › Import), alleen met pincode.
   dry=true: alleen controleren; dry=false: schrijven in één transactie. */
api.post('/admin/import-docs', async (req, res, next) => {
  const no = adminCheck(req); if (no) return res.status(no[0]).json({ error: no[1] });
  const b = req.body || {};
  if (typeof b.csv !== 'string' || !b.csv) return res.status(400).json({ error: 'bad_body' });
  try {
    const { docs, errors, byPrefix } = analyseCsv(b.csv);
    if (errors.length) return res.json({ ok: false, errors: errors.slice(0, 20), nErrors: errors.length });
    if (!docs.length) return res.json({ ok: false, errors: ['Het bestand bevat geen documenten.'], nErrors: 1 });
    const report = await importDocs(pool, docs, { dry: b.dry !== false, overwrite: b.overwrite === true });
    res.json({ ok: true, byPrefix, ...report });
  } catch (e) { next(e); }
});

/* pincode controleren (voor het openen van Beheer) */
api.post('/check-pin', (req, res) => {
  const ip = req.ip;
  if (blocked(ip)) return res.status(429).json({ ok: false, error: 'too_many' });
  const pin = req.body && typeof req.body.pin === 'string' ? req.body.pin.trim() : '';
  if (pinMatches(pin)) { fails.delete(ip); return res.json({ ok: true }); }
  noteFail(ip);
  res.json({ ok: false });
});

/* ---------- live-updates (server-sent events) ---------- */
const clients = new Set();
function broadcast(msg) {
  const line = 'data: ' + JSON.stringify(msg) + '\n\n';
  for (const res of clients) res.write(line);
}
api.get('/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
});
/* elke 20 seconden een teken van leven, zodat proxies de verbinding niet sluiten */
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20e3).unref();

/* LISTEN op een eigen verbinding; notificaties één voor één afhandelen zodat de volgorde klopt */
let chain = Promise.resolve();
function handleNotify(payload) {
  let m; try { m = JSON.parse(payload); } catch (e) { return; }
  if (m && m.op === 'resync') { chain = chain.then(() => broadcast({ op: 'resync' })); return; }
  if (!m || typeof m.path !== 'string') return;
  chain = chain.then(async () => {
    if (!clients.size) return;
    if (m.op === 'del') return broadcast({ op: 'del', path: m.path });
    const { rows } = await pool.query('SELECT data FROM docs WHERE path = $1', [m.path]);
    broadcast(rows.length ? { op: 'set', path: m.path, data: rows[0].data } : { op: 'del', path: m.path });
  }).catch(e => { console.error('[live] fout:', e.message); broadcast({ op: 'resync' }); });
}
let listener = null, listenRetry = 1000;
async function startListener() {
  const c = new pg.Client(poolConfig());
  listener = c;
  c.on('notification', n => { if (n.channel === 'docs_changed') handleNotify(n.payload); });
  const lost = err => {
    if (listener !== c) return;
    listener = null;
    console.error('[live] verbinding met database verbroken:', err ? err.message : 'gesloten');
    c.end().catch(() => {});
    setTimeout(startListener, listenRetry);
    listenRetry = Math.min(listenRetry * 2, 30e3);
  };
  c.on('error', lost);
  c.on('end', () => lost());
  try {
    await c.connect();
    await c.query('LISTEN docs_changed');
    if (listenRetry > 1000) broadcast({ op: 'resync' }); /* na herstel: browsers halen alles opnieuw op */
    listenRetry = 1000;
  } catch (e) { lost(e); }
}

app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

/* foutafhandeling voor de API */
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_body' });
  console.error('[api]', err);
  res.status(500).json({ error: 'server' });
});

/* PDF-lezer voor het inlezen van facturen, meegeleverd vanuit npm (geen externe CDN nodig) */
app.use('/vendor/pdfjs', express.static(path.join(path.dirname(require.resolve('pdfjs-dist/package.json')), 'build'), { maxAge: '30d', immutable: true }));

/* ---------- de app zelf ---------- */
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, file) { if (file.endsWith('.html')) res.set('Cache-Control', 'no-cache'); }
}));

/* ---------- starten en netjes stoppen ---------- */
let server;
async function main() {
  await ensureSchema(pool);
  await startListener();
  /* eenmalig herstel van verminkte tekens ("CafÃ©"); een fout hier mag het starten niet blokkeren */
  await repairDocs(pool).catch(e => console.error('[herstel] mislukt:', e.message));
  server = app.listen(PORT, () => console.log(`Inkoopbudget draait op poort ${PORT}`));
}
function shutdown() {
  for (const res of clients) res.end();
  clients.clear();
  const l = listener; listener = null; if (l) l.end().catch(() => {});
  if (server) server.close(() => pool.end().finally(() => process.exit(0)));
  else process.exit(0);
  setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (require.main === module) main().catch(e => { console.error('Starten mislukt:', e); process.exit(1); });

module.exports = { app, validPath };
