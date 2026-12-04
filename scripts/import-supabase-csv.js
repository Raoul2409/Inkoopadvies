#!/usr/bin/env node
'use strict';
/* Importeert een CSV-export van de Supabase-tabel `docs` (kolommen path, data, updated_at)
   in de PostgreSQL-database van Scalingo.

   Gebruik:
     node scripts/import-supabase-csv.js docs_rows.csv              alleen nieuwe paden toevoegen
     node scripts/import-supabase-csv.js docs_rows.csv --dry-run    alleen controleren, niets schrijven
     node scripts/import-supabase-csv.js docs_rows.csv --overwrite  ook bestaande paden overschrijven

   Alles gaat in één transactie: bij één onleesbare regel wordt er niets geschreven. */
const fs = require('fs');
const { Pool, poolConfig, ensureSchema } = require('../db');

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

async function main() {
  const args = process.argv.slice(2);
  const file = args.find(a => !a.startsWith('--'));
  const dry = args.includes('--dry-run'), overwrite = args.includes('--overwrite');
  if (!file) { console.error('Gebruik: node scripts/import-supabase-csv.js <bestand.csv> [--dry-run] [--overwrite]'); process.exit(2); }

  const rows = parseCSV(fs.readFileSync(file, 'utf8'));
  if (!rows.length) throw new Error('Het bestand is leeg.');
  const head = rows[0].map(h => h.trim().toLowerCase());
  const iP = head.indexOf('path'), iD = head.indexOf('data'), iU = head.indexOf('updated_at');
  if (iP < 0 || iD < 0) throw new Error(`Kolommen "path" en "data" niet gevonden in de eerste regel (gevonden: ${rows[0].join(', ')}).`);

  /* eerst alles controleren */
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
  if (errors.length) {
    console.error(`${errors.length} fout(en), er is niets geïmporteerd:`);
    errors.slice(0, 20).forEach(e => console.error('  - ' + e));
    if (errors.length > 20) console.error(`  … en nog ${errors.length - 20}`);
    process.exit(1);
  }

  const byPrefix = {};
  docs.forEach(d => { const k = d.path.split('/')[0]; byPrefix[k] = (byPrefix[k] || 0) + 1; });
  console.log(`${docs.length} documenten gelezen:`, Object.entries(byPrefix).map(([k, v]) => `${k} ${v}`).join(', '));

  const pool = new Pool(poolConfig());
  try {
    await ensureSchema(pool);
    const { rows: ex } = await pool.query('SELECT path, data FROM docs WHERE path = ANY($1)', [docs.map(d => d.path)]);
    const existing = new Map(ex.map(r => [r.path, r.data]));
    const same = docs.filter(d => existing.has(d.path) && canon(existing.get(d.path)) === canon(d.data)).length;
    const differ = docs.filter(d => existing.has(d.path) && canon(existing.get(d.path)) !== canon(d.data));
    const fresh = docs.filter(d => !existing.has(d.path));
    const toWrite = overwrite ? fresh.concat(differ) : fresh;
    console.log(`Nieuw: ${fresh.length}. Al aanwezig en gelijk: ${same}. Al aanwezig maar anders: ${differ.length}${differ.length ? (overwrite ? ' (worden overschreven)' : ' (worden overgeslagen; gebruik --overwrite om ze te vervangen)') : ''}.`);
    if (differ.length) console.log('  Anders:', differ.slice(0, 10).map(d => d.path).join(', ') + (differ.length > 10 ? ' …' : ''));
    if (dry) { console.log('Proefdraai (--dry-run): er is niets geschreven.'); return; }
    if (!toWrite.length) { console.log('Niets te schrijven.'); return; }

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
    console.log(`Klaar: ${toWrite.length} documenten geschreven.`);
  } finally { await pool.end(); }
}

main().catch(e => { console.error('Import mislukt:', e.message); process.exit(1); });
