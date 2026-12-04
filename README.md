# David's Bar & restaurant — inkoopbudget

Inkoopbudget en besteladvies. Draait op **Scalingo** (Node/Express + Scalingo PostgreSQL), code op **GitHub**. Supabase en Netlify zijn niet meer nodig.

## Hoe het werkt

- `public/index.html`: de app (interface en rekenlogica ongewijzigd t.o.v. de Supabase-versie; alleen de opslaglaag is vervangen).
- `server.js`: serveert de app en de API.
  - `GET /api/docs`: alle documenten (iedereen mag lezen, net als voorheen).
  - `PUT /api/docs/<pad>`: opslaan. Paden onder `bestellingen/`, `voorraad/` en `adviezen/` mag iedereen schrijven; al het andere alleen met de pincode.
  - `DELETE /api/docs/<pad>`: verwijderen. `bestellingen/` mag iedereen; de rest alleen met pincode.
  - `POST /api/check-pin`: pincode controleren voor Beheer. Na 8 foute pogingen in 15 minuten wordt dat IP-adres 15 minuten geblokkeerd.
  - `GET /api/events`: live-updates (server-sent events). Elke wijziging in de tabel `docs` geeft via een PostgreSQL-trigger (`LISTEN/NOTIFY`) een melding, ook als je met meerdere containers draait of via het importscript schrijft.
- `db.js`: databaseverbinding en tabel. De tabel `docs` wordt bij het starten automatisch aangemaakt.
- `scripts/import-supabase-csv.js`: zet een CSV-export van de Supabase-tabel `docs` over.

## Omgevingsvariabelen

| Variabele | Waarde |
|---|---|
| `ADMIN_PIN` | De pincode voor Beheer. Zonder deze variabele is Beheer uitgeschakeld. |
| `SCALINGO_POSTGRESQL_URL` | Zet Scalingo zelf zodra je de PostgreSQL-add-on toevoegt. Lokaal gebruik je `DATABASE_URL`. |

## Eerste keer op Scalingo

1. Maak een app op Scalingo en koppel de GitHub-repository (Deploy › GitHub, met automatische deploy op `main`).
2. Voeg de add-on **PostgreSQL** toe.
3. Zet bij Environment de variabele `ADMIN_PIN`.
4. Deploy. Controleer `https://<jouw-app>.osc-fr1.scalingo.io/healthz`; daar hoort `{"ok":true}` te staan.

## Gegevens uit Supabase overzetten

1. In Supabase: Table Editor › `docs` › Export › **Export table as CSV**. Zet dit bestand **niet** in GitHub (`.gitignore` sluit `*.csv` uit).
2. Eerst een proefdraai, dan echt:

   ```
   scalingo --app <jouw-app> run --file ./docs_rows.csv "node scripts/import-supabase-csv.js /tmp/uploads/docs_rows.csv --dry-run"
   scalingo --app <jouw-app> run --file ./docs_rows.csv "node scripts/import-supabase-csv.js /tmp/uploads/docs_rows.csv"
   ```

   Het script voegt standaard alleen paden toe die nog niet bestaan. Bestaat een pad al met andere inhoud, dan meldt het dat en slaat het over; met `--overwrite` vervang je die alsnog. Alles gaat in één transactie: bij een onleesbare regel wordt niets geschreven.
3. Doe dit vóórdat medewerkers de nieuwe link gebruiken, en laat in Supabase niemand meer invoeren tussen export en import.

## Lokaal draaien

```
npm install
DATABASE_URL=postgres://postgres@localhost:5432/inkoop ADMIN_PIN=1234 npm start
```

Open daarna http://localhost:3000.
