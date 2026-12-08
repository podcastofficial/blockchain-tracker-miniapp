
import crypto from "node:crypto";
import { db } from "../lib/db.js";
import { send, methodNotAllowed, getBearer } from "../lib/http.js";
import { verifyTelegramInitData } from "../lib/telegram.js";
import { createSession, readSession } from "../lib/session.js";
import { rateLimited, clientKey } from "../lib/ratelimit.js";
import { renderKey, loadTemplates } from "../lib/templates.js";
import { forceJoinApi, joinBlocked } from "../lib/forcejoin.js";
import { ensureOpsSchema, logError, cronBeat } from "../lib/usage.js";
import { featureOn, anyFeatureOn, featureForPath, publicFlags } from "../lib/features.js";

// Lazy loading: a module is only loaded (parsed) when its route is really called -> far less CPU on every cold start.
const lazy = (load, name) => async (...a) => (await load())[name](...a);
const verifyOnChain = lazy(() => import("../lib/chain.js"), "verifyOnChain");
const portfolioBalances = lazy(() => import("../lib/portfolio.js"), "portfolioBalances");
const portfolioHistory = lazy(() => import("../lib/portfolio.js"), "portfolioHistory");
const onchainAlerts = lazy(() => import("../lib/onchain_alerts.js"), "onchainAlerts");
const cronOnchain = lazy(() => import("../lib/onchain_alerts.js"), "cronOnchain");
const contractActivity = lazy(() => import("../lib/onchain_alerts.js"), "contractActivity");
const networkStatus = lazy(() => import("../lib/netstatus.js"), "networkStatus");
const marketOverview = lazy(() => import("../lib/market.js"), "marketOverview");
const whaleFeed = lazy(() => import("../lib/market.js"), "whaleFeed");
const coinProxy = lazy(() => import("../lib/market.js"), "coinProxy");
const newCoinsFeed = lazy(() => import("../lib/market.js"), "newCoinsFeed");
const limitsFor = lazy(() => import("../lib/plans.js"), "limitsFor");
const watchlist = lazy(() => import("../lib/watchlist.js"), "watchlist");
const defiOverview = lazy(() => import("../lib/defi.js"), "defiOverview");
const txHistory = lazy(() => import("../lib/txhistory.js"), "txHistory");
const pnlRoute = lazy(() => import("../lib/pnl.js"), "pnlRoute");
const contractIntelligence = lazy(() => import("../lib/contract_intelligence.js"), "contractIntelligence");
const multiChainOverview = lazy(() => import("../lib/multichain.js"), "multiChainOverview");
const telegramWebhook = lazy(() => import("../lib/bot.js"), "telegramWebhook");
const cronChannels = lazy(() => import("../lib/channels.js"), "cronChannels");
const profile = lazy(() => import("../lib/profile.js"), "profile");
const codeLogin = lazy(() => import("../lib/loginCode.js"), "codeLogin");
const logout = lazy(() => import("../lib/loginCode.js"), "logout");
const referral = lazy(() => import("../lib/referral.js"), "referral");
const attachReferral = lazy(() => import("../lib/referral.js"), "attachReferral");
const alertHistory = lazy(() => import("../lib/history.js"), "alertHistory");
const confirmPayment = lazy(() => import("../lib/payments.js"), "confirmPayment");
const scanDepositFor = lazy(() => import("../lib/deposits.js"), "scanDepositFor");
const cronDeposits = lazy(() => import("../lib/deposits.js"), "cronDeposits");
const runMaintenance = lazy(() => import("../lib/maintenance.js"), "runMaintenance");
const scanCommunityContracts = lazy(() => import("../lib/community_contracts.js"), "scanCommunityContracts");
const scanChatWatches = lazy(() => import("../lib/chat_watch.js"), "scanChatWatches");
const attachReservation = lazy(() => import("../lib/points.js"), "attachReservation");
const trialApi = lazy(() => import("../lib/trial.js"), "trialApi");
const portfolioCombined = lazy(() => import("../lib/portfolio_pro.js"), "portfolioCombined");
const portfolioReport = lazy(() => import("../lib/portfolio_pro.js"), "portfolioReport");
const digestApi = lazy(() => import("../lib/digest.js"), "digestApi");
const cronDigest = lazy(() => import("../lib/digest.js"), "cronDigest");
const walletApi = lazy(() => import("../lib/wallet.js"), "walletApi");
const walletWithdrawalsApi = lazy(() => import("../lib/wallet_ops.js"), "walletWithdrawalsApi");
const adminWalletApi = lazy(() => import("../lib/wallet_ops.js"), "adminWalletApi");
const cronWalletDeposits = lazy(() => import("../lib/wallet_deposits.js"), "cronWalletDeposits");

const RECEIVERS = {
  BEP20: () => process.env.USDT_BEP20_RECEIVE_ADDRESS,
  TRC20: () => process.env.USDT_TRC20_RECEIVE_ADDRESS
};

