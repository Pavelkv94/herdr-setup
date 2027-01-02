// AI limits: a bottom strip with 5-hour / weekly / monthly usage of
// Claude, two Codex accounts, Antigravity and ElevenLabs, plus RunPod's balance.
//
// Data sources (tokens are read on every refresh, kept only in memory and sent
// only to their own provider):
//   Claude  — Keychain "Claude Code-credentials[-<hash>]" → api.anthropic.com/api/oauth/usage
//   Codex   — ~/.codex/auth.json                         → chatgpt.com/backend-api/wham/usage
//   Cursor  — Keychain "cursor-access-token"             → cursor.com/api/usage-summary
//   Antigravity — `agy -p /usage --output-format json` (the CLI's own login)
//   ElevenLabs — Keychain "elevenlabs-api-key" (User: Read) → api.elevenlabs.io/v1/user/subscription
//   RunPod  — Keychain "runpod-api-key" (billing:read)     → api.runpod.io/v2/billing/balance
// Tokens are never refreshed here (that would log the CLIs out); an expired one
// shows "open claude" until that CLI is used again.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, readTextFile, home, theme, notify, focused, appHome, layout, run, shared } from "herdr";

// Neon layout only (main-neon): bars spring to a new value instead of jumping, and a bar at 90%
// or more pulses. Natively: nothing runs while values stay put below 90%.
const neon = () => shared("layout") === "main-neon";
const fill = (id, width, color, pct) => div().id(id).h(4).rounded(2).bg(color).w(width)
  .when(neon(), (el) => el.spring("width", { response: 600, damping: 0.7 })
    .when(pct != null && pct >= 90, (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1100 })));

// Dictation: our own helper (herdr-app/../voice, built by `./sync.sh voice`): one Whisper
// button (Parakeet was dropped on 2026-12-22: Whisper's text is much better, if slower).
const VOICE = `${home()}/.local/bin/herdr-voice`;
const LEVEL_BARS = 20; // the helper's 20 × 50 ms slots: the last second
const ENGINES = [
  { id: "whisper", label: "Whisper",
    tip: "Whisper large-v3-turbo (WhisperKit) on the Neural Engine: English terms stay in Latin.\nNothing kept in memory between dictations." },
];
// Spotify around dictation: paused when a Voice button starts recording, played again
// when it stops, only if it was Spotify playing that we paused. Never launches Spotify.
const PAUSE_IF_PLAYING = `if application "Spotify" is running then
  tell application "Spotify"
    if player state is playing then
      pause
      return "paused"
    end if
  end tell
end if
return ""`;
const PLAY = `if application "Spotify" is running then tell application "Spotify" to play`;
async function spotify(script) {
  const r = await exec("osascript", ["-e", script], { timeout: 5000 }).catch(() => null);
  return r?.code === 0 && r.stdout.trim() === "paused";
}
const PINK = "#EC6FA9";

const CONTEXT_MS = 5_000; // context fill of the focused agent
const BLOCK_ID = "ai-limits"; // this strip's block in the layout
const ROW_PX = 26; // one row

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

const REFRESH_MS = 120_000;
const CLAUDE_REFRESH_MS = 300_000;
const WARN_AT = [80, 95]; // toast once per window when crossing these

const PROVIDERS = [
  { id: "claude-personal", label: "Claude", icon: "icons/claude.svg", kind: "claude", keychain: "Claude Code-credentials", expect: "@gmail.com" },
  { id: "codex", label: "Codex CT (work, ~/.codex)", tag: "CT", icon: "icons/codex.svg", kind: "codex", home: ".codex" },
  { id: "codex-2", label: "Codex My (Gmail, ~/.codex-2)", tag: "My", icon: "icons/codex.svg", kind: "codex", home: ".codex-2" },
  { id: "antigravity", label: "Antigravity", icon: "icons/antigravity.svg", kind: "antigravity" },
  { id: "elevenlabs", label: "ElevenLabs", icon: "mods/ai-limits/elevenlabs.svg", tint: true, kind: "elevenlabs" },
  { id: "runpod", label: "RunPod", icon: "mods/ai-limits/gpu.svg", tint: true, kind: "runpod" },
];
// RunPod's balance in USD: yellow below the first, red below the second (and a toast each).
const LOW_USD = [5, 2];

// ---------- helpers ----------

async function keychain(service) {
  const r = await exec("security", ["find-generic-password", "-s", service, "-w"], { timeout: 10_000 });
  if (r.code !== 0) throw new Error("not in Keychain");
  return r.stdout.trim();
}

function b64urlDecode(s) {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  s = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  let bits = 0, val = 0, out = "";
  for (const ch of s) {
    val = (val << 6) | abc.indexOf(ch);
    bits += 6;
    if (bits >= 8) { bits -= 8; out += String.fromCharCode((val >> bits) & 0xff); }
  }
  return out;
}

const toMs = (v) => (v == null ? null : typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v));

