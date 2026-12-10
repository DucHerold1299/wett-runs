"use strict";
const $ = (s) => document.querySelector(s);
const pct = (x, d = 1) => x == null ? "–" : (x * 100).toFixed(d).replace(".", ",") + " %";
const dec = (x, d = 2) => x == null ? "–" : Number(x).toFixed(d).replace(".", ",");
const eur = (x) => x == null ? "–" : x.toLocaleString("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: x < 100 ? 2 : 0 });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtKick = (iso) => {
  if (!iso) return "–";
  const d = new Date(iso);
  return d.toLocaleDateString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit" }) + ", " + iso.slice(11, 16);
};
const ev = (x) => `<span class="neg">${x >= 0 ? "+" : ""}${pct(x)}</span>`; // nie grün: kein belegter Vorteil
const ago = (ms) => {
  const h = ms / 36e5;
  return h < 1 ? `${Math.round(h * 60)} Min.` : h < 48 ? `${Math.round(h)} Std.` : `${Math.round(h / 24)} Tagen`;
};
const P_STEP = 0.47;            // realistische Trefferquote eines 2,00-Scheins nach Marge
const TIPICO_LIMIT = 100000;    // laut Sekundärquellen, in Tipico-AGB prüfen

const D = {};

// ------------------------------------------------------------------ Schlüssel & Entschlüsselung
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let KEY = null;
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("wett-runs", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("k");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet() {
  try { const db = await idb(); return await new Promise((res) => { const q = db.transaction("k").objectStore("k").get("key"); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); } catch { return null; }
}
async function idbSet(v) {
  try { const db = await idb(); const tx = db.transaction("k", "readwrite"); v ? tx.objectStore("k").put(v, "key") : tx.objectStore("k").delete("key"); } catch { /* egal */ }
}
class NetError extends Error {}
async function getJson(path) {
  let r;
  try { r = await fetch(`${path}?v=${Date.now()}`, { cache: "no-store" }); } catch { throw new NetError("offline"); }
  if (r.status === 404) return null;
  if (!r.ok) throw new NetError("http " + r.status);
  return r.json();
}
async function deriveKey(pw) {
  const ki = await getJson("data/keyinfo.json");
  if (!ki) throw new NetError("keyinfo fehlt");
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  // nicht exportierbar: der Schlüssel kann gespeichert, aber nicht ausgelesen werden
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: b64(ki.salt), iterations: ki.iter },
    base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
}
async function decryptWith(key, o) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(o.iv) }, key, b64(o.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function load(name) {
  const o = await getJson(`data/${name}.json.enc`);
  return o ? decryptWith(KEY, o) : null;
}
async function verify(key) {
  const o = await getJson("data/runs.json.enc");
  if (!o) throw new NetError("runs fehlt");
  await decryptWith(key, o); // wirft OperationError bei falschem Schlüssel
}
function showLogin(msg) {
  $("#loginErr").textContent = msg || "";
  $("#login").hidden = false;
  $("#pw").focus();
}
async function unlock(key, remember) {
  KEY = key;
  if (remember != null) {
    await idbSet(key);
    remember ? localStorage.setItem("wr_remember", "1") : localStorage.removeItem("wr_remember");
    sessionStorage.setItem("wr_session", "1");
  }
  $("#login").hidden = true;
  document.body.classList.remove("locked");
  try { await init(); } catch (e) { console.error(e); banner("Daten konnten nicht vollständig geladen werden. Bitte Seite neu laden.", "bad"); }
}
$("#loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#loginErr").textContent = "Prüfe … (dauert ein paar Sekunden)";
  try {
    const key = await deriveKey($("#pw").value);
    await verify(key);
    $("#pw").value = "";
    await unlock(key, $("#remember").checked);
  } catch (err) {
    showLogin(err instanceof NetError ? "Keine Verbindung zu den Daten. Bitte später erneut versuchen." : "Falsches Passwort.");
  }
});
$("#logout").addEventListener("click", async (e) => {
  e.preventDefault();
  await idbSet(null); localStorage.removeItem("wr_remember"); sessionStorage.removeItem("wr_session");
  location.reload();
});
(async () => {
  const stored = await idbGet();
  if (stored && (localStorage.getItem("wr_remember") || sessionStorage.getItem("wr_session"))) {
    try { await verify(stored); return unlock(stored, null); } catch (err) {
      if (err instanceof NetError) { document.body.classList.remove("locked"); return banner("Keine Verbindung. Bitte später neu laden.", "bad"); }
      await idbSet(null);
      return showLogin("Das Passwort wurde geändert. Bitte neu anmelden.");
    }
  }
  if (stored) await idbSet(null);
  showLogin();
})();

function banner(html, cls = "") {
  const d = document.createElement("div");
  d.className = "warn " + cls;
  d.innerHTML = html;
  $("#banners").append(d);
}

