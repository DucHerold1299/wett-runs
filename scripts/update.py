#!/usr/bin/env python3
"""Tägliches Update: lädt Ergebnisse, xG, Eröffnungs- und Schlussquoten von football-data.co.uk,
optional Club-Elo-Werte und Tipico-Quoten (The Odds API), schreibt alles in die SQLite-Datenbank
data/wetten.sqlite, berechnet Prognosen und exportiert JSON-Dateien für die App unter docs/data/.

Grundsatz nach dem Backtest: Die margenbereinigte Marktquote ist die beste Wahrscheinlichkeit.
Eigenes Modell und Tester sind Zusatzinformationen und gehen nicht in die Wahrscheinlichkeit ein.

Aufruf: python scripts/update.py [--offline DIR]
Nur Python-Standardbibliothek.
"""
import csv
import difflib
import io
import itertools
import json
import math
import os
import re
import sqlite3
import sys
import unicodedata
import urllib.parse
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(ROOT, "data", "wetten.sqlite")
OUT = os.path.join(ROOT, "docs", "data")
BASE = "https://www.football-data.co.uk"

# Liga-Code football-data -> (Name, Club-Elo-Land, The-Odds-API-Sport)
LEAGUES = {
    "E0": ("Premier League", "ENG", "soccer_epl"),
    "E1": ("Championship", "ENG", "soccer_efl_champ"),
    "E2": ("League One", "ENG", "soccer_england_league1"),
    "SC0": ("Scottish Premiership", "SCO", "soccer_spl"),
    "D1": ("Bundesliga", "GER", "soccer_germany_bundesliga"),
    "D2": ("2. Bundesliga", "GER", "soccer_germany_bundesliga2"),
    "SP1": ("LaLiga", "ESP", "soccer_spain_la_liga"),
    "SP2": ("LaLiga 2", "ESP", "soccer_spain_segunda_division"),
    "I1": ("Serie A", "ITA", "soccer_italy_serie_a"),
    "I2": ("Serie B", "ITA", "soccer_italy_serie_b"),
    "F1": ("Ligue 1", "FRA", "soccer_france_ligue_one"),
    "F2": ("Ligue 2", "FRA", "soccer_france_ligue_two"),
    "N1": ("Eredivisie", "NED", "soccer_netherlands_eredivisie"),
    "B1": ("Jupiler Pro League", "BEL", "soccer_belgium_first_div"),
    "P1": ("Primeira Liga", "POR", "soccer_portugal_primeira_liga"),
    "T1": ("Süper Lig", "TUR", "soccer_turkey_super_league"),
    "G1": ("Super League Griechenland", "GRE", "soccer_greece_super_league"),
}
LNAME = {k: v[0] for k, v in LEAGUES.items()}
# The Odds API: 500 Credits/Monat gratis. Ein Abruf (1 Markt, 1 Region) = 1 Credit.
# Deshalb höchstens einmal täglich (erster Lauf mit Spielen) und nur für diese Ligen: 12 × 30 = 360 Credits/Monat.
ODDS_API_LEAGUES = ["E0", "E1", "D1", "D2", "SP1", "I1", "F1", "N1", "P1", "B1", "T1", "SC0"]

HALF_LIFE_DAYS = 120
PRIOR_GAMES = 2           # vorher 6: Modell war unterkonfident (74 % vorhergesagt, 90 % getroffen)
XG_WEIGHT = 0.6
RHO = -0.08
MIN_SLIP_ODDS = 2.00
TESTER_WEIGHTS = {"xg": 0.4, "elo": 0.4, "form": 0.2}   # Form-Tester war im Backtest am schwächsten
TIPICO_MAX_PAYOUT = 100_000                              # laut Sekundärquellen, in AGB prüfen
MIN_MATCHES_TOTAL = 1000                                 # Plausibilitätsgrenze


# ================================================================ Hilfen
def season_codes(today):
    start = today.year if today.month >= 7 else today.year - 1
    return [f"{(start - 1) % 100:02d}{start % 100:02d}", f"{start % 100:02d}{(start + 1) % 100:02d}"]


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": "wett-runs-updater/2.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8-sig", errors="replace"), dict(r.headers)


def load_csv(name, offline, log):
    if offline:
        p = os.path.join(offline, name.replace("/", "_"))
        if not os.path.exists(p):
            return None
        return open(p, encoding="utf-8-sig", errors="replace").read()
    try:
        text, _ = fetch(f"{BASE}/{name}")
    except Exception as e:  # noqa: BLE001
        log.append(f"Download fehlgeschlagen: {name}: {e}")
        return None
    head = text[:300]
    if "Div" not in head or "HomeTeam" not in head:
        log.append(f"Keine gültige CSV (vermutlich Fehlerseite): {name}")
        return None
    return text


def num(v):
    try:
        return float(v) if v not in (None, "") else None
    except ValueError:
        return None