function windowName(seconds) {
  if (seconds <= 6 * 3600) return "5h";
  if (seconds <= 8 * 86400) return "wk";
  return "mo";
}

function fmtLeft(ms) {
  if (ms == null || isNaN(ms)) return "";
  let m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? `${h % 24}h` : ""}`;
}

// By hand: the mod runtime has no locale data for toLocale*String.
const fmtDate = (ms) => { const d = new Date(ms); return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`; };

// Subscription facts change rarely: asked at most once an hour per provider.
const SUB_TTL = 3_600_000;
const SUBS = new Map(); // provider -> { at, tip }
async function cachedSub(key, fn) {
  const c = SUBS.get(key);
  if (c && Date.now() - c.at < SUB_TTL) return c.tip;
  let tip = null;
  try { tip = await fn(); } catch { tip = c?.tip ?? null; }
  SUBS.set(key, { at: Date.now(), tip });
  return tip;
}
const left = (ms) => (ms > Date.now() ? ` (через ${fmtLeft(ms)})` : "");

async function getJson(url, headers) {
  const r = await fetch(url, { headers });
  if (r.status === 401 || r.status === 403) throw new Error("token expired");
  if (!r.ok) throw Object.assign(new Error(r.status === 429 ? "rate limited" : `HTTP ${r.status}`), { status: r.status });
  return r.json();
}

// ---------- providers: each returns [{name, pct, resetsAt, detail?}] ----------

async function loadClaude(p) {
  const creds = JSON.parse(await keychain(p.keychain)).claudeAiOauth;
  if (!creds?.accessToken) throw new Error("not logged in");
  if (creds.expiresAt && creds.expiresAt < Date.now()) throw new Error("open claude");
  const d = await getJson("https://api.anthropic.com/api/oauth/usage", {
    Authorization: `Bearer ${creds.accessToken}`,
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": "claude-code",
  });
  const out = [];
  if (d.five_hour) out.push({ name: "5h", pct: d.five_hour.utilization, resetsAt: toMs(d.five_hour.resets_at) });
  if (d.seven_day) out.push({ name: "wk", pct: d.seven_day.utilization, resetsAt: toMs(d.seven_day.resets_at) });
  // Whose token this is: a shared ~/.claude can be re-logged by another app.
  let pr = PROFILE.get(creds.accessToken);
  if (pr === undefined) {
    try {
      pr = await getJson("https://api.anthropic.com/api/oauth/profile", {
        Authorization: `Bearer ${creds.accessToken}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code",
      });
    } catch { pr = null; }
    PROFILE.set(creds.accessToken, pr);
  }
  const email = pr?.account?.email_address ?? pr?.account?.email ?? null;
  if (email && p.expect && !email.toLowerCase().endsWith(p.expect)) throw new Error(`wrong account: ${email}`);
  if (out[0] && pr?.organization) out[0].sub = { tip: claudeSubTip(pr.organization, creds) };
  return out;
}
const PROFILE = new Map(); // access token -> /api/oauth/profile (or null)

// Anthropic tells the plan, its status and when it started, not the renewal date:
// for a monthly plan that is the same day of a month, so show it as an estimate.
const CLAUDE_PLAN = { claude_team: "Team", claude_max: "Max", claude_pro: "Pro", claude_enterprise: "Enterprise" };
function claudeSubTip(o, creds) {
  const plan = CLAUDE_PLAN[o.organization_type] ?? o.organization_type ?? creds.subscriptionType ?? "?";
  const tier = /max_(\d+x)/.exec(o.rate_limit_tier ?? "")?.[1];
  const lines = [`Подписка: ${plan}${tier ? ` (Max ${tier})` : ""}, ${o.subscription_status ?? "?"}`];
  const since = o.subscription_created_at ? Date.parse(o.subscription_created_at) : null;
  if (since) {
    const d = new Date(since), now = new Date();
    let next = new Date(now.getFullYear(), now.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
    if (next <= now) next = new Date(now.getFullYear(), now.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes());
    lines.push(`Оформлена ${fmtDate(since)}`, `Продление ≈ ${fmtDate(+next)}${left(+next)}, если оплата помесячная`);
  }
  if (o.claude_code_trial_ends_at) lines.push(`Пробный период до ${fmtDate(Date.parse(o.claude_code_trial_ends_at))}`);
  if (o.subscription_status && o.subscription_status !== "active") lines.push("⚠ подписка не активна");
  return lines.join("\n");
}

// Each Codex account lives in its own CODEX_HOME (p.home under ~), e.g.
// `CODEX_HOME=~/.codex-2 codex login` for the second one.
async function loadCodex(p) {
  let raw = null;
  try { raw = await readTextFile(`${home()}/${p.home ?? ".codex"}/auth.json`); } catch {}
  const t = raw && JSON.parse(raw).tokens;
  if (!t?.access_token) throw new Error("not logged in");
  const d = await getJson("https://chatgpt.com/backend-api/wham/usage", {
    Authorization: `Bearer ${t.access_token}`,
    "ChatGPT-Account-Id": t.account_id ?? "",
    "User-Agent": "codex-cli",
  });
  const rl = d.rate_limit ?? {};
  const out = [rl.primary_window, rl.secondary_window]
    .filter(Boolean)
    .map((w) => ({ name: windowName(w.limit_window_seconds), pct: w.used_percent, resetsAt: toMs(w.reset_at) }))
    .sort((a, b) => (a.name === "5h" ? -1 : b.name === "5h" ? 1 : 0));
  if (rl.limit_reached) out.forEach((w) => (w.detail = "limit reached"));
  // Limit resets you can spend in Codex (/usage → reset); kept on the first
  // window so it survives the localStorage cache.
  const tip = await cachedSub(p.id, async () => {
    const r = await fetch(`https://chatgpt.com/backend-api/subscriptions?account_id=${encodeURIComponent(t.account_id ?? "")}`, {
      headers: { Authorization: `Bearer ${t.access_token}`, "ChatGPT-Account-Id": t.account_id ?? "", "User-Agent": "codex-cli" },
    });
    if (!r.ok) return null;
    const s = await r.json();
    const e = s.entitlement ?? {};
    const lines = [`Подписка: ChatGPT ${s.plan_type ?? e.subscription_plan ?? "?"}${e.billing_period || s.billing_period ? `, ${e.billing_period ?? s.billing_period}` : ""}`];
    const cancels = e.cancels_at ? Date.parse(e.cancels_at) : null;
    const renews = Date.parse(e.renews_at ?? s.active_until ?? "");
    if (cancels || s.will_renew === false) {
      const end = cancels ?? Date.parse(e.expires_at ?? s.active_until);
      lines.push(`Отменена: действует до ${fmtDate(end)}${left(end)}`);
    } else if (renews) lines.push(`Продление ${fmtDate(renews)}${left(renews)}`);
    if (e.scheduled_plan_change) lines.push(`Смена тарифа: ${JSON.stringify(e.scheduled_plan_change)}`);
    if (e.is_delinquent || s.is_delinquent) lines.push("⚠ платёж не прошёл");
    return lines.join("\n");
  });
  if (out[0] && tip) out[0].sub = { tip };
  const rc = d.rate_limit_reset_credits;
  if (out[0] && rc && rc.available_count != null) {
    out[0].resets = { available: rc.available_count, usable: rc.applicable_available_count ?? 0 };
  }
  return out;
}

