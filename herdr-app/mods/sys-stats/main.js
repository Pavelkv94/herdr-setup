// System stats: one line (in the sidebar, or with props {bar: true} beside the
// bottom status bar) with CPU load, memory, CPU temperature and how full
// the SSD is — a light replacement for the Stats menu bar app.
//
// Data: ~/.local/bin/herdr-sysstat (sysstat.c beside this file; built here with
// clang on first start, and again when the source is newer). It prints one JSON
// snapshot and exits (~0.6 ms of CPU); the CPU load comes from two snapshots.
// Polls every POLL_MS while the window is in front, every IDLE_MS when it's in
// the background, never while hidden, and redraws only when the text changes.
//
// Hovering CPU or RAM opens a card with the top apps (`herdr-sysstat procs`,
// processes grouped by .app bundle), the three hungriest highlighted. Processes
// are scanned only while the pointer is there: first over 300 ms, then each second.

import { View, div } from "gpui-kit";
import { h_flex, v_flex, Popup } from "gpui-base";
import { exec, home, appHome, theme, window, checking, props, shared } from "herdr";

// Neon layout only (main-neon): a CPU sparkline of the last minute (12 polls) before "CPU", its
// bars springing to each new reading as the line moves left. Redrawn once a poll, as the text is.
const neon = () => shared("layout") === "main-neon";
const SPARK = 12, SPARK_H = 12;

const BIN = `${home()}/.local/bin/herdr-sysstat`;
const POLL_MS = 5_000;
const IDLE_MS = 15_000;
const TOP = 6; // apps listed in the card
const HOT = 3; // of them highlighted

const avail = (d) => (d.disk_avail > 0 ? d.disk_avail : d.disk_free);