// ------------------------------------------------------------------ Start
async function init() {
  const names = ["meta", "runs", "slips", "predictions", "combos", "backtest", "results", "research", "tipsters"];
  const vals = await Promise.all(names.map((n) => load(n).catch(() => null)));
  names.forEach((n, i) => (D[n] = vals[i]));
  compat();
  const m = D.meta;
  $("#meta").textContent = m ? `Update: ${new Date(m.updatedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })} · ${m.matchesInDb} Spiele · ${m.predictions} Prognosen` : "Noch kein Update.";
  if (m && Date.now() - new Date(m.updatedAt) > 24 * 36e5) banner(`Die Daten sind ${ago(Date.now() - new Date(m.updatedAt))} alt. Das automatische Update ist vermutlich fehlgeschlagen.`, "bad");
  if (!D.research) banner("Die tägliche Claude-Recherche hat noch keine Ergebnisse geliefert. Ausfälle und Aufstellungen sind deshalb noch nicht geprüft.");
  else if (Date.now() - new Date(D.research.updatedAt) > 30 * 36e5) banner(`Die Recherche ist ${ago(Date.now() - new Date(D.research.updatedAt))} alt.`);
  renderNext(); renderRuns(); renderSlips(); renderCombos(); renderGames(); renderResults(); initCalc(); renderModel(); renderTipsters();
}

// Ältere Datenstände (vor dem Umbau) lesbar halten, bis das nächste Update läuft
function compat() {
  (D.predictions?.items ?? []).forEach((p) => {
    p.prob ??= p.blend; p.consensus ??= p.model ?? p.blend; p.margin ??= {}; p.probSource ??= "älterer Datenstand";
    (p.picks2 ?? []).forEach((x) => { x.odds ??= x.marketOdds; x.oddsSource ??= "Ø Markt"; });
  });
  (D.combos?.items ?? []).forEach((c) => {
    c.odds ??= c.marketOdds;
    c.legs.forEach((l) => { l.odds ??= l.marketOdds; l.oddsSource ??= "Ø Markt"; l.agreement ??= "–"; });
    c.fairOdds ??= 1 / c.prob; c.marginCost ??= 1 - c.odds * c.prob;
  });
}

// ------------------------------------------------------------------ Tabs
document.querySelectorAll("#tabs button").forEach((b) =>
  b.addEventListener("click", () => {
    document.querySelectorAll("#tabs button").forEach((x) => { x.classList.remove("active"); x.setAttribute("aria-selected", "false"); });
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
    b.classList.add("active"); b.setAttribute("aria-selected", "true");
    $("#" + b.dataset.tab).classList.add("active");
    history.replaceState(null, "", "#" + b.dataset.tab);
  }));
if (location.hash) document.querySelector(`#tabs button[data-tab="${location.hash.slice(1)}"]`)?.click();

// ------------------------------------------------------------------ Nächster Schein
function slipStart(s) {
  const t = s.legs.map((l) => l.kickoffISO && Date.parse(l.kickoffISO)).filter(Boolean);
  return t.length ? Math.min(...t) : null;
}
function renderNext() {
  const now = Date.now();
  const open = (D.slips?.items ?? []).filter((s) => { const t = slipStart(s); return t && t > now && !/abgerechnet|verworfen/i.test(s.status); })
    .sort((a, b) => slipStart(a) - slipStart(b));
  if (!open.length) { $("#nextSlip").innerHTML = '<div class="card"><strong>Nächster Schein</strong><p class="muted">Kein offener Schein mit Spielen in der Zukunft. Neue Vorschläge stehen unter „Kombi-Kandidaten“.</p></div>'; return; }
  const s = open[0], t = slipStart(s);
  const checked = s.oddsCheckedISO ? Date.parse(s.oddsCheckedISO) : null;
  $("#nextSlip").innerHTML = `<div class="card next">
    <div class="row"><strong>Nächster Schein: ${esc(s.title)}</strong><span class="pill">${esc(s.status)}</span></div>
    <div class="big" data-countdown="${t}"></div>
    <div class="muted">erster Anstoß ${new Date(t).toLocaleString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })} · Gesamtquote ${dec(s.totalOdds)}
    · Tipico-Quoten geprüft ${checked ? `vor ${ago(now - checked)}` : esc(s.oddsCheckedAt)}${checked && now - checked > 6 * 36e5 ? ' <span class="pill bad">neu prüfen</span>' : ""}</div>
    <ul class="legs">${s.legs.map((l) => `<li>${esc(l.match)}: <strong>${esc(l.pick)}</strong> @ ${dec(l.tipicoOdds)}</li>`).join("")}</ul>
    ${open.length > 1 ? `<p class="hint">Danach noch ${open.length - 1} weitere(r) offene(r) Schein(e) unter „Wettscheine“.</p>` : ""}</div>`;
  tick();
}
function tick() {
  document.querySelectorAll("[data-countdown]").forEach((el) => {
    const ms = +el.dataset.countdown - Date.now();
    if (ms <= 0) { el.textContent = "läuft / begonnen"; return; }
    const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5) % 24, m = Math.floor(ms / 6e4) % 60;
    el.textContent = `noch ${d ? d + " T " : ""}${h} Std ${m} Min`;
  });
}
setInterval(tick, 30000);

