// Save image as…: the images of the Claude Code session in a terminal, to keep on this computer.
// A terminal only draws thumbnails (Kitty graphics), and the app can't tell which one a click was on or reach
// its pixels; the session's transcript has every image whole: what the person pasted and what tools returned
// (screenshots, files read). ./images.py takes them out on the terminal's machine; from another machine the
// files are copied here (transfer.js: wb-files' own). Cached in data/wb-images/<session id>/ (there:
// ~/.cache/herdr-images/), dropped after 14 days unused.
// Opened as a dialog with props { terminal } (wb-menu: right-click on a terminal → Save image as…), or from
// the command palette for the focused terminal.
// A click on a picture opens the system's save dialog (starts in Downloads); Copy puts the picture on the
// clipboard, Open shows it in the default viewer, Save all copies every one into Downloads. macOS only.
import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import * as fs from "fs/promises";
import { exec, hc, props, focused, theme, home, appHome, readTextFile, closeOverlay, notify, checking } from "herdr";
import { transfer } from "./transfer.js";

const DATA = "data/wb-images", LIMIT = 60, COLS = 3, BOX_W = 232, BOX_H = 168;
// The save panel belongs to System Events (osascript itself has no window to come forward with); Herdr comes back after.
const SAVE_AS = `on run argv
  try
    tell application "System Events"
      activate
      set f to choose file name with prompt "Save image as" default name (item 1 of argv) default location (path to downloads folder)
    end tell
    return POSIX path of f
  on error
    return ""
  end try
end run`;
const COPY = `ObjC.import('AppKit');
function run(argv) {
  const img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (!img || img.isNil()) return 'fail';
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  return pb.writeObjects($.NSArray.arrayWithObject(img)) ? 'ok' : 'fail';
}`;

