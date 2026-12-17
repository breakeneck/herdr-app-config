import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, agents, panes, run, openOverlay, theme, window, shared, setShared, layout, settings, exec, appHome, readTextFile, focused, notify } from "herdr";
import { modelOf, isCodex, family, modelColors, HIGHLIGHT, ROOT, rootOf } from "./model.js";
import { agentInfo, usdWhole } from "./agentinfo.js";
// Soft dependency: is mods/<name>/ installed? Cached per name, re-read at most once a minute (assumed present until the first read answers).
const _soft = {};
function installed(name, fresh) {
  const c = (_soft[name] ??= { ok: true, at: 0 });
  if (!fresh && Date.now() - c.at < 60000) return c.ok;
  c.at = Date.now();
  const p = readTextFile(`${appHome()}/mods/${name}/main.js`).then((r) => (c.ok = r != null), () => (c.ok = false));
  return fresh ? p : c.ok; // stale: answer from the cache now, the next call sees the re-read
}


// The first node (depth first) that passes `pred`, with the chain of its ancestors (root first).
function find(node, pred, up = []) {
  if (!node) return null;
  if (pred(node)) return { node, up };
  for (const child of node.children ?? []) {
    const found = find(child, pred, [...up, node]);
    if (found) return found;
  }
  return null;
}
const blocks = (node) => node.type === "block" ? [node] : (node.children ?? []).flatMap(blocks);
const isTab = (n) => n.type === "block" && n.content?.tab !== undefined;

// Where a space works now: its focused terminal's folder, else the first known one,
// else where the space was made (the same rule the spaces list uses).
function place(sp, ps) {
  const tabs = new Set((sp?.tabs ?? []).map(c => c.id));
  return ps.find(p => p.focused && tabs.has(p.tab))?.cwd
    ?? ps.find(p => tabs.has(p.tab) && p.cwd)?.cwd ?? sp?.folder ?? null;
}
// Right-panel mods that get a header button while their block sits in the panel's stack: [mod, label, icon].
const PANELS = [["wb-files", "Files", "mods/wb-tabs/icons/file.svg"], ["wb-changes", "Changes", "mods/wb-tabs/icons/changes.svg"]];
const PANEL_MODS = new Set(PANELS.map(([mod]) => mod));
const isPanelBlock = (n) => n.type === "block" && PANEL_MODS.has(n.content?.mod);