function pathOf(req) {
  const raw = req.url || "/";
  return new URL(raw, "https://internal.invalid").pathname.replace(/\/+$/, "") || "/";
}

function requireMethod(req, res, method) {
  if (req.method !== method) {
    methodNotAllowed(res, [method]);
    return false;
  }
  return true;
}

async function telegramLogin(req, res) {
  if (!requireMethod(req, res, "POST")) return;
  if (rateLimited(req, res, "login", clientKey(req), 20)) return;

  try {
    const telegramUser = verifyTelegramInitData(req.body?.initData);

    const prior = await db().query(`SELECT last_login_at FROM users WHERE telegram_user_id=$1`, [String(telegramUser.id)]);
    const firstLogin = !prior.rowCount || prior.rows[0].last_login_at === null;   // also true for accounts the bot created on /start

    const result = await db().query(
      `INSERT INTO users
        (telegram_user_id, username, first_name, last_name, language_code, is_premium, last_login_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (telegram_user_id) DO UPDATE SET
         username=EXCLUDED.username,
         first_name=EXCLUDED.first_name,
         last_name=EXCLUDED.last_name,
         language_code=EXCLUDED.language_code,
         is_premium=EXCLUDED.is_premium,
         updated_at=NOW(),
         last_login_at=NOW()
       RETURNING id, telegram_user_id, username, first_name, is_blocked, (xmax = 0) AS inserted`,
      [
        String(telegramUser.id),
        telegramUser.username || null,
        telegramUser.first_name || null,
        telegramUser.last_name || null,
        telegramUser.language_code || null,
        Boolean(telegramUser.is_premium)
      ]
    );

    const { inserted, ...user } = result.rows[0];

    if (user.is_blocked) {
      return send(res, 403, { ok: false, error: "ACCOUNT_BLOCKED" });
    }

    // New user that arrived through a referral link: start_param is part of the signed initData.
    if (inserted || firstLogin) {
      try { await attachReferral(user.id, new URLSearchParams(req.body.initData).get("start_param")); } catch { /* referral is best-effort */ }
    }

    const token = createSession(user);

    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Set-Cookie",
      `bt_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Number(process.env.SESSION_TTL_SECONDS || 604800)}`
    );

    return send(res, 200, { ok: true, user });
  } catch (error) {
    const known = [
      "INVALID_INIT_DATA",
      "INVALID_INIT_DATA_HASH",
      "TELEGRAM_SIGNATURE_INVALID",
      "TELEGRAM_INIT_DATA_EXPIRED",
      "TELEGRAM_USER_MISSING",
      "TELEGRAM_USER_INVALID"
    ];

    const status = known.includes(error.message) ? 401 : 500;

    return send(res, status, {
      ok: false,
      error: status === 401 ? error.message : "AUTHENTICATION_FAILED"
    });
  }
}

async function me(req, res) {
  if (!requireMethod(req, res, "GET")) return;

  const session = readSession(req);

  if (!session) {
    return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
  }

  try {
    const result = await db().query(
      `SELECT id, telegram_user_id, username, first_name, last_name, created_at
       FROM users
       WHERE id=$1 AND is_blocked=FALSE`,
      [session.id]
    );

    if (!result.rowCount) {
      return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
    }

    return send(res, 200, { ok: true, user: result.rows[0] });
  } catch {
    return send(res, 500, { ok: false, error: "DATABASE_ERROR" });
  }
}

async function plans(req, res) {
  if (!requireMethod(req, res, "GET")) return;

  try {
    const result = await db().query(
      `SELECT code, name, price_usdt, duration_days, features
       FROM subscription_plans
       WHERE is_active=TRUE
       ORDER BY CASE code
         WHEN 'free' THEN 0
         WHEN 'pro' THEN 1
         WHEN 'business' THEN 2
         ELSE 3
       END`
    );

    return send(res, 200, {
      ok: true,
      currency: "USDT",
      plans: result.rows
    });
  } catch {
    return send(res, 500, { ok: false, error: "DATABASE_ERROR" });
  }
}

