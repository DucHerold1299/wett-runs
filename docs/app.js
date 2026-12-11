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
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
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
  await idbSet(null); localStorage.removeItem("wr_remember"); sessionStorage.removeItem("wr_session"); localStorage.removeItem("wr_gh");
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
  const names = ["meta", "runs", "slips", "predictions", "combos", "backtest", "results", "research", "tipsters", "notes"];
  const vals = await Promise.all(names.map((n) => load(n).catch(() => null)));
  names.forEach((n, i) => (D[n] = vals[i]));
  GH = await loadToken();
  if (GH) await refreshEditable();
  compat();
  const m = D.meta;
  $("#meta").textContent = m ? `Update: ${new Date(m.updatedAt).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })} · ${m.matchesInDb} Spiele · ${m.predictions} Prognosen` : "Noch kein Update.";
  if (m && Date.now() - new Date(m.updatedAt) > 24 * 36e5) banner(`Die Daten sind ${ago(Date.now() - new Date(m.updatedAt))} alt. Das automatische Update ist vermutlich fehlgeschlagen.`, "bad");
  if (!D.research) banner("Die tägliche Claude-Recherche hat noch keine Ergebnisse geliefert. Ausfälle und Aufstellungen sind deshalb noch nicht geprüft.");
  else if (Date.now() - new Date(D.research.updatedAt) > 30 * 36e5) banner(`Die Recherche ist ${ago(Date.now() - new Date(D.research.updatedAt))} alt.`);
  renderNext(); renderRuns(); renderSlips(); renderCombos(); renderGames(); renderResults(); initCalc(); renderModel(); renderTipsters(); renderEditCard(); renderGeneralNote();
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
      ${runEditor(r, open)}
    </div>`;
  }).join("");
  wireRunEditors();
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
      ${slipEditor(s)}
    </div>`;
  }).join("") : `<p class="muted">Noch keine Wettscheine eingetragen. Neue Scheine stellst du unter „Schein bauen“ zusammen und speicherst sie dort.</p>`;
  wireSlipEditors();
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
  const keepLg = $("#leagueFilter").value;
  $("#leagueFilter").innerHTML = '<option value="">Alle Ligen</option>' + leagues.map((l) => `<option>${esc(l)}</option>`).join("");
  if (leagues.includes(keepLg)) $("#leagueFilter").value = keepLg;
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
          <div class="gameprob">1 <b>${pct(p.prob.h, 0)}</b> · X <b>${pct(p.prob.d, 0)}</b> · 2 <b>${pct(p.prob.a, 0)}</b>${p.prob.o25 != null ? ` · Ü2,5 <b>${pct(p.prob.o25, 0)}</b>` : ""} ${agreePill(p.agreement)}${r ? ' <span class="pill">recherchiert</span>' : ""}${noteOf(keyOf(p)) ? ' <span class="pill">Notiz</span>' : ""}</div></div>
        ${gameNote(p)}
        <div class="hint">Chance = ${esc(p.probSource)}. Marge 1X2: ${pct(p.margin?.x12)}. Tester-Konsens (nur Zusatzinfo): 1 ${pct(p.consensus.h, 0)} · X ${pct(p.consensus.d, 0)} · 2 ${pct(p.consensus.a, 0)}.</div>
        ${tp}${p2}
        <details><summary>Warum? Begründung der drei Tester${r ? " und Recherche" : ""}</summary>
          ${p.testers.map(tester).join("")}${res}
          <p class="hint">${esc(p.agreement.text)} Ø-Quoten 1/X/2: ${dec(p.avgOdds.h)} / ${dec(p.avgOdds.d)} / ${dec(p.avgOdds.a)}.</p>
        </details></div>`;
    }).join("")).join("");
    wireGameNotes();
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
    slip.push({ key: k, code: o[0], match: `${p.home} – ${p.away}`, kickoff: p.kickoffBerlin, label: o[1], prob: o[2], marketOdds: o[3], odds: p.tipico?.[{ 1: "h", X: "d", 2: "a" }[o[0]]] ?? null });
    saveSlip(); drawSlip();
  };
  $("#calcClear").onclick = () => { slip = []; saveSlip(); $("#calcWarn").innerHTML = ""; drawSlip(); };
  $("#calcOwnAdd").onclick = () => {
    const match = $("#ownMatch").value.trim(), pick = $("#ownPick").value.trim(), kick = $("#ownKick").value;
    $("#calcWarn").innerHTML = "";
    if (!match || !pick) { $("#calcWarn").innerHTML = '<div class="warn">Bitte Spiel und Tipp eintragen.</div>'; return; }
    slip.push({ key: "eigen|" + match + "|" + Date.now(), code: null, match, kickoff: kick || null, label: pick, prob: null, marketOdds: null, odds: null });
    $("#ownMatch").value = ""; $("#ownPick").value = ""; $("#ownKick").value = "";
    saveSlip(); drawSlip();
  };
  $("#calcSave").onclick = (e) => act(e.target, "#calcSaveMsg", async () => {
    if (!slip.length) throw new Error("Der Schein ist leer.");
    if (slip.some((l) => !l.odds)) throw new Error("Bitte für jeden Tipp die Tipico-Quote eintragen.");
    const O = round2(slip.reduce((a, l) => a * l.odds, 1));
    if (O < 2) throw new Error("Die Gesamtquote liegt unter 2,00 und ist nach den Run-Regeln nicht erlaubt.");
    const P = slip.every((l) => l.prob != null) ? slip.reduce((a, l) => a * l.prob, 1) : null;
    const runs = [...document.querySelectorAll("#calcRuns input:checked")].map((x) => x.value);
    const now = new Date();
    const item = {
      id: now.toISOString().slice(0, 10) + "-" + now.getTime().toString(36), status: "Vorschlag (nicht platziert)", runs,
      title: $("#calcTitle").value.trim() || slip.map((l) => l.label).join(" + "), source: "Eingabe in der App",
      oddsCheckedAt: now.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) + " (Eingabe)", oddsCheckedISO: now.toISOString(),
      legs: slip.map((l) => ({ match: l.match, kickoff: l.kickoff ? fmtKick(l.kickoff) : "–", market: marketOf(l.code), pick: l.label,
        tipicoOdds: l.odds, kickoffISO: l.kickoff ? l.kickoff.slice(0, 16) + ":00" + berlinOffset(l.kickoff) : null, closingOdds: null })),
      totalOdds: O, probEstimate: P != null ? [round2(P), round2(P)] : null, note: $("#calcNote").value.trim() || null,
    };
    await saveData("slips", (o) => { (o.items ??= []).unshift(item); }, `Wettschein ${item.title}`);
    $("#calcTitle").value = ""; $("#calcNote").value = "";
    renderSlips(); renderNext(); renderRuns();
    return "Gespeichert. Der Schein steht jetzt unter „Wettscheine“.";
  });
  $("#calcRuns").innerHTML = (D.runs?.runs ?? []).map((r) => `<label class="chk"><input type="checkbox" value="${esc(r.id)}"> ${esc(r.name)}</label>`).join(" ");
  drawSlip();
}
function drawSlip() {
  $("#calcTable").innerHTML = slip.length ? `<tr><th>Spiel / Tipp</th><th class="num">Chance %</th><th class="num">Tipico-Quote</th><th></th></tr>` +
    slip.map((l, i) => `<tr><td>${esc(l.match)}<div class="muted">${esc(l.label)} · ${fmtKick(l.kickoff)}</div></td>
      <td class="num"><input class="prob" inputmode="decimal" aria-label="Wahrscheinlichkeit ${esc(l.label)}" data-i="${i}" placeholder="?" value="${l.prob != null ? (l.prob * 100).toFixed(1).replace(".", ",") : ""}"></td>
      <td class="num"><input class="odds" inputmode="decimal" aria-label="Tipico-Quote ${esc(l.label)}" data-i="${i}" placeholder="z. B. 1,45" value="${l.odds != null ? String(l.odds).replace(".", ",") : ""}"></td>
      <td><button data-del="${i}" aria-label="Tipp entfernen">✕</button></td></tr>`).join("") : "";
  $("#calcTable").querySelectorAll("input.odds").forEach((x) => x.oninput = () => { const v = parseFloat(x.value.replace(",", ".")); slip[x.dataset.i].odds = v > 1 ? v : null; saveSlip(); summary(); });
  $("#calcTable").querySelectorAll("input.prob").forEach((x) => x.oninput = () => { const v = parseFloat(x.value.replace(",", ".")); if (v > 0 && v < 100) { slip[x.dataset.i].prob = v / 100; saveSlip(); summary(); } });
  $("#calcTable").querySelectorAll("button[data-del]").forEach((b) => b.onclick = () => { slip.splice(b.dataset.del, 1); saveSlip(); drawSlip(); });
  summary();
}
function summary() {
  if (!slip.length) { $("#calcSummary").innerHTML = '<p class="muted">Noch keine Tipps im Schein. Der Schein bleibt auf diesem Gerät gespeichert.</p>'; return; }
  const P = slip.every((l) => l.prob != null) ? slip.reduce((a, l) => a * l.prob, 1) : null;
  if (slip.some((l) => !l.odds)) { $("#calcSummary").innerHTML = `<p>Trefferchance: <strong>${P != null ? pct(P) : "unbekannt"}</strong>. Trage für jeden Tipp die aktuelle Tipico-Quote ein.</p>`; return; }
  const O = slip.reduce((a, l) => a * l.odds, 1);
  if (P == null) { $("#calcSummary").innerHTML = `<p>Gesamtquote <strong>${dec(O)}</strong> ${O >= 2 ? '<span class="pill good">≥ 2,00</span>' : '<span class="pill bad">unter 2,00, nicht erlaubt</span>'} · Trefferchance unbekannt: trage für eigene Spiele eine geschätzte Chance ein.</p>`; return; }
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

// ------------------------------------------------------------------ Eingaben speichern (verschlüsselt über GitHub)
// Die Seite schreibt Runs, Wettscheine und Notizen verschlüsselt ins Repository. Dafür braucht jedes Gerät einmal
// einen Fine-grained Token mit „Contents: Read and write“ nur für wett-runs. Der Token liegt mit dem
// Seitenschlüssel verschlüsselt im Browser und wird beim Abmelden gelöscht.
const REPO = "DucHerold1299/wett-runs", BRANCH = "main";
const EDITABLE = { runs: "docs/data/runs.json.enc", slips: "docs/data/slips.json.enc", notes: "docs/data/notes.json.enc" };
const DEFAULTS = { runs: () => ({ runs: [] }), slips: () => ({ items: [] }), notes: () => ({ general: "", games: {} }) };
let GH = null;
const round2 = (x) => Math.round(x * 100) / 100;
const num = (s) => { const v = parseFloat(String(s ?? "").replace(",", ".")); return Number.isFinite(v) ? v : null; };
const berlinOffset = (iso) => { const m = +iso.slice(5, 7); return m >= 4 && m <= 10 ? "+02:00" : "+01:00"; };
const marketOf = (code) => ({ 1: "1X2", X: "1X2", 2: "1X2", "1X": "Doppelte Chance", X2: "Doppelte Chance", "Ü2.5": "Tore", "U2.5": "Tore", BTTS: "Beide treffen", "!BTTS": "Beide treffen" }[code] ?? "eigene Eingabe");
const canEdit = () => !!GH;
const canEncrypt = () => !!KEY?.usages?.includes("encrypt");
const toB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const utf8B64 = (str) => toB64(new TextEncoder().encode(str));
async function encryptWith(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj, null, 1)));
  return { v: 2, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
}
async function loadToken() {
  const s = localStorage.getItem("wr_gh");
  if (!s || !KEY) return null;
  try { return (await decryptWith(KEY, JSON.parse(s))).t; } catch { return null; }
}
function gh(path, opts = {}, token = GH) {
  return fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...opts, cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
}
async function ghRead(name, token = GH) {
  const r = await gh(`contents/${EDITABLE[name]}?ref=${BRANCH}`, {}, token);
  if (r.status === 404) return { sha: null, data: null };
  if (r.status === 401) throw new Error("Der GitHub-Token ist ungültig oder abgelaufen.");
  if (!r.ok) throw new Error(`GitHub antwortet mit Fehler ${r.status}.`);
  const j = await r.json();
  return { sha: j.sha, data: await decryptWith(KEY, JSON.parse(atob(j.content.replace(/\s/g, "")))) };
}
// Mit Token direkt aus GitHub lesen: so sind Eingaben von anderen Geräten sofort da (Pages braucht bis zu 10 Min.)
async function refreshEditable() {
  await Promise.all(Object.keys(EDITABLE).map(async (n) => { try { const { data } = await ghRead(n); if (data) D[n] = data; } catch (e) { console.warn(n, e); } }));
}
// Liest die aktuelle Fassung, wendet die Änderung an und schreibt sie zurück; bei gleichzeitiger Änderung neu versuchen.
async function saveData(name, mutate, what) {
  if (!GH) throw new Error("Zum Speichern bitte zuerst unter „Info“ einen GitHub-Token hinterlegen.");
  if (!canEncrypt()) throw new Error("Bitte einmal abmelden und neu anmelden, dann kann diese Seite speichern.");
  for (let attempt = 0; attempt < 4; attempt++) {
    const { sha, data } = await ghRead(name);
    const obj = data ?? DEFAULTS[name]();
    mutate(obj);
    obj.updatedAt = new Date().toISOString();
    const body = { message: `Eingabe in der App: ${what}`.slice(0, 120), branch: BRANCH, content: utf8B64(JSON.stringify(await encryptWith(KEY, obj))) };
    if (sha) body.sha = sha;
    const r = await gh(`contents/${EDITABLE[name]}`, { method: "PUT", body: JSON.stringify(body) });
    if (r.ok) { D[name] = obj; return obj; }
    if (r.status === 409 || r.status === 422) { await new Promise((res) => setTimeout(res, 800 * (attempt + 1))); continue; }
    if (r.status === 401) throw new Error("Der GitHub-Token ist ungültig oder abgelaufen. Bitte unter „Info“ einen neuen hinterlegen.");
    if (r.status === 403 || r.status === 404) throw new Error("Der Token darf nicht in wett-runs schreiben. Er braucht „Contents: Read and write“ für dieses Repository.");
    throw new Error(`GitHub antwortet mit Fehler ${r.status}.`);
  }
  throw new Error("Gerade wurde gleichzeitig etwas anderes gespeichert. Bitte noch einmal versuchen.");
}
// Führt eine Speicheraktion aus und zeigt Erfolg oder Fehler neben dem Knopf
async function act(btn, msgSel, fn) {
  const msg = typeof msgSel === "string" ? $(msgSel) : msgSel;
  btn.disabled = true;
  if (msg) { msg.className = "savemsg muted"; msg.textContent = "Speichere …"; }
  try {
    const ok = await fn();
    if (msg && document.body.contains(msg)) { msg.className = "savemsg pos"; msg.textContent = ok || "Gespeichert."; }
  } catch (e) {
    console.error(e);
    if (msg && document.body.contains(msg)) { msg.className = "savemsg neg"; msg.textContent = e.message || String(e); }
  } finally { btn.disabled = false; }
}
const editHint = () => '<p class="hint">Zum Eintragen einmal unter <a href="#info" data-goto="info">Info</a> einen GitHub-Token hinterlegen.</p>';
document.addEventListener("click", (e) => {
  const a = e.target.closest("[data-goto]");
  if (!a) return;
  e.preventDefault();
  document.querySelector(`#tabs button[data-tab="${a.dataset.goto}"]`)?.click();
  $("#editCard")?.scrollIntoView({ behavior: "smooth" });
});
const today = () => new Date().toLocaleDateString("sv-SE"); // JJJJ-MM-TT in Ortszeit

