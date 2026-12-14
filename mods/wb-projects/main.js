// Remote projects: a saved list of folders per ssh machine (like JetBrains
// Toolbox's Projects tab). Click opens the project as a space on that machine,
// or goes to the space already open there (green dot). The list lives in
// ~/.config/herdr-app/remote-projects.json: { "projects": [{ machine, name, path }] }.
// A machine running herdr-mobile gets this list too (syncMobile): the phone shows the same projects, in the same order.
// Local projects: the same panel with props { local: true }: folders on this computer
// (no machine chips, machine null), kept in local-projects.json.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, run, exec, hc, home, props, theme, appHome, readTextFile, writeTextFile, notify, shared, openOverlay } from "herdr";
import * as S from "./section.js";
import { colorOf } from "./colors.js";
// Soft dependency: is mods/<name>/ installed? Cached per name, re-read at most once a minute (assumed present until the first read answers).
const _soft = {};
function installed(name, fresh) {
  const c = (_soft[name] ??= { ok: true, at: 0 });
  if (!fresh && Date.now() - c.at < 60000) return c.ok;
  c.at = Date.now();
  const p = readTextFile(`${appHome()}/mods/${name}/main.js`).then((r) => (c.ok = r != null), () => (c.ok = false));
  return fresh ? p : c.ok; // stale: answer from the cache now, the next call sees the re-read
}


const ICON = (n) => `mods/wb-projects/${n}.svg`;

const base = (p) => p.replace(/\/+$/, "").split("/").pop();
const initials = (name) => {
  const parts = name.split(/[-_ .]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0]?.[0] ?? "?").toUpperCase();
};

export default class RemoteProjects extends View {
  init(_props, cx) {
    S.migrateKeys(["sections.collapsed"]);
    this.local = Boolean(props()?.local);
    this.title = this.local ? "Local projects" : "Remote projects";
    this.projects = [];
    this.raw = null; // file text as last read, for writeTextFile's stale check
    this.machines = []; // [{ name, state }]
    this.machine = this.local ? null : localStorage.getItem("machine");
    this.homes = {}; // machine -> its $HOME (local: key "")
    if (this.local) this.homes[""] = home();
    this.over = null; // the row under the pointer (its × shows)
    this.pressed = null; // row key a left press started on: a drag to reorder, or a click
    this.target = null; // row key it would land on
    this.pickTs = shared("wb.folder.pick")?.ts ?? 0; // an earlier pick isn't this copy's
    this.input = InputState.new({ placeholder: "~/dev/project  ↵ to add" });
    this.input.on("submit", (_e, cx) => this.add(cx));
    cx.spawn(async (cx) => { await this.load(); cx.notify(); });
    if (this.local) return;
    this.refreshMachines(cx);
    cx.timer.every(20000, (cx) => this.refreshMachines(cx));
  }

  file() { return `${appHome()}/${this.local ? "local" : "remote"}-projects.json`; }

  async load() {
    try {
      this.raw = await readTextFile(this.file());
      this.projects = this.raw ? JSON.parse(this.raw).projects ?? [] : [];
      this.loaded = true; // only a list that was really read is pushed to herdr-mobile
    } catch (e) {
      notify({ title: this.title, body: `Can't read ${this.file()}: ${e}`, level: "error" });
    }
  }