// ------------------------------------------------------------------ Runs
function runMath(r) {
  if (r.balance <= 0) return null;
  const n = Math.max(0, Math.ceil(Math.log2(r.target / r.balance)));
  let limitStep = null;
  for (let k = 1; k <= n; k++) if (r.balance * 2 ** k > TIPICO_LIMIT) { limitStep = k; break; }
  return { n, p: P_STEP ** n, evEur: r.balance * (P_STEP * 2) ** n, limitStep, maxReach: r.balance * 2 ** (limitStep ? limitStep - 1 : n) };
}
function renderRuns() {
  const runs = D.runs?.runs ?? [];
  $("#runCards").innerHTML = runs.map((r) => {
    const won = r.history.filter((h) => h.result === "gewonnen").length;
    const open = r.history.find((h) => h.result === "offen");
    const progress = Math.max(0, Math.log2(Math.max(r.balance, 1e-9) / r.start)) / Math.log2(r.target / r.start);
    const m = runMath(r);
    const status = r.balance <= 0 ? '<span class="pill bad">beendet</span>' : open ? '<span class="pill">Wette offen</span>' : '<span class="pill good">aktiv</span>';
    const hist = r.history.length
      ? `<div class="tablewrap"><table><tr><th>Datum</th><th class="num">Einsatz</th><th class="num">Quote</th><th>Ergebnis</th><th class="num">Auszahlung</th></tr>${r.history.map((h) =>
          `<tr><td>${esc(h.date)}</td><td class="num">${eur(h.stake)}</td><td class="num">${dec(h.odds)}</td><td>${esc(h.result)}</td><td class="num">${h.result === "gewonnen" ? eur(h.payout) : "–"}</td></tr>`).join("")}</table></div>`
      : '<p class="muted">Noch keine Wette platziert.</p>';
    return `<div class="card">
      <div class="row"><strong>${esc(r.name)}</strong>${status}</div>
      <div class="big">${eur(r.balance)}</div>
      <div class="muted">Ziel: mindestens ${eur(r.target)}</div>
      <div class="bar" role="progressbar" aria-label="Fortschritt ${esc(r.name)}" aria-valuenow="${Math.round(progress * 100)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${(Math.min(1, progress) * 100).toFixed(1)}%"></span></div>
      ${m ? `<dl class="facts">
        <dt>Noch nötige Treffer (Quote 2,00)</dt><dd>${m.n}</dd>
        <dt>Chance bei ${pct(P_STEP, 0)} je Schein</dt><dd>1 zu ${Math.round(1 / m.p).toLocaleString("de-DE")}</dd>
        <dt>Erwartungswert am Ende</dt><dd>${eur(m.evEur)}</dd>
        <dt>Tipico-Gewinnlimit greift</dt><dd>${m.limitStep ? `ab Stufe ${m.limitStep} von ${m.n}` : "nicht"}</dd>
      </dl>${m.limitStep ? `<p class="hint neg">Ab Stufe ${m.limitStep} läge die Auszahlung über ${eur(TIPICO_LIMIT)}. Mit voller Verdopplung ist das Ziel nach den Regeln dann nicht erreichbar (höchstens etwa ${eur(m.maxReach)} in einer Wette).</p>` : ""}` : ""}
      <div class="muted">${won} Treffer bisher</div>
      <details><summary>Historie</summary>${hist}</details>
    </div>`;
  }).join("");
}

