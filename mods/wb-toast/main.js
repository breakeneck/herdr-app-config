// How notifications look. Anything can post one with notify({ title, body,
// level, icon, action }); replace this mod to restyle them all. Click to
// run its action (e.g. go to the agent) and dismiss it.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, theme, agents, notify, checking } from "herdr";
import { agentInfo, usd } from "./agentinfo.js";

const DOT = { error: "blocked", warning: "working", success: "done", info: "accent" };

// The agent a toast is about: Herdr's agent toasts go there when clicked.
const agentOf = (p) => {
  const a = p.action?.args ?? {};
  const terminal = a.terminal ?? a.agent ?? null;
  return terminal ? agents().find((x) => x.address === terminal) ?? null : null;
};
const DAY = 24 * 3600 * 1000;
// What the agent is doing: its terminal title without the spinner glyphs.
export const task = (a) => (a?.pane_name || a?.title || "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
const say = (a) => a ? {
  head: `${a.space_name || "Проєкт"} · ${a.status === "blocked" ? "чекає на тебе" : "завершив"}`,
  line: task(a) || a.tab_name || a.program?.name || "",
} : null;

// Herdr's toast, except one about an agent that needs you (blocked) stays
// until it's clicked or the agent stops waiting (answered anywhere).
export default class Toast extends View {
  init(_props, cx) {
    const p = props() ?? {};
    const a = agentOf(p);
    if (a && !checking()) cx.spawn(async (cx) => { this.info = (await agentInfo([a]))[a.address]; cx.notify(); });
    this.sticky = agentOf(p)?.status === "blocked";
    if (this.sticky && !(p.timeout >= DAY) && !checking()) {
      // Repost it with a long timeout, then step aside.
      this.handedOff = true;
      notify({ title: p.title ?? "", body: p.body, level: p.level, icon: p.icon, action: p.action, timeout: DAY });
      closeOverlay(p.overlay);
    }
  }

  // Closed by its timeout while the agent still waits: show it again.
  close() {
    const p = props() ?? {};
    if (!this.sticky || this.handedOff || this.clicked || checking()) return;
    if (agentOf(p)?.status !== "blocked") return;
    notify({ title: p.title ?? "", body: p.body, level: p.level, icon: p.icon, action: p.action, timeout: DAY });
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    // Answered elsewhere (the tab, the bell): this one has nothing left to say.
    if (this.sticky && !this.handedOff && !this.gone && agentOf(p)?.status !== "blocked") {
      this.gone = true;
      closeOverlay(p.overlay);
    }
    const about = say(agentOf(p));
    if (about && this.info?.prompt) about.line = this.info.prompt;
    // As the Telegram notices: this request / the whole session.
    if (about && this.info?.total) about.head += ` · ${usd(this.info.req)} / ${usd(this.info.total)}`;
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const text = (value) => p.fitHeight
      ? div().child(value)
      : div().truncate().child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    return h_flex()
      .id("toast")
      .when(p.fitHeight, (el) => el.w_full().min_h(70).flex_none().py(12))
      .when(!p.fitHeight, (el) => el.size_full())
      .px(18)
      .gap(12)
      .items_center()
      .bg(t.popover)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        this.clicked = true;
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(p.icon ? image(p.icon).w(18).h(18).flex_none() : div().size(8).rounded(4).flex_none().bg(t[DOT[p.level] ?? "accent"]))
      .child(
        v_flex()
          .flex_1()
          .overflow_hidden()
          .child(text(login ? `${login[1]} needs a login: run` : about?.head ?? p.title ?? "").font_semibold().text_size(13).text_color(t.foreground))
          .when(!login && Boolean(about?.line || p.body), (el) => el.child(text(about?.line || p.body).text_size(12).text_color(t.muted)))
          .when(Boolean(login), (el) => el.child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(12).text_color(t.muted).child(command))
            .child(div().id("toast-login-copy").flex_none().px(6).py(3).rounded(4).bg(t.raised)
              .text_size(12).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = true; cx.notify(); })
              .child(this.copied ? "Copied" : "Copy")))),
      );
  }
}
