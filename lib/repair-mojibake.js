'use strict';
/* Herstel van verminkte tekens ("CafÃ©" in plaats van "Café").
   Dat ontstaat als een UTF-8-bestand als Windows-1252 wordt gelezen, bijvoorbeeld een kassa-CSV
   die in Excel is geopend en als .xlsx opgeslagen. De import in de app herstelt dit voortaan zelf;
   repairDocs() repareert eenmalig wat al in de database staat. Draait bij elke start, maar doet
   alleen iets als er nog verminkte tekst gevonden wordt. */

const MOJI = /[Â-ô][\u0080-¿Œ-™]/;
const CP1252 = { 0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94,
  0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f };
const utf8 = new TextDecoder('utf-8', { fatal: true });

function fixText(s) {
  if (typeof s !== 'string' || !MOJI.test(s)) return s;
  const bytes = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 0x100) bytes.push(c);
    else if (CP1252[c] != null) bytes.push(CP1252[c]);
    else return s;
  }
  try { return utf8.decode(Uint8Array.from(bytes)); } catch (e) { return s; }
}

/* dezelfde vestigingsnamen als locLabel() in de app */
const normV = s => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
function locLabel(name) { const n = normV(name); if (!n) return name; if (n.includes('deli')) return 'Deli'; if (n.includes('cafe')) return 'Café'; return String(name).trim(); }
/* alleen namen die verminkt waren krijgen een nieuw label; 'Catering' e.d. blijven zoals ze zijn */
function fixLoc(loc) { const f = fixText(loc); return f === loc ? loc : locLabel(f); }
const r3 = x => Math.round(x * 1000) / 1000;

function repairOmzet(d) {
  if (!d || !Array.isArray(d.locs) || !d.r) return null;
  const mapped = d.locs.map(fixLoc);
  if (mapped.every((l, i) => l === d.locs[i])) return null;
  const locs = [], idx = mapped.map(l => { let i = locs.indexOf(l); if (i < 0) { locs.push(l); i = locs.length - 1; } return i; });
  const r = {};
  for (const rid in d.r) { const a = d.r[rid].slice(); for (let i = 0; i + 2 < a.length; i += 3) a[i] = idx[a[i]] != null ? idx[a[i]] : a[i]; r[rid] = a; }
  return { ...d, locs, r };
}

function repairVerkoop(d) {
  if (!d || !d.days) return null;
  let changed = false; const days = {};
  for (const day in d.days) {
    const L = {};
    for (const loc in d.days[day]) {
      const l2 = fixLoc(loc); if (l2 !== loc) changed = true;
      const P = L[l2] || (L[l2] = {});
      for (const nm in d.days[day][loc]) {
        const n2 = fixText(nm); if (n2 !== nm) changed = true;
        P[n2] = r3((P[n2] || 0) + d.days[day][loc][nm]);
      }
    }
    days[day] = L;
  }
  return changed ? { ...d, days } : null;
}

function repairImports(d) {
  if (!d || !Array.isArray(d.list)) return null;
  let changed = false;
  const list = d.list.map(x => {
    if (!x || !x.byLoc) return x;
    const b = {};
    for (const k in x.byLoc) { const k2 = fixLoc(k); if (k2 !== k) changed = true; b[k2] = (b[k2] || 0) + x.byLoc[k]; }
    return { ...x, byLoc: b };
  });
  return changed ? { ...d, list } : null;
}

async function repairDocs(pool, log = console.log) {
  const c = await pool.connect();
  const fixed = [];
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(48151624)');
    const { rows } = await c.query(
      `SELECT path, data FROM docs WHERE (path LIKE 'omzet/%' OR path LIKE 'verkoop/%' OR path = 'cfg/imports') AND data::text ~ '[\\u00c2-\\u00f4][\\u0080-\\u00bf\\u0152-\\u2122]'`);
    for (const { path, data } of rows) {
      const nd = path.startsWith('omzet/') ? repairOmzet(data) : path.startsWith('verkoop/') ? repairVerkoop(data) : repairImports(data);
      if (!nd) continue;
      await c.query('UPDATE docs SET data = $2::jsonb, updated_at = now() WHERE path = $1', [path, JSON.stringify(nd)]);
      fixed.push(path);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  if (fixed.length) log('[herstel] verminkte tekens hersteld in: ' + fixed.join(', '));
  return fixed;
}

module.exports = { fixText, repairDocs, repairOmzet, repairVerkoop, repairImports };
