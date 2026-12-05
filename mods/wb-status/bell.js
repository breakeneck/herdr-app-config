import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, openOverlay } from "herdr";

// The bell in the status bar; its drop-up list is the wb-bell mod.

export const unread = () => agents()
  .filter((a) => a.status === "done" || a.status === "blocked")
  .sort((a, b) => (b.status === "blocked") - (a.status === "blocked") || b.seq - a.seq);

const ROW = 46;

// The bell for a status bar: count badge, red if anyone is blocked.
export function bellButton(t) {
  const list = unread();
  const blocked = list.some((a) => a.status === "blocked");
  const color = list.length ? (blocked ? t.blocked : t.done) : t.dim;
  return h_flex().id("wb-bell").gap(5).items_center().px(6).h(20).rounded(4).cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .tooltip(list.length ? `Сповіщення: ${list.length}` : "Немає нових сповіщень")
    .on_click((_e, cx) => {
      cx.stop_propagation();
      const n = Math.max(1, list.length);
      openBell(n);
    })
    .child(svg("mods/wb-status/bell.svg").size(13).text_color(color))
    .when(list.length > 0, (el) => el.child(
      div().min_w(16).h(15).px(4).rounded(8).bg(color).text_color(t.background)
        .text_size(10.5).font_semibold().flex().items_center().justify_center().child(String(list.length))));
}

function openBell(n) {
  openOverlay({ mod: "wb-bell", kind: "popup", width: 360, height: Math.min(8, n) * ROW + 40 });
}

