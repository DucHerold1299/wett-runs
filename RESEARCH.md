# Tägliche Claude-Recherche

Läuft jeden Morgen nach dem Daten-Update und schreibt `docs/data/research.json.enc`.

Alle Daten sind verschlüsselt (Format v2: Schlüssel aus `docs/data/keyinfo.json` + Passwort). Das Passwort steht nicht im Repository, sondern im Auftrag der geplanten Aufgabe; es wird als `SITE_PASSWORD` gesetzt. Nötig: `pip install cryptography`.

## Ablauf

1. `git pull`, dann `python scripts/crypt.py dec docs/data/predictions.json.enc /tmp/predictions.json` (ebenso `slips.json.enc`) und lesen.
2. Kandidaten wählen: Spiele der nächsten 4 Tage, bei denen `agreement.level` nicht `uneinig` ist und
   die entweder einen Eintrag in `picks2` mit Prognose ≥ 45 % haben oder deren Favorit laut `blend` ≥ 60 % liegt
   (Kombi-Baustein). Höchstens 12 Spiele, die mit der höchsten Prognose zuerst. Spiele aus `docs/data/slips.json` immer mit aufnehmen.
3. Für jedes Spiel zuerst die Spielseiten auf **Sofascore** (sofascore.com) und **FotMob** (fotmob.com) öffnen und auswerten:
   voraussichtliche/bestätigte Aufstellung, fehlende Spieler (verletzt/gesperrt), Form, Spielerbewertungen, direkte Duelle.
   Beide Seiten nur lesen, keine automatisierten Massenabrufe. Danach mit Websuche aus weiteren aktuellen, überprüfbaren Quellen ergänzen und prüfen:
   Verletzungen, Sperren, bestätigte oder voraussichtliche Aufstellungen, Spielplanbelastung (Europapokal, Pokal, Reisen),
   Trainerwechsel, Motivation/Tabellenlage, Wetter nur wenn relevant.
   Bestätigte Informationen von Vermutungen trennen ("bestätigt:" / "laut Bericht:").
4. Eine eigene Einschätzung abgeben, unabhängig von den drei Statistik-Testern, und nicht einfach aus der Quote abgeleitet.
5. `/tmp/research.json` komplett neu schreiben, mit `python scripts/crypt.py enc /tmp/research.json docs/data/research.json.enc` verschlüsseln, nur die `.enc`-Datei committen (`Recherche JJJJ-MM-TT`) und pushen; scheitert der Push, `git pull --rebase -X theirs origin main` und bis zu 3-mal erneut versuchen. Nie Klartext-JSON committen.

Nie Tipico-Quoten erfinden. Nie ein Konto benutzen oder eine Wette platzieren.

## Format

```json
{
  "updatedAt": "2026-12-11T07:00:00Z",
  "items": [
    {
      "key": "I1|2026-12-13|Inter|Torino",
      "match": "Inter – Torino",
      "verdict": "Sieg Inter",
      "prob": 0.68,
      "confidence": "mittel",
      "agreesWithTesters": true,
      "reason": "2 bis 4 Sätze: wichtigste Argumente und Gegenargumente.",
      "absences": "bestätigt: … / laut Bericht: …",
      "checkedAt": "11.12.2026, 08:05",
      "sources": ["https://www.sofascore.com/…", "https://www.fotmob.com/…", "https://…"]
    }
  ]
}
```

`key` ist `league|date|home|away` genau wie in `predictions.json` (Teamnamen von football-data.co.uk).