async function subscriptionMe(req, res) {
  if (!requireMethod(req, res, "GET")) return;

  const session = readSession(req);

  if (!session) {
    return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
  }

  try {
    const result = await db().query(
      `SELECT
         s.id,
         s.plan_code,
         s.status,
         s.starts_at,
         s.expires_at,
         p.name,
         p.price_usdt,
         p.duration_days,
         p.features
       FROM user_subscriptions s
       JOIN subscription_plans p ON p.code=s.plan_code
       WHERE s.user_id=$1
         AND s.status='active'
         AND (s.expires_at IS NULL OR s.expires_at > NOW())
       ORDER BY s.starts_at DESC NULLS LAST, s.id DESC
       LIMIT 1`,
      [session.id]
    );

    if (!result.rowCount) {
      return send(res, 200, {
        ok: true,
        subscription: {
          plan: {
            code: "free",
            name: "Free",
            price_usdt: "0",
            duration_days: null,
            features: [
              "Basic wallet watchlist",
              "Limited alerts"
            ]
          },
          status: "active",
          starts_at: null,
          expires_at: null
        }
      });
    }

    const row = result.rows[0];

    return send(res, 200, {
      ok: true,
      subscription: {
        id: row.id,
        status: row.status,
        starts_at: row.starts_at,
        expires_at: row.expires_at,
        plan: {
          code: row.plan_code,
          name: row.name,
          price_usdt: row.price_usdt,
          duration_days: row.duration_days,
          features: row.features
        }
      }
    });
  } catch {
    return send(res, 500, {
      ok: false,
      error: "SUBSCRIPTION_LOOKUP_FAILED"
    });
  }
}

async function createPayment(req, res) {
  if (!requireMethod(req, res, "POST")) return;

  const session = readSession(req);

  if (!session) {
    return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
  }

  if (rateLimited(req, res, "pay-create", session.id, 6)) return;
  const planCode = String(req.body?.planCode || "").toLowerCase();
  const chain = String(req.body?.chain || "").toUpperCase();

  if (
    !["pro", "business"].includes(planCode) ||
    !["BEP20", "TRC20"].includes(chain)
  ) {
    return send(res, 400, {
      ok: false,
      error: "INVALID_PLAN_OR_CHAIN"
    });
  }

  const receivingAddress = RECEIVERS[chain]();

  if (!receivingAddress) {
    return send(res, 503, {
      ok: false,
      error: `${chain}_RECEIVING_ADDRESS_NOT_CONFIGURED`
    });
  }

  const validReceiver = chain === "BEP20"
    ? /^0x[a-fA-F0-9]{40}$/.test(receivingAddress)
    : /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(receivingAddress);

  if (!validReceiver) {
    return send(res, 503, {
      ok: false,
      error: `${chain}_RECEIVING_ADDRESS_INVALID`
    });
  }

  const client = await db().connect();

  try {
    const plan = await client.query(
      `SELECT code, price_usdt
       FROM subscription_plans
       WHERE code=$1 AND is_active=TRUE`,
      [planCode]
    );

    if (!plan.rowCount || Number(plan.rows[0].price_usdt) <= 0) {
      return send(res, 404, {
        ok: false,
        error: "PLAN_NOT_AVAILABLE"
      });
    }

    // Lock invoice allocation per chain.
    await client.query(
      "SELECT pg_advisory_lock(hashtext($1))",
      [`subscription-invoice:${chain}`]
    );

    try {
      // FIXED:
      // USDT supports 6 decimal places.
      // Pro: 1.000001 to 1.009999
      // Business: 5.000001 to 5.009999

      // MBC Points: an optional server-side reservation lowers the base price (never trusts a client-sent discount).
      const paymentId = crypto.randomUUID();
      let basePrice = Number(plan.rows[0].price_usdt), pointsUsed = 0;
      if (req.body?.redemptionId) {
        const a = await attachReservation(client, { uid: session.id, redemptionId: String(req.body.redemptionId), planCode, paymentId });
        if (!a.ok) return send(res, 409, { ok: false, error: a.error });
        basePrice = a.finalPrice; pointsUsed = a.points;
      }
      const base = Math.round(basePrice * 1_000_000);

      let invoiceAmount = null;

      for (let attempt = 0; attempt < 30; attempt++) {
        const suffix = crypto.randomInt(1, 10000);

        const candidate = (base + suffix) / 1_000_000;
        const candidateAmount = candidate.toFixed(6);

        const exists = await client.query(
          `SELECT 1
           FROM subscription_payments
           WHERE chain=$1
             AND expected_amount=$2
             AND status IN ('pending','verifying')
             AND created_at > NOW() - INTERVAL '35 minutes'
           LIMIT 1`,
          [chain, candidateAmount]
        );

        if (!exists.rowCount) {
          invoiceAmount = candidateAmount;
          break;
        }
      }

      if (!invoiceAmount) {
        return send(res, 503, {
          ok: false,
          error: "INVOICE_ALLOCATION_BUSY"
        });
      }

      const inserted = await client.query(
        `INSERT INTO subscription_payments
         (
           id,
           user_id,
           plan_code,
           chain,
           expected_amount,
           receiving_address,
           status,
           expires_at
         )
         VALUES ($1,$2,$3,$4,$5,$6,'pending',NOW()+INTERVAL '30 minutes')
         RETURNING id, expected_amount, receiving_address, expires_at`,
        [
          paymentId,
          session.id,
          planCode,
          chain,
          invoiceAmount,
          receivingAddress
        ]
      );

      const row = inserted.rows[0];

      return send(res, 201, {
        ok: true,
        payment: {
          id: row.id,
          planCode,
          chain,
          token: "USDT",
          baseAmount: String(basePrice),
          originalAmount: String(plan.rows[0].price_usdt),
          pointsUsed,
          amount: row.expected_amount,
          receivingAddress: row.receiving_address,
          status: "pending",
          expiresAt: row.expires_at,
          instructions:
            "Send the exact invoice amount using USDT on the selected network. Do not send the base plan price; the invoice amount includes a unique micro-amount suffix. Your deposit is detected automatically; no need to paste the transaction hash (you can still verify manually)."
        }
      });
    } finally {
      await client.query(
        "SELECT pg_advisory_unlock(hashtext($1))",
        [`subscription-invoice:${chain}`]
      );
    }
  } catch {
    return send(res, 500, {
      ok: false,
      error: "PAYMENT_CREATION_FAILED"
    });
  } finally {
    client.release();
  }
}