export default class Images extends View {
  init(_props, cx) {
    this.images = null; this.error = null; this.name = ""; this.busy = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try { await this.load(); } catch (e) { this.error = String(e.message ?? e); }
      cx.notify();
    });
  }

  async load() {
    const terminal = props()?.terminal ?? focused()?.terminal; // from the palette (mod.open): the focused terminal
    if (!terminal) throw new Error("No terminal");
    const on = terminal.includes("/") ? terminal.split("/")[0] : null;
    const got = await hc(["get", terminal, "--json"]);
    const pid = JSON.parse(got.stdout || "{}").foreground?.pid;
    if (!pid) throw new Error("Nothing is running in this terminal");
    const code = await readTextFile(`${appHome()}/mods/wb-images/images.py`);
    const local = `${appHome()}/${DATA}`;
    const r = await exec("python3", ["-I", "-c", code, String(pid), on ? "" : local, String(LIMIT)], { on, timeout: 120000 });
    let out;
    try { out = JSON.parse(r.stdout); } catch { throw new Error((r.stderr || r.stdout || "python3 failed").trim().split("\n").pop().slice(0, 200)); }
    if (out.error) throw new Error(out.error);
    this.name = out.name; this.session = out.session;
    this.dir = `${DATA}/${out.session}`;
    if (on) {
      const abs = `${appHome()}/${this.dir}`;
      await fs.mkdir(abs, { recursive: true });
      const missing = [];
      for (const i of out.images) if (!(await fs.exists(`${abs}/${i.file}`))) missing.push(`${out.dir}/${i.file}`);
      if (missing.length) await transfer(on, missing, null, abs);
    }
    this.images = out.images.slice().reverse(); // newest first
  }

  abs(i) { return `${appHome()}/${this.dir}/${i.file}`; }
  // What a saved file is called: the session's name (or "claude"), the image's number.
  saveName(i) {
    const base = (this.name || "claude").replace(/[\/:\\\n]+/g, " ").trim().slice(0, 60) || "claude";
    return `${base} ${i.n}.${i.file.split(".").pop()}`;
  }

  async saveAs(i, cx) {
    this.busy = "Saving…"; cx.notify();
    try {
      const r = await exec("osascript", ["-e", SAVE_AS, this.saveName(i)], { timeout: 600000 });
      await exec("open", ["-b", "dev.herdr.app"]).catch(() => null);
      let to = r.stdout.trim();
      if (!to) return;
      if (!/\.\w{2,5}$/.test(to)) to += `.${i.file.split(".").pop()}`;
      const c = await exec("cp", ["-f", this.abs(i), to]);
      if (c.code !== 0) throw new Error((c.stderr || "copy failed").trim());
      notify({ title: "Image saved", body: to.replace(home(), "~"), level: "success" });
    } catch (e) { notify({ title: "Couldn't save the image", body: String(e.message ?? e), level: "error" }); }
    finally { this.busy = null; cx.notify(); }
  }

  async copy(i) {
    const r = await exec("osascript", ["-l", "JavaScript", "-e", COPY, this.abs(i)]).catch(() => null);
    if (r?.stdout.trim() === "ok") notify({ title: "Image copied", level: "success", timeout: 2000 });
    else notify({ title: "Couldn't copy the image", level: "error" });
  }

  async saveAll(cx) {
    this.busy = "Saving…"; cx.notify();
    try {
      // Never over a file that's there: a free name, like Finder's.
      const sh = 'src=$1; name=$2; b=${name%.*}; e=${name##*.}; t="$HOME/Downloads/$name"; n=2; while [ -e "$t" ]; do t="$HOME/Downloads/$b ($n).$e"; n=$((n+1)); done; cp "$src" "$t"';
      for (const i of this.images) {
        const r = await exec("sh", ["-c", sh, "_", this.abs(i), this.saveName(i)]);
        if (r.code !== 0) throw new Error((r.stderr || "copy failed").trim());
      }
      notify({ title: `Saved ${this.images.length} images`, body: "~/Downloads", level: "success" });
    } catch (e) { notify({ title: "Couldn't save the images", body: String(e.message ?? e), level: "error" }); }
    finally { this.busy = null; cx.notify(); }
  }

  render() {
    const t = theme(), list = this.images ?? [];
    const stop = (_e, cx) => cx.stop_propagation();
    const btn = (id, label, act) => div().id(id).h(22).px(8).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_mouse_down("left", stop).on_click(act).child(label);
    const kb = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
    const at = (ts) => { const d = ts ? new Date(ts) : null; return d && !isNaN(d) ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""; };
    const card = (i) => {
      const w = i.w || BOX_W, h = i.h || BOX_H, k = Math.min(1, BOX_W / w, BOX_H / h);
      return v_flex().id(`img-${i.n}`).w(BOX_W + 2).gap(6).cursor_pointer()
        .on_click((_e, cx) => { this.saveAs(i, cx); })
        .child(div().w(BOX_W + 2).h(BOX_H + 2).flex().items_center().justify_center().rounded(6).bg(t.raised).border_1().border_color(t.border)
          .hover((s) => s.border_color(t.accent))
          .child(image(`${this.dir}/${i.file}`).w(Math.max(1, Math.round(w * k))).h(Math.max(1, Math.round(h * k))).flex_none()))
        .child(div().text_size(11).text_color(t.dim).truncate()
          .child([i.label === "pasted" ? "Pasted" : i.label, at(i.ts), i.w ? `${i.w}×${i.h}` : "", kb(i.bytes)].filter(Boolean).join(" · ")))
        .child(h_flex().gap(6)
          .child(btn(`save-${i.n}`, "Save as…", (_e, cx) => { cx.stop_propagation(); this.saveAs(i, cx); }))
          .child(btn(`copy-${i.n}`, "Copy", (_e, cx) => { cx.stop_propagation(); this.copy(i); }))
          .child(btn(`open-${i.n}`, "Open", (_e, cx) => { cx.stop_propagation(); exec("open", [this.abs(i)]); })));
    };
    const rows = [];
    for (let i = 0; i < list.length; i += COLS) rows.push(list.slice(i, i + COLS));
    return v_flex().id("wb-images").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().h(44).flex_none().px(16).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Save image as…"))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim)
          .child(this.busy ?? (this.images ? `${list.length} in ${this.name || "this session"}, newest first` : "")))
        .when(list.length > 1, (e) => e.child(btn("save-all", "Save all to Downloads", (_e, cx) => { this.saveAll(cx); })))
        .child(div().id("close").size(26).flex().items_center().justify_center().rounded(6).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).on_click(() => closeOverlay(props()?.overlay)).child("✕")))
      .child(v_flex().id("images-body").flex_1().min_h(0).overflow_y_scrollbar().p(16).gap(18)
        .when(Boolean(this.error), (e) => e.child(div().text_color(t.ansi1).child(this.error)))
        .when(!this.error && !this.images, (e) => e.child(div().text_color(t.dim).child("Looking for images…")))
        .when(Boolean(this.images) && !list.length, (e) => e.child(div().text_color(t.dim).child("This session has no images yet.")))
        .children(rows.map((row, r) => h_flex().id(`row-${r}`).gap(16).items_start().children(row.map(card)))));
  }
}