function fmtBytes(n, digits = 1) {
  if (n == null) return "—";
  const u = ["B", "K", "M", "G", "T"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? digits : 0)}${u[i]}`;
}
// Disk sizes the way Finder counts them (1 GB = 10^9 bytes).
const fmtGB = (n) => `${Math.round(n / 1e9)} GB`;
const PRESSURE = { 1: "normal", 2: "warning", 4: "critical" };

export default class SysStats extends View {
  init(_props, cx) {
    this.snap = null; // last raw snapshot
    this.prevAt = 0;
    this.s = null; // derived values for render
    this.width = 0;
    this.hover = null; // "cpu" | "mem" while the pointer is on it
    this.procs = null; // `procs` result of the current hover
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.ensureBin();
      await this.poll(cx);
    });
    cx.timer.every(POLL_MS, (cx) => {
      const w = window();
      if (w && !w.visible) return;
      if (w && !w.active && Date.now() - this.prevAt < IDLE_MS) return;
      cx.spawn((cx) => this.poll(cx));
    });
  }

  async ensureBin() {
    const src = `${appHome()}/mods/sys-stats/sysstat.c`;
    // Rebuild when missing or older than its source.
    const fresh = await exec("test", [BIN, "-nt", src]).then((r) => r.code === 0, () => false);
    if (fresh) return;
    await exec("mkdir", ["-p", `${home()}/.local/bin`]).catch(() => {});
    const r = await exec("clang", ["-O2", "-o", BIN, src, "-framework", "IOKit", "-framework", "CoreFoundation"], { timeout: 60_000 })
      .catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) this.error = `build failed: ${(r.stderr || "").trim().split("\n")[0]}`;
  }

  async poll(cx) {
    if (this.busy) return;
    this.busy = true;
    try {
      const r = await exec(BIN, [], { timeout: 5_000 });
      if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
      const d = JSON.parse(r.stdout);
      const p = this.snap;
      const s = {
        mem: d.mem_used, memTotal: d.mem_total, pressure: d.pressure, swap: d.swap_used,
        temp: d.temp, tempMax: d.temp_max, cpu: null, user: null, sys: null,
        // Free as Finder and Stats count it: purgeable space (caches, local snapshots) is free.
        // An older helper has no disk_avail: plain free space then.
        diskUsed: d.disk_total - avail(d), diskFree: avail(d), diskTotal: d.disk_total,
        diskPurgeable: Math.max(0, avail(d) - d.disk_free),
        diskPct: d.disk_total ? (1 - avail(d) / d.disk_total) * 100 : null,
      };
      if (p) {
        const [u, sy, id, ni] = d.cpu.map((v, i) => (v - p.cpu[i]) >>> 0); // ticks are u32
        const all = u + sy + id + ni;
        if (all > 0) { s.cpu = ((u + sy + ni) / all) * 100; s.user = (u + ni) / all * 100; s.sys = sy / all * 100; }
      }
      this.snap = d;
      this.prevAt = Date.now();
      if (s.cpu != null) this.hist = [...(this.hist ?? []), s.cpu].slice(-SPARK);
      this.s = s;
      this.error = null;
    } catch (e) {
      this.error = String(e?.message ?? e).split("\n")[0];
    } finally {
      this.busy = false;
    }
    // Every redraw repaints the whole window: skip it when nothing visible changed.
    const key = (this.error ?? this.line().join("|")) + (neon() ? `|${(this.hist ?? []).map(Math.round).join(",")}` : "");
    if (key !== this.shown || this.hover) { this.shown = key; cx.notify(); }
  }

  // Pointer on CPU or RAM: scan processes until it leaves; the card shows once
  // the first scan is in.
  setHover(id, on, cx) {
    if (on) { if (this.hover !== id) this.procs = null; this.hover = id; }
    else if (this.hover === id) { this.hover = null; this.procs = null; }
    cx.notify();
    if (!this.hover || this.scanning || checking()) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        let ms = 300;
        while (this.hover) {
          const r = await exec(BIN, ["procs", String(ms)], { timeout: 5_000 }).catch(() => null);
          ms = 1000;
          if (!this.hover) break;
          if (r?.code === 0) { try { this.procs = JSON.parse(r.stdout); } catch {} }
          cx.notify();
        }
      } finally {
        this.scanning = false;
      }
    });
  }

  // What the strip shows, as text (also decides whether a redraw is needed).
  line() {
    const s = this.s;
    if (!s) return [];
    return [
      s.cpu == null ? "—" : `${Math.round(s.cpu)}%`,
      fmtBytes(s.mem, 1), s.pressure,
      s.temp == null ? "—" : `${Math.round(s.temp)}°`,
      s.diskPct == null ? "—" : `${Math.round(s.diskPct)}%`,
    ];
  }

  // The hover card: a summary, then the top apps with the HOT hungriest highlighted.
  card(kind, summary) {
    const t = theme();
    const list = (this.procs?.[kind] ?? []).slice(0, TOP);
    const rows = list.map((a, i) => {
      const hot = i < HOT;
      const v = kind === "cpu" ? `${a.cpu < 10 ? a.cpu.toFixed(1) : Math.round(a.cpu)}%` : fmtBytes(a.mem, 2);
      return h_flex().id(`${kind}-${i}`).gap(8).px(6).py(2).rounded(4).items_center()
        .when(hot, (el) => el.bg(t.selected))
        .child(div().flex_none().w(52).text_color(hot ? t.accent : t.muted).when(hot, (el) => el.font_semibold()).child(v))
        .child(div().flex_1().truncate().text_color(hot ? t.foreground : t.muted).child(a.name))
        .when(a.n > 1, (el) => el.child(div().flex_none().text_color(t.dim).child(`×${a.n}`)));
    });
    return v_flex().w(280).p(10).gap(3).bg(t.popover).border(1).border_color(t.border).rounded(8)
      .text_size(11.5).text_color(t.foreground)
      .children(summary.map((l, i) => div().text_color(i ? t.muted : t.foreground).child(l)))
      .child(div().h(4))
      .child(div().text_color(t.dim).child(kind === "cpu" ? "Top apps (100% = one core)" : "Top apps by memory"))
      .children(rows)
      .child(div().h(4))
      .child(div().text_size(10.5).text_color(t.dim).child("Your processes only: system ones need root."));
  }

  item(id, label, value, color) {
    const t = theme();
    let el = h_flex().id(id).flex_none().gap(3).items_center();
    if (label) el = el.child(div().text_color(t.dim).child(label));
    return el.child(div().text_color(color ?? t.foreground).child(value));
  }

  // CPU / RAM: the item opens the card on hover.
  hoverItem(id, label, value, color, summary) {
    const trigger = this.item(id, label, value, color).on_hover((on, cx) => this.setHover(id, on, cx));
    const open = this.hover === id && this.procs;
    return Popup.new(`${id}-card`, trigger).anchor("bottom_left")
      .when(Boolean(open), (el) => el.content(div().pb(6).child(this.card(id, summary))));
  }

  render(_cx) {
    const t = theme();
    const warn = t.ansi3, crit = t.ansi1;
    const s = this.s;
    // props.bar: beside the bottom status bar (workspace-status), in its style.
    const bar = Boolean(props()?.bar);
    const root = h_flex().id("root").size_full().items_center().bg(t.chrome).text_color(t.muted)
      .when(bar, (el) => el.pr(14).gap(16).justify_end().border_t(1).border_color(t.border).text_size(11.8))
      .when(!bar, (el) => el.px(12).justify_between().text_size(11))
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); });
    if (!s) {
      return root.child(div().text_color(this.error ? crit : t.dim)
        .child(this.error ? `sys-stats: ${this.error}` : "…"));
    }

    const [cpu, mem, , temp, disk] = this.line();
    const d = this.snap;
    const cpuColor = s.cpu == null ? null : s.cpu >= 85 ? crit : s.cpu >= 60 ? warn : null;
    const cpuSummary = s.cpu == null ? ["CPU"] :
      [`CPU, all ${d.ncpu} cores: ${s.cpu.toFixed(1)}%`, `user ${s.user.toFixed(1)}% · system ${s.sys.toFixed(1)}%`];

    const memColor = s.pressure === 4 ? crit : s.pressure === 2 ? warn : null;
    const memSummary = [`Memory used: ${fmtBytes(s.mem, 2)} of ${fmtBytes(s.memTotal, 0)}`,
      `pressure: ${PRESSURE[s.pressure] ?? s.pressure} · swap: ${fmtBytes(s.swap, 2)}`];

    const tempColor = s.temp == null ? null : s.temp >= 90 ? crit : s.temp >= 75 ? warn : null;
    const tempTip = s.temp == null ? "No CPU temperature sensors" :
      `CPU die temperature\naverage ${s.temp.toFixed(1)}° · hottest ${s.tempMax.toFixed(1)}°`;

    const diskColor = s.diskPct == null ? null : s.diskPct >= 95 ? crit : s.diskPct >= 85 ? warn : null;
    const diskTip = `SSD: ${fmtGB(s.diskUsed)} used of ${fmtGB(s.diskTotal)}\n${fmtGB(s.diskFree)} free`
      + (s.diskPurgeable >= 1e9 ? `, ${fmtGB(s.diskPurgeable)} of it purgeable` : "");

    const hist = this.hist ?? [];
    const spark = h_flex().id("spark").flex_none().h(SPARK_H).gap(1).items_end().children(
      Array.from({ length: SPARK }, (_, i) => {
        const v = hist[hist.length - SPARK + i];
        const c = v == null ? t.border : v >= 85 ? crit : v >= 60 ? warn : t.accent;
        return div().id(`spark-${i}`).w(2).rounded(1).bg(c)
          .h(v == null ? 1 : Math.max(1, Math.round((Math.min(100, v) / 100) * SPARK_H)))
          .spring("height", { response: 500, damping: 0.8 });
      }));
    return root.children([
      ...(bar && neon() ? [spark] : []),
      this.hoverItem("cpu", "CPU", cpu, cpuColor, cpuSummary),
      this.hoverItem("mem", "RAM", mem, memColor, memSummary),
      this.item("temp", "", temp, tempColor).tooltip(tempTip),
      this.item("disk", "SSD", disk, diskColor).tooltip(diskTip),
    ]);
  }
}