async function verifyPayment(req, res) {
  if (!requireMethod(req, res, "POST")) return;

  const session = readSession(req);

  if (!session) {
    return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
  }

  if (rateLimited(req, res, "pay-verify", session.id, 12)) return;
  const paymentId = String(req.body?.paymentId || "");
  const txHash = String(req.body?.txHash || "").trim();

  if (!/^[0-9a-f-]{36}$/i.test(paymentId)) {
    return send(res, 400, {
      ok: false,
      error: "INVALID_PAYMENT_ID"
    });
  }

  try {
    const result = await db().query(
      `SELECT id, chain, status, plan_code, expected_amount, receiving_address, created_at, expires_at
       FROM subscription_payments
       WHERE id=$1 AND user_id=$2`,
      [paymentId, session.id]
    );

    if (!result.rowCount) {
      return send(res, 404, {
        ok: false,
        error: "PAYMENT_NOT_FOUND"
      });
    }

    const payment = result.rows[0];

    if (payment.status === "confirmed") {
      return send(res, 200, {
        ok: true,
        status: "confirmed"
      });
    }

    const patterns = {
      BEP20: /^0x[a-fA-F0-9]{64}$/,
      TRC20: /^[a-fA-F0-9]{64}$/
    };

    if (!patterns[payment.chain].test(txHash)) {
      return send(res, 400, {
        ok: false,
        error: "INVALID_TRANSACTION_HASH"
      });
    }

    if (payment.status === "rejected" || payment.status === "expired") {
      return send(res, 409, { ok: false, error: "PAYMENT_CLOSED", status: payment.status });
    }
    if (new Date(payment.expires_at) < new Date()) {
      await db().query("UPDATE subscription_payments SET status='expired', updated_at=NOW() WHERE id=$1 AND status<>'confirmed'", [payment.id]);
      return send(res, 410, { ok: false, error: "PAYMENT_EXPIRED" });
    }

    // Each tx hash can be used only once, across all users.
    const used = await db().query(
      "SELECT 1 FROM subscription_payments WHERE chain=$1 AND lower(tx_hash)=lower($2) AND id<>$3",
      [payment.chain, txHash, payment.id]
    );
    if (used.rowCount) {
      return send(res, 409, { ok: false, error: "TX_ALREADY_USED" });
    }

    let v;
    try {
      v = await verifyOnChain(payment.chain, txHash, payment);
    } catch {
      return send(res, 502, { ok: false, error: "CHAIN_PROVIDER_UNAVAILABLE", message: "Try again in a minute." });
    }

    if (v.state === "pending") {
      // Remember the hash so the 5-minute worker can finish the verification without the user tapping Verify again.
      await db().query(
        `UPDATE subscription_payments SET tx_hash=$2, status='verifying', confirmations=$3, updated_at=NOW()
         WHERE id=$1 AND status IN ('pending','verifying')`,
        [payment.id, txHash, v.confirmations ?? 0]).catch(() => {});
      return send(res, 202, { ok: true, status: "verifying", reason: v.reason, confirmations: v.confirmations ?? 0 });
    }
    if (v.state === "rejected") {
      return send(res, 422, { ok: false, error: v.reason });
    }
    if (v.paidAt < new Date(payment.created_at.getTime() - 60000)) {
      return send(res, 422, { ok: false, error: "TX_BEFORE_INVOICE" });
    }

    // Confirmed on-chain: activate atomically (same code the auto-recheck worker uses; also handles referral bonus).
    try {
      await confirmPayment({ ...payment, user_id: session.id }, txHash, v.confirmations);
      return send(res, 200, { ok: true, status: "confirmed" });
    } catch (e) {
      if (e.code === "23505") return send(res, 409, { ok: false, error: "TX_ALREADY_USED" });
      throw e;
    }
  } catch {
    return send(res, 500, {
      ok: false,
      error: "PAYMENT_VERIFICATION_FAILED"
    });
  }
}

