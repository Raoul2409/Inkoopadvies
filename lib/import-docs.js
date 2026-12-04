'use strict';
/* Gedeelde logica voor het overzetten van een Supabase CSV-export van de tabel `docs`.
   Gebruikt door scripts/import-supabase-csv.js en door de importknop in Beheer (server.js). */

/* CSV volgens RFC 4180: velden tussen dubbele aanhalingstekens mogen komma's, regeleinden en "" bevatten */
function parseCSV(text) {
  text = text.replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], f = '', q = false, quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += ch;
      continue;
    }
    if (ch === '"' && f === '' && !quoted) { q = true; quoted = true; continue; }
    if (ch === delim) { row.push(f); f = ''; quoted = false; continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = ''; quoted = false; continue;
    }
    f += ch;
  }
  if (q) throw new Error('Het bestand eindigt midden in een veld tussen aanhalingstekens; is de export compleet?');
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => !(r.length === 1 && r[0] === ''));
}

const PATH_OK = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)+$/;

/* JSON vergelijken los van de volgorde van sleutels (PostgreSQL jsonb sorteert ze anders) */
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

/* CSV lezen en controleren; geeft {docs, errors, byPrefix} terug */
function analyseCsv(text) {
  const rows = parseCSV(String(text || ''));
  if (!rows.length) return { docs: [], errors: ['Het bestand is leeg.'], byPrefix: {} };
  const head = rows[0].map(h => h.trim().toLowerCase());
  const iP = head.indexOf('path'), iD = head.indexOf('data'), iU = head.indexOf('updated_at');
  if (iP < 0 || iD < 0) return { docs: [], errors: [`Kolommen "path" en "data" niet gevonden in de eerste regel (gevonden: ${rows[0].join(', ')}).`], byPrefix: {} };
  const docs = [], errors = [], seen = new Set();
  rows.slice(1).forEach((r, k) => {
    const line = k + 2, p = (r[iP] || '').trim();
    if (!PATH_OK.test(p)) return errors.push(`regel ${line}: ongeldig pad "${p}"`);
    if (seen.has(p)) return errors.push(`regel ${line}: pad "${p}" staat dubbel in het bestand`);
    let data;
    try { data = JSON.parse(r[iD]); } catch (e) { return errors.push(`regel ${line} (${p}): data is geen geldige JSON`); }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return errors.push(`regel ${line} (${p}): data is geen object`);
    let at = iU >= 0 ? (r[iU] || '').trim() : '';
    /* Supabase schrijft bijv. "2026-11-20 10:31:22.123+00"; PostgreSQL leest dat zelf */
    if (at && !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?$/.test(at)) at = '';
    seen.add(p); docs.push({ path: p, data, at: at || null });
  });
  const byPrefix = {};
  docs.forEach(d => { const k = d.path.split('/')[0]; byPrefix[k] = (byPrefix[k] || 0) + 1; });
  return { docs, errors, byPrefix };
}

/* vergelijken met de database en (tenzij dry) schrijven, in één transactie */
async function importDocs(pool, docs, { dry = true, overwrite = false } = {}) {
  const { rows: ex } = await pool.query('SELECT path, data FROM docs WHERE path = ANY($1)', [docs.map(d => d.path)]);
  const existing = new Map(ex.map(r => [r.path, r.data]));
  const fresh = [], differ = []; let same = 0;
  docs.forEach(d => {
    if (!existing.has(d.path)) fresh.push(d);
    else if (canon(existing.get(d.path)) === canon(d.data)) same++;
    else differ.push(d);
  });
  const toWrite = overwrite ? fresh.concat(differ) : fresh;
  const report = { total: docs.length, fresh: fresh.length, same, differ: differ.map(d => d.path), overwrite, dry, written: 0 };
  if (dry || !toWrite.length) return report;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    /* tijdens de import geen live-melding per regel; na afloop één melding "alles opnieuw ophalen" */
    await c.query('ALTER TABLE docs DISABLE TRIGGER docs_notify_trg');
    for (const d of toWrite) {
      await c.query(
        `INSERT INTO docs (path, data, updated_at) VALUES ($1, $2::jsonb, COALESCE($3::timestamptz, now()))
         ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [d.path, JSON.stringify(d.data), d.at]);
    }
    await c.query('ALTER TABLE docs ENABLE TRIGGER docs_notify_trg');
    await c.query(`SELECT pg_notify('docs_changed', '{"op":"resync"}')`);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  report.written = toWrite.length;
  return report;
}

module.exports = { parseCSV, canon, analyseCsv, importDocs };
