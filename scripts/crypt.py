#!/usr/bin/env python3
"""Ver- und Entschlüsselung der App-Daten (AES-256-GCM, Schlüssel per PBKDF2-SHA256).

Das Passwort kommt aus der Umgebungsvariable SITE_PASSWORD und steht nie im Repository.
Salt und Iterationszahl stehen in docs/data/keyinfo.json; der Schlüssel wird einmal
abgeleitet und gilt für alle Dateien (jede Datei hat ihren eigenen Zufalls-IV).
Dasselbe Format entschlüsselt die Seite im Browser mit WebCrypto.

  python scripts/crypt.py enc  <klartext> <ziel.enc>
  python scripts/crypt.py dec  <quelle.enc> <klartext>
  python scripts/crypt.py encdir docs/data      # *.json -> *.json.enc, nur bei geändertem Inhalt
  python scripts/crypt.py encdb data/wetten.sqlite data/wetten.sqlite.enc
  python scripts/crypt.py rekey                 # neues Salt/Passwort: alle .enc neu verschlüsseln
                                                # (altes Passwort in OLD_SITE_PASSWORD)
"""
import base64
import glob
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import unicodedata

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KEYINFO = os.path.join(ROOT, "docs", "data", "keyinfo.json")
FINGERPRINTS = os.path.join(ROOT, "data", "fingerprints.json")
ITERATIONS = 600_000
# Tabellen, deren Änderung allein keinen neuen Datenbank-Commit auslöst
VOLATILE_TABLES = {"update_log", "predictions", "tester_estimates"}

b64e = lambda b: base64.b64encode(b).decode()
b64d = base64.b64decode


def password(var="SITE_PASSWORD"):
    pw = os.environ.get(var)
    if not pw:
        sys.exit(f"{var} fehlt. In GitHub unter Settings → Secrets and variables → Actions anlegen.")
    return unicodedata.normalize("NFC", pw).encode("utf-8")


def keyinfo(create=True):
    if os.path.exists(KEYINFO):
        return json.load(open(KEYINFO))
    if not create:
        sys.exit("docs/data/keyinfo.json fehlt.")
    ki = dict(v=2, kdf="PBKDF2-SHA256", iter=ITERATIONS, salt=b64e(os.urandom(16)))
    json.dump(ki, open(KEYINFO, "w"))
    return ki


def derive(pw, ki):
    return PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=b64d(ki["salt"]),
                      iterations=ki["iter"]).derive(pw)


def encrypt(data, key):
    iv = os.urandom(12)
    return json.dumps(dict(v=2, iv=b64e(iv), ct=b64e(AESGCM(key).encrypt(iv, data, None)))).encode()


def decrypt(blob, key, pw=None):
    o = json.loads(blob)
    if o.get("v") == 1:  # altes Format mit eigenem Salt je Datei
        k = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=b64d(o["salt"]),
                       iterations=o["iter"]).derive(pw)
        return AESGCM(k).decrypt(b64d(o["iv"]), b64d(o["ct"]), None)
    return AESGCM(key).decrypt(b64d(o["iv"]), b64d(o["ct"]), None)


def fingerprint(key, data):
    return hmac.new(key, data, hashlib.sha256).hexdigest()


def content_for_fp(name, data):
    """Zeitstempel allein soll keinen neuen Commit erzeugen (außer bei meta.json)."""
    if name.endswith("meta.json"):
        return data
    try:
        o = json.loads(data)
    except ValueError:
        return data
    if isinstance(o, dict):
        o.pop("updatedAt", None)
    return json.dumps(o, sort_keys=True, ensure_ascii=False).encode()


def load_fp():
    return json.load(open(FINGERPRINTS)) if os.path.exists(FINGERPRINTS) else {}


def save_fp(fp):
    json.dump(fp, open(FINGERPRINTS, "w"), indent=1, sort_keys=True)


def db_content(path):
    con = sqlite3.connect(path)
    lines = [l for l in con.iterdump()
             if not any(f'"{t}"' in l.split("VALUES")[0] or f"TABLE {t}" in l for t in VOLATILE_TABLES)]
    con.close()
    return "\n".join(lines).encode()


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd = sys.argv[1]
    pw = password()
    if cmd == "rekey":
        old_pw = password("OLD_SITE_PASSWORD") if os.environ.get("OLD_SITE_PASSWORD") else pw
        old_ki = keyinfo(create=False) if os.path.exists(KEYINFO) else None
        old_key = derive(old_pw, old_ki) if old_ki else None
        files = glob.glob(os.path.join(ROOT, "docs", "data", "*.enc")) + glob.glob(os.path.join(ROOT, "data", "*.enc"))
        plain = {f: decrypt(open(f, "rb").read(), old_key, old_pw) for f in files}
        if os.path.exists(KEYINFO):
            os.remove(KEYINFO)
        key = derive(pw, keyinfo())
        for f, data in plain.items():
            open(f, "wb").write(encrypt(data, key))
        if os.path.exists(FINGERPRINTS):
            os.remove(FINGERPRINTS)
        print(f"{len(files)} Dateien neu verschlüsselt.")
        return
    key = derive(pw, keyinfo(create=cmd in ("enc", "encdir", "encdb")))
    if cmd == "enc":
        open(sys.argv[3], "wb").write(encrypt(open(sys.argv[2], "rb").read(), key))
    elif cmd == "dec":
        open(sys.argv[3], "wb").write(decrypt(open(sys.argv[2], "rb").read(), key, pw))
    elif cmd == "encdir":
        fp = load_fp()
        changed = 0
        for f in sorted(glob.glob(os.path.join(sys.argv[2], "*.json"))):
            if os.path.basename(f) == "keyinfo.json":
                continue
            data = open(f, "rb").read()
            name = os.path.relpath(f, ROOT)
            h = fingerprint(key, content_for_fp(name, data))
            if fp.get(name) != h or not os.path.exists(f + ".enc"):
                open(f + ".enc", "wb").write(encrypt(data, key))
                fp[name] = h
                changed += 1
            os.remove(f)
        save_fp(fp)
        print(f"{changed} Datei(en) geändert und neu verschlüsselt.")
    elif cmd == "encdb":
        src, dst = sys.argv[2], sys.argv[3]
        fp = load_fp()
        h = fingerprint(key, db_content(src))
        if fp.get("db") != h or not os.path.exists(dst):
            open(dst, "wb").write(encrypt(open(src, "rb").read(), key))
            fp["db"] = h
            save_fp(fp)
            print("Datenbank geändert und neu verschlüsselt.")
        else:
            print("Datenbank inhaltlich unverändert.")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