// Auto-detect poll: the app calls this every few seconds while the invoice is open. It triggers a (throttled) deposit scan
// for this one invoice and reports the status, so the user never has to paste a transaction hash.
async function paymentStatus(req, res) {
  if (!requireMethod(req, res, "GET")) return;
  const session = readSession(req);
  if (!session) return send(res, 401, { ok: false, error: "UNAUTHENTICATED" });
  if (rateLimited(req, res, "pay-status", session.id, 40)) return;
  const paymentId = String(new URL(req.url || "/", "https://internal.invalid").searchParams.get("id") || "");
  if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return send(res, 400, { ok: false, error: "INVALID_PAYMENT_ID" });
  const read = () => db().query(
    `SELECT chain, status, confirmations, expires_at, failure_reason, plan_code FROM subscription_payments WHERE id=$1 AND user_id=$2`,
    [paymentId, session.id]);
  try {
    let r = await read();
    if (!r.rowCount) return send(res, 404, { ok: false, error: "PAYMENT_NOT_FOUND" });
    if (["pending", "expired"].includes(r.rows[0].status)) {
      try { await scanDepositFor(paymentId, session.id, r.rows[0].chain); r = await read(); } catch { /* keep the stored status */ }
    }
    const p = r.rows[0];
    return send(res, 200, { ok: true, status: p.status, confirmations: p.confirmations || 0, expiresAt: p.expires_at, reason: p.failure_reason || null });
  } catch {
    return send(res, 500, { ok: false, error: "PAYMENT_STATUS_FAILED" });
  }
}

const ALERT_LIMITS = { free: 3, pro: 20, business: 100, enterprise: 500 };

async function alertLimitFor(userId) {
  const l = await limitsFor(userId);
  return { plan: l.plan, limit: l.alerts };
}

async function priceAlerts(req, res, path) {
  const session = readSession(req);
  if (!session) return send(res, 401, { ok: false, error: "AUTH_REQUIRED" });
  const uid = session.id;
  if (req.method === "GET") {
    const [list, lim] = await Promise.all([
      db().query(`SELECT id, coin_id, symbol, direction, target_price::text AS target_price, status,
                  triggered_price::text AS triggered_price, triggered_at, created_at
                  FROM price_alerts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200`, [uid]),
      alertLimitFor(uid)
    ]);
    return send(res, 200, { ok: true, alerts: list.rows, plan: lim.plan, limit: lim.limit });
  }
  if (req.method === "POST") {
    const b = req.body || {};
    const coin = String(b.coinId || "");
    const sym = String(b.symbol || "").slice(0, 12).toUpperCase();
    const dir = b.direction;
    const target = Number(b.targetPrice);
    if (!/^[a-z0-9-]{1,80}$/.test(coin) || !sym || !["above", "below"].includes(dir) || !Number.isFinite(target) || target <= 0 || target > 1e15) {
      return send(res, 400, { ok: false, error: "INVALID_ALERT" });
    }
    const lim = await alertLimitFor(uid);
    const cnt = await db().query(`SELECT ((SELECT COUNT(*) FROM price_alerts WHERE user_id=$1 AND status='active') + (SELECT COUNT(*) FROM onchain_alerts WHERE user_id=$1 AND status='active'))::int AS n`, [uid]);
    if (cnt.rows[0].n >= lim.limit) return send(res, 403, { ok: false, error: "ALERT_LIMIT_REACHED", limit: lim.limit, plan: lim.plan });
    const ins = await db().query(
      `INSERT INTO price_alerts (user_id, coin_id, symbol, direction, target_price)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`, [uid, coin, sym, dir, String(target)]);
    return send(res, 201, { ok: true, id: ins.rows[0].id });
  }
  if (req.method === "DELETE") {
    const id = Number(new URL(req.url, "https://x.invalid").searchParams.get("id"));
    if (!Number.isSafeInteger(id)) return send(res, 400, { ok: false, error: "INVALID_ID" });
    await db().query(`DELETE FROM price_alerts WHERE id=$1 AND user_id=$2`, [id, uid]);
    return send(res, 200, { ok: true });
  }
  return methodNotAllowed(res, ["GET", "POST", "DELETE"]);
}