// ------------------------------------------------------------------ Wettscheine
function renderSlips() {
  const items = D.slips?.items ?? [];
  $("#slipList").innerHTML = items.length ? items.map((s) => {
    const [lo, hi] = s.probEstimate ?? [];
    const clvLegs = s.legs.filter((l) => l.closingOdds);
    return `<div class="card">
      <div class="row"><strong>${esc(s.title)}</strong><span class="pill">${esc(s.status)}</span></div>
      <p class="muted">Tipico-Quoten geprüft: ${esc(s.oddsCheckedAt)} · Quelle: ${esc(s.source)}</p>
      <div class="tablewrap"><table><tr><th>Spiel</th><th>Anstoß</th><th>Tipp</th><th class="num">Tipico</th><th class="num">Schlussquote</th></tr>
      ${s.legs.map((l) => `<tr><td>${esc(l.match)}</td><td>${esc(l.kickoff)}</td><td>${esc(l.pick)} <span class="muted">(${esc(l.market)})</span></td><td class="num">${dec(l.tipicoOdds)}</td><td class="num">${l.closingOdds ? dec(l.closingOdds) + ` <span class="muted">(CLV ${pct(l.tipicoOdds / l.closingOdds - 1)})</span>` : "–"}</td></tr>`).join("")}
      </table></div>
      <p><strong>Gesamtquote ${dec(s.totalOdds)}</strong>${lo != null ? ` · geschätzte Trefferchance ${pct(lo, 0)}–${pct(hi, 0)} · Erwartungswert ${ev(lo * s.totalOdds - 1)} bis ${ev(hi * s.totalOdds - 1)}` : ""}</p>
      ${clvLegs.length ? "" : '<p class="hint">CLV (Quote gegenüber Schlussquote) wird ergänzt, sobald die Schlussquoten feststehen.</p>'}
      ${s.note ? `<p class="hint">${esc(s.note)}</p>` : ""}
    </div>`;
  }).join("") : '<p class="muted">Noch keine Wettscheine eingetragen.</p>';
}

// ------------------------------------------------------------------ Kombi-Kandidaten
function renderCombos() {
  const items = D.combos?.items ?? [];
  $("#comboList").innerHTML = items.length ? items.map((c, i) => `<div class="card">
      <strong>#${i + 1} · ${c.legs.length === 1 ? "Einzelwette" : c.legs.length + "er-Kombi"}</strong>
      <div class="tablewrap"><table><tr><th>Spiel</th><th>Anstoß</th><th>Tipp</th><th class="num">Chance</th><th class="num">Quote</th></tr>
      ${c.legs.map((l) => `<tr><td>${esc(l.match)}<div class="muted">${esc(l.league)} · Tester ${esc(l.agreement)}</div></td><td>${fmtKick(l.kickoffBerlin)}</td><td>${esc(l.label)}</td><td class="num">${pct(l.prob)}</td><td class="num">${dec(l.odds)}<div class="muted">${esc(l.oddsSource)}</div></td></tr>`).join("")}
      </table></div>
      <p>Trefferchance ${pct(c.prob)} · Quote ${dec(c.odds)} · faire Quote ${dec(c.fairOdds)} · <strong>Marge kostet ${pct(c.marginCost)}</strong> · Erwartungswert ${ev(c.ev)}</p>
    </div>`).join("")
    : '<p class="muted">Aktuell keine Kandidaten. Quoten fürs Wochenende erscheinen meist ab Donnerstag oder Freitag.</p>';
}