// ---------- Einstellungen
function renderEditCard() {
  const st = $("#ghStatus");
  if (GH) st.innerHTML = '<span class="pill good">aktiv</span> Eingaben werden auf allen Geräten gespeichert, auf denen ein Token hinterlegt ist.';
  else st.innerHTML = '<span class="pill">aus</span> Noch kein Token auf diesem Gerät. Ohne Token kannst du alles ansehen, aber nichts eintragen.';
  if (!canEncrypt()) st.innerHTML += '<div class="warn bad">Diese Anmeldung stammt von einer älteren Version der Seite. Bitte einmal abmelden und neu anmelden, damit Speichern funktioniert.</div>';
  $("#ghRemove").hidden = !GH;
  $("#ghSave").onclick = (e) => act(e.target, "#ghMsg", async () => {
    const t = $("#ghToken").value.trim();
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(t)) throw new Error("Das sieht nicht wie ein GitHub-Token aus (beginnt mit github_pat_).");
    if (!canEncrypt()) throw new Error("Bitte erst abmelden und neu anmelden.");
    await ghRead("runs", t); // prüft Lesezugriff und Passwort
    localStorage.setItem("wr_gh", JSON.stringify(await encryptWith(KEY, { t })));
    GH = t; $("#ghToken").value = "";
    await refreshEditable();
    renderEditCard(); renderRuns(); renderSlips(); renderNext(); renderGames(); renderGeneralNote(); initCalc();
    return "Token gespeichert. Ob er schreiben darf, zeigt sich beim ersten Speichern.";
  });
  $("#ghRemove").onclick = () => { localStorage.removeItem("wr_gh"); GH = null; renderEditCard(); renderRuns(); renderSlips(); renderGames(); renderGeneralNote(); $("#ghMsg").textContent = "Token von diesem Gerät entfernt."; };
}