function cronAuthorized(req) {
  const secret = process.env.CRON_SECRET || "";
  const given = getBearer(req) || String(req.headers["x-cron-secret"] || "");
  const a = Buffer.from(given), b = Buffer.from(secret);
  return secret.length >= 16 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Price-alert worker. Returns [httpStatus, body]; cronAlerts() sends it together with the maintenance result.
async function priceAlertsRun() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const rows = (await db().query(
    `SELECT a.id, a.coin_id, a.symbol, a.direction, a.target_price::float8 AS target, u.telegram_user_id,
            COALESCE(pr.notify_price, TRUE) AS notify
     FROM price_alerts a JOIN users u ON u.id=a.user_id LEFT JOIN user_profiles pr ON pr.user_id=a.user_id
     WHERE a.status='active' AND NOT u.is_blocked LIMIT 1000`)).rows;
  if (!rows.length) return [200, { ok: true, checked: 0, triggered: 0 }];
  const ids = [...new Set(rows.map(r => r.coin_id))];
  const prices = {};
  for (let i = 0; i < ids.length; i += 200) {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?vs_currencies=usd&ids=" + encodeURIComponent(ids.slice(i, i + 200).join(",")));
    if (!r.ok) return [502, { ok: false, error: "PRICE_SOURCE_UNAVAILABLE", status: r.status }];
    Object.assign(prices, await r.json());
  }
  let triggered = 0;
  for (const r of rows) {
    const p = prices[r.coin_id]?.usd;
    if (typeof p !== "number") continue;
    if (!(r.direction === "above" ? p >= r.target : p <= r.target)) continue;
    const claim = await db().query(
      `UPDATE price_alerts SET status='triggered', triggered_at=NOW(), triggered_price=$2
       WHERE id=$1 AND status='active' RETURNING id`, [r.id, String(p)]);
    if (!claim.rowCount) continue;
    triggered++;
    if (!r.notify) { // user switched price notifications off in My Profile: keep it in history as muted
      await db().query(`UPDATE price_alerts SET delivery_error='MUTED' WHERE id=$1`, [r.id]);
      continue;
    }
    const fmt = n => n >= 1 ? n.toLocaleString("en-US", { maximumFractionDigits: 4 }) : String(Number(n.toPrecision(4)));
    const diffPct = (p - r.target) / r.target * 100;
    let text = `🔔 ${r.symbol} is ${r.direction === "above" ? "above" : "below"} $${fmt(r.target)}\nPrice now: $${fmt(p)}`, parse_mode;   // plain fallback if the template cannot render
    try {
      text = renderKey("price_alert", { symbol: r.symbol, direction: r.direction === "above" ? "above" : "below", direction_icon: r.direction === "above" ? "📈" : "📉", target: "$" + fmt(r.target), price: "$" + fmt(p),
        diff: (diffPct >= 0 ? "🟢 +" : "🔴 −") + Math.abs(diffPct).toFixed(2) + "%", time: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC" }, await loadTemplates());
      parse_mode = "HTML";
    } catch { /* keep the plain text */ }
    try {
      const t = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: r.telegram_user_id, text, ...(parse_mode ? { parse_mode, disable_web_page_preview: true } : {}) })
      });
      if (!t.ok) await db().query(`UPDATE price_alerts SET delivery_error=$2 WHERE id=$1`, [r.id, "TELEGRAM_" + t.status]);
    } catch {
      await db().query(`UPDATE price_alerts SET delivery_error='TELEGRAM_UNREACHABLE' WHERE id=$1`, [r.id]);
    }
  }
  return [200, { ok: true, checked: rows.length, triggered }];
}

async function cronAlerts(req, res) {
  if (!cronAuthorized(req)) return send(res, 401, { ok: false, error: "UNAUTHORIZED" });
  const alertsOn = await featureOn("alerts");
  const [[status, body], maintenance] = await Promise.all([
    alertsOn ? priceAlertsRun() : Promise.resolve([200, { ok: true, skipped: "FEATURE_DISABLED", feature: "alerts" }]),
    runMaintenance()
  ]);
  return send(res, status, { ...body, maintenance });
}