// ------------------------------------------------------------------ Spiele
const keyOf = (p) => `${p.league}|${p.date}|${p.home}|${p.away}`;
const extLink = (site, label, p) => `<a href="https://duckduckgo.com/?q=${encodeURIComponent("\\" + site + " " + p.home + " " + p.away)}" target="_blank" rel="noopener">${label}</a>`;
const extLinks = (p) => `${extLink("sofascore", "Sofascore", p)} · ${extLink("fotmob", "FotMob", p)}`;
const agreePill = (a) => `<span class="pill ${a.level === "einig" ? "good" : a.level === "uneinig" ? "bad" : ""}" title="${esc(a.text)}">Tester ${esc(a.level)}</span>`;
function renderGames() {
  const preds = D.predictions?.items ?? [];
  const research = Object.fromEntries((D.research?.items ?? []).map((r) => [r.key, r]));
  const leagues = [...new Set(preds.map((p) => p.leagueName))];
  $("#leagueFilter").innerHTML = '<option value="">Alle Ligen</option>' + leagues.map((l) => `<option>${esc(l)}</option>`).join("");
  const draw = () => {
    const lg = $("#leagueFilter").value, q = $("#teamFilter").value.toLowerCase();
    const only2 = $("#only2").checked, onlyAgree = $("#onlyAgree").checked;
    const rows = preds.filter((p) => (!lg || p.leagueName === lg) && (!q || (p.home + p.away).toLowerCase().includes(q))
      && (!only2 || p.picks2.length) && (!onlyAgree || p.agreement.level === "einig"));
    if (!rows.length) { $("#gameList").innerHTML = '<p class="muted">Keine passenden kommenden Spiele in der Datenbank. Quoten fürs Wochenende erscheinen meist ab Donnerstag oder Freitag.</p>'; return; }
    const groups = {};
    rows.forEach((p) => (groups[p.leagueName] ??= []).push(p));
    $("#gameList").innerHTML = Object.entries(groups).map(([name, ps]) => `<h2>${esc(name)} <span class="muted">(${ps.length})</span></h2>` + ps.map((p) => {
      const r = research[keyOf(p)];
      const tester = (t) => `<div class="tester"><div><strong>${esc(t.name)}</strong> · 1 ${pct(t.h, 0)} · X ${pct(t.d, 0)} · 2 ${pct(t.a, 0)}${t.o25 != null ? ` · Ü2,5 ${pct(t.o25, 0)}` : ""}${t.score ? ` · Ergebnis ${esc(t.score)}` : ""}</div><div class="hint">${esc(t.reason)}</div></div>`;
      const res = r ? `<div class="tester research"><div><strong>Recherche (Claude)</strong> · ${esc(r.verdict)}${r.prob != null ? ` · ${pct(r.prob, 0)}` : ""} <span class="muted">Stand ${esc(r.checkedAt ?? D.research.updatedAt)}</span></div>
          <div class="hint">${esc(r.reason)}</div>${r.absences ? `<div class="hint"><strong>Ausfälle/Aufstellung:</strong> ${esc(r.absences)}</div>` : ""}
          ${(r.sources ?? []).length ? `<div class="hint">Quellen: ${r.sources.map((u, i) => /^https?:/.test(u) ? `<a href="${esc(u)}" rel="noopener" target="_blank">[${i + 1}]</a>` : "").join(" ")}</div>` : ""}</div>` : "";
      const tp = p.tipico ? `<div class="hint">Tipico 1/X/2: <strong>${dec(p.tipico.h)} / ${dec(p.tipico.d)} / ${dec(p.tipico.a)}</strong> · Stand ${new Date(p.tipico.checkedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })} (${esc(p.tipico.source)})</div>` : "";
      const p2 = p.picks2.length ? `<div class="tablewrap"><table><tr><th>Tipp ab Quote 2,00</th><th class="num">Quote</th><th class="num">Chance</th><th class="num">Erw.-Wert</th></tr>${p.picks2.map((x) =>
          `<tr><td>${esc(x.pick)}</td><td class="num">${dec(x.odds)}<div class="muted">${esc(x.oddsSource)}</div></td><td class="num">${pct(x.prob, 0)}</td><td class="num">${ev(x.ev)}</td></tr>`).join("")}</table></div>` : '<p class="hint">Kein Einzeltipp ab Quote 2,00 (nur als Kombi-Baustein).</p>';
      return `<div class="card game">
        <div class="gamehead"><div><strong>${esc(p.home)} – ${esc(p.away)}</strong><div class="muted">${fmtKick(p.kickoffBerlin)} Uhr · ${extLinks(p)}</div></div>
          <div class="gameprob">1 <b>${pct(p.prob.h, 0)}</b> · X <b>${pct(p.prob.d, 0)}</b> · 2 <b>${pct(p.prob.a, 0)}</b>${p.prob.o25 != null ? ` · Ü2,5 <b>${pct(p.prob.o25, 0)}</b>` : ""} ${agreePill(p.agreement)}${r ? ' <span class="pill">recherchiert</span>' : ""}</div></div>
        <div class="hint">Chance = ${esc(p.probSource)}. Marge 1X2: ${pct(p.margin?.x12)}. Tester-Konsens (nur Zusatzinfo): 1 ${pct(p.consensus.h, 0)} · X ${pct(p.consensus.d, 0)} · 2 ${pct(p.consensus.a, 0)}.</div>
        ${tp}${p2}
        <details><summary>Warum? Begründung der drei Tester${r ? " und Recherche" : ""}</summary>
          ${p.testers.map(tester).join("")}${res}
          <p class="hint">${esc(p.agreement.text)} Ø-Quoten 1/X/2: ${dec(p.avgOdds.h)} / ${dec(p.avgOdds.d)} / ${dec(p.avgOdds.a)}.</p>
        </details></div>`;
    }).join("")).join("");
  };
  $("#leagueFilter").onchange = draw; $("#teamFilter").oninput = draw; $("#only2").onchange = draw; $("#onlyAgree").onchange = draw; draw();
}

