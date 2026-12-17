// Files (files-md): a file explorer for the focused pane's folder, with previews in the panel.
//
// The tree: file-type icons (Material Icon Theme), Git marks (a letter on a changed file, a dot
// on a folder with changes inside), what Git ignores faded. Click a file to preview it here
// (Markdown with Preview / Edit, code read-only), a video to play it over the screen; Alt-click
// opens it in its default app. Right-click a row, the header or the room under the list for the
// menu (menu.js): open in an app, reveal in Finder, new file or folder, rename, duplicate, copy
// and paste files, copy paths, move to the Trash.
// Drag rows onto a folder (or under the list for the top folder) to move them, onto a terminal
// to paste their paths, or drop files from Finder to copy them in. Cmd-click and Shift-click
// (or Shift+↑/↓) select several rows: a drag, the menu and the keys then take all of them.
// Keys while the tree has the keyboard: ↑/↓/←/→, Enter (preview or fold), Esc (back to the
// pane), ⌘Z (undo the last move, rename or Trash), ⌘⌫ (to the Trash), ⌘C / ⌘V (files, as
// Finder), ⌥⌘C / ⇧⌥⌘C (path / relative path). In a preview: Esc or ← goes back to the tree.
//
// The tree, its menu, dialogs, drag & drop, selection, icons and file operations are adapted
// from herdr-powertools' file-explorer (Stefano Ginella, Apache-2.0, see LICENSE-powertools),
// itself modified from Herdr's `files`. The icons are Material Icon Theme's (MIT, icons/LICENSE).
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Editor, EditorState, TextView } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, pickFiles, theme, settings, window, appHome, notify, props, openOverlay, nextCommand, checking, run, shared } from "herdr";
import Menu, { any } from "./menu.js";
import Naming from "./naming.js";
import Confirm, { askToDelete } from "./confirm.js";
import { toggle, range, ordered, prune, outermost, landing, plan, steps, undoOf, names } from "./selection.js";
import { fileIcon, folderIcon } from "./icons.js";
import * as ops from "./ops.js";

const MOD = "files-md";
const MD = /\.(md|markdown|mdx)$/i;
// Videos play over the screen (play.py opens player.swift, built once into an app). Not .ts: that's TypeScript here.
const VIDEO = /\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|mpe?g|3gp|ogv|mts|m2ts)$/i;
const VIDEO_TIP = "Открыть поверх экрана\nEsc или q — закрыть · пробел — пауза · окно можно двигать и тянуть за край";
const CALLOUT_ICON = { note: "📝", info: "ℹ️", tip: "💡", hint: "💡", important: "❗", warning: "⚠️", caution: "⚠️", danger: "⛔", error: "⛔", bug: "🐞", example: "📋", quote: "💬", success: "✅", check: "✅", question: "❓", todo: "☑️", abstract: "📄", summary: "📄" };
const CLEAR = "#00000000";
// How far the pointer goes from where it was pressed before the press is a drag (window px).
const DRAG_FROM = 2;
// The header's height with its border: under it, the pointer is over the list.
const HEAD = 43;
// How long the last change can be taken back.
const UNDO_FOR = 5 * 60000;
const NONE = new Set();
// Neon layout only (main-neon): a folder's rows fade and slide in one after another as it opens,
// and what was just made, moved, duplicated or put back flashes once.
const neon = () => shared("layout") === "main-neon";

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

const sortEntries = (list) => list.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

// What a folder shows for the changes inside it: the one kind they all are, a conflict if there
// is one, else "M".
const mix = (a, b) => (!a || a === b ? b : a === "U" || b === "U" ? "U" : "M");
const markColor = (t, mark) => (mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked);

// `git status --porcelain=v1 -z --ignored=matching` of the repo at `top`, by absolute path:
// each changed file's mark, each folder's mix of the changes inside, and what is ignored (an
// ignored folder is listed alone, not file by file).
function gitMarks(status, top) {
  const marks = {}, changed = {}, ignored = new Set();
  let marked = 0;
  if (top && status?.code === 0) for (const entry of status.stdout.split("\0").filter(Boolean)) {
    const xy = entry.slice(0, 2), path = ops.under(top, entry.slice(3));
    if (xy === "!!") { if (ignored.size < TOTAL) ignored.add(path.replace(/\/$/, "")); }
    else if (marked++ < TOTAL) {
      const mark = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
      const file = path.replace(/\/$/, "");
      marks[file] = mark;
      for (let dir = ops.parent(file); dir.length > top.length; dir = ops.parent(dir)) changed[dir] = mix(changed[dir], mark);
    }
  }
  return { marks, changed, ignored };
}
const EMPTY_GIT = gitMarks(null, null);

// What went wrong, as a toast's title.
function failed(r) {
  if (r.op === "clip") return "Couldn't copy it to the clipboard";
  if (r.op === "trash") return `Couldn't move it to the ${ops.trashName()}`;
  if (r.op === "copy") return "Couldn't duplicate it";
  if (r.op === "make") return `Couldn't create the ${r.dir ? "folder" : "file"}`;
  if (r.op === "restore") return "Couldn't put it back";
  if (r.op === "delete") return r.paths?.length > 1 ? "Couldn't delete them" : "Couldn't delete it";
  const what = ops.parent(r.from) === ops.parent(r.to) ? "rename" : "move";
  return r.undo ? `Couldn't undo the ${what}` : `Couldn't ${what} it`;
}