// Spot / Futures (and every other feature) are switched from Admin Panel -> Feature Switches (lib/features.js).
// ---- short-TTL cache for PUBLIC market data (cuts Vercel Active CPU: pollers every 3-4s no longer hit DB each time) ----
const PUB_TTL = {
  "/api/trading/orderbook": 3000, "/api/trading/recent": 3000, "/api/trading/ticker": 5000,
  "/api/trading/candles": 15000, "/api/trading/markets": 30000, "/api/futures/markets": 3000
};
const PUB_CACHE = new Map();
async function cachedPublic(req, res, path, run) {
  const ttl = PUB_TTL[path];
  if (!ttl || req.method !== "GET") return run();
  const key = req.url, hit = PUB_CACHE.get(key), secs = Math.ceil(ttl / 1000);
  res.setHeader("Cache-Control", `public, s-maxage=${secs}, stale-while-revalidate=${secs * 2}`);
  if (hit && Date.now() - hit.t < ttl) return res.status(hit.status).json(hit.body);
  let st = 200;
  const origStatus = res.status.bind(res), origJson = res.json.bind(res);
  res.status = (c) => { st = c; return origStatus(c); };
  res.json = (b) => {
    if (st === 200) { PUB_CACHE.set(key, { t: Date.now(), status: 200, body: b }); if (PUB_CACHE.size > 300) PUB_CACHE.delete(PUB_CACHE.keys().next().value); }
    else res.setHeader("Cache-Control", "no-store");
    return origJson(b);
  };
  return run();
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const path = pathOf(req);
  const startedAt = Date.now();
  let cronRecorded = false;
  res.once("finish", () => {
    const status = Number(res.statusCode) || 200;
    if (status >= 500) logError("api", path, status, `HTTP_${status}`);
    if (path.startsWith("/api/cron/")) {
      cronRecorded = true;
      cronBeat(path.slice("/api/cron/".length) || "unknown", status, Date.now() - startedAt);
    }
  });

  try {
    if (path === "/api/status") {
      if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
      let database = { ok: false };
      try { await db().query("SELECT 1"); database = { ok: true }; } catch (e) { database = { ok: false, error: String(e.message || "DB_UNAVAILABLE").slice(0, 100) }; }
      let ops = { providers: [], cron: [], errors24h: null };
      try {
        await ensureOpsSchema();
        const [providers, cron, errors] = await Promise.all([
          db().query(`SELECT provider,last_ok,last_fail,last_error,ok_count,fail_count FROM provider_health ORDER BY provider`),
          db().query(`SELECT job,last_start,last_ok,last_status,last_ms,runs,failures FROM cron_runs ORDER BY last_start DESC LIMIT 30`),
          db().query(`SELECT COUNT(*)::int AS n FROM error_logs WHERE at > NOW() - INTERVAL '24 hours'`)
        ]);
        ops = { providers: providers.rows, cron: cron.rows, errors24h: errors.rows[0]?.n ?? null };
      } catch { /* diagnostics are best-effort when database/schema is unavailable */ }
      return send(res, 200, { ok: database.ok, database, providers: ops.providers, cron: ops.cron, errors24h: ops.errors24h, now: new Date().toISOString() });
    }
    // Feature switches: the app asks which features are ON so it can hide the rest (public, booleans only).
    if (path === "/api/features") {
      if (req.method !== "GET") return methodNotAllowed(res, ["GET"]);
      return send(res, 200, { ok: true, features: await publicFlags() });
    }
    // Any route that belongs to a switched-OFF feature is refused; schedulers get a harmless 200 so the GitHub cron never fails.
    {
      const fk = featureForPath(path);
      if (fk && !(await featureOn(fk))) {
        if (path.startsWith("/api/cron/")) return send(res, 200, { ok: true, skipped: "FEATURE_DISABLED", feature: fk });
        return send(res, 403, { ok: false, error: "FEATURE_DISABLED", feature: fk });
      }
    }
    if (path === "/api/forcejoin/status") return await forceJoinApi(req, res);
    if (await joinBlocked(req, res, path)) return;   // compulsory channel + group join (JOIN_REQUIRED)

    if (path === "/api/auth/telegram") {
      return await telegramLogin(req, res);
    }

    if (path === "/api/auth/me") {
      return await me(req, res);
    }

    if (path === "/api/portfolio/balances") return await portfolioBalances(req, res);
    if (path === "/api/portfolio/history") return await portfolioHistory(req, res);
    if (path === "/api/portfolio/combined") return await portfolioCombined(req, res);
    if (path === "/api/portfolio/report") return await portfolioReport(req, res);
    if (path === "/api/digest/settings" || path === "/api/digest/send-now") return await digestApi(req, res, path);
    if (path === "/api/cron/digest") return await cronDigest(req, res);
    if (path === "/api/pnl") return await pnlRoute(req, res);
    // Smart Money modules are loaded lazily: a missing/outdated file here can only break Smart Money, never the whole API.
    if (path === "/api/smart-money") return await (await import("../lib/smart_money.js")).smartMoney(req, res);
    if (path === "/api/smart-money/wallet") return await (await import("../lib/smart_money.js")).smartMoneyWallet(req, res);
    if (path === "/api/smart-money/discover" || path === "/api/smart-money/discover/analyze") return await (await import("../lib/smart_discovery.js")).discoverApi(req, res, path);
    if (path.startsWith("/api/trial/")) return await trialApi(req, res, path);
    if (path === "/api/smart-money/settings") return await (await import("../lib/smart_money.js")).smartMoneySettings(req, res);
    if (path === "/api/cron/smart-money") return await (await import("../lib/smart_money_worker.js")).cronSmartMoney(req, res);
    if (path === "/api/contract/intelligence") return await contractIntelligence(req, res);

    if (path === "/api/market/overview") return await marketOverview(req, res);
    if (path === "/api/market/whales") return await whaleFeed(req, res);
    if (path === "/api/market/coin") return await coinProxy(req, res);
    if (path === "/api/market/new-coins") return await newCoinsFeed(req, res);
    if (path.startsWith("/api/trading/")) return await cachedPublic(req, res, path, async () => (await import("../lib/trading.js")).tradingApi(req, res, path));
    if (path.startsWith("/api/futures/")) return await cachedPublic(req, res, path, async () => (await import("../lib/futures.js")).futuresApi(req, res, path));
    if (path === "/api/cron/futures") {
      if (!cronAuthorized(req)) return send(res, 401, { ok: false, error: "UNAUTHORIZED" });
      return send(res, 200, { ok: true, ...(await (await import("../lib/futures.js")).sweep()) });
    }
    if (path === "/api/network/status") return await networkStatus(req, res);
    if (path === "/api/alerts/onchain") return await onchainAlerts(req, res);
    if (path === "/api/contract/activity") return await contractActivity(req, res);
    if (path === "/api/cron/onchain") return await cronOnchain(req, res);
    if (path === "/api/cron/channels") return await cronChannels(req, res);
    if (path === "/api/cron/deposits") return await cronDeposits(req, res, { authorized: cronAuthorized, send });
    if (path === "/api/cron/wallet-deposits") return await cronWalletDeposits(req, res, { authorized: cronAuthorized, send });
    if (path === "/api/cron/community-contracts") {
      if (!cronAuthorized(req)) return send(res,401,{ok:false,error:"UNAUTHORIZED"});
      return send(res,200,{ok:true,...await scanCommunityContracts()});
    }
    if (path === "/api/cron/chat-watches") {
      if (!cronAuthorized(req)) return send(res,401,{ok:false,error:"UNAUTHORIZED"});
      // private /watch* commands need "bot_track"; watches inside groups / channels and contract BUY/SELL need "community_monitor"
      if (!(await anyFeatureOn(["bot_track", "community_monitor"]))) return send(res,200,{ok:true,skipped:"FEATURE_DISABLED"});
      return send(res,200,{ok:true,...await scanChatWatches(),contracts:(await featureOn("community_monitor")) ? await scanCommunityContracts() : { skipped: "FEATURE_DISABLED" }});
    }

    if (path === "/api/auth/code") return await codeLogin(req, res);
    if (path === "/api/auth/logout") return await logout(req, res);
    if (path === "/api/profile") return await profile(req, res);
    if (path === "/api/referral") return await referral(req, res);
    if (path === "/api/alerts/history") return await alertHistory(req, res);
    if (path === "/api/export") return await (await import("../lib/export.js")).exportApi(req, res);
    if (path === "/api/cron/maintenance") {
      if (!cronAuthorized(req)) return send(res, 401, { ok: false, error: "UNAUTHORIZED" });
      return send(res, 200, { ok: true, maintenance: await runMaintenance() });
    }

    if (path.startsWith("/api/community")) return await (await import("../lib/community_api.js")).communityApi(req, res, path);
    if (path.startsWith("/api/points")) return await (await import("../lib/points_api.js")).pointsApi(req, res, path);
    if (path.startsWith("/api/scanner/")) return await (await import("../lib/scanner.js")).scannerApi(req, res, path);
    if (path === "/api/watchlist") return await watchlist(req, res);
    if (path.startsWith("/api/admin/wallet/")) return await adminWalletApi(req, res, path);
    if (path.startsWith("/api/admin/")) return await (await import("../lib/admin.js")).adminApi(req, res, path);
    if (path === "/api/wallet/multichain") return await multiChainOverview(req, res);
    if (path.startsWith("/api/wallet/withdraw") || path === "/api/wallet/deposits") return await walletWithdrawalsApi(req, res, path);
    if (path.startsWith("/api/wallet/") || path === "/api/wallet") return await walletApi(req, res, path);
    if (path === "/api/defi/overview") return await defiOverview(req, res);
    if (path.startsWith("/api/dex/")) return await (await import("../lib/dex.js")).dexApi(req, res, path);
    if (path.startsWith("/api/launch/")) return await (await import("../lib/launchpad.js")).launchApi(req, res, path);
    if (path.startsWith("/api/token/")) return await (await import("../lib/tokenview.js")).tokenApi(req, res, path);
    if (path.startsWith("/api/phantom/")) return await (await import("../lib/phantom.js")).phantomApi(req, res, path);
    if (path === "/api/tx/history") return await txHistory(req, res);
    if (path === "/api/telegram/webhook") return await telegramWebhook(req, res);

    if (path === "/api/alerts") {
      return await priceAlerts(req, res, path);
    }

    if (path === "/api/cron/alerts") {
      return await cronAlerts(req, res);
    }

    if (path === "/api/subscription/plans") {
      return await plans(req, res);
    }

    if (path === "/api/subscription/me") {
      return await subscriptionMe(req, res);
    }

    if (path === "/api/subscription/create-payment") {
      return await createPayment(req, res);
    }

    if (path === "/api/subscription/verify-payment") {
      return await verifyPayment(req, res);
    }

    if (path === "/api/subscription/payment-status") {
      return await paymentStatus(req, res);
    }

    return send(res, 404, {
      ok: false,
      error: "API_ROUTE_NOT_FOUND"
    });
  } catch (err) {
    console.error("API_ERROR", path, err && err.message);
    return send(res, 500, {
      ok: false,
      error: "INTERNAL_SERVER_ERROR"
    });
  }
}