async function loadCursor() {
  const tok = await keychain("cursor-access-token");
  const sub = JSON.parse(b64urlDecode(tok.split(".")[1])).sub.split("|").pop();
  const d = await getJson("https://cursor.com/api/usage-summary", {
    Cookie: `WorkosCursorSessionToken=${sub}%3A%3A${tok}`,
  });
  const tip = await cachedSub("cursor", async () => {
    const r = await fetch("https://cursor.com/api/auth/stripe", { headers: { Cookie: `WorkosCursorSessionToken=${sub}%3A%3A${tok}` } });
    const st = r.ok ? await r.json() : {};
    const type = st.membershipType ?? d.membershipType ?? "?";
    const team = st.isTeamMember ? ", через команду/компанию" : "";
    const lines = [`Подписка: Cursor ${type}${st.isYearlyPlan ? ", годовая" : ""}${team}`];
    const end = toMs(d.billingCycleEnd);
    if (st.pendingCancellationDate) lines.push(`Отменена: действует до ${fmtDate(toMs(st.pendingCancellationDate))}`);
    else if (end) lines.push(`${st.isTeamMember ? "Текущий цикл до" : "Продление"} ${fmtDate(end)}${left(end)}`);
    if (st.lastPaymentFailed) lines.push("⚠ платёж не прошёл");
    return lines.join("\n");
  });
  const withSub = (ws) => { if (ws[0] && tip) ws[0].sub = { tip }; return ws; };
  const o = d.individualUsage?.overall ?? d.individualUsage?.plan;
  if (!o || !o.limit) {
    return withSub([{ name: "mo", pct: d.isUnlimited ? 0 : null, resetsAt: toMs(d.billingCycleEnd), detail: d.isUnlimited ? "unlimited" : "no data" }]);
  }
  const $ = (c) => `$${(c / 100).toFixed(c >= 10000 ? 0 : 2)}`;
  return withSub([{ name: "mo", pct: (o.used / o.limit) * 100, resetsAt: toMs(d.billingCycleEnd), detail: `${$(o.used)} of ${$(o.limit)}` }]);
}

// ElevenLabs: credits used in the period, and the subscription itself (renewal,
// a cancellation or plan change on its way, a failed payment) on the first window
// as `sub`, so it is cached with it.
const PERIOD = { monthly_period: "mo", "3_month_period": "3mo", "6_month_period": "6mo", annual_period: "yr" };
const PERIOD_RU = { monthly_period: "помесячно", "3_month_period": "раз в 3 месяца", "6_month_period": "раз в 6 месяцев", annual_period: "раз в год" };