// ---------- Runs
function runEditor(r, open) {
  if (!canEdit()) return "";
  const slips = (D.slips?.items ?? []).filter((s) => !/verworfen/i.test(s.status));
  const place = r.balance > 0 && !open ? `<div class="form">
      <strong>Wette eintragen</strong>
      <div class="calcrow">
        <label>Datum<input type="date" data-f="date" value="${today()}"></label>
        <label>Einsatz €<input class="odds" inputmode="decimal" data-f="stake" value="${String(r.balance).replace(".", ",")}"></label>
        <label>Quote<input class="odds" inputmode="decimal" data-f="odds" placeholder="2,10"></label>
        <label>Schein<select data-f="slip"><option value="">–</option>${slips.map((s) => `<option value="${esc(s.id)}" data-odds="${s.totalOdds}">${esc(s.title)} (${dec(s.totalOdds)})</option>`).join("")}</select></label>
      </div>
      <button class="primary" data-act="place">Als offen eintragen</button></div>` : "";
  const settle = open ? `<div class="form"><strong>Offene Wette: ${eur(open.stake)} @ ${dec(open.odds)}</strong>
      <div class="calcrow"><button class="primary" data-act="won">Gewonnen (${eur(round2(open.stake * open.odds))})</button><button data-act="lost">Verloren</button></div></div>` : "";
  return `<details class="edit" data-run="${esc(r.id)}"><summary>Eintragen</summary>${place}${settle}
    <div class="form"><strong>Kontostand korrigieren</strong><div class="calcrow"><input class="odds" inputmode="decimal" data-f="balance" value="${String(r.balance).replace(".", ",")}" aria-label="Kontostand ${esc(r.name)}"><button data-act="balance">Übernehmen</button></div></div>
    ${r.history.length ? '<button data-act="undo">Letzten Eintrag löschen</button>' : ""}
    <p class="savemsg" role="status"></p></details>`;
}
function wireRunEditors() {
  $("#runHint")?.remove();
  if (!canEdit()) { if ((D.runs?.runs ?? []).length) $("#runCards").insertAdjacentHTML("afterend", `<div id="runHint">${editHint()}</div>`); return; }
  const openIds = [...document.querySelectorAll("#runCards details.edit[open]")].map((d) => d.dataset.run);
  document.querySelectorAll("#runCards details.edit").forEach((box) => {
    const id = box.dataset.run, msg = box.querySelector(".savemsg");
    const f = (n) => box.querySelector(`[data-f="${n}"]`);
    const run = (o) => { const r = o.runs.find((x) => x.id === id); if (!r) throw new Error("Run nicht gefunden."); return r; };
    const done = () => { renderRuns(); renderNext(); const b = document.querySelector(`#runCards details.edit[data-run="${id}"]`); if (b) { b.open = true; b.querySelector(".savemsg").className = "savemsg pos"; b.querySelector(".savemsg").textContent = "Gespeichert."; } };
    f("slip")?.addEventListener("change", (e) => { const o = e.target.selectedOptions[0]?.dataset.odds; if (o) f("odds").value = String(o).replace(".", ","); });
    box.querySelectorAll("button[data-act]").forEach((b) => b.onclick = () => act(b, msg, async () => {
      const a = b.dataset.act;
      if (a === "place") {
        const stake = num(f("stake").value), odds = num(f("odds").value);
        if (!(stake > 0)) throw new Error("Bitte einen Einsatz eintragen.");
        if (!(odds >= 2)) throw new Error("Die Quote muss mindestens 2,00 sein (Run-Regel).");
        await saveData("runs", (o) => run(o).history.push({ id: Date.now().toString(36), date: f("date").value || today(), slipId: f("slip").value || null, stake: round2(stake), odds, result: "offen", payout: null }), `${id}: Wette eingetragen`);
      } else if (a === "won" || a === "lost") {
        await saveData("runs", (o) => {
          const r = run(o), h = r.history.find((x) => x.result === "offen");
          if (!h) throw new Error("Keine offene Wette mehr (vielleicht schon auf einem anderen Gerät abgerechnet).");
          h.balanceBefore = r.balance;
          h.result = a === "won" ? "gewonnen" : "verloren";
          h.payout = a === "won" ? round2(h.stake * h.odds) : 0;
          r.balance = round2(Math.max(0, r.balance - h.stake + h.payout));
          r.status = r.balance <= 0 ? "beendet" : "aktiv";
        }, `${id}: Wette ${a === "won" ? "gewonnen" : "verloren"}`);
      } else if (a === "balance") {
        const v = num(f("balance").value);
        if (v == null || v < 0) throw new Error("Bitte einen gültigen Kontostand eintragen.");
        await saveData("runs", (o) => { const r = run(o); r.balance = round2(v); r.status = v <= 0 ? "beendet" : "aktiv"; }, `${id}: Kontostand ${v}`);
      } else if (a === "undo") {
        await saveData("runs", (o) => {
          const r = run(o), h = r.history.pop();
          if (h && h.result !== "offen" && h.balanceBefore != null) { r.balance = h.balanceBefore; r.status = r.balance > 0 ? "aktiv" : "beendet"; }
        }, `${id}: letzten Eintrag gelöscht`);
      }
      done();
    }));
  });
  openIds.forEach((id) => { const b = document.querySelector(`#runCards details.edit[data-run="${id}"]`); if (b) b.open = true; });
}

