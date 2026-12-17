// Find in Files (⌘⇧F), as in PhpStorm: a popup over the window that searches every file of the focused
// project (its git repo, else its folder) on the project's machine, as you type. Results are one row per
// matching line (the line with the match highlighted, file and line number on the right); the selected
// one shows in a preview below. ↑ / ↓ move, Enter (or a double click) opens the file in the Files viewer
// tab at that line and closes the popup; Esc closes it.
// Search: git grep (tracked and untracked files, .gitignore respected, binaries skipped), else rg, else
// grep -r. Fixed text by default; "Aa" matches case, ".*" takes a regular expression (extended).
// Opening goes through the Files viewer's request ("wb.files.request", see mods/wb-files/main.js) with
// line / col / len, so the viewer selects the match.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, theme, settings, shared, setShared, props, run, closeOverlay, checking } from "herdr";

const LIMIT = 2000;     // lines asked of the search
const SHOWN = 500;      // rows drawn
const REQUEST = "wb.files.request";
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };

// The focused project's folder and machine, as the Files panel finds it.
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const cwd = pane?.cwd || f?.cwd
    || panes().find((p) => p.cwd && p.tab === space?.tabs?.find((t) => t.active)?.id)?.cwd
    || panes().find((p) => p.cwd && space?.tabs?.some((t) => t.id === p.tab))?.cwd || space?.folder;
  return { cwd, on, space: space?.id ?? null };
}

// $1 folder, $2 "i" (ignore case) or "", $3 "E" (regex) or "", $4 query. Prints the root first, then path:line:text.
const SEARCH = `cd "$1" 2>/dev/null || exit 2
if [ -n "$3" ]; then m=-E; r=; else m=-F; r=-F; fi
if top=$(git rev-parse --show-toplevel 2>/dev/null); then cd "$top"; echo "$top"
  git -c core.quotepath=off grep -n -I --untracked --no-color \${2:+-i} $m -e "$4" -- . 2>/dev/null
else pwd
  if command -v rg >/dev/null 2>&1; then rg -n --no-heading --color never \${2:+-i} $r -e "$4" . 2>/dev/null
  else grep -rnI \${2:+-i} $m -e "$4" . 2>/dev/null; fi
fi | head -n ${LIMIT} | cut -c1-1200`;

export default class FindInFiles extends View {
  init(_props, cx) {
    this.loc = location();
    this.root = null; this.results = []; this.sel = 0; this.busy = false; this.error = null; this.run = 0;
    this.matchCase = false; this.regex = false;
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Find in files" });
    this.input.on("change", (_e, cx) => this.schedule(cx));
    this.input.on("submit", (_e, cx) => this.open(this.sel));
    this.preview = null; this.previewPath = null; this.previewText = null;
    // The last query comes back, selected, like PhpStorm.
    const last = shared("wb.find.last");
    if (last) { this.input.set_value(last.q ?? ""); this.matchCase = Boolean(last.matchCase); this.regex = Boolean(last.regex); }
    if (checking()) return;
    this.input.focus();
    if (this.input.value()) this.search(cx);
  }

  schedule(cx) {
    const id = ++this.run;
    cx.timer.after(220, (cx) => { if (this.run === id) this.search(cx); });
  }

