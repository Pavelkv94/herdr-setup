// A lazy file browser for the focused pane's folder, with bounded read-only previews.
import { View, div, svg } from "gpui-kit";
// files-md: a clone of Herdr's Files with a Preview / Edit switch for Markdown.
import { v_flex, h_flex, Editor, EditorState, TextView } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, appHome, notify } from "herdr";

const MD = /\.(md|markdown|mdx)$/i;
// Videos play over the screen (play.py opens player.swift, built once into an app). Not .ts: that's TypeScript here.
const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|mpe?g|3gp|ogv|mts|m2ts)$/i;
const VIDEO_TIP = "Открыть поверх экрана\nEsc или q — закрыть · пробел — пауза · окно можно двигать и тянуть за край";
const CALLOUT_ICON = { note: "📝", info: "ℹ️", tip: "💡", hint: "💡", important: "❗", warning: "⚠️", caution: "⚠️", danger: "⛔", error: "⛔", bug: "🐞", example: "📋", quote: "💬", success: "✅", check: "✅", question: "❓", todo: "☑️", abstract: "📄", summary: "📄" };

// Obsidian-flavoured bits that plain Markdown doesn't draw: front matter,
// [[wiki links]], > [!callouts] and #tags. Code fences are left alone.
function prepMarkdown(text) {
  let front = "";
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (m) { front = "```yaml\n" + m[1] + "\n```\n\n"; text = text.slice(m[0].length); }
  let fence = false;
  const lines = text.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return line; }
    if (fence) return line;
    line = line.replace(/^(\s*>+\s*)\[!(\w+)\][+-]?\s*(.*)$/, (_a, q, type, title) =>
      `${q}**${CALLOUT_ICON[type.toLowerCase()] ?? "📌"} ${title || type[0].toUpperCase() + type.slice(1).toLowerCase()}**`);
    line = line.replace(/\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_a, target, _h, alias) =>
      `[${alias ?? target}](${encodeURI(/\.\w+$/.test(target) ? target : target + ".md")})`);
    if (!/^\s*#{1,6}\s/.test(line)) line = line.replace(/(^|\s)#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu, "$1`#$2`");
    return line;
  });
  return front + lines.join("\n");
}