function renderResults() {
  const items = D.results?.items ?? [];
  $("#resultsCount").textContent = `(${items.length})`;
  $("#resultTable").innerHTML = `<tr><th>Datum</th><th>Liga</th><th>Spiel</th><th class="num">Ergebnis</th><th class="num">xG</th></tr>` +
    (items.length ? items.map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(D.meta?.leagues?.[r.league] ?? r.league)}</td><td>${esc(r.home)} – ${esc(r.away)}</td>
      <td class="num">${r.hg}:${r.ag}</td><td class="num">${r.hxg != null ? dec(r.hxg, 1) + " : " + dec(r.axg, 1) : "–"}</td></tr>`).join("")
    : '<tr><td colspan="5" class="muted">Keine Ergebnisse.</td></tr>');
}

// ------------------------------------------------------------------ Rechner (Scheinbaukasten)
let slip = [];
try { slip = JSON.parse(localStorage.getItem("wr_slip") || "[]"); } catch { slip = []; }
const saveSlip = () => localStorage.setItem("wr_slip", JSON.stringify(slip));
function initCalc() {
  const preds = D.predictions?.items ?? [];
  $("#calcGame").innerHTML = preds.length
    ? preds.map((p, i) => `<option value="${i}">${fmtKick(p.kickoffBerlin)} · ${esc(p.home)} – ${esc(p.away)}</option>`).join("")
    : "<option>Keine Spiele verfügbar</option>";
  const fillPicks = () => {
    const p = preds[$("#calcGame").value];
    if (!p) return;
    const pr = p.prob, o = p.avgOdds;
    const opts = [["1", `Sieg ${p.home}`, pr.h, o.h], ["X", "Unentschieden", pr.d, o.d], ["2", `Sieg ${p.away}`, pr.a, o.a],
      ["1X", "Doppelte Chance 1X", pr.h + pr.d, null], ["X2", "Doppelte Chance X2", pr.d + pr.a, null],
      ["Ü2.5", "Über 2,5 Tore", pr.o25, o.o25], ["U2.5", "Unter 2,5 Tore", pr.o25 != null ? 1 - pr.o25 : null, o.u25],
      ["BTTS", "Beide treffen: Ja", p.consensus.btts, null], ["!BTTS", "Beide treffen: Nein", p.consensus.btts != null ? 1 - p.consensus.btts : null, null]]
      .filter((x) => x[2] != null);
    $("#calcPick").innerHTML = opts.map((x, i) => `<option value="${i}">${esc(x[1])} (${pct(x[2], 0)})</option>`).join("");
    $("#calcPick")._opts = opts;
  };
  $("#calcGame").onchange = fillPicks; fillPicks();
  $("#calcAdd").onclick = () => {
    const p = preds[$("#calcGame").value];
    if (!p) return;
    const k = keyOf(p);
    $("#calcWarn").innerHTML = "";
    if (slip.some((l) => l.key === k)) { $("#calcWarn").innerHTML = '<div class="warn">Aus diesem Spiel ist schon ein Tipp im Schein. Zwei Tipps aus einem Spiel sind voneinander abhängig.</div>'; return; }
    if (p.agreement?.level === "uneinig") $("#calcWarn").innerHTML = '<div class="warn bad">Achtung: Die drei Tester sind bei diesem Spiel uneinig.</div>';
    const o = $("#calcPick")._opts[$("#calcPick").value];
    slip.push({ key: k, match: `${p.home} – ${p.away}`, kickoff: p.kickoffBerlin, label: o[1], prob: o[2], marketOdds: o[3], odds: p.tipico?.[{ 1: "h", X: "d", 2: "a" }[o[0]]] ?? null });
    saveSlip(); drawSlip();
  };
  $("#calcClear").onclick = () => { slip = []; saveSlip(); $("#calcWarn").innerHTML = ""; drawSlip(); };
  drawSlip();
}
function drawSlip() {
  $("#calcTable").innerHTML = slip.length ? `<tr><th>Spiel / Tipp</th><th class="num">Chance %</th><th class="num">Tipico-Quote</th><th></th></tr>` +
    slip.map((l, i) => `<tr><td>${esc(l.match)}<div class="muted">${esc(l.label)} · ${fmtKick(l.kickoff)}</div></td>
      <td class="num"><input class="prob" inputmode="decimal" aria-label="Wahrscheinlichkeit ${esc(l.label)}" data-i="${i}" value="${(l.prob * 100).toFixed(1).replace(".", ",")}"></td>
      <td class="num"><input class="odds" inputmode="decimal" aria-label="Tipico-Quote ${esc(l.label)}" data-i="${i}" placeholder="z. B. 1,45" value="${l.odds != null ? String(l.odds).replace(".", ",") : ""}"></td>
      <td><button data-del="${i}" aria-label="Tipp entfernen">✕</button></td></tr>`).join("") : "";
  $("#calcTable").querySelectorAll("input.odds").forEach((x) => x.oninput = () => { const v = parseFloat(x.value.replace(",", ".")); slip[x.dataset.i].odds = v > 1 ? v : null; saveSlip(); summary(); });
  $("#calcTable").querySelectorAll("input.prob").forEach((x) => x.oninput = () => { const v = parseFloat(x.value.replace(",", ".")); if (v > 0 && v < 100) { slip[x.dataset.i].prob = v / 100; saveSlip(); summary(); } });
  $("#calcTable").querySelectorAll("button[data-del]").forEach((b) => b.onclick = () => { slip.splice(b.dataset.del, 1); saveSlip(); drawSlip(); });
  summary();
}
function summary() {
  if (!slip.length) { $("#calcSummary").innerHTML = '<p class="muted">Noch keine Tipps im Schein. Der Schein bleibt auf diesem Gerät gespeichert.</p>'; return; }
  const P = slip.reduce((a, l) => a * l.prob, 1);
  if (slip.some((l) => !l.odds)) { $("#calcSummary").innerHTML = `<p>Trefferchance: <strong>${pct(P)}</strong>. Trage für jeden Tipp die aktuelle Tipico-Quote ein.</p>`; return; }
  const O = slip.reduce((a, l) => a * l.odds, 1);
  const fair = 1 / P;
  $("#calcSummary").innerHTML = `<p>Gesamtquote <strong>${dec(O)}</strong> ${O >= 2 ? '<span class="pill good">≥ 2,00</span>' : '<span class="pill bad">unter 2,00, nicht erlaubt</span>'}
    · Trefferchance <strong>${pct(P)}</strong> · faire Quote ${dec(fair)} · <strong>Marge kostet ${pct(1 - O / fair)}</strong> · Erwartungswert ${ev(P * O - 1)}</p>
    <p class="hint">Jedes Bein bringt die Marge des Buchmachers mit; sie multipliziert sich. Eine Einzelwette zu 2,00 ist meist besser als eine Kombi aus zwei 1,41ern. Die Trefferchance setzt voraus, dass die Tipps unabhängig sind.</p>`;
}

// ------------------------------------------------------------------ Modellgüte
function renderModel() {
  const b = D.backtest, m = D.meta;
  let html = "";
  if (b?.probs?.length) {
    const best = Math.min(...b.probs.filter((x) => x.logLoss != null).map((x) => x.logLoss));
    html += `<div class="card"><h3>Wie gut sind die Wahrscheinlichkeiten? (Saison ${esc(b.season.slice(0, 2))}/${esc(b.season.slice(2))})</h3><div class="tablewrap"><table>
      <tr><th>Quelle</th><th class="num">Spiele</th><th class="num">Log-Loss</th><th class="num">Brier</th></tr>
      ${b.probs.map((x) => `<tr><td>${esc(x.label)}${x.logLoss === best ? ' <span class="pill good">beste</span>' : ""}</td><td class="num">${x.games}</td><td class="num">${dec(x.logLoss, 4)}</td><td class="num">${dec(x.brier, 4)}</td></tr>`).join("")}
      </table></div><p class="hint">Niedriger ist besser. Deshalb verwendet die App die Marktquote als Wahrscheinlichkeit; die Tester sind Zusatzinformation.</p>
      <h3>Über/Unter 2,5 Tore</h3><div class="tablewrap"><table><tr><th>Quelle</th><th class="num">Spiele</th><th class="num">Log-Loss</th></tr>
      ${b.overUnder.map((x) => `<tr><td>${esc(x.label)}</td><td class="num">${x.games}</td><td class="num">${dec(x.logLoss, 4)}</td></tr>`).join("")}</table></div></div>
      <div class="card"><h3>Was hätte „Value“ gebracht?</h3><p class="hint">Flach auf den Ausgang mit dem größten angeblichen Vorteil gesetzt, zur Ø-Eröffnungsquote. CLV = Quote gegenüber Schlussquote.</p>
      ${Object.entries(b.roiByEdge).map(([n, rows]) => `<strong>${n === "xg" ? "xG-Modell" : "Tester-Konsens"}</strong><div class="tablewrap"><table><tr><th>angeblicher Vorteil</th><th class="num">Wetten</th><th class="num">ROI</th><th class="num">CLV</th></tr>
        ${rows.map((r) => `<tr><td>${esc(r.edge)}</td><td class="num">${r.bets}</td><td class="num ${r.roi < 0 ? "neg" : ""}">${pct(r.roi)}</td><td class="num">${pct(r.clv)}</td></tr>`).join("")}</table></div>`).join("")}
      <p>Vergleich: immer den Markt-Favoriten setzen brachte ${pct(b.favourite.roi)} ROI (${b.favourite.bets} Wetten).</p></div>
      <div class="card"><h3>Kalibrierung (Favorit)</h3><div class="tablewrap"><table><tr><th>Bereich</th><th class="num">Markt: vorhergesagt / getroffen</th><th class="num">Konsens: vorhergesagt / getroffen</th></tr>
      ${[...new Set([...b.calibration.market, ...b.calibration.consensus].map((c) => c.bin))].map((bin) => {
        const a = b.calibration.market.find((c) => c.bin === bin), c2 = b.calibration.consensus.find((c) => c.bin === bin);
        return `<tr><td>${esc(bin)}</td><td class="num">${a ? `${pct(a.predicted, 0)} / ${pct(a.actual, 0)} (${a.n})` : "–"}</td><td class="num">${c2 ? `${pct(c2.predicted, 0)} / ${pct(c2.actual, 0)} (${c2.n})` : "–"}</td></tr>`;
      }).join("")}</table></div></div>
      <div class="card"><h3>Je Liga (Log-Loss)</h3><div class="tablewrap"><table><tr><th>Liga</th><th class="num">Spiele</th><th class="num">Markt</th><th class="num">xG-Modell</th><th class="num">Konsens</th></tr>
      ${b.perLeague.map((x) => `<tr><td>${esc(x.league)}</td><td class="num">${x.games}</td><td class="num">${dec(x.market, 3)}</td><td class="num">${dec(x.xg, 3)}</td><td class="num">${dec(x.consensus, 3)}</td></tr>`).join("")}</table></div></div>`;
  } else html += '<p class="muted">Noch keine Auswertung.</p>';
  if (m) {
    html += `<div class="card"><h3>Datenstand</h3><div class="tablewrap"><table><tr><th>Liga</th><th>letztes Ergebnis</th><th class="num">Alter</th></tr>
      ${Object.entries(m.freshness ?? {}).map(([k, f]) => `<tr><td>${esc(m.leagues[k])}</td><td>${esc(f.lastMatch ?? "–")}</td><td class="num ${f.daysOld > 10 ? "neg" : ""}">${f.daysOld ?? "–"} Tage</td></tr>`).join("")}</table></div>
      <p class="hint">xG-Abdeckung je Saison: ${Object.entries(m.xgCoverage ?? {}).map(([s, v]) => `${s.slice(0, 2)}/${s.slice(2)}: ${v ?? 0} %`).join(", ")}. ${esc(m.tipico ?? "")}</p>
      ${(m.warnings ?? []).length ? `<p><strong>Hinweise vom letzten Update:</strong></p><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
      ${(m.skipped ?? []).length ? `<p><strong>Ohne Prognose (Team unbekannt):</strong> ${m.skipped.map(esc).join("; ")}</p>` : ""}</div>`;
  }
  $("#modelStats").innerHTML = html;
}