async function loadElevenLabs() {
  const key = await keychain("elevenlabs-api-key");
  const r = await fetch("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": key } });
  if (r.status === 401 || r.status === 403) {
    // ElevenLabs says why: {"detail": {"status": "...", "message": "..."}}.
    const body = await r.json().catch(() => null);
    const why = body?.detail?.status ?? body?.detail?.message ?? (typeof body?.detail === "string" ? body.detail : null);
    throw new Error(/permission/i.test(why ?? "") ? "key lacks User: Read" : `key rejected (${r.status}${why ? `: ${why}` : ""})`);
  }
  if (!r.ok) throw Object.assign(new Error(r.status === 429 ? "rate limited" : `HTTP ${r.status}`), { status: r.status });
  const d = await r.json();
  const used = d.character_count ?? 0, limit = d.character_limit ?? 0;
  const n = (x) => String(Math.round(Number(x))).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
  const money = (cents, cur) => `${(cents / 100).toFixed(2)} ${String(cur ?? d.currency ?? "usd").toUpperCase()}`;
  const tip = [`Тариф: ${d.tier}${d.billing_period ? `, оплата ${PERIOD_RU[d.billing_period] ?? d.billing_period}` : ""}`, `Статус: ${d.status}`];
  let text = null, level = "dim", at = null;
  const pc = d.pending_change;
  const next = d.next_invoice?.next_payment_attempt_unix > 0 ? d.next_invoice.next_payment_attempt_unix * 1000 : null;
  if (pc?.kind === "cancellation" || (pc && !pc.next_tier)) {
    at = pc.timestamp_seconds * 1000; text = `ends ${fmtLeft(at)}`; level = "warn";
    tip.push(`Подписка отменена: действует до ${fmtDate(at)}`);
  } else if (pc) {
    at = pc.timestamp_seconds * 1000; text = `→${pc.next_tier}`; level = "warn";
    tip.push(`Смена тарифа на ${pc.next_tier} ${fmtDate(at)}`);
  } else if (next) {
    at = next; text = `↻${fmtLeft(at)}`;
    tip.push(`Продление ${fmtDate(at)}: ${money(d.next_invoice.amount_due_cents)}`);
  } else if (d.status === "free") {
    text = "free";
  }
  if (["past_due", "incomplete", "free_disabled"].includes(d.status) || d.has_open_invoices) {
    text = "⚠ оплата"; level = "error";
    tip.push(d.has_open_invoices ? `Неоплаченные счета: ${d.open_invoices?.length ?? 1}` : "Платёж не прошёл");
  }
  if (Number(d.current_overage?.amount) > 0) tip.push(`Перерасход: ${d.current_overage.amount} ${String(d.current_overage.currency).toUpperCase()}`);
  return [{
    name: PERIOD[d.character_refresh_period] ?? "mo",
    pct: limit ? (used / limit) * 100 : null,
    resetsAt: d.next_character_count_reset_unix ? d.next_character_count_reset_unix * 1000 : null,
    detail: `${n(used)} of ${n(limit)} credits`,
    quietReset: true, // the strip shows the renewal (↻) instead; the reset stays in the tooltip
    sub: { text, level, tip: tip.join("\n") },
  }];
}

// RunPod: the money left on the account (REST v2; GraphQL's clientBalance retires in 2027).
async function loadRunPod() {
  const key = await keychain("runpod-api-key");
  const d = await getJson("https://api.runpod.io/v2/billing/balance", { Authorization: `Bearer ${key}` });
  const usd = Number(d.balanceAmount);
  if (!Number.isFinite(usd)) throw new Error("no balance in reply");
  const mode = { PREPAID: "предоплата", POSTPAID: "постоплата" }[d.billingMode] ?? d.billingMode;
  return [{ name: "bal", money: usd, pct: null, detail: `$${usd.toFixed(2)} left`, sub: { tip: `Баланс: $${usd.toFixed(2)}${mode ? ` (${mode})` : ""}` } }];
}

