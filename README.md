# Wett-Runs

Öffentliche Übersicht über ein Sportwetten-Experiment: drei Runs à 4 € bei Tipico, Mindestquote 2,00 pro Schein, voller Einsatz pro Schritt.

**App:** https://ducherold1299.github.io/wett-runs/ (passwortgeschützt)

## Passwortschutz

Datenbank und alle Daten der Seite liegen nur verschlüsselt im Repository (AES-256-GCM, Schlüssel per PBKDF2-SHA256 mit 600.000 Runden aus dem Passwort; Salt in `docs/data/keyinfo.json`). Die Seite entschlüsselt sie im Browser. Lesbar sind ohne Passwort nur der Programmcode und diese Beschreibung. Das Passwort steht als Secret `SITE_PASSWORD` unter *Settings → Secrets and variables → Actions*.

Daten von Hand ändern:

Passwort wechseln: `OLD_SITE_PASSWORD='alt' SITE_PASSWORD='neu' python scripts/crypt.py rekey`, committen und das Secret anpassen.

```bash
export SITE_PASSWORD='…'
python scripts/crypt.py dec docs/data/runs.json.enc /tmp/runs.json   # bearbeiten
python scripts/crypt.py enc /tmp/runs.json docs/data/runs.json.enc
```

## Aufbau

| Teil | Ort | Wer pflegt |
|---|---|---|
| Datenbank (SQLite) | `data/wetten.sqlite.enc` | GitHub Action, täglich |
| Prognosen, Kandidaten, Modellgüte | `docs/data/*.json.enc` | GitHub Action, täglich |
| Runs (Stand, Historie) | `docs/data/runs.json.enc` | von Hand |
| Wettscheine mit Tipico-Quoten | `docs/data/slips.json.enc` | von Hand |
| Claude-Recherche (Ausfälle, Aufstellungen) | `docs/data/research.json.enc` | geplante Claude-Aufgabe, täglich, siehe RESEARCH.md |
| App | `docs/index.html`, `app.js`, `style.css` | – |

Die Action `.github/workflows/update.yml` läuft fünfmal täglich (04:17, 09:17, 13:17, 17:17 und 21:17 UTC; GitHub startet geplante Läufe oft verspätet), bricht bei zu wenigen Daten ab, committet nur bei inhaltlichen Änderungen und legt bei Fehlern ein Issue an. Optional lädt sie Tipico-Quoten über The Odds API (Secret `ODDS_API_KEY`) und Elo-Werte von clubelo.com und lässt sich unter *Actions → Tägliches Daten-Update → Run workflow* auch von Hand starten. Sie lädt Ergebnisse, xG, Schüsse und Durchschnittsquoten von [football-data.co.uk](https://www.football-data.co.uk) für 17 Ligen: England (1–3), Schottland, Deutschland (1–2), Spanien (1–2), Italien (1–2), Frankreich (1–2), Niederlande, Belgien, Portugal, Türkei, Griechenland. Europapokale sind dort nicht enthalten.

**Tipico-Quoten werden nicht automatisch geladen.** Sie stehen nur in `slips.json.enc`, mit Prüfzeitpunkt.

## Datenbank

Tabellen: `matches` (Ergebnisse, xG, Schüsse, Ecken, Marktquoten), `fixtures` (kommende Spiele mit Quoten), `predictions` (Prognosen mit Erstellungszeit, bleiben erhalten), `update_log`.

```bash
python scripts/crypt.py dec data/wetten.sqlite.enc data/wetten.sqlite
sqlite3 data/wetten.sqlite "SELECT date, home, away, hg, ag, hxg, axg FROM matches ORDER BY date DESC LIMIT 10;"
```

## Modell

Angriffs- und Abwehrstärke je Team aus 60 % xG und 40 % Toren, zeitlich gewichtet (Halbwertszeit 120 Tage) und Richtung Ligaschnitt geschrumpft. Poisson-Verteilung mit Dixon-Coles-Korrektur. Die angezeigte Prognose mischt 65 % margenbereinigte Marktquote mit 35 % Modell. Der Tab *Modellgüte* zeigt einen ehrlichen Rückblick gegen den Markt.

Nicht im Modell: Verletzungen, Sperren, Aufstellungen, Rotation. Die prüft die tägliche Claude-Recherche (u. a. auf Sofascore und FotMob), und sie müssen vor jeder Wette noch einmal geprüft werden.

## Lokal ausführen

```bash
python scripts/update.py          # Update braucht nur die Standardbibliothek, crypt.py braucht `cryptography`
python -m http.server -d docs     # dann http://localhost:8000
```

Keine Wettberatung. Wetten haben einen negativen Erwartungswert. Hilfe: [check-dein-spiel.de](https://www.check-dein-spiel.de). 18+.

## Eingaben in der App

Runs (Wette eintragen, gewonnen/verloren, Kontostand), Wettscheine (aus „Schein bauen“ speichern, Status, Schlussquoten) und Notizen lassen sich direkt auf der Seite eintragen. Die Seite verschlüsselt sie im Browser mit demselben Schlüssel und schreibt sie über die GitHub-API nach `docs/data/runs.json.enc`, `slips.json.enc` und `notes.json.enc`. Dafür braucht jedes Gerät einmal einen Fine-grained Token (nur Repository wett-runs, „Contents: Read and write“), der unter *Info* eingetragen wird. Er liegt nur verschlüsselt im Browser und wird beim Abmelden gelöscht.
