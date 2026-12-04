'use strict';
/* Gedeelde databaseverbinding voor server.js en het importscript. */
const { Pool } = require('pg');

/* Scalingo zet de verbinding in SCALINGO_POSTGRESQL_URL (en meestal ook DATABASE_URL). */
function databaseUrl() {
  const u = process.env.DATABASE_URL || process.env.SCALINGO_POSTGRESQL_URL;
  if (!u) throw new Error('DATABASE_URL (of SCALINGO_POSTGRESQL_URL) is niet ingesteld.');
  return u;
}

/* sslmode uit de URL halen en zelf bepalen: nieuwere versies van pg behandelen
   sslmode=prefer/require als volledige certificaatcontrole, en dat faalt op
   databases met een eigen certificaat. Lokaal (localhost, socket) zonder TLS. */
function poolConfig() {
  const raw = databaseUrl();
  const url = new URL(raw);
  const mode = (url.searchParams.get('sslmode') || process.env.PGSSLMODE || '').toLowerCase();
  url.searchParams.delete('sslmode');
  const host = url.hostname;
  const local = !host || host === 'localhost' || host === '127.0.0.1' || url.searchParams.has('host');
  let ssl = false;
  if (mode === 'verify-full') ssl = { rejectUnauthorized: true };
  else if (mode !== 'disable' && !local) ssl = { rejectUnauthorized: false };
  return { connectionString: url.toString(), ssl, max: 10 };
}

/* Zelfde tabel als in Supabase: één rij per document, pad als sleutel, inhoud als JSON.
   De trigger stuurt bij elke wijziging een NOTIFY, zodat alle servercontainers (en ook
   wijzigingen via het importscript of psql) live bij de browsers aankomen. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  path       text PRIMARY KEY,
  data       jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION docs_notify() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('docs_changed', json_build_object('op','del','path',OLD.path)::text);
    RETURN OLD;
  END IF;
  PERFORM pg_notify('docs_changed', json_build_object('op','set','path',NEW.path)::text);
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS docs_notify_trg ON docs;
CREATE TRIGGER docs_notify_trg AFTER INSERT OR UPDATE OR DELETE ON docs
  FOR EACH ROW EXECUTE FUNCTION docs_notify();
`;

async function ensureSchema(pool) {
  /* advisory lock: twee containers die tegelijk starten zitten elkaar niet in de weg */
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(48151623)');
    await c.query(SCHEMA);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

module.exports = { Pool, poolConfig, ensureSchema };
