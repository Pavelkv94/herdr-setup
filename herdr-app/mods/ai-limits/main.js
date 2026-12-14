// AI limits: a bottom strip with 5-hour / weekly / monthly usage of
// Claude (two accounts), Codex and Cursor.
//
// Data sources (tokens are read on every refresh, kept only in memory and sent
// only to their own provider):
//   Claude  — Keychain "Claude Code-credentials[-<hash>]" → api.anthropic.com/api/oauth/usage
//   Codex   — ~/.codex/auth.json                         → chatgpt.com/backend-api/wham/usage
//   Cursor  — Keychain "cursor-access-token"             → cursor.com/api/usage-summary
//   ElevenLabs — Keychain "elevenlabs-api-key" (User: Read) → api.elevenlabs.io/v1/user/subscription
// Tokens are never refreshed here (that would log the CLIs out); an expired one
// shows "open claude" until that CLI is used again.

import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, readTextFile, home, theme, notify, focused, appHome, layout, run } from "herdr";

const HANDY = "/Applications/Handy.app/Contents/MacOS/handy";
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

// Hidden on request (2026-12-14): uncomment a line to bring it back.
const PROVIDERS = [
  { id: "claude-work", label: "Claude CT", tag: "CT", icon: "icons/claude.svg", kind: "claude", keychain: "Claude Code-credentials", expect: "@customertimes.com" },
  // { id: "claude-personal", label: "Claude My", tag: "My", icon: "icons/claude.svg", kind: "claude", keychain: "Claude Code-credentials-f06fdfe0", expect: "@gmail.com" },
  { id: "codex", label: "Codex", icon: "icons/codex.svg", kind: "codex" },
  { id: "cursor", label: "Cursor", icon: "icons/cursor.svg", tint: true, kind: "cursor" },
  // { id: "elevenlabs", label: "ElevenLabs", icon: "mods/ai-limits/elevenlabs.svg", tint: true, kind: "elevenlabs" },
];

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

async function loadCodex() {
  const raw = await readTextFile(`${home()}/.codex/auth.json`);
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
  const tip = await cachedSub("codex", async () => {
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

const LOADERS = { claude: loadClaude, codex: loadCodex, cursor: loadCursor, elevenlabs: loadElevenLabs };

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
        .child(div().h(4).rounded(2).bg(col).w(Math.max(2, (28 * pct) / 100))))
      .child(div().text_color(col).child(`${Math.round(pct)}%`))
      .when(!compact, (el) => el.child(div().text_color(t.dim).child(`${fmtTokens(c.used)}/${fmtTokens(c.window)}`)));
  }

  // Claude's usage endpoint rate-limits hard; poll it less.
  interval(p) { return p.kind === "claude" || p.kind === "elevenlabs" ? CLAUDE_REFRESH_MS : REFRESH_MS; }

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
        .child(div().h(4).rounded(2).bg(c).w(pct == null ? 0 : Math.max(2, (24 * pct) / 100)))))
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

  // Voice: Handy (speech to text) toggled through its CLI, which signals the running
  // app. Handy can't be asked whether it records, so `this.rec` is our own guess:
  // started here, stopped here (Handy's own hotkey bypasses it).
  voice(cx, how) {
    cx.spawn(async (cx) => {
      const up = await exec("pgrep", ["-x", "handy"]).then((r) => r.code === 0).catch(() => false);
      if (!up) {
        this.rec = null;
        this.voiceNote = "Handy isn't running — starting it; click again in a moment.";
        exec("open", ["-a", "Handy"]).catch(() => {});
        cx.notify();
        return;
      }
      this.voiceNote = null;
      const flag = how === "cancel" ? "--cancel" : how === "post" ? "--toggle-post-process" : "--toggle-transcription";
      await exec(HANDY, [flag]).catch(() => {});
      this.rec = how === "cancel" || this.rec ? null : { how, at: Date.now() };
      cx.notify();
    });
  }

  // The Voice button, right under the prompt: Handy dictation into the focused pane.
  voiceEl(t) {
    // A guess older than 10 minutes is surely stale (stopped with Handy's own hotkey).
    if (this.rec && Date.now() - this.rec.at > 600000) this.rec = null;
    const rec = this.rec;
    return h_flex().id("voice").flex_none().h(20).px(7).gap(4).items_center().rounded(5).text_size(11.5)
      .border(1).border_color(PINK + (rec ? "cc" : "80"))
      .bg(PINK + (rec ? "55" : "26")).text_color(PINK)
      .hover((s) => s.bg(PINK + (rec ? "70" : "40")))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .tooltip(this.voiceNote ?? (rec ? `Recording${rec.how === "post" ? " (AI cleanup)" : ""} — click to stop and paste into the focused pane. × cancels.`
        : "Dictate with Handy: click to start, click again to paste the text into the focused pane.\nRight-click: dictate with Handy's AI post-processing."))
      .on_click((_e, cx) => this.voice(cx, rec ? rec.how : "plain"))
      .on_mouse_down("right", (_e, cx) => { if (!rec) this.voice(cx, "post"); })
      .child(svg("mods/ai-limits/mic.svg").size(12))
      .child(rec ? "Stop" : "Voice")
      .when(Boolean(rec), (el) => el.child(div().id("voice-cancel").ml(2).px(3).rounded(4).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.voice(cx, "cancel"); })
        .child("×")));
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