// ---------- Wettscheine
const SLIP_STATES = ["Vorschlag (nicht platziert)", "platziert", "gewonnen", "verloren", "verworfen"];
function slipEditor(s) {
  if (!canEdit()) return "";
  return `<details class="edit" data-slip="${esc(s.id)}"><summary>Bearbeiten</summary>
    <div class="form"><div class="calcrow">
      <label>Status<select data-f="status">${[...new Set([s.status, ...SLIP_STATES])].map((x) => `<option${x === s.status ? " selected" : ""}>${esc(x)}</option>`).join("")}</select></label>
    </div>
    <div class="tablewrap"><table><tr><th>Spiel</th><th class="num">Tipico</th><th class="num">Schlussquote</th></tr>
      ${s.legs.map((l, i) => `<tr><td>${esc(l.match)}<div class="muted">${esc(l.pick)}</div></td><td class="num"><input class="odds" inputmode="decimal" data-leg="${i}" data-k="tipicoOdds" value="${l.tipicoOdds != null ? String(l.tipicoOdds).replace(".", ",") : ""}" aria-label="Tipico-Quote ${esc(l.match)}"></td>
        <td class="num"><input class="odds" inputmode="decimal" data-leg="${i}" data-k="closingOdds" value="${l.closingOdds != null ? String(l.closingOdds).replace(".", ",") : ""}" placeholder="–" aria-label="Schlussquote ${esc(l.match)}"></td></tr>`).join("")}
    </table></div>
    <label>Notiz<textarea data-f="note" rows="2">${esc(s.note ?? "")}</textarea></label>
    <label class="chk"><input type="checkbox" data-f="recheck"> Tipico-Quoten gerade neu geprüft (Prüfzeit auf jetzt setzen)</label>
    <div class="calcrow"><button class="primary" data-act="save">Speichern</button><button data-act="delete">Schein löschen</button></div>
    <p class="savemsg" role="status"></p></div></details>`;
}
function wireSlipEditors() {
  if (!canEdit()) { if ((D.slips?.items ?? []).length) $("#slipList").insertAdjacentHTML("beforeend", editHint()); return; }
  document.querySelectorAll("#slipList details.edit").forEach((box) => {
    const id = box.dataset.slip, msg = box.querySelector(".savemsg");
    box.querySelectorAll("button[data-act]").forEach((b) => b.onclick = () => act(b, msg, async () => {
      if (b.dataset.act === "delete") {
        if (b.dataset.sure !== "1") { b.dataset.sure = "1"; b.textContent = "Wirklich löschen?"; throw new Error("Zum Löschen noch einmal klicken."); }
        await saveData("slips", (o) => { o.items = (o.items ?? []).filter((x) => x.id !== id); }, `Wettschein gelöscht`);
      } else {
        const status = box.querySelector('[data-f="status"]').value, note = box.querySelector('[data-f="note"]').value.trim();
        const recheck = box.querySelector('[data-f="recheck"]').checked;
        const legVals = [...box.querySelectorAll("input[data-leg]")].map((x) => [+x.dataset.leg, x.dataset.k, num(x.value)]);
        if (legVals.some(([, k, v]) => v != null && v <= 1)) throw new Error("Quoten müssen größer als 1 sein.");
        await saveData("slips", (o) => {
          const s = (o.items ?? []).find((x) => x.id === id);
          if (!s) throw new Error("Schein nicht gefunden (vielleicht auf einem anderen Gerät gelöscht).");
          s.status = status; s.note = note || null;
          legVals.forEach(([i, k, v]) => { if (s.legs[i]) s.legs[i][k] = v; });
          if (s.legs.every((l) => l.tipicoOdds)) s.totalOdds = round2(s.legs.reduce((a, l) => a * l.tipicoOdds, 1));
          if (recheck) { const n = new Date(); s.oddsCheckedISO = n.toISOString(); s.oddsCheckedAt = n.toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" }) + " (Eingabe)"; }
        }, `Wettschein ${status}`);
      }
      renderSlips(); renderNext(); renderRuns();
      return "Gespeichert.";
    }));
  });
}

// ---------- Notizen
const noteOf = (k) => D.notes?.games?.[k]?.text || "";
function gameNote(p) {
  const k = keyOf(p), t = noteOf(k);
  if (!canEdit()) return t ? `<div class="note"><strong>Meine Notiz:</strong> ${esc(t)}</div>` : "";
  return `<details class="edit note-edit"${t ? " open" : ""} data-key="${esc(k)}"><summary>Meine Notiz</summary>
    <textarea rows="2" aria-label="Notiz zu ${esc(p.home)} – ${esc(p.away)}">${esc(t)}</textarea>
    <div class="calcrow"><button data-act="note">Notiz speichern</button><span class="savemsg" role="status"></span></div></details>`;
}
function wireGameNotes() {
  document.querySelectorAll("#gameList details.note-edit").forEach((box) => {
    const b = box.querySelector("button"), msg = box.querySelector(".savemsg");
    b.onclick = () => act(b, msg, async () => {
      const k = box.dataset.key, text = box.querySelector("textarea").value.trim();
      await saveData("notes", (o) => { o.games ??= {}; if (text) o.games[k] = { text, updatedAt: new Date().toISOString() }; else delete o.games[k]; }, "Notiz zu einem Spiel");
      return "Gespeichert.";
    });
  });
}
function renderGeneralNote() {
  const t = D.notes?.general || "";
  const el = $("#generalNote");
  if (!canEdit()) { el.innerHTML = t ? `<div class="card"><strong>Notizen</strong><p class="prewrap">${esc(t)}</p></div>` : ""; return; }
  el.innerHTML = `<details class="card edit"${t ? " open" : ""}><summary>Notizen</summary><textarea rows="4" aria-label="Allgemeine Notizen">${esc(t)}</textarea>
    <div class="calcrow"><button>Notizen speichern</button><span class="savemsg" role="status"></span></div></details>`;
  const b = el.querySelector("button");
  b.onclick = () => act(b, el.querySelector(".savemsg"), async () => {
    const text = el.querySelector("textarea").value;
    await saveData("notes", (o) => { o.general = text; }, "Allgemeine Notizen");
    return "Gespeichert.";
  });
}