// The right panel, found by what it holds rather than by ids: `body` is the first stack with a
// PANELS block in it; `panel` is what hides and shows it: the stack's highest ancestor that holds
// nothing but PANELS blocks (the column around the stack), else the stack itself. Never the root.
function findPanel(root) {
  const r = find(root, (n) => n.type === "stack" && (n.children ?? []).some(isPanelBlock));
  if (!r) return { panel: null, body: null };
  let panel = r.node;
  for (let i = r.up.length - 1; i > 0 && blocks(r.up[i]).every(isPanelBlock); i--) panel = r.up[i];
  return { panel, body: r.node };
}
const keyOf = (sp, ps) => JSON.stringify([sp?.machine ?? null, place(sp, ps)]);

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    // The tab strip scrolls sideways when the tabs don't fit: arrows at its ends page through them, and the
    // active tab is always brought into view. Widths are measured (tab id -> px), the strip's too.
    this.scroll = ScrollHandle.new(); this.tabW = {}; this.stripW = 0; this.revealed = null;
    this.usageOn = {}; // terminal address -> /usage panel open there (the Usage button's second click closes it)
    this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    this.git = {}; // keyOf -> { branch, ahead, behind }, null: not a repo
    this.checked = {}; // keyOf -> when it was last asked
    this.whereAt = {}; // space id -> its keyOf at the last look
    this.cost = {}; // agent address -> what its Claude Code session has cost so far
    this.costs(cx);
    // Every 45 s, and soon after another space is shown.
    cx.timer.every(3000, (cx) => {
      const id = spaces().find(p => p.active)?.id;
      if (window()?.visible === false) return;
      if (id !== this.costSpace || Date.now() - (this.costAt ?? 0) > 45000) this.costs(cx);
    });
    // A checkout in another terminal or app: the chip re-asks on a slow watch.
    cx.timer.every(60000, (cx) => {
      const sp = spaces().find(p => p.active);
      const key = keyOf(sp, panes());
      if (sp && key && Date.now() - (this.checked[key] ?? 0) > 30000) this.ask(key, cx);
    });
  }

  // The shown space's Claude Code sessions: dollars spent so far, for the tab names.
  costs(cx) {
    const sp = spaces().find(p => p.active);
    this.costSpace = sp?.id; this.costAt = Date.now();
    const list = agents().filter(a => a.space === sp?.id && a.app === "claude-code");
    if (!list.length) return;
    cx.spawn(async (cx) => {
      const got = await agentInfo(list, true);
      for (const [k, v] of Object.entries(got)) this.cost[k] = v.total;
      cx.notify();
    });
  }

  // One place's branch and ahead/behind, read-only (no index writes, no locks:
  // the same shape the spaces list uses). A machine away keeps the last answer.
  ask(key, cx) {
    this.checked[key] = Date.now();
    cx.spawn(async (cx) => {
      const [on, cwd] = JSON.parse(key);
      try {
        const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
        if (r.code !== 0) this.git[key] = null;
        else {
          const info = { branch: null, ahead: 0, behind: 0 };
          for (const line of r.stdout.split("\n")) {
            if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
            else if (line.startsWith("# branch.ab ")) {
              const [a, b] = line.slice(12).split(" ");
              info.ahead = Math.abs(parseInt(a, 10)) || 0;
              info.behind = Math.abs(parseInt(b, 10)) || 0;
            }
          }
          this.git[key] = info;
        }
      } catch { /* couldn't ask: keep what it showed, the timer asks again */ }
      cx.notify();
    });
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: body.id, child: want }); run("layout.show", { id: panel.id }); }
          else run("layout.hide", { id: panel.id });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const stop = (_e, cx) => cx.stop_propagation();
    // The branch of the place the active space works in: asked when the space
    // or its folder moves, and on the slow watch in init.
    const key = keyOf(space, panes());
    const sid = space?.id;
    if (sid && JSON.parse(key)[1]) {
      if (this.whereAt[sid] !== key) { this.whereAt[sid] = key; this.ask(key, cx); }
      else if (Date.now() - (this.checked[key] ?? 0) > 30000) this.ask(key, cx);
    }
    const g = this.git[key];
    const branch = g?.branch ?? "";
    // A checkout done in the branch picker (or anywhere else) re-asks at once.
    const switched = Number(shared("wb.branch.switched") ?? 0);
    if (sid && JSON.parse(key)[1] && switched > (this.checked[key] ?? 0)) this.ask(key, cx);
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const mc = modelColors(settings().dark);
    const item = (c, i) => {
      const agentPane = panes().find(p => p.tab === c.id && p.program?.agent);
      const program = agentPane?.program ?? panes().find(p => p.tab === c.id)?.program;
      // A tab working on Fable or Sonnet: a tag in its color, so it's clear which model the tab talks to.
      const hl = panes().map(p => p.tab === c.id && p.terminal ? family(modelOf(p.terminal, p.app)) : "").find(f => f in HIGHLIGHT);
      const label = hl ? hl[0].toUpperCase() + hl.slice(1) : "";
      // Claude as root (sclaude) in the tab: a red ROOT tag, instead of the menu's " · root" in the name.
      const root = panes().some(p => p.tab === c.id && p.terminal && rootOf(p.terminal, p.app));
      const states = new Set(agents().filter(a => a.tab === c.id).map(a => a.status));
      const name = /^tb\d+$/.test(c.name) ? program?.name ?? "Terminal" : c.name;
      // The tag says it, so the menu's " · Fable" / " · Sonnet" suffix isn't repeated in the name.
      const spent = agents().filter(a => a.tab === c.id && this.cost[a.address] != null).reduce((n, a) => n + this.cost[a.address], 0);
      const tag_free = hl ? name.replace(new RegExp(`\\s*·\\s*${hl}$`, "i"), "") || name : name;
      // Short: "Claude Code · Opus" is "Claude · Opus" on a tab.
      const shown_name = (root ? tag_free.replace(/\s*·\s*root$/i, "") || tag_free : tag_free).replace(/^Claude Code\b/, "Claude");
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        .on_size_change((size, cx) => { const w = size.width / (settings().zoom || 1); if (Math.abs((this.tabW[c.id] ?? 0) - w) > 0.5) { this.tabW[c.id] = w; cx.notify(); } })
        // The active tab is the one that stands out: a white card (the terminals' background) with an
        // accent outline, a soft shadow and bold text; the others stay flat on the bar. Fable only adds its tag.
        .border(1).border_color(c.active ? t.accent : t.chrome).bg(c.active ? t.background : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .when(c.active, el => el.font_semibold().shadow_sm())
        .when(!c.active, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        // Middle click closes the tab, like its ✕.
        .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${shown_name} Z` : shown_name))
        .when(spent > 0, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).tooltip("Витрачено в цій сесії Claude Code (за цінами API)").child(usdWhole(spent))))
        .when(root, el => el.child(div().flex_none().px(5).h(15).flex().items_center().rounded(4).bg(ROOT).text_size(10).font_bold().text_color("#ffffff").child("ROOT")))
        .when(Boolean(hl), el => el.child(div().flex_none().px(5).h(15).flex().items_center().rounded(4).bg(mc[hl]).text_size(10).font_semibold().text_color(HIGHLIGHT[hl]).child(label)))
        // Every state its agents are in, side by side: blocked (red dot), working (spinner), done (blue dot, unread).
        .when(states.has("blocked"), el => el.child(div().size(6).rounded(3).flex_none().bg(t.blocked)))
        .when(states.has("working"), el => el.child(svg("mods/wb-tabs/icons/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(states.has("done"), el => el.child(div().size(6).rounded(3).flex_none().bg(t.done)))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/wb-tabs/icons/close.svg").size(12))));
    };
    const root = layout(), w = window();
    // What sits left of the bar: the root row's children before the one holding the tab view (the sidebar).
    const at = root?.type === "row" ? root.children.findIndex((c) => find(c, isTab)) : -1;
    const left = (at > 0 ? root.children.slice(0, at) : []).reduce((sum, c) => sum + (c.hidden ? 0 : c.size?.px ?? 0), 0);
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - left)
      : 10;
    const { panel, body } = findPanel(root);
    // The right panel's buttons: whatever blocks sit in its stack now (blocks moved out of it
    // with Edit layout are sections elsewhere and collapse by their own title instead).
    const enabled = (body?.children ?? []).map(c => c.id);
    this.syncPanel(space, panel, body, enabled);
    const panelButton = (id, label, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click(() => {
          if (on) run("layout.hide", { id: panel.id });
          else { run("layout.select", { stack: body.id, child: id }); run("layout.show", { id: panel.id }); }
        }).child(svg(icon).size(14)).child(label);
    };
    // layout.toggle didn't take on this weighted sidebar block; explicit hide/show (the panel-button way).
    // Edit layout: while on, every section's title picks it up and the others offer drop halves (section.js).
    const editing = Boolean(shared("wb.layout.edit"));
    const editButton = h_flex().id("edit-layout").h(26).px(8).gap(5).flex_none().items_center().rounded(6).text_size(12)
      .bg(editing ? t.accent : t.chrome).text_color(editing ? t.accent_foreground : t.muted)
      .hover(s => s.bg(editing ? t.accent : t.hover)).on_mouse_down("left", stop)
      .tooltip(editing ? "Done: stop moving blocks" : "Edit layout: drag blocks by their title to move them")
      .on_click(() => { setShared("wb.layout.drag", null); setShared("wb.layout.edit", !editing); })
      .child(svg("mods/wb-tabs/icons/square-pen.svg").size(14)).child(editing ? "Done" : "Edit layout");
    // Usage: Claude Code's /usage panel in the focused Claude terminal (as the mobile's Usage key);
    // a second click closes it with Esc. In a Codex terminal it types /status instead (limits, model,
    // tokens): a panel too, closed the same way.
    // Shown only while a Claude or Codex terminal has the focus.
    const fo = focused(), fp = panes().find(p => p.pane === fo?.pane);
    const usageCodex = Boolean(fo?.terminal && isCodex(fo.terminal, fp?.app ?? fo.app));
    const usageAt = fo?.terminal && (usageCodex || modelOf(fo.terminal, fp?.app ?? fo.app)) ? fo.terminal : null;
    const usageOpen = Boolean(usageAt && this.usageOn[usageAt]);
    const usageButton = h_flex().id("usage").h(26).px(8).flex_none().items_center().rounded(6).text_size(12).font_semibold()
      .border(1).border_color(t.accent).bg(usageOpen ? t.accent : t.chrome).text_color(usageOpen ? t.accent_foreground : t.accent)
      .hover(s => s.bg(usageOpen ? t.accent : t.hover)).on_mouse_down("left", stop)
      .tooltip(usageOpen ? `Close ${usageCodex ? "Codex's status" : "Claude's usage"} panel (Esc)` : usageCodex ? "Codex usage: /status in the focused terminal" : "Claude usage: /usage in the focused terminal")
      .on_click((_e, cx) => {
        const addr = usageAt, codex = usageCodex, open = this.usageOn[addr];
        this.usageOn[addr] = !open; cx.notify();
        cx.spawn(async (cx) => {
          try {
            // Typed key by key: a pasted "/usage" (hc send) reaches Claude as a prompt, not a command.
            for (const keys of open ? [["esc"]] : [[...(codex ? "/status" : "/usage")], ["enter"]]) {
              const r = await exec("hc", ["keys", addr, ...keys]);
              if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `hc exited ${r.code}`);
            }
          } catch (e) { this.usageOn[addr] = open; notify({ title: "Usage", body: String(e.message ?? e), level: "error" }); }
          cx.notify();
        });
        run("pane.focus", { terminal: addr });
      }).child("Usage");
    // The sidebar hidden (its header's button or Cmd+B): the same button here brings it back.
    const sidebar = find(root, (n) => n.id === "sidebar")?.node;
    const sidebarButton = h_flex().id("sidebar-show").size(26).flex_none().items_center().justify_center().rounded(6)
      .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop)
      .tooltip("Show sidebar (⌘B)")
      .on_click(() => {
        run("layout.show", { id: "sidebar" });
        if ((sidebar?.size?.px ?? Infinity) < 160) run("layout.resize", { id: "sidebar", px: shared("sidebar.width") ?? 268 });
      }).child(svg("mods/wb-chrome/sidebar.svg").size(15));
    // Tabs that don't fit: ‹ › page the strip by a few tabs (a tab cut by the edge counts as hidden).
    const GAP = 3, edges = []; let x = 0;
    for (const c of shown) { const w = this.tabW[c.id] ?? 120; edges.push([x, x + w]); x += w + GAP; }
    const overflow = this.stripW > 0 && shown.length > 1 && x - GAP > this.stripW + 1;
    const activeAt = shown.findIndex(c => c.active), revealKey = `${space?.id}|${shown[activeAt]?.id}|${shown.length}`;
    if (activeAt >= 0 && this.revealed !== revealKey) { this.revealed = revealKey; this.scroll.scroll_to_item(activeAt); }
    const page = (dir) => {
      const off = this.scroll.offset().x, end = off + this.stripW;
      let idx;
      if (dir > 0) { idx = edges.findIndex(([, r]) => r > end + 1); idx = idx < 0 ? shown.length - 1 : Math.min(shown.length - 1, idx + 2); }
      else { idx = -1; edges.forEach(([l], k) => { if (l < off - 1) idx = k; }); idx = Math.max(0, idx - 2); }
      this.scroll.scroll_to_item(idx);
    };
    const arrow = (dir) => div().id(dir > 0 ? "tabs-right" : "tabs-left").w(22).h(26).flex_none().flex().items_center().justify_center().rounded(6)
      .border(1).border_color(t.border).bg(t.raised).text_color(t.muted).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(dir > 0 ? "More tabs to the right" : "More tabs to the left")
      .on_mouse_down("left", stop).on_click((_e, cx) => { page(dir); cx.notify(); })
      .child(svg(`mods/wb-tabs/icons/chevron-${dir > 0 ? "right" : "left"}.svg`).size(13));
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .when(Boolean(sidebar?.hidden), el => el.child(sidebarButton))
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next") })
            .when(Boolean(branch), el => el.child(
              h_flex().id("tab-branch").h(26).px(8).gap(6).flex_none().items_center().rounded(7)
                .border(1).border_color(t.border).bg(t.raised).text_size(12).text_color(t.muted)
                .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                .on_mouse_down("left", stop)
                .tooltip(`Branch ${branch}${g.ahead || g.behind ? ` · ↑${g.ahead} ↓${g.behind}` : ""}${installed("wb-branch-picker") ? " — click to switch" : ""}`)
                .on_click(() => { if (installed("wb-branch-picker")) openOverlay({ mod: "wb-branch-picker", kind: "popup", width: 460, height: 560, props: { space: sid } }); })
                .child(svg("mods/wb-tabs/icons/git-branch.svg").size(13).text_color(t.muted))
                .child(div().max_w(180).truncate().text_color(t.foreground).child(branch))
                .when(Boolean(g.ahead || g.behind), el => el.child(
                  div().text_size(11).text_color(t.dim).child(`${g.ahead ? `↑${g.ahead}` : ""}${g.behind ? ` ↓${g.behind}` : ""}`))),
            ))
      .when(overflow, el => el.child(arrow(-1)))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scroll().track_scroll(this.scroll)
        .on_size_change((size, cx) => { const w = size.width / (settings().zoom || 1); if (Math.abs(this.stripW - w) > 0.5) { this.stripW = w; cx.notify(); } })
        .children(shown.map(item)))
      .when(overflow, el => el.child(arrow(1)))
      .when(Boolean(usageAt), el => el.child(usageButton))
      .child(button("tab-new", "+", () => openOverlay({ mod: "wb-new-menu", kind: "popup", width: 250, height: 512 })))
      .children(PANELS.flatMap(([mod, label, icon]) => {
        const block = body?.children?.find((c) => c.content?.mod === mod);
        return block ? [panelButton(block.id, label, icon)] : [];
      }))
      .child(div().w(1).h(16).mx(4).flex_none().bg(t.border))
      .child(editButton)
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/wb-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/wb-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/wb-tabs/win-close.svg").size(16) : svg("mods/wb-tabs/icons/close.svg").size(13), () => run("window.close"))));
  }
}