  // A JS matcher for the same query: where the match is in a line (git reports byte columns).
  matcher() {
    const q = this.input.value();
    try {
      return new RegExp(this.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), this.matchCase ? "" : "i");
    } catch { return null; }
  }

  search(cx) {
    const q = this.input.value(), id = ++this.run, { cwd, on } = this.loc;
    setShared("wb.find.last", { q, matchCase: this.matchCase, regex: this.regex });
    if (!q) { this.results = []; this.error = null; this.busy = false; cx.notify(); return; }
    if (!cwd) { this.error = "No project folder here"; cx.notify(); return; }
    this.busy = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", SEARCH, "_", cwd, this.matchCase ? "" : "i", this.regex ? "E" : "", q], { on, timeout: 60000 });
        if (this.run !== id) return;
        const [root, ...lines] = r.stdout.split("\n");
        this.root = root || cwd;
        const re = this.matcher();
        this.results = lines.filter(Boolean).map((l) => {
          const m = l.match(/^(?:\.\/)?(.+?):(\d+):(.*)$/);
          if (!m) return null;
          const text = m[3], hit = re ? re.exec(text) : null;
          return { path: m[1], line: Number(m[2]), text, col: hit ? hit.index : -1, len: hit ? hit[0].length : 0 };
        }).filter(Boolean);
        this.truncated = lines.length >= LIMIT;
        this.sel = 0; this.scroll.scroll_to_item(0);
        if (r.code === 2 && !this.results.length) this.error = this.regex ? "Invalid regular expression?" : "Search failed";
        this.loadPreview(cx);
      } catch (e) { if (this.run === id) this.error = String(e.message ?? e); }
      finally { if (this.run === id) { this.busy = false; cx.notify(); } }
    });
  }

  move(by, cx) {
    const n = Math.min(this.results.length, SHOWN);
    if (!n) return;
    this.sel = Math.max(0, Math.min(n - 1, this.sel + by));
    this.scroll.scroll_to_item(this.sel);
    this.loadPreview(cx);
    cx.notify();
  }

  // The selected result's file in the read-only preview, the match selected.
  loadPreview(cx) {
    const r = this.results[this.sel];
    if (!r) return;
    const select = () => {
      const text = this.previewText ?? "";
      let i = 0;
      for (let l = 1; l < r.line; l++) { const j = text.indexOf("\n", i); if (j === -1) return; i = j + 1; }
      const start = i + Math.max(0, r.col);
      // Past the match first, so it lands mid-preview rather than on its edge.
      let below = start;
      for (let n = 0; n < 8; n++) { const j = text.indexOf("\n", below + 1); if (j === -1) break; below = j; }
      this.preview.set_selected_range({ start: below, end: below });
      this.preview.set_selected_range({ start, end: start + r.len });
    };
    if (this.previewPath === r.path && this.preview) { select(); return; }
    const path = r.path, root = this.root, on = this.loc.on;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.results[this.sel]?.path !== path) return;
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        const value = (text ?? "").length > 400000 ? text.slice(0, 400000) : (text ?? "");
        this.preview?.release();
        this.preview = EditorState.new({ language: LANG[ext] ?? ext, readonly: true, value,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
        this.previewPath = path; this.previewText = value;
        select();
      } catch { this.previewPath = null; }
      cx.notify();
    });
  }

  // Into a Files viewer tab at the match: the file's own tab if the space has it open, else a new one.
  open(i) {
    const r = this.results[i];
    if (!r) return;
    const space = spaces().find((s) => s.id === this.loc.space) ?? spaces().find((s) => s.active);
    const req = { view: true, space: space?.id ?? null, root: this.root, on: this.loc.on ?? null, path: r.path,
      line: r.line, col: Math.max(0, r.col) + 1, len: r.len, ts: Date.now() };
    const open = shared("wb.view.tabs") ?? {}, vkey = `f:${req.on ?? ""}:${req.root}/${req.path}`;
    const existing = (space?.tabs ?? []).find((t) => open[t.id] === vkey && panes().some((p) => p.tab === t.id && p.mod === "wb-files"));
    setShared(REQUEST, req);
    closeOverlay(props()?.overlay);
    if (existing) run("tab.select", { id: existing.id });
    else run("tab.new", { name: r.path.split("/").pop(), mod: "wb-files", props: req, space: space?.id ?? undefined });
  }

  async close() { this.preview?.release(); this.input?.release(); }

  render(cx) {
    // The popup takes the keyboard after init: the field gets it on the first draw.
    if (!this.focused && !checking()) { this.focused = true; this.input.focus(); }
    const t = theme(), q = this.input.value(), shown = this.results.slice(0, SHOWN);
    const files = new Set(this.results.map((r) => r.path)).size;
    const toggle = (id, label, tip, on, act) => div().id(id).h(24).min_w(26).px(6).flex_none().flex().items_center().justify_center().rounded(5)
      .text_size(12).font_semibold().cursor_pointer().text_color(on ? t.accent : t.muted).when(on, (s) => s.bg(t.selected))
      .hover((s) => s.bg(t.hover)).tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { act(); this.search(cx); }).child(label);
    const status = this.error ? this.error
      : this.busy ? "Searching…"
      : !q ? "Type to search the project"
      : !this.results.length ? "No results"
      : `${this.results.length}${this.truncated ? "+" : ""} matches in ${files} file${files === 1 ? "" : "s"}${this.results.length > SHOWN ? ` · first ${SHOWN} shown` : ""}`;
    const row = (r, i) => {
      const on = i === this.sel, text = r.text;
      // Up to 50 characters before the match, so it stays in view on long lines.
      const from = r.col > 50 ? r.col - 50 : 0, lead = text.slice(from, Math.max(from, r.col)).replace(/^\s+/, "");
      const hit = r.col >= 0 ? text.slice(r.col, r.col + r.len) : "", tail = r.col >= 0 ? text.slice(r.col + r.len, r.col + r.len + 200) : text.slice(0, 250).trim();
      return h_flex().id(`r-${i}`).h(24).flex_none().px(10).gap(10).items_center().text_size(12.5).cursor_pointer()
        .bg(on ? t.selected : t.background).hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((e, cx) => { if (e.click_count >= 2) { this.open(i); return; } this.sel = i; this.loadPreview(cx); cx.notify(); })
        .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().font_family(settings().font_family)
          .child(div().flex_none().text_color(t.foreground).child((from > 0 ? "…" : "") + lead))
          .when(Boolean(hit), (e) => e.child(div().flex_none().rounded(3).bg(t.accent).text_color(t.accent_foreground).child(hit)))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(tail)))
        .child(div().flex_none().max_w(320).truncate().text_size(11.5).text_color(on ? t.muted : t.dim).child(`${r.path}:${r.line}`));
    };
    const cur = this.results[this.sel];
    return v_flex().id("find").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "down") { cx.stop_propagation(); this.move(1, cx); }
        else if (e.key === "up") { cx.stop_propagation(); this.move(-1, cx); }
        else if (e.key === "pagedown") { cx.stop_propagation(); this.move(15, cx); }
        else if (e.key === "pageup") { cx.stop_propagation(); this.move(-15, cx); }
        else if (e.key === "enter") { cx.stop_propagation(); this.open(this.sel); }
        else if (e.key === "escape") { cx.stop_propagation(); closeOverlay(props()?.overlay); }
      })
      .child(h_flex().h(46).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().child("Find in Files"))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(this.root ? this.root.split("/").pop() : (this.loc.cwd ?? "").split("/").pop()))
        .child(Input.new(this.input).flex_1().h(28).px(8).rounded(6).border_1().border_color(this.error ? t.ansi1 : t.input).bg(t.background))
        .child(toggle("case", "Aa", "Match case", this.matchCase, () => { this.matchCase = !this.matchCase; }))
        .child(toggle("regex", ".*", "Regular expression", this.regex, () => { this.regex = !this.regex; })))
      .child(div().h(24).flex_none().px(12).flex().items_center().text_size(11.5).text_color(this.error ? t.ansi1 : t.dim).child(status))
      .child(v_flex().id("results").h(300).flex_none().overflow_y_scrollbar().track_scroll(this.scroll).border_b(1).border_color(t.border)
        .children(shown.map(row)))
      .child(h_flex().h(26).flex_none().px(12).gap(8).items_center().text_size(11.5).text_color(t.dim).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().child(cur ? `${cur.path}:${cur.line}` : ""))
        .child(div().flex_none().child("↑↓ select · Enter open · Esc close")))
      // A popup takes its content's height: the preview has its own.
      .child(this.preview && cur && this.previewPath === cur.path
        ? Editor.new(this.preview).h(340).flex_none()
        : div().h(340).flex_none());
  }
}
