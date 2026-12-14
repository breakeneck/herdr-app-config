// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "wb-pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, layout, settings, exec, notify, shared, focused } from "herdr";
import { transfer } from "./transfer.js";
import { modelOf, family, modelColors, HIGHLIGHT, ROOT, rootOf } from "./model.js";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// The last upload request (shared "wb.pane.upload") a header took. Module scope: every header copy shares it, so
// exactly one of them, whichever renders first, sends the file.
let taken = 0;

export default class Pane extends View {
  init() { this.hovered = false; this.uploading = null; }

  // Files dropped on the header: Herdr's own drop on a terminal of another machine stops at 8 MB a file
  // (herdr-core), so here they go over ssh (wb-files' transfer, no limit) into ~/.cache/herdr-drops there,
  // and their paths are pasted into the terminal (no Enter). Local terminals get the paths as they are.
  // `to`: another terminal's address (a request from wb-toast); then the path is pasted only if that terminal
  // still has the keyboard when the file is there, else it waits in the clipboard and a toast says so.
  drop(paths, cx, to = null) {
    const p = to ? { terminal: to } : this.me();
    if (!p?.terminal || !paths?.length) return;
    if (this.uploading) { (this.queue ??= []).push([paths, to]); return; } // one at a time, in order
    const slash = p.terminal.lastIndexOf("/"), on = slash > 0 ? p.terminal.slice(0, slash) : null;
    const quote = (x) => /^[\w@%+=:,./-]+$/.test(x) ? x : "'" + x.replace(/'/g, "'\\''") + "'";
    this.uploading = paths.length === 1 ? paths[0].split("/").pop() : `${paths.length} files`;
    cx.spawn(async (cx) => {
      // A request from wb-toast starts this inside render, where notify throws (also at a task's start): the
      // "Uploading" mark then shows after the first await.
      const show = () => { try { cx.notify(); } catch {} };
      show();
      try {
        let landed = paths;
        if (on) {
          const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on });
          show();
          const dir = `${r.stdout.trim()}/.cache/herdr-drops/${new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`;
          landed = (await transfer(null, paths, on, dir)).map((n) => `${dir}/${n}`);
        }
        await exec("sh", ["-c", 'printf "%s " "$@" | pbcopy', "copy", ...landed.map(quote)]);
        if (!to) run("pane.focus", { pane: p.pane });
        if (!to || focused()?.terminal === to) run("terminal.paste", {});
        else notify({ title: `Sent ${this.uploading}`, body: `Its path is in the clipboard: paste it in ${to}`, level: "success", action: { name: "pane.focus", args: { terminal: to } } });
      } catch (e) {
        notify({ title: "Upload failed", body: String(e.message ?? e), level: "error" });
      } finally { this.uploading = null; cx.notify(); const next = this.queue?.shift(); if (next) this.drop(next[0], cx, next[1]); }
    });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/wb-pane/${icon}.svg`).size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    // A file dropped on the terminal itself that Herdr refused (over 8 MB, another machine): wb-toast found it
    // and asks a header to send it the way a drop on the header goes.
    // Headers of tabs not on screen don't render, and the person may have moved on since the drop, so whichever
    // header is on screen takes the request (once: `taken`; not a stale one found after a reload).
    const up = shared("wb.pane.upload");
    if (up && up.ts !== taken && Date.now() - up.ts < 15000) { taken = up.ts; this.drop(up.paths, cx, up.terminal); }
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    // Claude's model as a tag after the name; a Fable (amber) or Sonnet (teal) pane's header is tinted, so it's clear what runs here.
    const model = modelOf(p.terminal, p.app), fam = family(model), mc = modelColors(settings().dark);
    // Claude as root (sclaude): a red "root" tag before the model's, and the header's tint is red whatever the model.
    const root = rootOf(p.terminal, p.app);
    const hl = root ? ROOT : fam in HIGHLIGHT ? mc[fam] : null;
    const rootTag = !root ? null : div().flex_none().px(6).h(17).flex().items_center().rounded(5).text_size(10.5).font_bold().bg(ROOT).text_color("#ffffff").child("ROOT");
    const tag = !fam ? null : div().flex_none().px(6).h(17).flex().items_center().rounded(5).text_size(10.5).font_semibold()
      .when(fam in HIGHLIGHT, el => el.bg(mc[fam]).text_color(HIGHLIGHT[fam]))
      .when(!(fam in HIGHLIGHT), el => el.border(1).border_color(fam === "opus" ? mc.opus : t.border).text_color(fam === "opus" ? mc.opus : t.muted))
      .child(fam === "other" ? model : fam[0].toUpperCase() + fam.slice(1));
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(hl ? hl + "1f" : t.background)
      .when(bottom, el => el.border_t(hl ? 2 : 1))
      .when(!bottom, el => el.border_b(hl ? 2 : 1))
      .border_color(hl ?? t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .on_drop((e, cx) => { cx.stop_propagation(); this.drop(e.paths, cx); })
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      .when(root, el => el.child(rootTag))
      .when(Boolean(tag), el => el.child(tag))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(Boolean(this.uploading), el => el.child(h_flex().flex_none().gap(5).items_center().text_color(t.accent)
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)).child(div().max_w(200).truncate().child(`Uploading ${this.uploading}…`))))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