// ------------------------------------------------------------------ Tipster
function renderTipsters() {
  const picks = D.tipsters?.items ?? [];
  const by = {};
  picks.forEach((p) => (by[p.source] ??= []).push(p));
  const rows = Object.entries(by).map(([src, ps]) => {
    const settled = ps.filter((p) => p.result && p.result !== "offen");
    const profit = settled.reduce((a, p) => a + (p.result === "gewonnen" ? (p.tipicoOdds ?? p.statedOdds) - 1 : -1), 0); // gelöscht = verloren
    const clv = ps.filter((p) => p.closingOdds && p.statedOdds);
    const n = ps.length;
    return `<tr><td>${esc(src)}<div class="muted">${esc(ps[0].platform ?? "")}</div></td><td class="num">${n}</td><td class="num">${settled.length ? pct(profit / settled.length) : "–"}</td>
      <td class="num">${clv.length ? pct(clv.reduce((a, p) => a + p.statedOdds / p.closingOdds - 1, 0) / clv.length) : "–"}</td><td class="num">${pct(n / (n + 1000))}</td></tr>`;
  }).join("");
  $("#tipsterStats").innerHTML = picks.length
    ? `<div class="tablewrap"><table><tr><th>Quelle</th><th class="num">Tipps</th><th class="num">ROI (Tipico)</th><th class="num">Ø CLV</th><th class="num">Gewicht</th></tr>${rows}</table></div>`
    : '<p class="muted">Noch keine Tipster-Tipps erfasst.</p>';
}

