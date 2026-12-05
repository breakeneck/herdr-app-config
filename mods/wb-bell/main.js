import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, theme, run, props, closeOverlay } from "herdr";
import { agentInfo, usd } from "./agentinfo.js";

// Notifications bell: the agents that finished while you weren't looking
// (done, the blue dots in Spaces) and the ones waiting for you (blocked).
// It is derived from live agent statuses, so an item goes away by itself
// once it's read: a clicked toast, a clicked tab, or a click here.

export const unread = () => agents()
  .filter((a) => a.status === "done" || a.status === "blocked")
  .sort((a, b) => (b.status === "blocked") - (a.status === "blocked") || b.seq - a.seq);

const ago = (ms) => {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "щойно";
  if (s < 3600) return `${Math.floor(s / 60)} хв`;
  if (s < 86400) return `${Math.floor(s / 3600)} год`;
  return `${Math.floor(s / 86400)} д`;
};

const ROW = 46;

export default class Bell extends View {
  init(_props, cx) {
    // Look up what was last asked of each agent, then redraw with it.
    cx.spawn(async (cx) => {
      this.info = await agentInfo(unread());
      cx.notify();
    });
  }

  render() {
    const t = theme();
    const list = unread();
    const close = () => closeOverlay(props()?.overlay);
    return v_flex().size_full().bg(t.popover).text_size(12.5)
      .child(h_flex().h(32).px(12).items_center().justify_between().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_color(t.foreground).child("Сповіщення"))
        .child(div().text_color(t.dim).text_size(11.5).child(list.length ? `${list.length} непрочитаних` : "")))
      .child(v_flex().id("wb-bell-list").flex_1().overflow_y_scrollbar()
        .when(list.length === 0, (el) => el.child(div().p(14).text_color(t.dim).child("Усе прочитано")))
        .children(list.map((a) => {
          const blocked = a.status === "blocked";
          const info = this.info?.[a.address];
          const job = info?.prompt || (a.pane_name || a.title || "").replace(/^[^\p{L}\p{N}]+/u, "").trim() || a.tab_name || `таб ${a.tab_index + 1}`;
          return h_flex().id(`bell-${a.address}`).h(ROW).px(12).gap(10).items_center().cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click(() => { close(); run("agent.focus", { terminal: a.address }); })
            .child(div().size(8).rounded(4).flex_none().bg(blocked ? t.blocked : t.done))
            .child(v_flex().flex_1().min_w(0)
              .child(h_flex().gap(6).min_w(0)
                .child(div().truncate().font_semibold().text_color(t.foreground).child(a.space_name || "Проєкт"))
                .child(div().flex_none().text_size(11.5).text_color(blocked ? t.blocked : t.muted).child(blocked ? "чекає на тебе" : "завершив")))
              .child(div().truncate().text_size(11.5).text_color(t.muted).child(job)))
            .child(v_flex().flex_none().items_end().gap(2).text_size(11).text_color(t.dim)
              .child(ago(a.since))
              .when(Boolean(info?.total), (el) => el.child(div().tooltip("Цей запит / вся сесія").child(`${usd(info.req)} / ${usd(info.total)}`))));
        })));
  }
}
