// Central feature switches (ON/OFF) controlled from Admin Panel -> Feature Switches.
// - Core tracking + alert features are ON by default; everything else is OFF by default (turn on later from the admin panel).
// - Stored in table `feature_flags` (created automatically on first use, no SQL to run).
// - Optional hard kill from env (no DB needed):  FEATURES_FORCE_OFF=futures,trading,wallet_custodial
// - If the database cannot be read, the defaults below apply (core ON, rest OFF).
import { db } from "./db.js";

// group: "core" = the tracking + notification system, "extra" = everything that is parked for later.
export const FEATURES = [
  // ---------------- CORE (default ON) ----------------
  { key: "address_track", group: "core", on: true, label: "Address tracking (Wallet Terminal)", desc: "Save wallets, cloud-synced watchlist, live wallet activity." },
  { key: "contract_track", group: "core", on: true, label: "Contract tracking (Smart Contracts)", desc: "Contract monitor page: ownership, upgrade, pause, role changes, contract activity." },
  { key: "alerts", group: "core", on: true, label: "Notification alerts (Alert Center)", desc: "Price + on-chain (wallet / whale / contract) alert rules, alert history, Telegram delivery worker." },
  { key: "bot_track", group: "core", on: true, label: "Bot tracking commands (private chat)", desc: "/track /watchwallet /watchactivity /watchcontract /watchlist /unwatch and the watch scanner." },
  { key: "community_monitor", group: "core", on: true, label: "Community Monitor (groups & channels)", desc: "Auto-detect addresses / contracts / tx in groups and channels, /track in groups, contract BUY/SELL alerts." },
  // ---------------- EXTRA (default OFF) ----------------
  { key: "smart_money", group: "extra", on: false, label: "Smart Money", desc: "Smart wallet ranking, discovery, contract-to-wallet analysis, hourly signal worker." },
  { key: "portfolio", group: "extra", on: false, label: "Portfolio & PnL", desc: "Portfolio balances, history, PnL / win rate, report." },
  { key: "digest", group: "extra", on: false, label: "Daily digest", desc: "Daily portfolio / activity digest message and its worker." },
  { key: "tx_explorer", group: "extra", on: false, label: "Transaction Explorer", desc: "Tx hash / wallet history lookup and multi-chain balance view." },
  { key: "token_scanner", group: "extra", on: false, label: "Token Intelligence (scanner)", desc: "Token risk scanner page." },
  { key: "dex", group: "extra", on: false, label: "DEX Screener", desc: "Trending, new pairs, buy/sell pressure, New Coins on dashboard." },
  { key: "market", group: "extra", on: false, label: "Market data (ticker, coin search)", desc: "Market overview, coin details, new coins, top ticker, /price bot command." },
  { key: "whales", group: "extra", on: false, label: "Whale Terminal", desc: "Large transfer feed page." },
  { key: "defi", group: "extra", on: false, label: "DeFi Analytics", desc: "TVL and DEX volume page." },
  { key: "network_status", group: "extra", on: false, label: "Network Status", desc: "Live chain health page." },
  { key: "trading_tools", group: "extra", on: false, label: "Trading Tools", desc: "Chart and calculator page." },
  { key: "launchpad", group: "extra", on: false, label: "Launchpad / Create Coin / Swap", desc: "Pump-style launchpad, coin pages, Phantom wallet link, swap links." },
  { key: "trading", group: "extra", on: false, label: "Spot Trading", desc: "Spot trade page and API." },
  { key: "futures", group: "extra", on: false, label: "Futures Trading", desc: "Futures page, API and worker." },
  { key: "wallet_custodial", group: "extra", on: false, label: "Assets / Internal wallet", desc: "Internal wallet, deposits, withdrawals, Assets page." },
  { key: "subscription", group: "extra", on: false, label: "Subscription & payments", desc: "Plans page, USDT payments, deposit auto-detect, free trial." },
  { key: "points", group: "extra", on: false, label: "MBC Points", desc: "Points, daily reward, bot claim button." },
  { key: "referral", group: "extra", on: false, label: "Referral", desc: "Referral links and bonus." },
  { key: "export", group: "extra", on: false, label: "Data export", desc: "Export your data (CSV) from My Profile." },
  { key: "channels_autoalerts", group: "extra", on: false, label: "Telegram Channels auto posts", desc: "Scheduled price / new token / gainers / trending posts to your channels (admin)." }
];
const BY_KEY = new Map(FEATURES.map(f => [f.key, f]));
export const isFeatureKey = k => BY_KEY.has(k);

