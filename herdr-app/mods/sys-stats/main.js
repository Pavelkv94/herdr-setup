// System stats: one line with CPU load, memory, CPU temperature and network
// speed — a light replacement for the Stats menu bar app.
//
// Data: ~/.local/bin/herdr-sysstat (sysstat.c beside this file; built here with
// clang on first start if it's missing). It prints one JSON snapshot and exits
// (~0.6 ms of CPU); rates come from two snapshots. Redraws only when the text changes. Polls every POLL_MS while the
// window is in front, every IDLE_MS when it's in the background, never while hidden.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { exec, home, appHome, theme, window, checking } from "herdr";

const BIN = `${home()}/.local/bin/herdr-sysstat`;
const POLL_MS = 5_000;
const IDLE_MS = 15_000;

function fmtBytes(n, digits = 1) {
  if (n == null) return "—";
  const u = ["B", "K", "M", "G", "T"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 3 ? digits : 0)}${u[i]}`;
}
const fmtRate = (n) => (n == null ? "—" : fmtBytes(n, 1));
const PRESSURE = { 1: "normal", 2: "warning", 4: "critical" };

export default class SysStats extends View {
  init(_props, cx) {
    this.snap = null; // last raw snapshot
    this.prevAt = 0;
    this.s = null; // derived values for render
    this.width = 0;
    this.paused = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.ensureBin();
      await this.poll(cx);
    });
    cx.timer.every(POLL_MS, (cx) => {
      const w = window();
      if (w && !w.visible) { this.paused = true; return; }
      if (w && !w.active && Date.now() - this.prevAt < IDLE_MS) return;
      this.paused = false;
      cx.spawn((cx) => this.poll(cx));
    });
  }

  async ensureBin() {
    const ok = await exec("test", ["-x", BIN]).then((r) => r.code === 0, () => false);
    if (ok) return;
    await exec("mkdir", ["-p", `${home()}/.local/bin`]).catch(() => {});
    const src = `${appHome()}/mods/sys-stats/sysstat.c`;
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
        temp: d.temp, tempMax: d.temp_max, cpu: null, user: null, sys: null, down: null, up: null,
      };
      if (p) {
        const [u, sy, id, ni] = d.cpu.map((v, i) => (v - p.cpu[i]) >>> 0); // ticks are u32
        const all = u + sy + id + ni;
        if (all > 0) { s.cpu = ((u + sy + ni) / all) * 100; s.user = (u + ni) / all * 100; s.sys = sy / all * 100; }
        const dt = (now - this.prevAt) / 1000;
        if (dt > 0) {
          s.down = Math.max(0, d.net_in - p.net_in) / dt;
          s.up = Math.max(0, d.net_out - p.net_out) / dt;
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
    // Every redraw repaints the whole window: skip it when the line would look the same.
    const key = this.error ?? this.line().join("|");
    if (key !== this.shown) { this.shown = key; cx.notify(); }
  }

  // What the strip shows, as text (also decides whether a redraw is needed).
  line() {
    const s = this.s;
    if (!s) return [];
    return [
      s.cpu == null ? "—" : `${Math.round(s.cpu)}%`,
      fmtBytes(s.mem, 1), s.pressure,
      s.temp == null ? "—" : `${Math.round(s.temp)}°`,
      `↓${fmtRate(s.down)}`, `↑${fmtRate(s.up)}`,
    ];
  }

  item(id, label, value, tip, color) {
    const t = theme();
    return h_flex().id(id).flex_none().gap(3).items_center().tooltip(tip)
      .child(div().text_color(t.dim).child(label))
      .child(div().text_color(color ?? t.foreground).child(value));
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

    const [cpu, mem, , temp, down, up] = this.line();
    const cpuColor = s.cpu == null ? null : s.cpu >= 85 ? crit : s.cpu >= 60 ? warn : null;
    const cpuTip = s.cpu == null ? "CPU" :
      `CPU, all ${this.snap.ncpu} cores: ${s.cpu.toFixed(1)}%\nuser ${s.user.toFixed(1)}% · system ${s.sys.toFixed(1)}%`;

    const memColor = s.pressure === 4 ? crit : s.pressure === 2 ? warn : null;
    const memTip = `Memory used: ${fmtBytes(s.mem, 2)} of ${fmtBytes(s.memTotal, 0)}\n` +
      `pressure: ${PRESSURE[s.pressure] ?? s.pressure}\nswap: ${fmtBytes(s.swap, 2)}`;

    const tempColor = s.temp == null ? null : s.temp >= 90 ? crit : s.temp >= 75 ? warn : null;
    const tempTip = s.temp == null ? "No CPU temperature sensors" :
      `CPU die temperature\naverage ${s.temp.toFixed(1)}° · hottest ${s.tempMax.toFixed(1)}°`;

    const items = [
      this.item("cpu", "CPU", cpu, cpuTip, cpuColor),
      this.item("mem", "RAM", mem, memTip, memColor),
      this.item("temp", "", temp, tempTip, tempColor),
    ];
    if (!this.width || this.width >= 210) {
      items.push(h_flex().id("net").flex_none().gap(5).items_center()
        .tooltip("Network, all interfaces: download · upload per second")
        .child(div().text_color(t.foreground).child(down))
        .child(div().text_color(t.foreground).child(up)));
    }
    return root.children(items);
  }
}