// ------------------------------------------------------------------ Tabellen (offizielle Sofascore-Widgets)
// Erstellt mit dem kostenlosen Konfigurator auf widgets.sofascore.com, Saison 26/27.
// Zur neuen Saison dort neu erzeugen und die URLs hier ersetzen.
const SOFA = "https://widgets.sofascore.com/embed/tournament/";
const WIDGETS = [
  ["Premier League", "1/season/96668"], ["Bundesliga", "42/season/97464"], ["LaLiga", "36/season/97268"],
  ["Serie A", "33/season/95836"], ["Ligue 1", "4/season/96127"],
];
function renderTables() {
  const sel = $("#tableLeague");
  if (sel.options.length) return;
  sel.innerHTML = WIDGETS.map(([n], i) => `<option value="${i}">${esc(n)}</option>`).join("");
  const show = () => {
    const [n, path] = WIDGETS[sel.value];
    $("#tableFrame").innerHTML = `<iframe title="Tabelle ${esc(n)} (Sofascore)" loading="lazy" src="${SOFA}${path}/standings?widgetTitle=${encodeURIComponent(n)}&showCompetitionLogo=true&widgetTheme=${matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"}" frameborder="0" scrolling="no"></iframe>`;
  };
  sel.onchange = show; show();
}
document.querySelector('#tabs button[data-tab="tables"]').addEventListener("click", renderTables);
if (location.hash === "#tables") renderTables();