// Route -> feature. First match wins (put the more specific path first). A path matches itself and everything below it.
const ROUTES = [
  ["/api/watchlist", "address_track"],
  ["/api/wallet/multichain", "tx_explorer"],
  ["/api/cron/wallet-deposits", "wallet_custodial"],
  ["/api/wallet", "wallet_custodial"],
  ["/api/contract/intelligence", "smart_money"],
  ["/api/contract/activity", "contract_track"],
  ["/api/smart-money", "smart_money"],
  ["/api/cron/smart-money", "smart_money"],
  ["/api/portfolio", "portfolio"],
  ["/api/pnl", "portfolio"],
  ["/api/digest", "digest"],
  ["/api/cron/digest", "digest"],
  ["/api/tx", "tx_explorer"],
  ["/api/scanner", "token_scanner"],
  ["/api/dex", "dex"],
  ["/api/market/whales", "whales"],
  ["/api/market", "market"],
  ["/api/defi", "defi"],
  ["/api/network", "network_status"],
  ["/api/launch", "launchpad"],
  ["/api/token", "launchpad"],
  ["/api/phantom", "launchpad"],
  ["/api/trading", "trading"],
  ["/api/cron/futures", "futures"],
  ["/api/futures", "futures"],
  ["/api/subscription", "subscription"],
  ["/api/trial", "subscription"],
  ["/api/cron/deposits", "subscription"],
  ["/api/points", "points"],
  ["/api/referral", "referral"],
  ["/api/export", "export"],
  ["/api/alerts", "alerts"],
  ["/api/cron/onchain", "alerts"],
  ["/api/community", "community_monitor"],
  ["/api/cron/community-contracts", "community_monitor"],
  ["/api/cron/channels", "channels_autoalerts"]
  // Not gated here on purpose: /api/auth, /api/profile, /api/admin (always open for admins), /api/status, /api/forcejoin,
  // /api/telegram/webhook, /api/cron/maintenance, /api/cron/alerts and /api/cron/chat-watches (these gate their own parts inside).
];
export function featureForPath(path) {
  for (const [p, k] of ROUTES) if (path === p || path.startsWith(p + "/")) return k;
  return null;
}

// ---------------- storage ----------------
let ready = null;
const ensure = () => ready || (ready = db().query(
  `CREATE TABLE IF NOT EXISTS feature_flags (
     key TEXT PRIMARY KEY,
     enabled BOOLEAN NOT NULL,
     updated_by TEXT,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`).catch(e => { ready = null; throw e; }));

let cache = null, cacheAt = 0;
const TTL_MS = 15000;   // each warm instance re-reads the flags at most every 15 s
async function rows(force = false) {
  if (!force && cache && Date.now() - cacheAt < TTL_MS) return cache;
  try {
    await ensure();
    const r = await db().query(`SELECT key, enabled, updated_at FROM feature_flags`);
    cache = Object.fromEntries(r.rows.map(x => [x.key, x]));
    cacheAt = Date.now();
  } catch {
    if (!cache) { cache = {}; cacheAt = Date.now() - TTL_MS + 3000; }   // DB unreachable: use defaults, retry in ~3 s
  }
  return cache;
}
const forcedOff = () => new Set(String(process.env.FEATURES_FORCE_OFF || "").split(",").map(s => s.trim()).filter(Boolean));

export async function featureOn(key) {
  const f = BY_KEY.get(key);
  if (!f) return false;
  if (forcedOff().has(key)) return false;
  const row = (await rows())[key];
  return row ? row.enabled : f.on;
}
export const anyFeatureOn = async keys => { for (const k of keys) if (await featureOn(k)) return true; return false; };

// { key: boolean } for every feature (what the app uses to hide/show menus).
export async function publicFlags() {
  const r = await rows(), off = forcedOff();
  return Object.fromEntries(FEATURES.map(f => [f.key, off.has(f.key) ? false : (r[f.key] ? r[f.key].enabled : f.on)]));
}
// Full list for the admin panel.
export async function adminFeatureList() {
  const r = await rows(true), off = forcedOff();
  return FEATURES.map(f => ({
    key: f.key, group: f.group, label: f.label, desc: f.desc, defaultOn: f.on,
    enabled: off.has(f.key) ? false : (r[f.key] ? r[f.key].enabled : f.on),
    forcedOff: off.has(f.key), changed: Boolean(r[f.key]), updatedAt: r[f.key]?.updated_at || null
  }));
}
export async function setFeature(key, enabled, by) {
  if (!BY_KEY.has(key)) return false;
  await ensure();
  await db().query(
    `INSERT INTO feature_flags (key, enabled, updated_by, updated_at) VALUES ($1,$2,$3,NOW())
     ON CONFLICT (key) DO UPDATE SET enabled=EXCLUDED.enabled, updated_by=EXCLUDED.updated_by, updated_at=NOW()`,
    [key, Boolean(enabled), by == null ? null : String(by)]);
  cache = null;
  return true;
}
export async function resetFeatures() {
  await ensure();
  await db().query(`DELETE FROM feature_flags`);
  cache = null;
}