def parse_date(s):
    for fmt in ("%d/%m/%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(s.strip(), fmt).date()
        except ValueError:
            pass
    return None


def rows(text):
    return list(csv.DictReader(io.StringIO(text)))


def norm_team(s):
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[^a-z0-9 ]", " ", s)
    drop = {"fc", "cf", "ac", "afc", "sc", "ss", "as", "us", "sv", "vfb", "vfl", "tsg", "fk", "sk", "cd", "ud",
            "rc", "rcd", "club", "calcio", "de", "the", "and", "1", "04", "05", "1899", "1846", "1907", "1909", "07"}
    return " ".join(w for w in s.split() if w not in drop)


def name_score(a, b):
    a, b = norm_team(a), norm_team(b)
    if not a or not b:
        return 0.0
    if a == b or a in b or b in a:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()


# ================================================================ Datenbank
SCHEMA = """
CREATE TABLE IF NOT EXISTS matches (
  league TEXT, season TEXT, date TEXT, time_uk TEXT, home TEXT, away TEXT,
  hg INTEGER, ag INTEGER, hxg REAL, axg REAL, hs INTEGER, as_ INTEGER,
  hst INTEGER, ast INTEGER, hc INTEGER, ac INTEGER, referee TEXT,
  avg_h REAL, avg_d REAL, avg_a REAL, avg_o25 REAL, avg_u25 REAL,
  PRIMARY KEY (league, date, home, away)
);
CREATE TABLE IF NOT EXISTS fixtures (
  league TEXT, date TEXT, time_uk TEXT, home TEXT, away TEXT, referee TEXT,
  avg_h REAL, avg_d REAL, avg_a REAL, max_h REAL, max_d REAL, max_a REAL,
  avg_o25 REAL, avg_u25 REAL, fetched_at TEXT,
  PRIMARY KEY (league, date, home, away)
);
CREATE TABLE IF NOT EXISTS predictions (
  league TEXT, date TEXT, home TEXT, away TEXT, created_at TEXT,
  lam_h REAL, lam_a REAL,
  model_h REAL, model_d REAL, model_a REAL, model_o25 REAL, model_btts REAL,
  market_h REAL, market_d REAL, market_a REAL, market_o25 REAL,
  blend_h REAL, blend_d REAL, blend_a REAL, blend_o25 REAL,
  PRIMARY KEY (league, date, home, away)
);
CREATE TABLE IF NOT EXISTS tester_estimates (
  league TEXT, date TEXT, home TEXT, away TEXT, created_at TEXT, testers_json TEXT,
  PRIMARY KEY (league, date, home, away)
);
CREATE TABLE IF NOT EXISTS tipico_odds (
  league TEXT, date TEXT, home TEXT, away TEXT, odds_h REAL, odds_d REAL, odds_a REAL,
  bookmaker_update TEXT, fetched_at TEXT,
  PRIMARY KEY (league, date, home, away, fetched_at)
);
CREATE TABLE IF NOT EXISTS update_log (
  run_at TEXT, matches INTEGER, fixtures INTEGER, note TEXT
);
"""
NEW_MATCH_COLS = ["avgc_h", "avgc_d", "avgc_a", "avgc_o25", "avgc_u25", "bfec_h", "bfec_d", "bfec_a"]
MATCH_COLS = ["league", "season", "date", "time_uk", "home", "away", "hg", "ag", "hxg", "axg", "hs", "as_",
              "hst", "ast", "hc", "ac", "referee", "avg_h", "avg_d", "avg_a", "avg_o25", "avg_u25"] + NEW_MATCH_COLS


def migrate(con):
    con.executescript(SCHEMA)
    have = {r[1] for r in con.execute("PRAGMA table_info(matches)")}
    for c in NEW_MATCH_COLS:
        if c not in have:
            con.execute(f"ALTER TABLE matches ADD COLUMN {c} REAL")


def upsert_matches(con, matches):
    keys = ("league", "date", "home", "away")
    upd = ", ".join(f"{c}=COALESCE(excluded.{c}, matches.{c})" for c in MATCH_COLS if c not in keys)
    con.executemany(
        f"INSERT INTO matches ({','.join(MATCH_COLS)}) VALUES ({','.join('?' * len(MATCH_COLS))}) "
        f"ON CONFLICT(league, date, home, away) DO UPDATE SET {upd}", matches)


def upsert_fixtures(con, fixtures, now, today):
    # Fixtures nicht komplett löschen: nur vergangene und bereits gespielte entfernen
    con.execute("DELETE FROM fixtures WHERE date < ?", (today.isoformat(),))
    con.execute("DELETE FROM fixtures WHERE EXISTS (SELECT 1 FROM matches m WHERE m.league=fixtures.league "
                "AND m.date=fixtures.date AND m.home=fixtures.home AND m.away=fixtures.away)")
    con.executemany("INSERT OR REPLACE INTO fixtures VALUES (" + ",".join("?" * 15) + ")",
                    [f + (now,) for f in fixtures])


# ================================================================ Wahrscheinlichkeiten
def poisson(k, lam):
    return math.exp(-lam) * lam ** k / math.factorial(k)


def dc_tau(x, y, lh, la, rho):
    if x == 0 and y == 0:
        return 1 - lh * la * rho
    if x == 0 and y == 1:
        return 1 + lh * rho
    if x == 1 and y == 0:
        return 1 + la * rho
    if x == 1 and y == 1:
        return 1 - rho
    return 1.0


def outcome_probs(lh, la, maxg=10):
    acc = dict(h=0.0, d=0.0, a=0.0, o25=0.0, btts=0.0)
    tot = 0.0
    best = (0, 0, -1.0)
    for x in range(maxg + 1):
        px = poisson(x, lh)
        for y in range(maxg + 1):
            p = px * poisson(y, la) * dc_tau(x, y, lh, la, RHO)
            tot += p
            acc["h" if x > y else ("d" if x == y else "a")] += p
            if x + y > 2:
                acc["o25"] += p
            if x and y:
                acc["btts"] += p
            if p > best[2]:
                best = (x, y, p)
    out = {k: v / tot for k, v in acc.items()}
    out["score"] = f"{best[0]}:{best[1]}"
    return out


def devig(*odds):
    """Power-Methode: findet k mit sum((1/o)^k) = 1. Korrigiert den Favoriten-Außenseiter-Effekt
    besser als die proportionale Methode."""
    if any(o is None or o <= 1 for o in odds):
        return None
    inv = [1 / o for o in odds]
    if sum(inv) <= 1:
        s = sum(inv)
        return [x / s for x in inv]
    lo, hi = 1.0, 3.0
    for _ in range(60):
        k = (lo + hi) / 2
        if sum(x ** k for x in inv) > 1:
            lo = k
        else:
            hi = k
    p = [x ** ((lo + hi) / 2) for x in inv]
    s = sum(p)
    return [x / s for x in p]


def overround(*odds):
    if any(o is None or o <= 1 for o in odds):
        return None
    return sum(1 / o for o in odds) - 1


# ================================================================ Tester 1: xG-Modell
def team_strengths(hist, ref_date):
    def val(goals, xg):
        return goals if xg is None else XG_WEIGHT * xg + (1 - XG_WEIGHT) * goals
    w_sum = hg_sum = ag_sum = 0.0
    teams = {}
    for d, h, a, hg, ag, hxg, axg in hist:
        age = (ref_date - d).days
        if age < 0:
            continue
        w = 0.5 ** (age / HALF_LIFE_DAYS)
        vh, va = val(hg, hxg), val(ag, axg)
        w_sum += w; hg_sum += w * vh; ag_sum += w * va
        for t in (h, a):
            teams.setdefault(t, dict(w=0.0, gf=0.0, ga=0.0, n=0))
        teams[h]["w"] += w; teams[h]["gf"] += w * vh; teams[h]["ga"] += w * va; teams[h]["n"] += 1
        teams[a]["w"] += w; teams[a]["gf"] += w * va; teams[a]["ga"] += w * vh; teams[a]["n"] += 1
    if w_sum == 0:
        return None
    avg_h, avg_a = hg_sum / w_sum, ag_sum / w_sum
    avg = (avg_h + avg_a) / 2
    out = {t: dict(att=(s["gf"] + PRIOR_GAMES * avg) / ((s["w"] + PRIOR_GAMES) * avg),
                   dfn=(s["ga"] + PRIOR_GAMES * avg) / ((s["w"] + PRIOR_GAMES) * avg), n=s["n"])
           for t, s in teams.items()}
    return dict(avg_h=avg_h, avg_a=avg_a, teams=out)


def predict(st, home, away):
    if not st or home not in st["teams"] or away not in st["teams"]:
        return None
    th, ta = st["teams"][home], st["teams"][away]
    return st["avg_h"] * th["att"] * ta["dfn"], st["avg_a"] * ta["att"] * th["dfn"]


def de(x, d=1):
    return f"{x:.{d}f}".replace(".", ",")


def p_(x):
    return f"{x * 100:.0f} %"


def tendency(p):
    k = max(("h", "d", "a"), key=lambda k: p[k])
    return {"h": "1", "d": "X", "a": "2"}[k], p[k]


def recent_avgs(hist, team, n=10):
    gf = ga = xf = xa = 0.0
    k = kx = 0
    for d, h, a, hg, ag, hxg, axg in reversed(hist):
        if team not in (h, a):
            continue
        home = team == h
        gf += hg if home else ag
        ga += ag if home else hg
        if hxg is not None and axg is not None:
            xf += hxg if home else axg
            xa += axg if home else hxg
            kx += 1
        k += 1
        if k == n:
            break
    return dict(n=k, gf=gf / k if k else 0, ga=ga / k if k else 0,
                xgf=xf / kx if kx >= 3 else None, xga=xa / kx if kx >= 3 else None)


def tester_xg(hist, st, h, a, lam):
    m = outcome_probs(*lam)
    rh, ra = recent_avgs(hist, h), recent_avgs(hist, a)
    avg = (st["avg_h"] + st["avg_a"]) / 2
    code, pr = tendency(m)

    def line(team, r):
        if r["xgf"] is not None:
            return f"{team}: {de(r['xgf'], 2)} xG erzeugt, {de(r['xga'], 2)} xG zugelassen pro Spiel (letzte {r['n']})"
        return f"{team}: {de(r['gf'], 2)} Tore erzielt, {de(r['ga'], 2)} kassiert pro Spiel (letzte {r['n']}, keine xG-Daten)"
    reason = (f"{line(h, rh)}. {line(a, ra)}. Ligaschnitt {de(avg, 2)} Tore pro Team. "
              f"Erwartete Tore {de(lam[0], 2)} : {de(lam[1], 2)}, wahrscheinlichstes Ergebnis {m['score']}. "
              f"Tendenz {code} mit {p_(pr)}, Über 2,5 Tore {p_(m['o25'])}.")
    return dict(id="xg", name="Tester 1 · xG-Modell", h=m["h"], d=m["d"], a=m["a"], o25=m["o25"],
                btts=m["btts"], score=m["score"], reason=reason)


# ================================================================ Tester 2: Elo (Club Elo, sonst eigenes)
ELO_K, ELO_HOME = 20, 60


def elo_ratings(hist):
    r = {}
    for d, h, a, hg, ag, _, _ in hist:
        rh, ra = r.get(h, 1500.0), r.get(a, 1500.0)
        we = 1 / (1 + 10 ** (-(rh + ELO_HOME - ra) / 400))
        res = 1.0 if hg > ag else (0.5 if hg == ag else 0.0)
        gd = abs(hg - ag)
        mult = 1 if gd <= 1 else (1.5 if gd == 2 else (11 + gd) / 8)
        delta = ELO_K * mult * (res - we)
        r[h], r[a] = rh + delta, ra - delta
    return r


def elo_probs(rh, ra):
    diff = rh + ELO_HOME - ra
    we = 1 / (1 + 10 ** (-diff / 400))
    pd = max(0.12, 0.29 - 0.2 * ((we - 0.5) * 2) ** 2)
    ph, pa = max(0.02, we - pd / 2), max(0.02, 1 - we - pd / 2)
    s = ph + pd + pa
    return dict(h=ph / s, d=pd / s, a=pa / s), we, diff


def load_clubelo(today, offline, log):
    if offline:
        return {}
    text, err = None, None
    for attempt in range(3):
        try:
            text, _ = fetch(f"http://api.clubelo.com/{today.isoformat()}", timeout=60)
            break
        except Exception as e:  # noqa: BLE001
            err = e
            time.sleep(10 * (attempt + 1))
    if text is None:
        log.append(f"Club Elo nicht erreichbar (3 Versuche), eigenes Elo genutzt: {err}")
        return {}
    out = {}
    for r in rows(text):
        try:
            out.setdefault(r["Country"], []).append((r["Club"], float(r["Elo"])))
        except (KeyError, ValueError):
            continue
    if not out:
        log.append("Club Elo lieferte keine Daten.")
    return out


def clubelo_lookup(ce, country, team, cache):
    key = (country, team)
    if key not in cache:
        best = max(ce.get(country, []), key=lambda c: name_score(team, c[0]), default=None)
        cache[key] = best if best and name_score(team, best[0]) >= 0.8 else None
    return cache[key]


def tester_elo(own, ce, country, h, a, cache):
    ch, ca = clubelo_lookup(ce, country, h, cache), clubelo_lookup(ce, country, a, cache)
    if ch and ca:
        p, we, diff = elo_probs(ch[1], ca[1])
        src = f"Club Elo (clubelo.com): {h} {ch[1]:.0f}, {a} {ca[1]:.0f}"
    elif h in own and a in own:
        p, we, diff = elo_probs(own[h], own[a])
        src = f"Eigenes Liga-Elo (Club Elo ohne Treffer): {h} {own[h]:.0f}, {a} {own[a]:.0f}"
    else:
        return None
    code, pr = tendency(p)
    reason = (f"{src}. Differenz mit Heimvorteil {diff:+.0f} Punkte, Siegerwartung {h} {p_(we)}. "
              f"Tendenz {code} mit {p_(pr)}. Berücksichtigt nur Ergebnisse und Tordifferenz, kein xG.")
    return dict(id="elo", name="Tester 2 · Elo-Rating", h=p["h"], d=p["d"], a=p["a"], o25=None,
                btts=None, score=None, reason=reason)


# ================================================================ Tester 3: Heim-/Auswärtsform
def tester_form(hist, h, a, n=8, prior=4):
    def split(team, at_home):
        pts = gf = ga = 0.0
        k = 0
        for d, hh, aa, hg, ag, _, _ in reversed(hist):
            if (at_home and hh == team) or (not at_home and aa == team):
                f, g = (hg, ag) if at_home else (ag, hg)
                gf += f; ga += g; pts += 3 if f > g else (1 if f == g else 0); k += 1
                if k == n:
                    break
        return k, pts, gf, ga
    if len(hist) < 20:
        return None
    recent = hist[-200:]
    lh_avg = sum(x[3] for x in recent) / len(recent)
    la_avg = sum(x[4] for x in recent) / len(recent)
    kh, ph, gfh, gah = split(h, True)
    ka, pa, gfa, gaa = split(a, False)
    if kh < 2 or ka < 2:
        return None
    lh = ((gfh + prior * lh_avg) / (kh + prior)) * ((gaa + prior * lh_avg) / (ka + prior)) / lh_avg
    la = ((gfa + prior * la_avg) / (ka + prior)) * ((gah + prior * la_avg) / (kh + prior)) / la_avg
    m = outcome_probs(lh, la)
    code, pr = tendency(m)
    reason = (f"{h} zu Hause (letzte {kh}): {de(ph / kh, 2)} Punkte pro Spiel, Tore {de(gfh / kh)} : {de(gah / kh)}. "
              f"{a} auswärts (letzte {ka}): {de(pa / ka, 2)} Punkte pro Spiel, Tore {de(gfa / ka)} : {de(gaa / ka)}. "
              f"Erwartete Tore {de(lh, 2)} : {de(la, 2)}, wahrscheinlichstes Ergebnis {m['score']}. "
              f"Tendenz {code} mit {p_(pr)}, Über 2,5 Tore {p_(m['o25'])}.")
    return dict(id="form", name="Tester 3 · Heim-/Auswärtsform", h=m["h"], d=m["d"], a=m["a"],
                o25=m["o25"], btts=m["btts"], score=m["score"], reason=reason)


def consensus(testers):
    out = {}
    for k in ("h", "d", "a", "o25", "btts"):
        vals = [(t[k], TESTER_WEIGHTS[t["id"]]) for t in testers if t.get(k) is not None]
        w = sum(x[1] for x in vals)
        out[k] = sum(v * wt for v, wt in vals) / w if w else None
    s = out["h"] + out["d"] + out["a"]
    for k in ("h", "d", "a"):
        out[k] /= s
    return out


def agreement(testers):
    tends = [tendency(t)[0] for t in testers]
    spread = max(max(t[k] for t in testers) - min(t[k] for t in testers) for k in ("h", "d", "a"))
    if len(set(tends)) == 1 and spread <= 0.10:
        return dict(level="einig", spread=round(spread, 3),
                    text="Alle Tester sehen dieselbe Tendenz und liegen höchstens 10 Prozentpunkte auseinander.")
    if len(set(tends)) == 1:
        return dict(level="teilweise", spread=round(spread, 3),
                    text=f"Gleiche Tendenz, aber bis zu {spread * 100:.0f} Prozentpunkte Unterschied in der Höhe.")
    return dict(level="uneinig", spread=round(spread, 3),
                text="Die Tester sehen unterschiedliche Tendenzen (" + ", ".join(tends) + "). Vorsicht.")


# ================================================================ Tipico-Quoten (The Odds API)
def load_tipico(con, fixtures, now, offline, log, meta):
    key = os.environ.get("ODDS_API_KEY")
    if offline or not key:
        meta["tipico"] = "Kein ODDS_API_KEY gesetzt: Tipico-Quoten werden nicht automatisch geladen."
        return
    if con.execute("SELECT 1 FROM tipico_odds WHERE fetched_at LIKE ? LIMIT 1", (now[:10] + "%",)).fetchone():
        meta["tipico"] = "Tipico-Quoten wurden heute schon geladen (höchstens einmal pro Tag, Credit-Budget)."
        return
    by_league = {}
    for f in fixtures:
        by_league.setdefault(f[0], []).append(f)
    remaining = None
    for lg in ODDS_API_LEAGUES:
        if lg not in by_league:
            continue
        url = (f"https://api.the-odds-api.com/v4/sports/{LEAGUES[lg][2]}/odds?"
               + urllib.parse.urlencode(dict(apiKey=key, regions="eu", markets="h2h", bookmakers="tipico_de",
                                             oddsFormat="decimal")))
        try:
            text, headers = fetch(url, timeout=30)
            remaining = headers.get("x-requests-remaining", remaining)
            events = json.loads(text)
        except Exception as e:  # noqa: BLE001
            log.append(f"The Odds API {lg}: {str(e).replace(key, '***')}")
            continue
        for ev in events:
            bm = next((b for b in ev.get("bookmakers", []) if b.get("key") == "tipico_de"), None)
            if not bm:
                continue
            mk = next((m for m in bm.get("markets", []) if m.get("key") == "h2h"), None)
            if not mk:
                continue
            prices = {o["name"]: o["price"] for o in mk["outcomes"]}
            ev_date = ev["commence_time"][:10]
            best, score = None, 0
            for f in by_league[lg]:
                if abs((date.fromisoformat(f[1]) - date.fromisoformat(ev_date)).days) > 1:
                    continue
                s = min(name_score(f[3], ev["home_team"]), name_score(f[4], ev["away_team"]))
                if s > score:
                    best, score = f, s
            if not best or score < 0.6:
                continue
            con.execute("INSERT OR REPLACE INTO tipico_odds VALUES (?,?,?,?,?,?,?,?,?)", (
                lg, best[1], best[3], best[4], prices.get(ev["home_team"]), prices.get("Draw"),
                prices.get(ev["away_team"]), bm.get("last_update"), now))
    meta["tipico"] = f"Tipico-Quoten über The Odds API geladen. Verbleibende Credits: {remaining}."


def latest_tipico(con):
    out = {}
    for lg, d, h, a, oh, od, oa, upd, fetched in con.execute(
            "SELECT * FROM tipico_odds ORDER BY fetched_at"):
        out[(lg, d, h, a)] = dict(h=oh, d=od, a=oa, checkedAt=upd or fetched, source="The Odds API (tipico_de)")
    return out


# ================================================================ Pipeline
def main():
    offline = sys.argv[sys.argv.index("--offline") + 1] if "--offline" in sys.argv else None
    now_dt = datetime.now(timezone.utc)
    now = now_dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    today = now_dt.date()
    log, meta_extra = [], {}

    matches, fixtures, loaded = [], [], 0
    seasons = season_codes(today)
    cur_loaded = 0
    for season in seasons:
        for lg in LEAGUES:
            text = load_csv(f"mmz4281/{season}/{lg}.csv", offline, log)
            if not text:
                continue
            loaded += 1
            cur_loaded += season == seasons[1]
            for r in rows(text):
                d = parse_date(r.get("Date", ""))
                if not d or num(r.get("FTHG")) is None or not r.get("HomeTeam"):
                    continue
                matches.append((
                    lg, season, d.isoformat(), r.get("Time", ""), r["HomeTeam"], r["AwayTeam"],
                    int(num(r["FTHG"])), int(num(r["FTAG"])), num(r.get("HxG")), num(r.get("AxG")),
                    num(r.get("HS")), num(r.get("AS")), num(r.get("HST")), num(r.get("AST")),
                    num(r.get("HC")), num(r.get("AC")), r.get("Referee", ""),
                    num(r.get("AvgH")), num(r.get("AvgD")), num(r.get("AvgA")),
                    num(r.get("Avg>2.5")), num(r.get("Avg<2.5")),
                    num(r.get("AvgCH")), num(r.get("AvgCD")), num(r.get("AvgCA")),
                    num(r.get("AvgC>2.5")), num(r.get("AvgC<2.5")),
                    num(r.get("BFECH")), num(r.get("BFECD")), num(r.get("BFECA"))))
    # Plausibilität: lieber abbrechen als leere Daten als Erfolg melden
    if cur_loaded == 0 or len(matches) < (50 if offline else MIN_MATCHES_TOTAL):
        print("FEHLER: Zu wenige Daten geladen (" + f"{cur_loaded} Ligen der laufenden Saison, "
              f"{len(matches)} Spiele). Abbruch ohne Änderungen.\n" + "\n".join(log), file=sys.stderr)
        sys.exit(1)

    fx_text = load_csv("fixtures.csv", offline, log)
    if fx_text:
        for r in rows(fx_text):
            lg = r.get("Div", "")
            d = parse_date(r.get("Date", ""))
            if lg not in LEAGUES or not d or d < today:
                continue
            fixtures.append((
                lg, d.isoformat(), r.get("Time", ""), r["HomeTeam"], r["AwayTeam"], r.get("Referee", ""),
                num(r.get("AvgH")), num(r.get("AvgD")), num(r.get("AvgA")),
                num(r.get("MaxH")), num(r.get("MaxD")), num(r.get("MaxA")),
                num(r.get("Avg>2.5")), num(r.get("Avg<2.5"))))
    else:
        log.append("fixtures.csv nicht geladen: vorhandene kommende Spiele bleiben erhalten.")

    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    migrate(con)
    upsert_matches(con, matches)
    upsert_fixtures(con, fixtures, now, today)
    all_fixtures = list(con.execute("SELECT * FROM fixtures ORDER BY date, time_uk"))
    load_tipico(con, all_fixtures, now, offline, log, meta_extra)
    tipico = latest_tipico(con)

    hist = {}
    for lg, d, h, a, hg, ag, hxg, axg in con.execute(
            "SELECT league,date,home,away,hg,ag,hxg,axg FROM matches ORDER BY date"):
        hist.setdefault(lg, []).append((date.fromisoformat(d), h, a, hg, ag, hxg, axg))

    freshness = {}
    for lg in LEAGUES:
        last = max((g[0] for g in hist.get(lg, [])), default=None)
        freshness[lg] = dict(lastMatch=last.isoformat() if last else None,
                             daysOld=(today - last).days if last else None)
        if last and (today - last).days > 10 and today.month not in (6, 7):
            log.append(f"{LNAME[lg]}: letztes Ergebnis vor {(today - last).days} Tagen ({last}).")
    xg_cov = {s: con.execute("SELECT ROUND(AVG(hxg IS NOT NULL)*100) FROM matches WHERE season=?", (s,)).fetchone()[0]
              for s in seasons}

    clubelo = load_clubelo(today, offline, log)
    ce_cache = {}
    str_cache = {lg: team_strengths(hist.get(lg, []), today) for lg in LEAGUES}
    elo_cache = {lg: elo_ratings(hist.get(lg, [])) for lg in LEAGUES}

    preds, skipped = [], []
    for f in all_fixtures:
        lg, d, t, h, a, ref, ah, ad, aa, mh, md, ma, o25, u25, _ = f
        lgh = hist.get(lg, [])
        lam = predict(str_cache.get(lg), h, a)
        if not lam:
            skipped.append(f"{LNAME[lg]}: {h} – {a} (Team ohne Daten)")
            continue
        testers = [x for x in (tester_xg(lgh, str_cache[lg], h, a, lam),
                               tester_elo(elo_cache[lg], clubelo, LEAGUES[lg][1], h, a, ce_cache),
                               tester_form(lgh, h, a)) if x]
        cons = consensus(testers)
        mk = devig(ah, ad, aa)
        mo = devig(o25, u25)
        # Wahrscheinlichkeit = Markt (Backtest: Markt allein ist am besten). Ohne Markt: Tester-Konsens.
        prob = dict(h=mk[0] if mk else cons["h"], d=mk[1] if mk else cons["d"], a=mk[2] if mk else cons["a"],
                    o25=mo[0] if mo else cons["o25"], btts=cons["btts"])
        tp = tipico.get((lg, d, h, a))
        con.execute("INSERT OR REPLACE INTO predictions VALUES (" + ",".join("?" * 20) + ")", (
            lg, d, h, a, now, lam[0], lam[1], testers[0]["h"], testers[0]["d"], testers[0]["a"],
            testers[0]["o25"], testers[0]["btts"],
            mk[0] if mk else None, mk[1] if mk else None, mk[2] if mk else None,
            mo[0] if mo else None, prob["h"], prob["d"], prob["a"], prob["o25"]))
        con.execute("INSERT OR REPLACE INTO tester_estimates VALUES (?,?,?,?,?,?)",
                    (lg, d, h, a, now, json.dumps(testers, ensure_ascii=False)))
        odds = dict(h=ah, d=ad, a=aa, o25=o25, u25=u25)
        preds.append(dict(
            league=lg, leagueName=LNAME[lg], date=d, timeUK=t, kickoffBerlin=berlin_time(d, t),
            home=h, away=a, referee=ref, lamH=round(lam[0], 2), lamA=round(lam[1], 2),
            testers=testers, consensus={k: round(v, 4) for k, v in cons.items() if v is not None},
            agreement=agreement(testers),
            probSource="Markt (margenbereinigt)" if mk else "Tester-Konsens (keine Marktquote)",
            prob={k: round(v, 4) for k, v in prob.items() if v is not None},
            avgOdds=odds, maxOdds=dict(h=mh, d=md, a=ma),
            margin=dict(x12=overround(ah, ad, aa), ou=overround(o25, u25)),
            tipico=tp,
            picks2=picks_over_two(h, a, prob, odds, tp),
            form=dict(home=form(lgh, h), away=form(lgh, a))))

    backtest = run_backtest(hist, seasons[1], con)
    combos = build_combos(preds, today)

    con.execute("INSERT INTO update_log VALUES (?,?,?,?)",
                (now, len(matches), len(fixtures), "ok" if not log else "; ".join(log)[:2000]))
    con.commit()

    os.makedirs(OUT, exist_ok=True)
    dump("predictions.json", dict(updatedAt=now, source="football-data.co.uk", items=preds))
    dump("combos.json", dict(updatedAt=now, minOdds=MIN_SLIP_ODDS, items=combos))
    dump("backtest.json", dict(updatedAt=now, **backtest))
    dump("results.json", dict(updatedAt=now, items=recent_results(con, today)))
    dump("meta.json", dict(
        updatedAt=now, matchesInDb=con.execute("SELECT COUNT(*) FROM matches").fetchone()[0],
        csvLoaded=loaded, fixtures=len(all_fixtures), predictions=len(preds), leagues=LNAME,
        freshness=freshness, xgCoverage=xg_cov, warnings=log, skipped=skipped,
        tipicoMaxPayout=TIPICO_MAX_PAYOUT, **meta_extra,
        model=dict(halfLifeDays=HALF_LIFE_DAYS, priorGames=PRIOR_GAMES, xgWeight=XG_WEIGHT, rho=RHO,
                   testerWeights=TESTER_WEIGHTS, probability="Markt, Power-Methode")))
    con.close()
    print(f"OK: {len(matches)} Spiele aus {loaded} CSVs, {len(all_fixtures)} Fixtures, {len(preds)} Prognosen, "
          f"{len(combos)} Kombis, {len(skipped)} übersprungen")
    for w in log + skipped:
        print("HINWEIS:", w)


def berlin_time(d, t):
    # football-data.co.uk gibt britische Ortszeit an; Berlin liegt ganzjährig 1 h voraus.
    if not t:
        return None
    try:
        return (datetime.fromisoformat(f"{d}T{t}") + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M")
    except ValueError:
        return None


def form(hist, team, n=5):
    out = []
    for d, h, a, hg, ag, hxg, axg in reversed(hist):
        if team not in (h, a):
            continue
        home = team == h
        gf, ga = (hg, ag) if home else (ag, hg)
        xf, xa = (hxg, axg) if home else (axg, hxg)
        out.append(dict(date=d.isoformat(), opp=a if home else h, home=home, gf=gf, ga=ga, xgf=xf, xga=xa,
                        res="S" if gf > ga else ("U" if gf == ga else "N")))
        if len(out) == n:
            break
    return out


def picks_over_two(h, a, p, odds, tp):
    """Alle Tipps dieses Spiels mit Quote ab 2,00 (Tipico, falls bekannt, sonst Ø-Markt)."""
    out = []
    for key, label in (("h", f"Sieg {h}"), ("d", "Unentschieden"), ("a", f"Sieg {a}"),
                       ("o25", "Über 2,5 Tore"), ("u25", "Unter 2,5 Tore")):
        prob = (1 - p["o25"]) if key == "u25" and p.get("o25") is not None else p.get(key)
        o_t = tp.get(key) if tp else None
        o = o_t or odds.get(key)
        if o and o >= MIN_SLIP_ODDS and prob is not None:
            out.append(dict(pick=label, odds=o, oddsSource="Tipico" if o_t else "Ø Markt",
                            prob=round(prob, 4), ev=round(prob * o - 1, 4)))
    out.sort(key=lambda x: -x["prob"])
    return out


# ================================================================ Backtest
def run_backtest(hist, season, con):
    """Walk-forward: jedes Spiel der Saison nur mit Daten von vor dem Spieltag.
    Bewertet alles, was die App anzeigt: Markt, Modell, jeden Tester, Konsens, alte 65/35-Mischung,
    Über/Unter 2,5, ROI nach Edge-Klassen und CLV gegen die Schlussquote."""
    names = ["market", "xg", "elo", "form", "consensus", "blend6535"]
    stats = {n: dict(n=0, ll=0.0, brier=0.0) for n in names}
    ou = {n: dict(n=0, ll=0.0) for n in ("market", "xg", "form")}
    edge_bins = [(-1, 0), (0, 0.05), (0.05, 0.10), (0.10, 0.20), (0.20, 9)]
    roi = {n: {f"{lo}": dict(n=0, profit=0.0, clv=0.0, nclv=0) for lo, hi in edge_bins}
           for n in ("xg", "consensus")}
    fav = dict(n=0, profit=0.0)
    calib = {n: [[0, 0.0, 0] for _ in range(10)] for n in ("market", "consensus")}
    per_league = {}
    for lg, games in hist.items():
        odds = {(d, h, a): r for d, h, a, *r in con.execute(
            "SELECT date,home,away,avg_h,avg_d,avg_a,avg_o25,avg_u25,avgc_h,avgc_d,avgc_a FROM matches "
            "WHERE league=? AND season=?", (lg, season))}
        by_date = {}
        for g in games:
            by_date.setdefault(g[0], []).append(g)
        idx = 0
        for d in sorted(by_date):
            while idx < len(games) and games[idx][0] < d:
                idx += 1
            prior = games[:idx]
            if len(prior) < 40:
                continue
            st = elo = None
            for g in by_date[d]:
                _, h, a, hg, ag, _, _ = g
                o = odds.get((d.isoformat(), h, a))
                if not o:
                    continue
                oh, od, oa, oo, ou_, ch, cd, ca = o
                mk = devig(oh, od, oa)
                if not mk:
                    continue
                if st is None:
                    st, elo = team_strengths(prior, d), elo_ratings(prior)
                lam = predict(st, h, a)
                if not lam or st["teams"][h]["n"] < 3 or st["teams"][a]["n"] < 3:
                    continue
                y = 0 if hg > ag else (1 if hg == ag else 2)
                txg = outcome_probs(*lam)
                tel = elo_probs(elo.get(h, 1500), elo.get(a, 1500))[0] if h in elo and a in elo else None
                tfo = tester_form(prior, h, a)
                ts = [dict(id="xg", **{k: txg[k] for k in ("h", "d", "a", "o25", "btts")})]
                if tel:
                    ts.append(dict(id="elo", o25=None, btts=None, **tel))
                if tfo:
                    ts.append(tfo)
                cons = consensus(ts)
                vec = {
                    "market": mk, "xg": [txg["h"], txg["d"], txg["a"]],
                    "elo": [tel["h"], tel["d"], tel["a"]] if tel else None,
                    "form": [tfo["h"], tfo["d"], tfo["a"]] if tfo else None,
                    "consensus": [cons["h"], cons["d"], cons["a"]],
                    "blend6535": [0.65 * m + 0.35 * c for m, c in zip(mk, [txg["h"], txg["d"], txg["a"]])],
                }
                for n, p in vec.items():
                    if p is None:
                        continue
                    s = stats[n]
                    s["n"] += 1
                    s["ll"] += -math.log(max(1e-9, p[y]))
                    s["brier"] += sum((pi - (1 if i == y else 0)) ** 2 for i, pi in enumerate(p))
                pl = per_league.setdefault(lg, dict(n=0, market=0.0, xg=0.0, consensus=0.0))
                pl["n"] += 1
                pl["market"] += -math.log(max(1e-9, mk[y]))
                pl["xg"] += -math.log(max(1e-9, vec["xg"][y]))
                pl["consensus"] += -math.log(max(1e-9, vec["consensus"][y]))
                for n in ("market", "consensus"):
                    p = vec[n]
                    i = max(range(3), key=lambda k: p[k])
                    b = min(9, int(p[i] * 10))
                    calib[n][b][0] += 1; calib[n][b][1] += p[i]; calib[n][b][2] += 1 if i == y else 0
                # Über/Unter 2,5
                mo = devig(oo, ou_)
                over = 1 if hg + ag > 2 else 0
                if mo:
                    for n, po in (("market", mo[0]), ("xg", txg["o25"]), ("form", tfo["o25"] if tfo else None)):
                        if po is None:
                            continue
                        ou[n]["n"] += 1
                        ou[n]["ll"] += -math.log(max(1e-9, po if over else 1 - po))
                # Markt-Favorit flach setzen
                i = max(range(3), key=lambda k: mk[k])
                fav["n"] += 1
                fav["profit"] += ([oh, od, oa][i] - 1) if i == y else -1
                # ROI nach Edge: auf den Ausgang mit dem größten Edge setzen
                for n in ("xg", "consensus"):
                    p = vec[n]
                    ev = [p[k] * [oh, od, oa][k] - 1 for k in range(3)]
                    k = max(range(3), key=lambda j: ev[j])
                    for lo, hi in edge_bins:
                        if lo <= ev[k] < hi:
                            r = roi[n][f"{lo}"]
                            r["n"] += 1
                            r["profit"] += ([oh, od, oa][k] - 1) if k == y else -1
                            c = [ch, cd, ca][k]
                            if c:
                                r["clv"] += [oh, od, oa][k] / c - 1
                                r["nclv"] += 1
                            break

    def fin(s):
        return dict(games=s["n"], logLoss=round(s["ll"] / s["n"], 4) if s["n"] else None,
                    brier=round(s["brier"] / s["n"], 4) if s["n"] else None)
    labels = {"market": "Markt (Ø-Eröffnungsquote, margenbereinigt)", "xg": "Tester 1 · xG-Modell",
              "elo": "Tester 2 · Elo (eigenes)", "form": "Tester 3 · Heim-/Auswärtsform",
              "consensus": "Tester-Konsens", "blend6535": "Alte Mischung 65 % Markt / 35 % Modell"}
    return dict(
        season=season,
        probs=[dict(id=n, label=labels[n], **fin(stats[n])) for n in names],
        overUnder=[dict(id=n, label=labels[n], games=v["n"], logLoss=round(v["ll"] / v["n"], 4) if v["n"] else None)
                   for n, v in ou.items()],
        roiByEdge={n: [dict(edge=edge_label(lo, hi), bets=r["n"],
                            roi=round(r["profit"] / r["n"], 4) if r["n"] else None,
                            clv=round(r["clv"] / r["nclv"], 4) if r["nclv"] else None)
                       for (lo, hi), r in zip(edge_bins, roi[n].values())] for n in roi},
        favourite=dict(bets=fav["n"], roi=round(fav["profit"] / fav["n"], 4) if fav["n"] else None),
        calibration={n: [dict(bin=f"{i * 10}–{i * 10 + 10} %", n=c, predicted=round(s / c, 3), actual=round(hh / c, 3))
                         for i, (c, s, hh) in enumerate(b) if c >= 10] for n, b in calib.items()},
        perLeague=[dict(league=LNAME[lg], games=v["n"], market=round(v["market"] / v["n"], 4),
                        xg=round(v["xg"] / v["n"], 4), consensus=round(v["consensus"] / v["n"], 4))
                   for lg, v in sorted(per_league.items(), key=lambda x: LNAME[x[0]]) if v["n"] >= 20])


def edge_label(lo, hi):
    if lo < 0:
        return "unter 0 %"
    if hi >= 9:
        return f"ab {lo * 100:.0f} %"
    return f"{lo * 100:.0f} bis {hi * 100:.0f} %"


# ================================================================ Kombis
def build_combos(preds, today, horizon_days=4, max_legs=3, top=12):
    legs = []
    for p in preds:
        d = date.fromisoformat(p["date"])
        if (d - today).days > horizon_days or p["agreement"]["level"] == "uneinig":
            continue
        o, tp, pr = p["avgOdds"], p["tipico"] or {}, p["prob"]
        cands = [("h", f"Sieg {p['home']}", pr.get("h"), tp.get("h") or o["h"], bool(tp.get("h"))),
                 ("d", "Unentschieden", pr.get("d"), tp.get("d") or o["d"], bool(tp.get("d"))),
                 ("a", f"Sieg {p['away']}", pr.get("a"), tp.get("a") or o["a"], bool(tp.get("a"))),
                 ("o25", "Über 2,5 Tore", pr.get("o25"), o["o25"], False),
                 ("u25", "Unter 2,5 Tore", 1 - pr["o25"] if pr.get("o25") is not None else None, o["u25"], False)]
        for code, label, prob, odd, is_tip in cands:
            if prob is None or not odd or odd <= 1 or prob < 0.55:
                continue
            legs.append(dict(match=f"{p['home']} – {p['away']}", league=p["leagueName"],
                             kickoffBerlin=p["kickoffBerlin"], date=p["date"], pick=code, label=label,
                             prob=prob, odds=odd, oddsSource="Tipico" if is_tip else "Ø Markt",
                             agreement=p["agreement"]["level"], key=(p["league"], p["date"], p["home"])))
    legs.sort(key=lambda x: -x["prob"])
    legs = legs[:30]
    best = []
    for k in range(1, max_legs + 1):
        for c in itertools.combinations(legs, k):
            if len({l["key"] for l in c}) < k:
                continue
            odds = math.prod(l["odds"] for l in c)
            if odds < MIN_SLIP_ODDS:
                continue
            prob = math.prod(l["prob"] for l in c)
            fair = math.prod(1 / l["prob"] for l in c)
            best.append((prob, odds, fair, c))
    best.sort(key=lambda x: -x[0])
    return [dict(legs=[{k: v for k, v in l.items() if k != "key"} | {"prob": round(l["prob"], 4)} for l in c],
                 prob=round(prob, 4), odds=round(odds, 2), fairOdds=round(fair, 2),
                 marginCost=round(1 - odds / fair, 4), ev=round(prob * odds - 1, 4))
            for prob, odds, fair, c in best[:top]]


def recent_results(con, today, days=10):
    since = (today - timedelta(days=days)).isoformat()
    cols = ["league", "date", "home", "away", "hg", "ag", "hxg", "axg", "hs", "as_", "avg_h", "avg_d", "avg_a"]
    return [dict(zip(cols, r)) for r in con.execute(
        f"SELECT {','.join(cols)} FROM matches WHERE date>=? ORDER BY date DESC", (since,))]


def dump(name, obj):
    with open(os.path.join(OUT, name), "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1, sort_keys=True)


if __name__ == "__main__":
    main()
