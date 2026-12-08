// Feature switches (frontend). Self-contained.
//  1) Reads GET /api/features and hides every menu, shortcut, page and card whose feature is OFF.
//  2) Adds "Feature Switches" to the Admin Panel (ON/OFF for every function) via /api/admin/features*.
// Add before </body> in index.html:  <script src="/assets/features-ui.js" defer></script>
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const BTX = () => window.BT;

  // Same defaults as lib/features.js: only the tracking + alert features are ON until the server answers.
  const KEYS = ["address_track", "contract_track", "alerts", "bot_track", "community_monitor", "smart_money", "portfolio", "digest", "tx_explorer", "token_scanner", "dex", "market", "whales", "defi", "network_status", "trading_tools", "launchpad", "trading", "futures", "wallet_custodial", "subscription", "points", "referral", "export", "channels_autoalerts"];
  const CORE = new Set(["address_track", "contract_track", "alerts", "bot_track", "community_monitor"]);
  let flags = Object.fromEntries(KEYS.map(k => [k, CORE.has(k)]));

  // feature -> pages (sidebar, bottom bar, shortcuts and tabs with data-page="...")
  const PAGES = {
    address_track: ["wallets"], contract_track: ["contracts"], alerts: ["alerts"], community_monitor: ["community"],
    portfolio: ["portfolio"], tx_explorer: ["transactions"], token_scanner: ["tokens"], dex: ["dex"], whales: ["whales"],
    defi: ["defi"], network_status: ["networks"], trading_tools: ["tools"], trading: ["trade"], futures: ["futures"],
    wallet_custodial: ["assets"], subscription: ["subscription"]
  };
  const HREFS = { launchpad: ["launch.html", "swap.html", "swap-widget.html"] };   // data-href buttons
  const OPEN = { wallet: "address_track", contract: "contract_track" };            // data-open="wallet|contract" (Add Wallet / Add Contract)
  // Cards that have no data-page of their own: [element id, feature, closest() container]
  const CARDS = [["pfRefSub", "referral", ".card"], ["pfExpSub", "export", ".card"], ["dashPortfolioUsd", "portfolio", ".stat-card"],
    ["dashHistory", "portfolio", ".card"], ["homeNewCoins", "dex", ".card"], ["chCard", "channels_autoalerts", ".card"]];
  const QUICK_TEXT = { "Smart Money": "smart_money" };                           // shortcut buttons found by their title
  const EXTRA_CSS = { smart_money: ".smart-money-card,#btDiscover", digest: "#btDigest", points: "#mbcPoints,#mbcDailyBanner", market: "#ticker" };

  const css = document.createElement("style");
  css.textContent = ".ft-hide{display:none!important}" +
    Object.entries(EXTRA_CSS).map(([k, sel]) => sel.split(",").map(s => "body.ft-off-" + k + " " + s.trim()).join(",") + "{display:none!important}").join("") +
    `.ft-kv{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--border,#e2e7f3);font-size:12px}
.ft-kv .grow{flex:1;min-width:170px}.ft-kv .grow b{display:block;font-size:12.5px}.ft-kv .grow small{color:var(--muted,#667192);font-size:10.5px;line-height:1.4;display:block}
.ft-grp{font-size:10px;font-weight:800;letter-spacing:.08em;color:var(--muted,#667192);margin:14px 0 2px}`;
  document.head.appendChild(css);

  /* ------------------------------ apply to the UI ------------------------------ */
  const off = k => flags[k] === false;
  const blockedPages = () => new Set(Object.entries(PAGES).filter(([k]) => off(k)).flatMap(([, p]) => p));
  const blockedHrefs = () => Object.entries(HREFS).filter(([k]) => off(k)).flatMap(([, h]) => h);
  const hide = el => el && el.classList.add("ft-hide");

  function apply() {
    window.BT_FEATURES = Object.assign({}, flags);
    document.querySelectorAll(".ft-hide").forEach(el => el.classList.remove("ft-hide"));
    KEYS.forEach(k => document.body.classList.toggle("ft-off-" + k, off(k)));
    const bp = blockedPages(), bh = blockedHrefs();
    document.querySelectorAll("[data-page]").forEach(el => { if (bp.has(el.dataset.page)) hide(el); });
    document.querySelectorAll("[data-href]").forEach(el => { if (bh.some(h => String(el.dataset.href).includes(h))) hide(el); });
    document.querySelectorAll("[data-open]").forEach(el => { if (OPEN[el.dataset.open] && off(OPEN[el.dataset.open])) hide(el); });
    CARDS.forEach(([id, k, sel]) => { if (off(k)) { const e = $(id); hide(e && e.closest(sel)); } });
    document.querySelectorAll(".quick strong").forEach(s => { const k = QUICK_TEXT[s.textContent.trim()]; if (k && off(k)) hide(s.closest(".quick")); });
    const mn = $("mobileNav");   // keep the bottom bar evenly spaced
    if (mn) { const n = [...mn.children].filter(b => !b.classList.contains("ft-hide")).length; mn.style.gridTemplateColumns = "repeat(" + Math.max(1, Math.min(n, 6)) + ",1fr)"; }
    const act = document.querySelector(".page.active");   // the open page was switched OFF -> go to the dashboard
    if (act && act.id.startsWith("page-") && bp.has(act.id.slice(5))) { const home = document.querySelector('#sideNav [data-page="dashboard"]'); if (home) home.click(); }
  }

  // Block opening a switched-OFF page even from code paths such as nav.click() (capture phase runs before the app's own handlers).
  window.addEventListener("click", e => {
    const t = e.target && e.target.closest && e.target.closest("[data-page],[data-href]"); if (!t) return;
    if ((t.dataset.page && blockedPages().has(t.dataset.page)) || (t.dataset.href && blockedHrefs().some(h => String(t.dataset.href).includes(h)))) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);

  async function loadFlags() {
    try {
      const r = await fetch("/api/features", { cache: "no-store", credentials: "same-origin" });
      const d = await r.json();
      if (d && d.ok && d.features) flags = Object.assign({}, flags, d.features);
    } catch (e) { /* keep the last known flags */ }
    apply();
  }

  /* ------------------------------ Admin Panel card ------------------------------ */
  let box, list = [], busy = false;
  function mount() {
    if (box) return box;
    const body = $("adminBody"); if (!body) return null;
    box = document.createElement("div"); box.className = "card"; box.id = "ftAdmin"; box.style.marginBottom = "15px";
    box.innerHTML = '<div class="card-head"><div><div class="card-title">Feature Switches (ON / OFF)</div><div class="card-sub">Turn any function ON or OFF. OFF = hidden in the app, its API refused and its background worker skipped. Changes apply within ~15 seconds.</div></div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn small" id="ftReload" type="button">↻ Refresh</button><button class="btn small" id="ftReset" type="button">Reset to default</button></div></div>' +
      '<div id="ftList"><div class="empty">Loading…</div></div><div class="form-message" id="ftMsg"></div>';
    body.insertBefore(box, body.firstChild);
    box.addEventListener("click", onClick);
    return box;
  }
  function draw() {
    const row = f => `<div class="ft-kv"><div class="grow"><b>${esc(f.label)}</b><small>${esc(f.desc)}${f.forcedOff ? " · forced OFF by server setting FEATURES_FORCE_OFF" : ""}</small></div>` +
      `<span class="tag ${f.enabled ? "green" : ""}">${f.enabled ? "ON" : "OFF"}</span>` +
      `<button class="btn small ${f.enabled ? "" : "primary"}" type="button" data-ft="${esc(f.key)}" ${f.forcedOff ? "disabled" : ""}>${f.enabled ? "Turn OFF" : "Turn ON"}</button></div>`;
    const part = g => list.filter(f => f.group === g).map(row).join("");
    $("ftList").innerHTML = '<div class="ft-grp">CORE · TRACKING &amp; NOTIFICATIONS</div>' + part("core") + '<div class="ft-grp">EXTRA · PARKED FOR LATER</div>' + part("extra");
  }
  const say = t => { const m = $("ftMsg"); if (m) m.textContent = t || ""; };
  async function loadAdmin() {
    if (!BTX() || !BTX().backendUser || !mount()) return;
    try { const d = await BTX().apiRequest("/admin/features"); list = d.features || []; draw(); say(""); }
    catch (e) { $("ftList").innerHTML = '<div class="empty">' + esc(e.status === 403 ? "Admin access required." : "Could not load. Tap Refresh and try again.") + "</div>"; }
  }
  async function send(path, body, okMsg) {
    if (busy) return; busy = true; say("Saving…");
    try {
      const d = await BTX().apiRequest(path, { method: "POST", body: JSON.stringify(body || {}) });
      list = d.features || list; draw(); say(""); if (okMsg) BTX().toast(okMsg);
      await loadFlags();
    } catch (e) { say("Could not save. Please try again."); }
    busy = false;
  }
  function onClick(e) {
    if (e.target.closest("#ftReload")) return loadAdmin();
    if (e.target.closest("#ftReset")) { if (confirm("Reset every switch to its default? (Tracking + alerts ON, everything else OFF)")) send("/admin/features-reset", {}, "Reset to default"); return; }
    const b = e.target.closest("[data-ft]"); if (!b) return;
    const f = list.find(x => x.key === b.dataset.ft); if (!f) return;
    if (f.enabled && f.group === "core" && !confirm('Turn OFF "' + f.label + '"? Users will lose this part of the tracker.')) return;
    send("/admin/feature-set", { key: f.key, enabled: !f.enabled }, f.label + (f.enabled ? " is OFF" : " is ON"));
  }

  /* ----------------------------------- wiring ----------------------------------- */
  function init() {
    apply(); loadFlags(); mount();
    window.addEventListener("bt-auth", () => { loadFlags(); loadAdmin(); });
    window.addEventListener("bt-refresh", () => { loadFlags(); const p = $("page-admin"); if (p && p.classList.contains("active")) loadAdmin(); });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") loadFlags(); });
    document.querySelectorAll('[data-page="admin"]').forEach(b => b.addEventListener("click", () => setTimeout(loadAdmin, 400)));
    setTimeout(apply, 1500); setTimeout(apply, 4000);   // some cards are added by other scripts a little later
    if (BTX() && BTX().backendUser) loadAdmin();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