  async save() {
    const text = JSON.stringify({ projects: this.projects }, null, 2) + "\n";
    try {
      await writeTextFile(this.file(), text, this.raw);
      this.raw = text;
    } catch {
      // Changed on disk meanwhile: take the file's version and try once more.
      const keep = this.projects;
      await this.load();
      for (const p of keep) if (!this.projects.some((q) => q.machine === p.machine && q.path === p.path)) this.projects.push(p);
      await writeTextFile(this.file(), JSON.stringify({ projects: this.projects }, null, 2) + "\n", this.raw);
      await this.load();
    }
    // Added, removed or reordered here: herdr-mobile on those machines shows the same list at once.
    if (!this.local) for (const m of this.machines) if (m.state === "connected" && this.homes[m.name]) await this.syncMobile(m.name);
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        this.machines = (JSON.parse(r.stdout).machines ?? [])
          .filter((m) => !m.temporary)
          .map((m) => ({ name: m.name, state: m.state }));
      } catch { /* keep the last list */ }
      if (!this.machines.some((m) => m.name === this.machine)) this.machine = this.machines[0]?.name ?? null;
      for (const m of this.machines) if (!this.homes[m.name] && m.state === "connected") {
        try {
          const r = await exec("sh", ["-c", "printf %s \"$HOME\""], { on: m.name, timeout: 10000 });
          if (r.code === 0 && r.stdout) this.homes[m.name] = r.stdout.trim();
        } catch { /* unreachable: try again later */ }
      }
      for (const m of this.machines) if (m.state === "connected" && this.homes[m.name]) await this.syncMobile(m.name);
      cx.notify();
    });
  }

  // herdr-mobile on that machine shows this list: its ~/.config/herdr-mobile/projects.json is rewritten to this
  // machine's projects here, same names and order, whenever they differ (every refresh, and after each change).
  // Projects added on the phone meanwhile (marked "from": "mobile" there) join this list first.
  // Nothing happens on a machine without herdr-mobile (no such file).
  async syncMobile(machine) {
    if (!this.loaded) return;
    const file = ".config/herdr-mobile/projects.json";
    let data;
    try {
      const r = await exec("sh", ["-c", `cat "$HOME/${file}" 2>/dev/null`], { on: machine, timeout: 10000 });
      if (r.code !== 0 || !r.stdout.trim()) return;
      data = JSON.parse(r.stdout);
    } catch { return; }
    const theirs = Array.isArray(data) ? data : data.projects ?? [];
    const fresh = theirs.filter((p) => p.from === "mobile" && p.path
      && !this.projects.some((q) => q.machine === machine && this.abs(machine, q.path) === p.path));
    if (fresh.length) {
      for (const p of fresh) this.projects.push({ machine, name: p.name || base(p.path), path: p.path });
      const text = JSON.stringify({ projects: this.projects }, null, 2) + "\n";
      try { await writeTextFile(this.file(), text, this.raw); this.raw = text; } catch { await this.load(); return; } // changed on disk: the next refresh
    }
    const want = this.projects.filter((p) => p.machine === machine).map((p) => ({ machine, name: p.name, path: this.abs(machine, p.path) }));
    if (want.some((p) => !p.path.startsWith("/"))) return;
    if (!want.length && theirs.length) return; // an empty list here never wipes theirs (a lost or emptied file)
    const same = theirs.length === want.length && theirs.every((p, i) => !p.from && p.name === want[i].name && p.path === want[i].path);
    if (same) return;
    const text = JSON.stringify({ projects: want }, null, 2) + "\n";
    await exec("sh", ["-c", `printf %s "$1" > "$HOME/${file}.tmp" && mv "$HOME/${file}.tmp" "$HOME/${file}"`, "sh", text], { on: machine, timeout: 10000 }).catch(() => {});
  }

  abs(machine, path) {
    const home = this.homes[machine ?? ""];
    if (path === "~") return home ?? path;
    if (path.startsWith("~/") && home) return home + path.slice(1);
    if (!path.startsWith("/") && !path.startsWith("~") && home) return `${home}/${path}`;
    return path.replace(/\/+$/, "");
  }

  // The open space for a project: its folder, or a terminal in it, is in that folder.
  // A folder belongs to the deepest listed project containing it, so a project at
  // ~ (or any parent) doesn't claim spaces opened in its sub-projects.
  // Which space each project has open: Map(project -> space). A space named like a project
  // on its machine is that project's (opened from it, or named so); the rest go by folder
  // (spaceFor), among spaces no project took by name. Otherwise a parent folder project
  // (~/dev) claims a space whose folder differs from its own project's entry.
  assign(ps) {
    const sp = spaces(), out = new Map(), taken = new Set();
    for (const p of this.projects) {
      const s = sp.find((s) => (s.machine ?? null) === (p.machine ?? null) && s.name === p.name);
      if (s) { out.set(p, s); taken.add(s.id); }
    }
    for (const p of this.projects) if (!out.has(p)) {
      const s = this.spaceFor(p, ps, taken);
      if (s) out.set(p, s);
    }
    return out;
  }

  spaceFor(p, ps, taken) {
    const machine = p.machine ?? null;
    const dir = this.abs(machine, p.path);
    const inside = (f, d) => f && (f === d || f.startsWith(d + "/"));
    const dirs = this.projects.filter((q) => (q.machine ?? null) === machine).map((q) => this.abs(machine, q.path));
    const mine = (f) => inside(f, dir) && !dirs.some((d) => d.length > dir.length && inside(f, d));
    // Where a space is now is its terminals' live folders; `folder` is only where it was
    // made (a space started in ~ and cd'd into a repo still says ~), so it counts only for
    // a space with no terminal folder known yet.
    const here = spaces().filter((s) => (s.machine ?? null) === machine && !taken.has(s.id));
    const cwds = (s) => {
      const tabs = new Set(s.tabs.map((t) => t.id));
      return ps.filter((x) => tabs.has(x.tab) && x.cwd).map((x) => x.cwd.replace(/\/+$/, ""));
    };
    return here.find((s) => { const c = cwds(s); return c.length ? mine(c[0]) : mine(s.folder); })
      ?? here.find((s) => cwds(s).some(mine));
  }

  // Opening a project folds this list and shows Spaces, where its space is now selected.
  open(p) {
    const s = this.assign(panes()).get(p);
    const folder = this.abs(p.machine, p.path);
    if (!s && folder.startsWith("~")) {
      return notify({ title: this.title, body: `${p.machine} isn't reachable yet`, level: "warning" });
    }
    // A new project space starts with Claude Code, not a bare shell (the shell stays when it exits).
    if (s) run("space.select", { id: s.id });
    else run("space.new", { name: p.name, folder, machine: p.machine ?? "", argv: ["claude"] });
    S.setCollapsed([
      { sec: this.section(), px: 31, collapsed: true },
      { sec: S.sectionOf("wb-spaces"), px: 31, collapsed: false },
    ]);
  }

  section() { return S.sectionOf("wb-projects", (n) => Boolean(n.content.props?.local) === this.local); }

  // Dropped project `from` on `to` (both this machine's): it takes to's place, the rest shift.
  reorder(from, to, cx) {
    const key = (p) => `${p.machine ?? "local"}:${p.path}`;
    const a = this.projects.findIndex((p) => key(p) === from), b = this.projects.findIndex((p) => key(p) === to);
    if (a < 0 || b < 0 || a === b) return;
    const [p] = this.projects.splice(a, 1);
    this.projects.splice(b, 0, p);
    cx.spawn(async (cx) => { await this.save(); cx.notify(); });
  }

  add(cx) {
    const path = this.input.value().trim().replace(/\/+$/, "");
    if (!path || !(this.machine || this.local)) return;
    this.addPath(path, cx);
    this.input.set_value("");
  }

  addPath(path, cx) {
    if (!this.projects.some((p) => p.machine === this.machine && p.path === path)) {
      this.projects.push({ machine: this.machine, name: base(path), path });
      cx.spawn(async (cx) => { await this.save(); cx.notify(); });
    }
    cx.notify();
  }

  remove(p, cx) {
    this.projects = this.projects.filter((q) => q !== p);
    cx.spawn(async (cx) => { await this.save(); cx.notify(); });
    cx.notify();
  }

  pick(name, cx) {
    this.machine = name;
    localStorage.setItem("machine", name);
    cx.notify();
  }

  header(t, sec) {
    return v_flex().pb(6).gap(4)
      // Same look as the Spaces title; click collapses (section.js).
      .child(S.header(h_flex().h(31).flex_none().pl(16).pr(10).gap(6).items_center().text_size(11.5).text_color(t.dim), sec, 31)
        .child(S.mark(sec)).child(this.title))
      .when(!this.local, (e) => e.child(h_flex().px(10).gap(4).flex_wrap().children(this.machines.map((m) => {
        const on = m.name === this.machine;
        return h_flex().id(`m-${m.name}`).items_center().gap(5).h(24).px(8).rounded(6).cursor_pointer()
          .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted).text_size(12)
          .hover((s) => s.bg(on ? t.selected : t.hover))
          .on_click((_e, cx) => this.pick(m.name, cx))
          .child(svg(ICON("server")).size(12))
          .child(m.name)
          .child(div().size(6).rounded(3).bg(m.state === "connected" ? t.ansi2 : t.dim));
      }))));
  }

  row(p, t, open, i, list) {
    const id = `${p.machine ?? "local"}:${p.path}`;
    const over = this.over === id;
    const from = this.pressed === null ? -1 : list.findIndex((q) => `${q.machine ?? "local"}:${q.path}` === this.pressed);
    const dropHere = this.pressed !== null && this.target === id && this.pressed !== id;
    return h_flex().id(`p-${id}`).relative().items_center().gap(10).px(8).py(6).mx(6).rounded(8).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .when(this.pressed === id && this.target !== id, (el) => el.opacity(0.5))
      // Where it lands: a line on the side it comes from.
      .when(dropHere, (el) => el.child(div().absolute().left(0).right(0).h(2).bg(t.accent)
        .when(from < i, (l) => l.bottom(0)).when(from > i, (l) => l.top(0))))
      .on_hover((h, cx) => {
        this.over = h ? id : this.over === id ? null : this.over;
        if (h && this.pressed !== null) this.target = id;
        cx.notify();
      })
      .on_mouse_down("left", () => { this.pressed = id; this.target = id; })
      .on_mouse_move((_e, cx) => {
        if (this.pressed !== null && this.target !== id) { this.target = id; cx.notify(); }
      })
      // A release on its own row is a click; on another, a drop.
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        this.pressed = null;
        this.target = null;
        if (from === id) this.open(p);
        else if (from !== null) this.reorder(from, id, cx);
        cx.notify();
      })
      .on_mouse_down("right", () => openOverlay({ mod: "wb-menu", kind: "popup", width: 230, height: 160, props: { tab: "project", target: { name: p.name } } }))
      .child(div().relative().flex_none().size(30).rounded(7).bg(colorOf(p.name))
        .flex().items_center().justify_center().text_size(12).font_bold().text_color("#ffffff")
        .child(initials(p.name))
        .when(open, (el) => el.child(div().absolute().right(-3).bottom(-3).size(10).rounded(5)
          .bg(t.ansi2).border_2().border_color(t.chrome))))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(13).font_semibold().text_color(t.foreground).truncate().child(p.name))
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(p.path)))
      .child(div().id(`x-${id}`).flex_none().size(20).rounded(5).flex().items_center().justify_center()
        .text_color(t.dim).opacity(over ? 1 : 0)
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_mouse_up("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.remove(p, cx); })
        .child(svg(ICON("x")).size(12)));
  }

  render(cx) {
    const t = theme();
    const ps = panes();
    // A folder chosen in the picker dialog lands here through shared state.
    const pick = shared("wb.folder.pick");
    const mine = pick && (pick.for ?? null) === (this.local ? "local" : null) && (pick.machine ?? null) === this.machine;
    if (pick && pick.ts !== this.pickTs) { this.pickTs = pick.ts; if (mine) this.addPath(pick.path, cx); }
    const list = this.projects.filter((p) => (p.machine ?? null) === this.machine);
    const sec = this.section(), ov = S.overlay(sec);
    const opened = this.assign(ps);
    const can = this.local || Boolean(this.machine);
    return v_flex().id("root").size_full().relative().bg(t.chrome).text_color(t.foreground)
      .child(this.header(t, sec))
      .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scrollbar().gap(2).pb(4)
        // A drag let go outside the rows (or outside the window) ends without a move.
        .on_mouse_up("left", (_e, cx) => { if (this.pressed !== null) { this.pressed = null; this.target = null; cx.notify(); } })
        .on_window_mouse_move((e, cx) => {
          if (this.pressed !== null && e.pressed_button !== "left") { this.pressed = null; this.target = null; cx.notify(); }
        })
        .when(!can, (el) => el.child(div().px(12).py(8).text_size(12).text_color(t.dim)
          .child("No ssh machines. Add one in Settings → Machines.")))
        .when(can && list.length === 0, (el) => el.child(div().px(12).py(8).text_size(12).text_color(t.dim)
          .child("No projects yet: add a folder below.")))
        .children(list.map((p, i) => this.row(p, t, opened.has(p), i, list))))
      .when(can, (el) => el.child(h_flex().px(10).py(8).gap(6).items_center()
        .when(installed("wb-folder-picker"), (b) => b.child(div().id("rp-browse").size(28).flex_none().flex().items_center().justify_center().rounded(7).border_1().border_color(t.input).bg(t.background).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Browse folders on this machine…").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => openOverlay({ mod: "wb-folder-picker", kind: "dialog", width: 520, height: 480, props: { machine: this.machine, for: this.local ? "local" : null, start: this.homes[this.machine ?? ""] ?? "~" } }))
          .child(svg("mods/wb-projects/icons/folder-plus.svg").size(14))))
        .child(Input.new(this.input).flex_1().h(28).px(8).rounded(7).border_1().border_color(t.input)
          .bg(t.background).text_size(12).text_color(t.foreground))))
      .when(Boolean(ov), (el) => el.child(ov));
  }
}