// Antigravity: the official CLI's /usage report (no model turn is run). The
// desktop app's local server needs a CSRF token it never exposes, so the CLI
// is the only supported reader. A fake `open` first on PATH and BROWSER keep a
// lapsed login from popping a browser; the error says to run `agy` instead.
const AGY_WINDOW = { weekly: "wk", daily: "day", monthly: "mo", five_hour: "5h", hourly: "1h" };
async function loadAntigravity() {
  const noOpen = `${appHome()}/mods/ai-limits/no-open`;
  const r = await exec("/usr/bin/env", [
    `PATH=${noOpen}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, `BROWSER=${noOpen}/open`,
    "AGY_CLI_DISABLE_AUTO_UPDATE=true",
    "agy", "-p", "/usage", "--output-format", "json", "--print-timeout", "60s",
  ], { cwd: "/tmp", timeout: 90_000 });
  if (r.code === 127) throw new Error("agy not installed");
  let d = null;
  try { d = JSON.parse(r.stdout); } catch {}
  const groups = d?.command?.data?.groups;
  if (d?.status !== "SUCCESS" || !Array.isArray(groups)) {
    throw new Error(/sign|login|auth/i.test(`${r.stdout}${r.stderr}`) ? "run agy to sign in" : "no data");
  }
  const out = [];
  for (const g of groups) {
    for (const b of g.buckets ?? []) {
      if (b.remaining_fraction == null) continue;
      const w = AGY_WINDOW[b.window] ?? String(b.window ?? "?").slice(0, 3);
      out.push({ name: groups.length > 1 ? `${String(g.name).split(" ")[0]} ${w}` : w,
        pct: (1 - b.remaining_fraction) * 100, resetsAt: toMs(b.reset_time) });
    }
  }
  if (!out.length) throw new Error("no quota");
  out[0].sub = { tip: groups.map((g) => `${g.name}: ${(g.buckets ?? []).map((b) => `${b.name} ${Math.round((b.remaining_fraction ?? 0) * 100)}%`).join(", ")}`).join("\n") };
  return out;
}

const LOADERS = { claude: loadClaude, codex: loadCodex, cursor: loadCursor, elevenlabs: loadElevenLabs, runpod: loadRunPod, antigravity: loadAntigravity };

// ---------- view ----------

export default class AiLimits extends View {
  init(_props, cx) {
    // id -> { windows?, at?, error? }; the last good windows survive errors and reloads.
    this.data = {};
    this.next = {}; // id -> earliest next fetch (ms)
    this.backoff = {}; // id -> current 429 backoff (ms)
    for (const p of PROVIDERS) {
      try {
        const c = JSON.parse(localStorage.getItem(`cache2:${p.id}`) || "null");
        if (c?.windows) { this.data[p.id] = { windows: c.windows, at: c.at }; this.next[p.id] = c.at + this.interval(p); }
        const n = Number(localStorage.getItem(`next:${p.id}`) || 0);
        if (n > (this.next[p.id] ?? 0)) this.next[p.id] = n;
      } catch {}
    }
    this.width = 2000;
    this.loading = false;
    this.updatedAt = Math.max(0, ...Object.values(this.data).map((d) => d.at ?? 0)) || null;
    cx.timer.every(30_000, (cx) => this.refresh(cx));
    cx.timer.every(60_000, (cx) => cx.notify()); // keep "resets in" fresh
    this.refresh(cx);
    this.ctx = null; this.ctxTerm = null; this.ctxBusy = false;
    cx.timer.every(CONTEXT_MS, (cx) => this.loadContext(cx));
  }

  // The focused pane's agent: Claude Code or Codex, its context fill.
  loadContext(cx) {
    const term = focused()?.terminal ?? null;
    if (this.ctxBusy) return;
    if (!term) { if (this.ctx) { this.ctx = null; cx.notify(); } this.ctxTerm = null; return; }
    this.ctxBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/ai-limits/context.py`, term], { timeout: 10_000 });
        const d = r.code === 0 ? JSON.parse(r.stdout) : null;
        if ((focused()?.terminal ?? null) === term) { this.ctx = d?.agent ? d : null; this.ctxTerm = term; }
      } catch { /* keep the last value */ }
      finally { this.ctxBusy = false; cx.notify(); }
    });
  }

  contextEl(t, compact) {
    const c = this.ctx;
    const name = c.agent === "codex" ? "Codex" : "Claude";
    const row = h_flex().id("ctx").gap(4).items_center()
      .child(div().text_color(t.foreground).child("Context"));
    if (c.used == null) return row.tooltip(`${name} · no messages yet`).child(div().text_color(t.dim).child("—"));
    const pct = Math.min(100, (c.used / c.window) * 100);
    const col = this.color(t, pct);
    return row.tooltip(`${name}${c.model ? ` · ${c.model}` : ""} · ${String(c.used).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} of ${String(c.window).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} tokens`)
      .child(div().w(28).h(4).rounded(2).bg(t.border)
        .child(fill("ctx-fill", Math.max(2, (28 * pct) / 100), col, pct)))
      .child(div().text_color(col).child(`${Math.round(pct)}%`))
      .when(!compact, (el) => el.child(div().text_color(t.dim).child(`${fmtTokens(c.used)}/${fmtTokens(c.window)}`)));
  }

  // Claude's usage endpoint rate-limits hard; poll it less.
  interval(p) {
    if (p.kind === "antigravity") return 600_000; // each check starts the agy CLI
    return p.kind === "claude" || p.kind === "elevenlabs" || p.kind === "runpod" ? CLAUDE_REFRESH_MS : REFRESH_MS;
  }

  // Fetches every provider that is due. `force` (the ⟳ click) skips the
  // interval but never a 429 backoff.
  refresh(cx, force = false) {
    if (this.loading) return;
    const now = Date.now();
    const due = PROVIDERS.filter((p) => (this.backoff[p.id] ? now >= (this.next[p.id] ?? 0) : force || now >= (this.next[p.id] ?? 0)));
    if (!due.length) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      await Promise.all(due.map(async (p) => {
        const prev = this.data[p.id] ?? {};
        try {
          const windows = await LOADERS[p.kind](p);
          const at = Date.now();
          this.data[p.id] = { windows, at };
          this.next[p.id] = at + this.interval(p);
          delete this.backoff[p.id];
          try { localStorage.setItem(`cache2:${p.id}`, JSON.stringify({ windows, at })); localStorage.removeItem(`next:${p.id}`); } catch {}
          this.warn(p, windows);
        } catch (e) {
          let wait = this.interval(p);
          if (e?.status === 429) {
            wait = this.backoff[p.id] = Math.min(30 * 60_000, (this.backoff[p.id] ?? 2.5 * 60_000) * 2);
          }
          this.next[p.id] = Date.now() + wait;
          try { localStorage.setItem(`next:${p.id}`, String(this.next[p.id])); } catch {}
          const msg = String(e?.message ?? e);
          if (msg.startsWith("wrong account")) {
            // The cached numbers belong to someone else: never show them.
            this.data[p.id] = { error: msg.slice(0, 60) };
            try { localStorage.removeItem(`cache2:${p.id}`); } catch {}
          } else {
            this.data[p.id] = { windows: prev.windows, at: prev.at, error: msg.slice(0, 40) };
          }
        }
      }));
      this.loading = false;
      this.updatedAt = Date.now();
      cx.notify();
    });
  }

  warn(p, windows) {
    for (const w of windows) {
      if (w.money != null) {
        // Once per step down; topping up above the first step arms it again.
        const key = `warned:${p.id}:money`;
        const level = [...LOW_USD].reverse().find((x) => w.money < x) ?? null;
        let prev = null;
        try { prev = JSON.parse(localStorage.getItem(key) || "null"); } catch {}
        if (level == null) { if (prev != null) try { localStorage.removeItem(key); } catch {} continue; }
        if (prev != null && prev <= level) continue;
        try { localStorage.setItem(key, String(level)); } catch {}
        notify({ title: `${p.label}: $${w.money.toFixed(2)} left`, body: `Below $${level}: top up to keep pods running`, level: level <= LOW_USD[1] ? "error" : "warning" });
        continue;
      }
      if (w.pct == null) continue;
      const level = [...WARN_AT].reverse().find((x) => w.pct >= x);
      if (!level) continue;
      const key = `warned:${p.id}:${w.name}:${w.resetsAt}`;
      let prev = 0;
      try { prev = Number(localStorage.getItem(key) || 0); } catch {}
      if (prev >= level) continue;
      try { localStorage.setItem(key, String(level)); } catch {}
      notify({
        title: `${p.label}: ${Math.round(w.pct)}% of limit (${w.name})`,
        body: w.resetsAt ? `Resets in ${fmtLeft(w.resetsAt)}` : undefined,
        level: level >= 95 ? "error" : "warning",
      });
    }
  }

  color(t, pct) {
    if (pct == null) return t.dim;
    if (pct >= 90) return t.ansi1;
    if (pct >= 70) return t.ansi3;
    return t.ansi2;
  }

  windowEl(t, pid, w, compact, sub) {
    if (w.money != null) {
      const c = w.money < LOW_USD[1] ? t.ansi1 : w.money < LOW_USD[0] ? t.ansi3 : t.foreground;
      return div().id(`${pid}-${w.name}`).text_color(c).tooltip(sub?.tip ?? w.detail).child(`$${w.money.toFixed(2)}`);
    }
    const pct = w.pct == null ? null : Math.min(100, Math.max(0, w.pct));
    const c = this.color(t, pct);
    const tip = [
      `${w.name}: ${pct == null ? "—" : `${Math.round(pct)}%`}`,
      w.detail,
      w.resetsAt ? `resets in ${fmtLeft(w.resetsAt)}` : null,
    ].filter(Boolean).join(" · ") + (sub?.tip ? `\n${sub.tip}` : "");
    return h_flex().id(`${pid}-${w.name}`).gap(3).items_center().tooltip(tip)
      .child(div().text_color(t.dim).child(w.name))
      .when(!compact, (el) => el.child(div().w(24).h(4).rounded(2).bg(t.border)
        .child(fill(`${pid}-${w.name}-fill`, pct == null ? 0 : Math.max(2, (24 * pct) / 100), c, pct))))
      .child(div().text_color(c).child(pct == null ? "—" : `${Math.round(pct)}%`))
      .when(Boolean(w.resetsAt) && !w.quietReset, (el) => el.child(div().text_color(t.dim).child(fmtLeft(w.resetsAt))));
  }

  providerEl(t, p, compact) {
    const d = this.data[p.id];
    // Icon instead of the name (the name is in the tooltip); the two Claude
    // accounts get a small tag after the icon.
    const mark = p.tint ? svg(p.icon).size(13).flex_none().text_color(t.foreground) : image(p.icon).w(13).h(13).flex_none();
    const row = h_flex().id(`p-${p.id}`).gap(6).items_center()
      .child(h_flex().id(`lbl-${p.id}`).gap(2).items_center()
        .tooltip(d?.windows?.find((w) => w.sub)?.sub?.tip ? `${p.label}\n${d.windows.find((w) => w.sub).sub.tip}` : p.label)
        .child(mark)
        .when(Boolean(p.tag), (el) => el.child(div().text_size(9.5).text_color(t.dim).child(p.tag))));
    if (!d) return row.child(div().text_color(t.dim).child("…"));
    if (!d.windows) return row.child(div().text_color(t.ansi3).child(`⚠ ${d.error ?? "no data"}`));
    const ago = d.at ? Math.max(0, Math.round((Date.now() - d.at) / 60000)) : null;
    const rs = d.windows.find((w) => w.resets)?.resets;
    const sub = d.windows.find((w) => w.sub)?.sub;
    return row.children(d.windows.map((w) => this.windowEl(t, p.id, w, compact, sub)))
      .when(Boolean(rs?.available), (el) => el.child(div().id(`resets-${p.id}`)
        .text_color(rs.usable ? t.ansi2 : t.dim)
        .tooltip(`${rs.available} limit reset${rs.available === 1 ? "" : "s"} available` +
          (rs.usable ? ` · ${rs.usable} can be used now` : " · none applicable right now"))
        .child(`↺${rs.available}`)))
      .when(Boolean(sub?.text), (el) => el.child(div().id(`sub-${p.id}`)
        .text_color(sub.level === "error" ? t.blocked : sub.level === "warn" ? t.ansi3 : t.dim)
        .tooltip(sub.tip).child(sub.text)))
      .when(Boolean(d.error), (el) => el.child(div().id(`err-${p.id}`).text_color(t.ansi3)
        .tooltip(`${d.error} · showing data from ${ago}m ago · next try in ${fmtLeft(this.next[p.id])}`).child("⚠")));
  }

  // Voice: `herdr-voice record <engine>` listens until `herdr-voice stop`, prints the
  // text and leaves it on the clipboard; Herdr's own paste puts it into the focused
  // pane, then the clipboard gets back what it held. `this.rec` is exact: it lives
  // as long as the helper does.
  voice(cx, engine, how = "toggle") {
    const rec = this.rec;
    if (how === "cancel") {
      if (rec?.phase === "rec") cx.spawn(async () => { await this.signalVoice("cancel"); });
      return;
    }
    if (rec) {
      if (rec.engine !== engine || rec.phase !== "rec") return;
      rec.phase = "work";
      this.resumeMusic();
      cx.notify();
      cx.spawn(async () => { await this.signalVoice("stop"); });
      return;
    }
    this.voiceNote = null;
    this.rec = { engine, at: Date.now(), phase: "rec" };
    this.watchLevel(cx);
    cx.notify();
    // Music off while speaking: pause Spotify if it plays.
    spotify(PAUSE_IF_PLAYING).then((paused) => {
      if (paused && !this.rec) spotify(PLAY); else if (paused) this.spotifyPaused = true;
    });
    cx.spawn(async (cx) => {
      const r = await exec(VOICE, ["record", engine], { timeout: 600000 })
        .catch((e) => ({ code: -1, stdout: "", stderr: String(e?.message ?? e) }));
      this.rec = null;
      this.resumeMusic();
      const text = r.stdout.trim();
      if (r.code === 0 && text) {
        run("terminal.paste");
        exec(VOICE, ["restore-clipboard", "700"]).catch(() => {});
      } else if (r.code !== 0 && r.code !== 2) {
        this.voiceNote = r.code === -1 && !r.stderr.includes("herdr-voice")
          ? `herdr-voice isn't installed: run ./sync.sh voice in ~/herdr-setup (${r.stderr})`
          : r.stderr.trim().split("\n").pop() || `herdr-voice exited with ${r.code}`;
      }
      cx.notify();
    });
  }

  // stop/cancel; a click right after the start can beat the helper's pid file.
  async signalVoice(what) {
    for (let i = 0; i < 10; i++) {
      const r = await exec(VOICE, [what]).catch(() => null);
      if (!r || r.code === 0 || !this.rec) return;
      await exec("sleep", ["0.2"]).catch(() => {});
    }
  }

  // The level meter's data: herdr-voice rewrites this file every 50 ms while it
  // listens (20 slots, 0–100, newest last) and removes it when it stops.
  watchLevel(cx) {
    if (this.levelLoop) return;
    this.levelLoop = true;
    const path = `${home()}/Library/Caches/herdr-voice/level`;
    cx.spawn(async (cx) => {
      try {
        while (this.rec?.phase === "rec") {
          const raw = await readTextFile(path).catch(() => null);
          const v = raw?.trim().split(/\s+/).map(Number).filter((n) => Number.isFinite(n));
          if (v?.length) this.levels = v;
          cx.notify();
          await cx.sleep(66);
        }
      } finally {
        this.levels = null;
        this.levelLoop = false;
        cx.notify();
      }
    });
  }

  resumeMusic() {
    if (this.spotifyPaused) { this.spotifyPaused = false; spotify(PLAY); }
  }

  // One button per engine, right under the prompt: dictation into the focused pane.
  voiceButton(t, e) {
    const rec = this.rec;
    const mine = rec?.engine === e.id;
    const working = mine && rec.phase === "work";
    const other = Boolean(rec) && !mine;
    const tip = this.voiceNote
      ?? (working ? `${e.label}: transcribing…`
        : mine ? `Recording (${e.label}) — click to stop and paste into the focused pane. × cancels.`
        : other ? "Another recording is running."
        : `${e.tip}\nClick to start, click again to paste the text into the focused pane.`);
    return h_flex().id(`voice-${e.id}`).flex_none().h(20).px(7).gap(4).items_center().rounded(5).text_size(11.5)
      .border(1).border_color(PINK + (mine ? "cc" : "80"))
      .bg(PINK + (mine ? "55" : "26")).text_color(PINK)
      .when(other, (el) => el.opacity(0.45))
      .when(!other && !working, (el) => el.hover((s) => s.bg(PINK + (mine ? "70" : "40"))))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .tooltip(tip)
      .on_click((_e, cx) => this.voice(cx, e.id))
      .child(svg("mods/ai-limits/mic.svg").size(12))
      .child(working ? "…" : mine ? "Stop" : e.label)
      .when(mine && !working, (el) => el.child(div().id(`voice-cancel-${e.id}`).ml(2).px(3).rounded(4).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.voice(cx, e.id, "cancel"); })
        .child("×")));
  }

  // Level meter right of the buttons: always there (flat when idle), so nothing
  // shifts when a recording starts; bars move with the voice while listening.
  levelEl(t) {
    const rec = this.rec;
    const live = rec?.phase === "rec" && this.levels;
    const levels = live ? this.levels.slice(-LEVEL_BARS) : [];
    const bars = [];
    for (let i = 0; i < LEVEL_BARS; i++) {
      const v = levels[i - (LEVEL_BARS - levels.length)] ?? 0;
      bars.push(div().id(`lvl-${i}`).flex_none().w(2).rounded(1)
        .h(live ? 2 + Math.round((Math.min(100, v) / 100) * 14) : 2)
        .bg(live ? PINK + (v > 8 ? "e6" : "70") : rec ? PINK + "55" : t.border));
    }
    return h_flex().id("voice-level").flex_none().h(20).gap(1).items_center()
      .tooltip(live ? "Microphone level" : rec ? "Transcribing…" : "Microphone level (while recording)")
      .children(bars);
  }

  voiceEl(t) {
    return h_flex().id("voice").flex_none().gap(4).items_center()
      .children(ENGINES.map((e) => this.voiceButton(t, e)))
      .child(div().flex_none().w(2))
      .child(this.levelEl(t));
  }

  // The strip is as tall as its rows: one on a wide screen, two or more when the
  // providers wrap. Its layout block ("ai-limits") is resized to fit.
  fit(height) {
    const want = Math.max(ROW_PX, Math.ceil(height) + 1);
    const node = findNode(layout(), BLOCK_ID);
    const now = node?.size?.px;
    if (now == null || Math.abs(now - want) <= 1 || this.fitting === want) return;
    this.fitting = want;
    run("layout.resize", { id: BLOCK_ID, px: want });
  }

  render(cx) {
    const t = theme();
    const compact = this.width < 1000;
    const sep = () => div().flex_none().w(1).h(12).bg(t.border);
    // Chunks wrap as a whole: a provider never breaks across rows.
    const chunk = (id, el, first) => h_flex().id(`c-${id}`).flex_none().gap(8).items_center().h(20)
      .when(!first, (c) => c.child(sep())).child(el);
    const items = [chunk("voice", this.voiceEl(t), true)];
    if ((focused()?.terminal ?? null) !== this.ctxTerm) this.loadContext(cx);
    if (this.ctx) items.push(chunk("ctx", this.contextEl(t, compact)));
    PROVIDERS.forEach((p) => items.push(chunk(p.id, this.providerEl(t, p, compact))));
    const ago = this.updatedAt ? `updated ${Math.max(0, Math.round((Date.now() - this.updatedAt) / 60000))}m ago` : "";
    items.push(h_flex().id("c-refresh").flex_1().justify_end().h(20).items_center()
      .child(div().id("refresh").text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .tooltip(`${ago || "refresh"} · click to refresh`)
        .on_click((_e, cx) => this.refresh(cx, true))
        .child(this.loading ? "⟳ …" : "⟳")));
    return v_flex().id("root").size_full().overflow_hidden()
      .bg(t.chrome).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); })
      .child(h_flex().id("rows").flex_none().w_full().flex_wrap().items_center().gap_x(8).gap_y(2).px(10).py(2)
        .on_size_change((size, _cx) => this.fit(size.height))
        .children(items));
  }
}