function joinPath(dir, rel) {
  const parts = dir ? dir.split("/") : [];
  for (const p of rel.split("/")) {
    if (p === "..") parts.pop();
    else if (p && p !== ".") parts.push(p);
  }
  return parts.join("/");
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };
const PER_FOLDER = 500, TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'"], { on });
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.mode = "preview"; // Markdown: "preview" | "edit", kept across files
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
    cx.timer.every(1500, cx => this.followDisk(cx));
  }

  // ---------- Markdown ----------

  isMd() { return Boolean(this.file && MD.test(this.file)); }

  // Re-read the open Markdown file so an agent's writes show up live.
  followDisk(cx) {
    if (!this.isMd() || this.dirty || this.saving || this.conflict || this.text == null) return;
    const path = this.file, full = `${this.root}/${path}`, on = this.on;
    cx.spawn(async cx => {
      const text = await readTextFile(full, { on }).catch(() => null);
      if (text == null || this.file !== path || this.dirty || text === this.text) return;
      this.text = text;
      this.code?.set_value(text);
      cx.notify();
    });
  }

  setMode(mode, cx) {
    if (mode === this.mode) return;
    const current = this.current_text();
    if (this.mode === "edit") this.save(cx);
    this.mode = mode;
    if (this.isMd() && this.text != null) {
      if (this.dirty) this.draft = current;
      this.code?.release();
      this.code = mode === "edit" ? this.makeEditor(current) : null;
    }
    cx.notify();
  }

  // What the person sees: the editor's text, else an unsaved draft, else the file.
  current_text() {
    return this.code ? this.code.value() : this.draft ?? this.text;
  }

  makeEditor(text) {
    const t = theme(), readonly = Boolean(this.on);
    const state = EditorState.new({ language: "markdown", value: text, readonly, soft_wrap: true, line_numbers: true,
      folding: false, font_family: settings().font_family, font_size: 12.5,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
    if (!readonly) state.on("change", (_e, cx) => {
      if (state.value() === this.text) return;
      this.dirty = true; this.status = "Edited";
      const stamp = this.editStamp = (this.editStamp ?? 0) + 1;
      cx.timer.after(700, cx => { if (this.editStamp === stamp) this.save(cx); });
      cx.notify();
    });
    return state;
  }

  // Writes only after a change, and never over a change made on disk meanwhile.
  save(cx, force = false) {
    if (!this.dirty || this.on || this.saving) return;
    const value = this.current_text(), full = `${this.root}/${this.file}`, expected = this.text, path = this.file;
    if (value == null) return;
    this.saving = true; this.status = "Saving…";
    const write = force
      ? readTextFile(full).then(cur => writeTextFile(full, value, cur))
      : writeTextFile(full, value, expected);
    const done = write.then(() => {
      if (this.file !== path) return;
      this.text = value; this.conflict = false;
      this.dirty = this.current_text() !== value;
      if (!this.dirty) this.draft = null;
      this.status = this.dirty ? "Edited" : "Saved";
    }).catch(() => {
      if (this.file === path) { this.conflict = true; this.status = "Conflict"; }
    }).finally(() => { this.saving = false; });
    if (cx) cx.spawn(async cx => { await done; if (this.dirty && !this.conflict) this.save(cx); cx.notify(); });
  }

  takeDisk(cx) {
    const path = this.file, full = `${this.root}/${path}`;
    cx.spawn(async cx => {
      const text = await readTextFile(full, { on: this.on }).catch(() => null);
      if (text == null || this.file !== path) return;
      this.text = text; this.draft = null; this.dirty = false; this.conflict = false; this.status = null;
      this.code?.set_value(text);
      cx.notify();
    });
  }

  openLink(url, cx) {
    if (/^(https?|mailto):/i.test(url)) { exec("open", [url]).catch(() => {}); return; }
    let clean = url.replace(/^file:\/\//, "").split("#")[0];
    try { clean = decodeURI(clean); } catch {}
    if (!clean) return;
    const dir = this.file.includes("/") ? this.file.slice(0, this.file.lastIndexOf("/")) : "";
    const target = clean.startsWith("/") ? (clean.startsWith(this.root + "/") ? clean.slice(this.root.length + 1) : null) : joinPath(dir, clean);
    if (target) { this.show(target, cx); cx.notify(); }
  }

  modeSwitch(t) {
    const seg = (id, label) => {
      const on = this.mode === id;
      return div().id(`md-mode-${id}`).px(9).h(22).flex().items_center().rounded(5).cursor_pointer().text_size(11.5)
        .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .when(!on, el => el.hover(s => s.text_color(t.foreground)))
        .on_click((_e, cx) => this.setMode(id, cx)).child(label);
    };
    return h_flex().flex_none().p(2).gap(2).rounded(7).border_1().border_color(t.border)
      .child(seg("preview", "Preview")).child(seg("edit", this.on ? "Source" : "Edit"));
  }

  mdBody(t) {
    const bar = h_flex().flex_none().px(14).py(6).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(12)
      .child(div().flex_1().text_color(t.blocked).child("Файл изменился на диске, пока ты редактировал."))
      .child(div().id("md-keep").px(8).py(2).rounded(5).cursor_pointer().bg(t.solid).text_color(t.solid_foreground).on_click((_e, cx) => this.save(cx, true)).child("Оставить мой"))
      .child(div().id("md-take").px(8).py(2).rounded(5).cursor_pointer().border_1().border_color(t.border).on_click((_e, cx) => this.takeDisk(cx)).child("Взять с диска"));
    const body = this.mode === "edit" && this.code
      ? Editor.new(this.code).flex_1().min_h(0)
      : div().id("md-preview").flex_1().min_h(0).overflow_y_scrollbar().px(20).py(14).text_size(13.5)
          .child(TextView.markdown(`md-${this.file}`, prepMarkdown(this.current_text())).selectable(true)
            .on_link_click((url, cx) => this.openLink(url, cx)));
    return v_flex().flex_1().min_h(0).when(Boolean(this.conflict), el => el.child(bar)).child(body);
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd, on }).catch(() => null);
          if (status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            marks[`${top.stdout.trim()}/${entry.slice(3)}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!this.current(context)) return;
        this.marks = marks; this.error = null; this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) {
        this.folders.delete(folder);
        this.entries.delete(folder);
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  show(path, cx) {
    if (this.dirty) this.save(cx);
    this.code?.release(); this.code = null; this.file = path; this.fileError = null;
    this.text = null; this.draft = null; this.dirty = false; this.conflict = false; this.status = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        if (MD.test(path) && text.length <= 400000) {
          this.text = text;
          if (this.mode === "edit") this.code = this.makeEditor(text);
          return;
        }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // A video: over the screen, this computer only (a remote file isn't here to play).
  play(path, cx) {
    if (this.on) { this.show(path); this.fileError = "Видео на другой машине: здесь его не воспроизвести"; cx.notify(); return; }
    cx.spawn(async () => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/files-md/play.py`, `${this.root}/${path}`], { timeout: 300_000 }); // the first one builds the player
        if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`);
      } catch (e) {
        notify({ title: "Не удалось открыть видео", body: String(e?.message ?? e).slice(0, 200), level: "error" });
      }
    });
  }

  // Opens Finder with the item selected (the folder itself for "").
  reveal(path) {
    if (!this.root || this.on) return;
    exec("open", path ? ["-R", `${this.root}/${path}`] : [this.root]).catch(() => {});
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      const video = !entry.dir && VIDEO.test(entry.name);
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer().hover(s => s.bg(t.hover))
        .when(video, el => el.tooltip(VIDEO_TIP))
        .on_click((_e, cx) => entry.dir ? this.toggle(path, cx) : video ? this.play(path, cx) : this.show(path, cx))
        .on_mouse_down("right", () => this.reveal(path))
        .child(entry.dir ? svg(`mods/files-md/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(svg(`mods/files-md/${entry.dir ? "folder" : video ? "video" : "file"}.svg`).size(14).flex_none().text_color(video ? t.ansi5 : t.muted))
        .child(div().flex_1().min_w(0).truncate().child(entry.name))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) this.refresh(cx);
    const t = theme();
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      .child(h_flex().h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).on_click((_e, cx) => { this.show(null); cx.notify(); }).child("←")))
        .child(div().font_semibold().child("Files"))
        .when(this.isMd() && this.text != null, el => el.child(this.modeSwitch(t)))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(this.isMd() && Boolean(this.status), el => el.child(div().flex_none().text_size(11).text_color(this.conflict ? t.blocked : t.dim).child(this.status)))
        .when(Boolean(this.root) && !this.on, el => el.child(div().id("files-reveal").flex_none().p(3).rounded(5).cursor_pointer().text_color(t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(this.file ? "Show file in Finder" : "Show folder in Finder · right-click a row for that item")
          .on_click(() => this.reveal(this.file ?? ""))
          .child(svg("mods/files-md/finder.svg").size(14)))))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6).children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file) && this.isMd() && this.text != null, el => el.child(this.mdBody(t)))
      .when(Boolean(this.file) && !(this.isMd() && this.text != null), el => el.child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
