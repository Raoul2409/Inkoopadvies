#!/usr/bin/env node
'use strict';
/* Importeert een CSV-export van de Supabase-tabel `docs` (kolommen path, data, updated_at)
   in de PostgreSQL-database van Scalingo. Dezelfde import zit ook in Beheer › Import.

   Gebruik:
     node scripts/import-supabase-csv.js docs_rows.csv              alleen nieuwe paden toevoegen
     node scripts/import-supabase-csv.js docs_rows.csv --dry-run    alleen controleren, niets schrijven
     node scripts/import-supabase-csv.js docs_rows.csv --overwrite  ook bestaande paden overschrijven

   Alles gaat in één transactie: bij één onleesbare regel wordt er niets geschreven. */
const fs = require('fs');
const { Pool, poolConfig, ensureSchema } = require('../db');
const { analyseCsv, importDocs } = require('../lib/import-docs');

async function main() {
  const args = process.argv.slice(2);
  const file = args.find(a => !a.startsWith('--'));
  const dry = args.includes('--dry-run'), overwrite = args.includes('--overwrite');
  if (!file) { console.error('Gebruik: node scripts/import-supabase-csv.js <bestand.csv> [--dry-run] [--overwrite]'); process.exit(2); }

  const { docs, errors, byPrefix } = analyseCsv(fs.readFileSync(file, 'utf8'));
  if (errors.length) {
    console.error(`${errors.length} fout(en), er is niets geïmporteerd:`);
    errors.slice(0, 20).forEach(e => console.error('  - ' + e));
    if (errors.length > 20) console.error(`  … en nog ${errors.length - 20}`);
    process.exit(1);
  }
  console.log(`${docs.length} documenten gelezen:`, Object.entries(byPrefix).map(([k, v]) => `${k} ${v}`).join(', '));

  const pool = new Pool(poolConfig());
  try {
    await ensureSchema(pool);
    const r = await importDocs(pool, docs, { dry: true, overwrite });
    console.log(`Nieuw: ${r.fresh}. Al aanwezig en gelijk: ${r.same}. Al aanwezig maar anders: ${r.differ.length}${r.differ.length ? (overwrite ? ' (worden overschreven)' : ' (worden overgeslagen; gebruik --overwrite om ze te vervangen)') : ''}.`);
    if (r.differ.length) console.log('  Anders:', r.differ.slice(0, 10).join(', ') + (r.differ.length > 10 ? ' …' : ''));
    if (dry) { console.log('Proefdraai (--dry-run): er is niets geschreven.'); return; }
    const w = await importDocs(pool, docs, { dry: false, overwrite });
    console.log(w.written ? `Klaar: ${w.written} documenten geschreven.` : 'Niets te schrijven.');
  } finally { await pool.end(); }
}

main().catch(e => { console.error('Import mislukt:', e.message); process.exit(1); });