// The same for `k` of the `n` items of a batch (selection.js `steps()`), `r` one of those missed.
function failedMany(r, k, n) {
  const of = `${k} of ${n} items`;
  if (r.op === "trash") return `Couldn't move ${of} to the ${ops.trashName()}`;
  if (r.op === "restore") return `Couldn't put ${of} back`;
  return r.undo ? `Couldn't move ${of} back` : `Couldn't move ${of}`;
}

// The secondary modifier of a click or key: Cmd on macOS, Ctrl elsewhere.
const mac = () => window()?.platform === "macos";
const secondary = (m) => Boolean(mac() ? m?.platform : m?.control);
const undoKey = () => (mac() ? "⌘Z" : "Ctrl Z");

// The request that takes `r` back, once it has been done (`done`: what ops.perform said), or null.
function reverse(r, done) {
  if (r.undo) return null;
  if (r.op === "move") return { op: "move", root: r.root, on: r.on, from: r.to, to: r.from, undo: true };
  if (r.op === "trash" && done.trashed) return { op: "restore", root: r.root, on: r.on, trashed: done.trashed, to: r.from, undo: true };
  return null;
}

export default class Files extends View {
  init(_props, cx) {
    // Opened by itself as a popup or a dialog: the menu, the name prompt, the delete question.
    const p = props();
    const Other = p?.menu ? Menu : p?.naming ? Naming : p?.confirm ? Confirm : null;
    if (Other) {
      this.other = new Other();
      this.other.init(cx);
      return;
    }
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set();
    this.git = EMPTY_GIT; this.top = null;
    this.tree = []; // the rows drawn, in order (paths under root)
    this.cursor = null; // the keyboard's row
    this.selection = new Set(); this.anchor = null;
    // The entry pressed: { path, name, dir, items, x, y }; once the pointer has left that spot it
    // is `moving`; `out`: the pointer is outside the panel now (follow()).
    this.drag = null;
    this.over = null; // where it would land: { dir } ("" the top), null: nowhere
    this.last = null; this.lastAt = 0; this.turn = 0; // what undo takes back, when it was done
    this.mode = "preview"; // Markdown: "preview" | "edit", kept across files
    this.refresh(cx);
    if (checking()) return;
    cx.timer.every(10000, cx => this.refresh(cx));
    cx.timer.every(1500, cx => this.followDisk(cx));
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") this.handle.focus();
        else if (command === "undo") this.undo(cx);
        else if (command === "delete") this.removeSelected(cx);
        else if (command === "copy-path" || command === "copy-relative-path") this.copySelected(cx, command === "copy-relative-path");
        cx.notify();
      }
    });
  }

  // ---------- Markdown ----------

  isMd() { return Boolean(this.file && MD.test(this.file)); }

  // Re-read the open Markdown file so an agent's writes show up live.
  followDisk(cx) {
    // One read at a time: on a slow or unreachable machine, a read every 1.5 s would
    // pile up host tasks until no mod can start one.
    if (this.following || !this.isMd() || this.dirty || this.saving || this.conflict || this.text == null) return;
    const path = this.file, full = `${this.root}/${path}`, on = this.on;
    this.following = true;
    cx.spawn(async cx => {
      const text = await readTextFile(full, { on }).catch(() => null).finally(() => { this.following = false; });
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

  // ---------- Loading ----------

  // One watch per shown folder. The previous one is cancelled: a watch left waiting on a
  // folder no longer shown holds a host task, and they add up until mods can't start any.
  watch(root, cx) {
    const context = this.context;
    if (this.on || context.watch?.root === root) return;
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async cx => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) this.refresh(cx);
        }
      } catch { if (context.watch === watch) context.watch = null; }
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
    this.entries.set(path, sortEntries(entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  // `force`: this panel just changed a file. A load already running is followed by one more.
  refresh(cx, force = false) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders, file: this.file });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.git = EMPTY_GIT; this.top = null; this.show(null); this.error = null; this.limited = false;
      this.loading = false; this.again = false;
      // What was selected, and what undo takes back, are of the folder that was shown.
      this.cursor = this.scrollTo = this.shownLast = null; this.selection = new Set(); this.anchor = null;
      this.drag = null; this.over = null; this.last = null;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || checking()) return;
    if (this.loading) { if (force) this.again = true; return; }
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          // Moved or put in the Trash since the load began: there is nothing to list.
          if (path && !this.folders.has(path)) continue;
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        let git = EMPTY_GIT, repo = null;
        if (top?.code === 0) {
          repo = top.stdout.trim();
          // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
          const status = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignored=matching"], { cwd, on }).catch(() => null);
          git = gitMarks(status, repo);
        }
        if (!this.current(context)) return;
        this.git = git; this.top = repo; this.error = null; this.watch(cwd, cx);
        this.inIgnored = [...git.ignored].some(path => ops.within(cwd, path));
      } catch (e) { if (this.current(context)) this.error = String(e); }
      finally {
        if (this.context === context) {
          this.loading = false;
          if (this.again) { this.again = false; this.refresh(cx, true); }
        }
        cx.notify();
      }
    });
  }

  entry(path) {
    const name = ops.base(path);
    return this.entries.get(ops.parent(path))?.find(entry => entry.name === name);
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
          try { await this.loadFolder(path, context); if (neon()) this.cascade(path, cx); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  // Neon: the rows of `dir` are drawn clear and a little to the left, then move to their place.
  cascade(dir, cx) {
    const mark = this.appear = { dir, on: false };
    cx.timer.after(16, cx => { if (this.appear === mark) { mark.on = true; cx.notify(); } });
    cx.timer.after(1200, cx => { if (this.appear === mark) { this.appear = null; cx.notify(); } });
  }

  // Neon: `path` flashes once (drawn lit, then faded out).
  flashOn(path, cx) {
    if (!neon() || !path) return;
    const mark = this.flash = { path, on: true };
    cx.timer.after(60, cx => { if (this.flash === mark) { mark.on = false; cx.notify(); } });
    cx.timer.after(1800, cx => { if (this.flash === mark) { this.flash = null; cx.notify(); } });
  }

  // ---------- Opening ----------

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

  // From a preview back to the tree, on the file that was shown.
  back(cx) {
    const file = this.file;
    this.show(null);
    if (file) this.cursor = this.scrollTo = this.shownLast = file;
    this.handle.focus();
    cx.notify();
  }

  // A file chosen in the tree: a video plays, anything else is previewed here; `alt`: its
  // default app.
  open(path, cx, alt = false) {
    if (alt) return this.act({ op: "open", app: "default", path: ops.under(this.root, path), dir: false, on: this.on ?? null }, cx);
    if (VIDEO.test(path)) return this.play(path, cx);
    this.show(path, cx);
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

  // ---------- Changes to files ----------

  // The menu is this mod again, as a popup (menu.js). No entry means the folder shown alone.
  menu(entry) {
    if (!this.root) return;
    const m = {
      root: this.root, on: this.on, path: entry?.path ?? null, dir: Boolean(entry?.dir),
      project: this.top ?? this.root, repo: this.top,
      ...(entry?.paths ? { paths: entry.paths, selection: entry.selection } : {}),
    };
    // A popup is as tall as its items; height is only the most.
    if (any(m)) openOverlay({ mod: MOD, kind: "popup", width: 236, height: 620, props: { menu: m } });
  }

  // A name dialog for a new file or folder in `into` ("" the folder shown).
  naming(into, make) {
    if (!this.root) return;
    openOverlay({ mod: MOD, kind: "dialog", width: 440, height: 214, props: { naming: { root: this.root, on: this.on, into, make } } });
  }

  // Runs what the menu, a dialog, a drop or a key asked for (ops.js), then shows what became of
  // it. A request for several items is run one item at a time, and undo takes all of it back.
  act(r, cx) {
    if (r.op === "add" || r.op === "paste" || r.op === "pick") return this.bring(r, cx);
    // These change no file: the tree, and what undo takes back, stay as they are.
    const quiet = r.op === "open" || r.op === "clip";
    if (!quiet && this.changing) return notify({ title: "Still busy", body: "Wait for the last change in Files to finish" });
    const before = this.last, turn = quiet ? this.turn : ++this.turn;
    if (!quiet) { this.last = null; this.changing = true; }
    const list = steps(r);
    cx.spawn(async cx => {
      try { await this.runSteps(r, list, quiet, before, turn, cx); }
      finally { if (!quiet) this.changing = false; }
    });
  }

  async runSteps(r, list, quiet, before, turn, cx) {
    const done = [], missed = [];
    for (const step of list) {
      const result = await ops.perform(step);
      if (result.error) { missed.push({ step, result }); continue; }
      done.push({ step, result });
      if (quiet) continue;
      if (step.root === this.root && (step.on ?? null) === (this.on ?? null)) {
        if (step.op === "move") this.moved(step.from, step.to); else if (step.op === "trash") this.gone(step.from);
        else if (step.op === "delete") for (const path of step.paths) this.gone(path);
        else if (step.op === "make") this.made(step.to, Boolean(step.dir));
      }
      if (list.length > 1) cx.notify();
    }
    if (missed.length) {
      const { step, result } = missed[0];
      if (list.length === 1) notify({ title: result.title ?? failed(step), body: result.error, level: "error" });
      else notify({ title: failedMany(step, missed.length, list.length), body: `“${ops.base(step.from ?? step.to ?? "")}”: ${result.error}`, level: "error" });
    }
    if (quiet) {
      if (done.length && r.op === "clip") notify(r.paths?.length > 1
        ? { title: `Copied ${r.paths.length} items`, body: `Paste them in ${ops.filesApp()}, or in a folder here` }
        : { title: `Copied “${ops.base(r.from ?? r.paths?.[0] ?? "")}”`, body: `Paste it in ${ops.filesApp()}, or in a folder here` });
      return cx.notify();
    }
    // Only the last thing done can be taken back: after a duplicate, nothing can.
    if (turn === this.turn) {
      if (done.length) { this.last = undoOf(done, reverse); this.lastAt = Date.now(); }
      else if (!r.undo && r.op !== "delete") this.last = before;
    }
    if (done.length) {
      const first = done[0].step;
      if (first.root === this.root && (first.on ?? null) === (this.on ?? null)) {
        // What was made or duplicated is the keyboard's row; a new Markdown file opens to be written.
        const made = first.op === "make" ? first.to : first.op === "copy" && done[0].result.name ? ops.join(ops.parent(first.from), done[0].result.name) : null;
        if (made) { this.cursor = this.scrollTo = made; this.selection = new Set(); this.handle.focus(); }
        if (first.op === "make" && !first.dir && MD.test(first.to)) { this.mode = "edit"; this.show(first.to, cx); }
      }
      const lit = first.op === "move" || first.op === "restore" || first.op === "make" ? first.to
        : first.op === "copy" && done[0].result.name ? ops.join(ops.parent(first.from), done[0].result.name) : null;
      if (first.root === this.root && (first.on ?? null) === (this.on ?? null)) this.flashOn(lit, cx);
      this.report(done.map(d => d.step), turn === this.turn && Boolean(this.last));
    }
    this.refresh(cx, true);
    cx.notify();
  }

  // Says what a change did. A drop and the Trash are easy to do by accident: they say what went
  // where, and the undo key. An undo says what it did.
  report(done, undoable) {
    const r = done[0], n = done.length, key = undoable ? undoKey() : null;
    const body = (...parts) => [...parts, key && `${key} to undo`].filter(Boolean).join(" · ");
    const where = ops.parent(r.to ?? "") || ops.base(r.root), name = ops.base(r.to ?? "");
    if (r.op === "trash") {
      const trash = ops.trashName();
      if (n === 1) notify({ title: `Moved “${ops.base(r.from)}” to the ${trash}`, body: body() });
      else notify({ title: `Moved ${n} items to the ${trash}`, body: body(names(done.map(d => d.from))) });
    }
    else if (r.op === "delete") notify(r.paths.length === 1
      ? { title: `Deleted “${ops.base(r.paths[0])}”`, body: "For good: there is no Trash here" }
      : { title: `Deleted ${r.paths.length} items`, body: `${names(r.paths)}, for good: there is no Trash here` });
    else if (r.dropped) notify(n === 1 ? { title: `Moved “${name}”`, body: body(`to ${where}`) } : { title: `Moved ${n} items`, body: body(`to ${where}`) });
    else if (r.op === "restore") notify(n === 1 ? { title: `Put “${name}” back`, body: `in ${where}` } : { title: `Put ${n} items back`, body: names(done.map(d => d.to)) });
    else if (r.undo && n > 1) notify({ title: `Moved ${n} items back`, body: names(done.map(d => d.to)) });
    else if (r.undo && ops.parent(r.from) === ops.parent(r.to)) notify({ title: `Renamed “${ops.base(r.from)}” back`, body: `to “${name}”` });
    else if (r.undo) notify({ title: `Moved “${name}” back`, body: `to ${where}` });
  }

  // Copies files from elsewhere on this computer into the folder `r.to`: dropped from Finder
  // (`r.sources`), on the clipboard ("paste") or picked ("pick"). Each keeps its name.
  bring(r, cx) {
    cx.spawn(async cx => {
      let sources = r.sources ?? [];
      if (r.op === "paste") {
        const got = await ops.clipboardFiles();
        if (got.error) return notify({ title: "Couldn't paste", body: got.error, level: "error" });
        if (!got.paths.length) return notify({ title: "Nothing to paste", body: `The clipboard holds no files: copy some in ${ops.filesApp()} first` });
        sources = got.paths;
      }
      if (r.op === "pick") {
        // A request is taken while the panel draws: the picker opens once that is over.
        await cx.sleep(0);
        let got;
        try { got = await pickFiles({ prompt: "Add", multiple: true }); }
        catch (e) { return notify({ title: "Couldn't add files", body: String(e?.message ?? e), level: "error" }); }
        if (!got?.length) return;
        sources = got;
      }
      const made = [], missed = [];
      const before = this.last, turn = ++this.turn;
      this.last = null;
      for (const source of sources) {
        const done = await ops.perform({ op: "add", root: r.root, on: r.on, to: r.to, source });
        if (done.error) missed.push({ name: ops.base(ops.slashes(source)), error: done.error }); else made.push(done.name);
      }
      if (made.length) {
        // The folder that took them opens, so they are seen.
        if (r.to && r.root === this.root && (r.on ?? null) === (this.on ?? null)) this.folders.add(r.to);
        notify({ title: made.length === 1 ? `Copied “${made[0]}”` : `Copied ${made.length} items`, body: `to ${r.to || ops.base(r.root)}` });
      }
      else if (turn === this.turn) this.last = before;
      if (missed.length) notify({ title: missed.length === 1 ? `Couldn't copy “${missed[0].name}”` : `Couldn't copy ${missed.length} items`, body: missed[0].error, level: "error" });
      this.refresh(cx, true);
      cx.notify();
    });
  }

  // Files dragged in from outside the app were let go over the folder `to`.
  dropped(paths, to, cx) {
    this.drag = null;
    this.over = null;
    this.act({ op: "add", root: this.root, on: this.on, to, sources: paths }, cx);
  }

  // The rows a key acts on: the ones selected, in the order drawn, else the keyboard's row.
  // `outer`: a folder selected with something inside it stands for both.
  chosen(outer) {
    const picked = this.selection.size ? ordered(this.tree, this.selection) : [];
    if (picked.length) return outer ? outermost(picked) : picked;
    return this.cursor && this.tree.includes(this.cursor) ? [this.cursor] : [];
  }

  copySelected(cx, relative) {
    if (!this.root || this.file) return;
    const paths = this.chosen(false);
    if (paths.length) ops.copyPaths(cx, this.root, paths, relative);
  }

  // ⌘C: the rows chosen onto the clipboard as files, as Finder copies them.
  clipSelected(cx) {
    const paths = this.chosen(true);
    if (!this.root || !paths.length) return;
    if (!ops.canShare(this.on)) return notify({ title: "Couldn't copy it", body: "Only files on this computer can go on its clipboard" });
    this.act(paths.length === 1 ? { op: "clip", root: this.root, on: this.on, from: paths[0] } : { op: "clip", root: this.root, on: this.on, paths }, cx);
  }

  // ⌘V: the files on the clipboard into the keyboard's folder, or the folder its file is in.
  pasteHere(cx) {
    if (!this.root) return;
    if (!ops.canShare(this.on)) return notify({ title: "Couldn't paste", body: "Only folders on this computer can take files from it" });
    const at = this.cursor && this.tree.includes(this.cursor) ? this.cursor : null;
    const to = at ? (this.entry(at)?.dir ? at : ops.parent(at)) : "";
    this.act({ op: "paste", root: this.root, on: this.on, to }, cx);
  }

  // ⌘⌫: the rows chosen go to the Trash at once (undo brings them back); where there is none,
  // they are deleted for good, after a question.
  removeSelected(cx) {
    if (!this.root || this.file) return;
    const paths = this.chosen(true);
    if (!paths.length) return;
    if (ops.canTrash(this.on)) this.act(paths.length === 1
      ? { op: "trash", root: this.root, on: this.on, from: paths[0] }
      : { op: "trash", root: this.root, on: this.on, paths }, cx);
    else askToDelete(this.root, this.on, paths.map(path => ({ path, dir: Boolean(this.entry(path)?.dir) })));
  }

  // Takes back the last move, rename or Trash, once.
  undo(cx) {
    if (this.changing) return notify({ title: "Still busy", body: "Wait for the last change in Files to finish" });
    const r = this.last;
    this.last = null;
    if (r && Date.now() - this.lastAt < UNDO_FOR) this.act(r, cx);
    else notify({ title: "Nothing to undo", body: "Only the last move, rename or Trash in Files can be taken back" });
  }

  // An entry has a new path: what was open in it stays open, and it shows in its new place at once.
  moved(from, to) {
    const swap = path => path === from ? to : path.startsWith(from + "/") ? to + path.slice(from.length) : path;
    if (this.cursor) this.cursor = swap(this.cursor);
    if (this.anchor) this.anchor = swap(this.anchor);
    if (this.shownLast) this.shownLast = swap(this.shownLast);
    if (this.file) this.file = swap(this.file);
    if (this.selection.size) this.selection = new Set([...this.selection].map(swap));
    const entry = this.take(from);
    this.folders = new Set([...this.folders].map(swap));
    this.entries = new Map([...this.entries].map(([path, list]) => [swap(path), list]));
    const list = this.entries.get(ops.parent(to));
    if (entry && list) { list.push({ ...entry, name: ops.base(to) }); sortEntries(list); }
  }

  // A new entry: the folder it is in opens, so it is seen, and it shows there at once.
  made(path, dir) {
    const into = ops.parent(path), list = this.entries.get(into);
    if (into) this.folders.add(into);
    if (list && !list.some(e => e.name === ops.base(path))) { list.push({ name: ops.base(path), dir }); sortEntries(list); }
  }

  gone(path) {
    if (this.cursor && ops.within(this.cursor, path)) this.cursor = ops.parent(path) || null;
    if (this.file && ops.within(this.file, path)) this.show(null);
    if (this.selection.size) this.selection = new Set([...this.selection].filter(p => !ops.within(p, path)));
    this.take(path);
    for (const folder of [...this.folders]) if (ops.within(folder, path)) { this.folders.delete(folder); this.entries.delete(folder); }
  }

  // Takes an entry out of its folder's list, and returns it.
  take(path) {
    const list = this.entries.get(ops.parent(path)), at = list?.findIndex(e => e.name === ops.base(path)) ?? -1;
    return at < 0 ? null : list.splice(at, 1)[0];
  }

  // ---------- Pointer: select, drag, drop ----------

  // What a press on the row `path` drags: the rows selected when it is one of several, else it alone.
  grab(path, entry) {
    const sel = this.selection;
    const items = sel.size > 1 && sel.has(path)
      ? outermost(ordered(this.tree, sel)).map(p => ({ path: p, name: ops.base(p), dir: Boolean(this.entry(p)?.dir) }))
      : [{ path, name: entry.name, dir: Boolean(entry.dir) }];
    return { path, name: entry.name, dir: entry.dir, items };
  }

  // A left press on a row. Cmd adds it to the selection or takes it out, Shift selects the rows
  // from the anchor to it: they only select. A plain press selects it alone, or keeps several
  // selected for a drag of all of them. Either way the press begins a drag (see release()).
  press(e, path, entry, cx) {
    const m = e.modifiers ?? {}, flip = secondary(m), extend = Boolean(m.shift) && !flip;
    const sel = this.selection;
    this.scrollTo = null;
    this.handle.focus();
    this.over = null;
    const at = { x: e.position.x, y: e.position.y };
    if (flip || extend) {
      const from = sel.size && this.tree.includes(this.anchor) ? this.anchor : this.tree.includes(this.cursor) ? this.cursor : null;
      if (extend) { this.selection = range(this.tree, from, path); this.anchor = from ?? path; }
      else { this.selection = toggle(sel, path, from); this.anchor = path; }
      this.cursor = path;
      this.drag = this.selection.has(path) ? { ...this.grab(path, entry), ...at, select: true } : null;
    } else {
      if (!(sel.size > 1 && sel.has(path))) this.selection = new Set();
      this.cursor = this.anchor = path;
      this.drag = { ...this.grab(path, entry), ...at };
    }
    cx.notify();
  }

  // Every left press bubbles here. A drag from an earlier press is stale.
  panelPress(e, cx) {
    const d = this.drag;
    if (d && (d.x !== e.position.x || d.y !== e.position.y)) this.still(cx);
  }

  still(cx) {
    if (!this.drag && !this.over) return;
    this.drag = null;
    this.over = null;
    cx.notify();
  }

  // A drag is over `dir`: it can land there unless every entry dragged is already there, or it
  // is inside one of them.
  aim(dir, cx) {
    const d = this.drag;
    const next = d && d.moving && landing(d.items, dir) ? dir : null;
    if (next === (this.over?.dir ?? null)) return;
    this.over = next === null ? null : { dir: next };
    cx.notify();
  }

  // The button went up: a drop where the drag was aimed, else a click on what was pressed.
  release(cx, path, alt = false) {
    const d = this.drag, o = this.over;
    this.drag = null;
    this.over = null;
    if (d && o) this.drop(d, o.dir, cx);
    else if (d && !d.moving && d.path === path && !d.select) {
      this.selection = new Set();
      if (d.dir) this.toggle(path, cx);
      else this.open(path, cx, alt);
    }
    cx.notify();
  }

  // What was dragged lands in `dir`, checked first, all of it (selection.js `plan()`).
  drop(d, dir, cx) {
    const items = d.items;
    const folds = !this.on && ["macos", "windows"].includes(window()?.platform);
    const { root, on, context } = this;
    const go = (listing, cx) => {
      const p = plan(items, dir, listing, folds);
      if (p.error) return notify({ title: items.length === 1 ? "Couldn't move it" : `Couldn't move ${items.length} items`, body: p.error, level: "error" });
      if (p.moves.length === 1) this.act({ op: "move", root, on, from: p.moves[0].from, to: p.moves[0].to, dropped: true }, cx);
      else if (p.moves.length) this.act({ op: "move", root, on, moves: p.moves, dropped: true }, cx);
    };
    if (items.length === 1) return go(this.entries.get(dir), cx);
    cx.spawn(async cx => {
      let listing;
      try { listing = await directory(dir ? ops.under(root, dir) : root, on); }
      catch (e) { return notify({ title: `Couldn't move ${items.length} items`, body: `${dir || "The top folder"} could not be read: ${e}`, level: "error" }); }
      if (this.context !== context) return;
      go(listing, cx);
      cx.notify();
    });
  }

  // The pointer moved, anywhere in the window, with an entry pressed (on the panel's root, so
  // `local_position` is against the panel's box).
  follow(e, cx) {
    const d = this.drag;
    if (!d) return;
    // No button held: the release was never seen (outside the window). Not a drop.
    if (e.pressed_button !== "left") return this.still(cx);
    this.stir(e, cx);
    const l = e.local_position, b = e.bounds;
    const out = l.x < 0 || l.y < 0 || l.x >= b.width || l.y >= b.height;
    if (out || l.y < HEAD * (Number(settings()?.zoom) || 1)) this.aim(null, cx);
    if (out !== Boolean(d.out)) { d.out = out; cx.notify(); }
  }

  // The left button went up anywhere in the window: the drag ends a step later, once a row's or
  // the tail's own release (or a Finder drop) has had it.
  ended(cx) {
    const d = this.drag;
    if (d) cx.timer.after(0, cx => { if (this.drag === d) this.still(cx); });
  }

  stir(e, cx) {
    const d = this.drag;
    if (!d.moving && Math.hypot(e.position.x - d.x, e.position.y - d.y) > DRAG_FROM) { d.moving = true; cx.notify(); }
  }

  // ---------- Keyboard ----------

  treeKey(e, cx) {
    if (!this.handle.is_focused()) return;
    const m = e.modifiers ?? {}, cmd = secondary(m), plain = !Object.values(m).some(Boolean);
    if (this.file) {
      if (plain && (e.key === "escape" || e.key === "left" || e.key === "backspace")) { this.back(cx); cx.stop_propagation(); }
      return;
    }
    if (cmd && !m.alt) {
      if (e.key === "z" && !m.shift) this.undo(cx);
      else if (e.key === "backspace" && !m.shift) this.removeSelected(cx);
      else if (e.key === "c" && !m.shift) this.clipSelected(cx);
      else if (e.key === "v" && !m.shift) this.pasteHere(cx);
      else return;
      cx.stop_propagation(); cx.notify(); return;
    }
    if (cmd && m.alt && e.key === "c") { this.copySelected(cx, Boolean(m.shift)); cx.stop_propagation(); return; }
    const at = this.tree.indexOf(this.cursor), path = this.tree[at];
    // Shift+↑/↓: the selection grows or shrinks from the anchor to the row the keyboard moves to.
    if (m.shift && !m.control && !m.alt && !m.platform && (e.key === "up" || e.key === "down")) {
      if (!this.tree.length) return;
      const next = this.tree[Math.max(0, Math.min(this.tree.length - 1, at + (e.key === "down" ? 1 : -1)))];
      const from = this.selection.size && this.tree.includes(this.anchor) ? this.anchor : path ?? next;
      this.anchor = from;
      this.selection = range(this.tree, from, next);
      this.cursor = next;
      this.scroll.scroll_to_item(this.tree.indexOf(next));
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (!plain) return;
    let next = path;
    if (e.key === "escape") {
      const pane = focused()?.pane;
      if (pane) run("pane.focus", { pane });
    } else if (!this.tree.length) return;
    else if (e.key === "down" || e.key === "up") {
      next = this.tree[Math.max(0, Math.min(this.tree.length - 1, at + (e.key === "down" ? 1 : -1)))];
    } else if (e.key === "left") {
      if (this.folders.has(path)) this.toggle(path, cx);
      else if (path) next = ops.parent(path) || path;
    } else if (e.key === "right" || e.key === "enter") {
      if (this.entry(path ?? "")?.dir) {
        if (e.key === "enter" || !this.folders.has(path)) this.toggle(path, cx);
        else if (ops.parent(this.tree[at + 1] ?? "") === path) next = this.tree[at + 1];
      } else if (path && e.key === "enter") this.open(path, cx);
    } else return;
    if (next) { this.cursor = next; this.scroll.scroll_to_item(this.tree.indexOf(next)); }
    if (e.key !== "enter" && e.key !== "escape") { this.selection = new Set(); this.anchor = this.cursor; }
    cx.stop_propagation();
    cx.notify();
  }

  // ---------- Drawing ----------

  // `s`: { dark, parent: the folder's name, ignored: inside an ignored folder, highlight, dragAll }
  rows(prefix, depth, out, t, s) {
    if (out.length >= TOTAL || depth > 40) return out;
    const d = this.drag, aim = this.over?.dir ?? null, sel = this.selection, git = this.git;
    const dragged = d?.moving && !d.out ? new Set(d.items.map(i => i.path)) : NONE;
    const fx = neon(), appear = fx && this.appear?.dir === prefix ? this.appear : null;
    let index = 0;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      const absolute = ops.under(this.root, path), nth = index++;
      const lit = fx && this.flash && this.flash.path === path ? this.flash : null;
      const mark = entry.dir ? git.changed[absolute] ?? git.marks[absolute] : git.marks[absolute];
      const ignored = s.ignored || git.ignored.has(absolute);
      const icon = entry.dir ? folderIcon(entry.name, s.parent, open, s.dark) : fileIcon(entry.name, s.parent, s.dark);
      const video = !entry.dir && VIDEO.test(entry.name);
      // A drop goes into the folder the pointer is on, or the one the file under it is in.
      const into = entry.dir ? path : prefix;
      const target = aim !== null && aim !== "" && ops.within(path, aim);
      const picked = sel.has(path);
      this.tree.push(path);
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
        .when(target, el => el.bg(path === aim ? t.selected : t.hover))
        .when(!target && picked, el => el.bg(t.selection))
        .when(!target && !picked && path === s.highlight, el => el.bg(t.selected))
        .when(!target && !picked && path !== s.highlight, el => el.hover(st => st.bg(t.hover)))
        .when(dragged.has(path), el => el.opacity(0.5))
        .when(Boolean(appear), el => el.relative().opacity(appear.on ? 1 : 0).left(appear.on ? 0 : -8)
          .transition("opacity", { duration: 240, delay: Math.min(nth, 20) * 22, easing: "ease-out" })
          .transition("left", { duration: 260, delay: Math.min(nth, 20) * 22, easing: "ease-out" }))
        .when(Boolean(lit), el => el.relative().child(div().id(`flash-${path}`).absolute().top(0).left(0).size_full().rounded(7)
          .bg(`${t.accent}40`).opacity(lit.on ? 1 : 0).transition("opacity", { duration: 1500, easing: "ease-out" })))
        .when(video, el => el.tooltip(VIDEO_TIP))
        // Herdr's file drag: a terminal takes it as a path (all those selected, from one of them).
        .drag_paths(picked && s.dragAll ? s.dragAll : [absolute], { on: this.on ?? null })
        .on_mouse_down("left", (e, cx) => this.press(e, path, entry, cx))
        .on_mouse_move((e, cx) => { if (this.drag) { this.stir(e, cx); this.aim(into, cx); } })
        .on_mouse_up("left", (e, cx) => { this.aim(into, cx); this.release(cx, path, Boolean(e.modifiers?.alt)); })
        .on_mouse_down("right", (_e, cx) => {
          // One of several selected: the menu is for all of them.
          if (sel.size > 1 && sel.has(path)) {
            const paths = ordered(this.tree, sel);
            const selection = outermost(paths).map(p => ({ path: p, dir: Boolean(this.entry(p)?.dir) }));
            return this.menu({ paths, selection });
          }
          if (this.selection.size) this.selection = new Set();
          this.cursor = this.anchor = path;
          cx?.notify();
          this.menu({ path, dir: entry.dir });
        })
        .on_drop((e, cx) => this.dropped(e.paths, into, cx))
        .child(entry.dir ? svg(`mods/${MOD}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(image(icon).size(16).flex_none().when(ignored, el => el.opacity(0.45)))
        .child(div().flex_1().min_w(0).truncate().text_color(ignored ? t.dim : t.foreground).child(entry.name))
        // A file says what happened to it; a folder only that something inside changed.
        .when(Boolean(mark), el => el.child(entry.dir
          ? div().size(7).mx(1).flex_none().rounded(4).bg(markColor(t, mark))
          : div().text_size(11).text_color(markColor(t, mark)).child(mark))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t, { ...s, parent: entry.name, ignored });
    }
    return out;
  }

  // The room under the list: a drop there goes to the top folder. Right-click: the folder shown.
  tail() {
    return div().id("files-tail").flex_1().min_h(24)
      .on_mouse_down("left", () => { this.drag = null; this.over = null; })
      .on_mouse_move((e, cx) => { if (this.drag) { this.stir(e, cx); this.aim("", cx); } })
      .on_mouse_up("left", (_e, cx) => { this.aim("", cx); this.release(cx); })
      .on_drop((e, cx) => this.dropped(e.paths, "", cx))
      .on_mouse_down("right", () => this.menu());
  }

  headButton(id, icon, tip, action, t) {
    return h_flex().id(id).size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.dim).hover(st => st.bg(t.hover).text_color(t.foreground))
      .tooltip(tip).on_click((_e, cx) => action(cx))
      .child(svg(icon).size(14));
  }

  tree_view(t, cx) {
    this.tree = [];
    const highlight = this.handle.is_focused() ? this.cursor : this.shownLast;
    // What a drag from a row of several selected hands a terminal: all of their paths.
    const dragAll = this.root && this.selection.size > 1 ? outermost([...this.selection]).map(p => ops.under(this.root, p)) : null;
    const list = this.rows("", 0, [], t, { dark: settings().dark !== false, parent: this.root?.split("/").pop(), ignored: this.inIgnored, highlight, dragAll });
    // What is no longer drawn (moved, trashed, gone in a refresh, in a folder folded) is no longer selected.
    this.selection = prune(this.selection, this.tree);
    if (this.scrollTo) {
      const index = this.tree.indexOf(this.scrollTo);
      if (index >= 0) { this.scroll.scroll_to_item(index); this.scrollTo = null; }
      else if (!this.loading) this.scrollTo = null;
    }
    if (!this.scrollTo && !this.tree.includes(this.cursor)) this.cursor = this.tree[0] ?? null;
    return v_flex().id("files-tree").track_scroll(this.scroll).flex_1().min_h(0).overflow_y_scrollbar().p(5)
      .border_1().border_color(this.over?.dir === "" ? t.accent : CLEAR).rounded_b(10)
      .on_mouse_up("left", (_e, cx) => this.still(cx))
      .on_drop((e, cx) => this.dropped(e.paths, "", cx))
      .children(list)
      .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
      .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))
      .child(this.tail());
  }

  render(cx) {
    if (this.other) return this.other.render(cx);
    if (key() !== this.context?.key) this.refresh(cx);
    // A menu or a dialog left something to do. Taken in a task: only one copy gets it.
    if (ops.waiting()) cx.spawn(async cx => { await cx.sleep(0); const r = ops.take(); if (r) this.act(r, cx); });
    const t = theme();
    // The folder new things go in from the header: the keyboard's folder, or the one its file is in.
    const here = () => { const c = this.cursor && this.tree.includes(this.cursor) ? this.cursor : null; return c ? (this.entry(c)?.dir ? c : ops.parent(c)) : ""; };
    return v_flex().id("files").track_focus(this.handle).on_key_down((e, cx) => this.treeKey(e, cx))
      .size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      // Only while an entry is pressed: every move in the window is a call into the script.
      .when(Boolean(this.drag), el => el
        .on_window_mouse_move((e, cx) => this.follow(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.ended(cx)))
      .on_mouse_down("left", (e, cx) => this.panelPress(e, cx))
      .on_mouse_down_out((_e, cx) => this.still(cx))
      .child(h_flex().id("files-head").h(42).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .on_mouse_down("right", () => this.menu(this.file ? { path: this.file, dir: false } : null))
        .when(Boolean(this.file), el => el.child(div().id("files-back").w(20).cursor_pointer().text_color(t.muted).tooltip("Back to the files (Esc)").on_click((_e, cx) => this.back(cx)).child("←")))
        .child(div().font_semibold().child("Files"))
        .when(this.isMd() && this.text != null, el => el.child(this.modeSwitch(t)))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(12).text_color(t.dim).child(this.file ?? this.root?.split(/[\\/]/).pop() ?? ""))
        .when(this.isMd() && Boolean(this.status), el => el.child(div().flex_none().text_size(11).text_color(this.conflict ? t.blocked : t.dim).child(this.status)))
        .when(!this.file && Boolean(this.root), el => el
          .child(this.headButton("files-new-file", `mods/${MOD}/file-plus.svg`, "New File…", () => this.naming(here(), "file"), t))
          .child(this.headButton("files-new-folder", "mods/workspace-chrome/folder-plus.svg", "New Folder…", () => this.naming(here(), "folder"), t)))
        .when(Boolean(this.root) && !this.on, el => el.child(this.headButton("files-reveal", `mods/${MOD}/finder.svg`,
          this.file ? "Show file in Finder" : "Show folder in Finder", () => this.reveal(this.file ?? ""), t))))
      .when(!this.file, el => el.child(this.tree_view(t, cx)))
      .when(Boolean(this.file) && this.isMd() && this.text != null, el => el.child(this.mdBody(t)))
      .when(Boolean(this.file) && !(this.isMd() && this.text != null), el => el.child(this.code ? Editor.new(this.code).flex_1().min_h(0) : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…")));
  }
}
