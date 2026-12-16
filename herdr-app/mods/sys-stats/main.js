// System stats: one line with CPU load, memory, CPU temperature and SSD
// read/write speed — a light replacement for the Stats menu bar app.
//
// Data: ~/.local/bin/herdr-sysstat (sysstat.c beside this file; built here with
// clang on first start if it's missing). It prints one JSON snapshot and exits
// (~0.6 ms of CPU); rates come from two snapshots. Polls every POLL_MS while the
// window is in front, every IDLE_MS when it's in the background, never while
// hidden, and redraws only when the text changes.
//
// Hovering CPU or RAM lists the top apps (`herdr-sysstat procs`, processes grouped
// by .app bundle): scanned once a second only while the pointer is there.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, home, appHome, theme, window, checking } from "herdr";

const BIN = `${home()}/.local/bin/herdr-sysstat`;
const POLL_MS = 5_000;
const IDLE_MS = 15_000;
const TOP = 6;

function fmtBytes(n, digits = 1) {
  if (n == null) return "—";
  const u = ["B", "K", "M", "G", "T"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? digits : 0)}${u[i]}`;
}
// Speeds: one decimal below 10 M/s ("2.4M"), whole numbers otherwise.
function fmtRate(n) {
  if (n == null) return "—";
  if (n >= 1024 * 1024 && n < 10 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}M`;
  return fmtBytes(n, 1);
}
const PRESSURE = { 1: "normal", 2: "warning", 4: "critical" };
const PROCS_NOTE = "Your processes only: system ones (WindowServer, kernel) need root.";

export default class SysStats extends View {
  init(_props, cx) {
    this.snap = null; // last raw snapshot
    this.prevAt = 0;
    this.s = null; // derived values for render
    this.width = 0;
    this.hover = null; // "cpu" | "mem" while the pointer is on it
    this.procs = null; // last `procs` result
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
      const now = Date.now();
      const p = this.snap;
      const s = {
        mem: d.mem_used, memTotal: d.mem_total, pressure: d.pressure, swap: d.swap_used,
        temp: d.temp, tempMax: d.temp_max, cpu: null, user: null, sys: null, read: null, write: null,
      };
      if (p) {
        const [u, sy, id, ni] = d.cpu.map((v, i) => (v - p.cpu[i]) >>> 0); // ticks are u32
        const all = u + sy + id + ni;
        if (all > 0) { s.cpu = ((u + sy + ni) / all) * 100; s.user = (u + ni) / all * 100; s.sys = sy / all * 100; }
        const dt = (now - this.prevAt) / 1000;
        if (dt > 0) {
          s.read = Math.max(0, d.disk_read - p.disk_read) / dt;
          s.write = Math.max(0, d.disk_write - p.disk_write) / dt;
        }
      }
      this.snap = d;
      this.prevAt = now;
      this.s = s;
      this.error = null;
    } catch (e) {
      this.error = String(e?.message ?? e).split("\n")[0];
    } finally {
      this.busy = false;
    }
    // Every redraw repaints the whole window: skip it when nothing visible changed.
    const key = this.error ?? this.line().join("|");
    if (key !== this.shown || this.hover) { this.shown = key; cx.notify(); }
  }

  // Pointer on CPU or RAM: scan processes once a second until it leaves.
  setHover(id, on, cx) {
    if (on) this.hover = id;
    else if (this.hover === id) this.hover = null;
    if (!this.hover || this.scanning || checking()) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        while (this.hover) {
          const r = await exec(BIN, ["procs"], { timeout: 5_000 }).catch(() => null);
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
      fmtRate(s.read), fmtRate(s.write),
    ];
  }

  topList(kind) {
    const list = this.procs?.[kind];
    if (!list) return "Top apps: reading…";
    const rows = list.slice(0, TOP).map((a) => {
      const n = a.n > 1 ? ` (${a.n})` : "";
      const v = kind === "cpu" ? `${a.cpu < 10 ? a.cpu.toFixed(1) : Math.round(a.cpu)}%` : fmtBytes(a.mem, 2);
      return `${v}   ${a.name}${n}`;
    });
    const head = kind === "cpu" ? "Top apps (100% = one core):" : "Top apps by memory:";
    return `${head}\n${rows.join("\n")}\n\n${PROCS_NOTE}`;
  }

  item(id, label, value, tip, color, hover) {
    const t = theme();
    let el = h_flex().id(id).flex_none().gap(3).items_center().tooltip(tip);
    if (hover) el = el.on_hover((on, cx) => this.setHover(id, on, cx));
    if (label) el = el.child(div().text_color(t.dim).child(label));
    return el.child(div().text_color(color ?? t.foreground).child(value));
  }

  render(_cx) {
    const t = theme();
    const warn = t.ansi3, crit = t.ansi1;
    const s = this.s;
    const root = h_flex().id("root").size_full().px(12).items_center().justify_between()
      .bg(t.chrome).text_size(11).text_color(t.muted)
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); });
    if (!s) {
      return root.child(div().text_color(this.error ? crit : t.dim)
        .child(this.error ? `sys-stats: ${this.error}` : "…"));
    }

    const [cpu, mem, , temp, read, write] = this.line();
    const d = this.snap;
    const cpuColor = s.cpu == null ? null : s.cpu >= 85 ? crit : s.cpu >= 60 ? warn : null;
    const cpuTip = (s.cpu == null ? "CPU" :
      `CPU, all ${d.ncpu} cores: ${s.cpu.toFixed(1)}%\nuser ${s.user.toFixed(1)}% · system ${s.sys.toFixed(1)}%`) +
      `\n\n${this.topList("cpu")}`;

    const memColor = s.pressure === 4 ? crit : s.pressure === 2 ? warn : null;
    const memTip = `Memory used: ${fmtBytes(s.mem, 2)} of ${fmtBytes(s.memTotal, 0)}\n` +
      `pressure: ${PRESSURE[s.pressure] ?? s.pressure} · swap: ${fmtBytes(s.swap, 2)}\n\n${this.topList("mem")}`;

    const tempColor = s.temp == null ? null : s.temp >= 90 ? crit : s.temp >= 75 ? warn : null;
    const tempTip = s.temp == null ? "No CPU temperature sensors" :
      `CPU die temperature\naverage ${s.temp.toFixed(1)}° · hottest ${s.tempMax.toFixed(1)}°`;

    const diskTip = `SSD read · write per second\n` +
      `free ${fmtBytes(d.disk_free, 0)} of ${fmtBytes(d.disk_total, 0)}\n` +
      `since boot: read ${fmtBytes(d.disk_read, 1)} · written ${fmtBytes(d.disk_write, 1)}`;

    const items = [
      this.item("cpu", "CPU", cpu, cpuTip, cpuColor, true),
      this.item("mem", "RAM", mem, memTip, memColor, true),
      this.item("temp", "", temp, tempTip, tempColor),
    ];
    if (!this.width || this.width >= 210) {
      items.push(h_flex().id("disk").flex_none().gap(3).items_center().tooltip(diskTip)
        .child(div().text_color(t.dim).child("R"))
        .child(div().text_color(t.foreground).child(read))
        .child(div().w(3))
        .child(div().text_color(t.dim).child("W"))
        .child(div().text_color(t.foreground).child(write)));
    }
    return root.children(items);
  }
}
