// Which Claude model a terminal runs, as the mobile app tells it: `--model X` on the claude
// command line (the foreground process first, then how the terminal started), the herdr.model
// label, else Claude Code's default from ~/.claude/settings.json. "" when it isn't Claude.
import { terminals, readTextFile, home } from "herdr";

let fallback = "opus", asked = false;
function defaultModel() {
  if (!asked) {
    asked = true;
    readTextFile(`${home()}/.claude/settings.json`).then((s) => { try { const m = JSON.parse(s ?? "{}").model; if (m) fallback = String(m); } catch {} }, () => {});
  }
  return fallback;
}
const flag = (argv) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--model" && argv[i + 1]) return argv[i + 1];
    if (String(argv[i]).startsWith("--model=")) return argv[i].slice(8);
  }
  return null;
};
const isClaude = (argv) => argv.some((a) => /(^|\/)claude$/.test(String(a)) || /(^|[\s;])claude(\s|$)/.test(String(a)));

export function modelOf(address, app) {
  if (!address) return "";
  const t = terminals().find((x) => x.address === address);
  if (!t) return "";
  const fg = t.foreground?.argv ?? [], argv = t.argv ?? [];
  const claude = app === "claude-code" || t.report?.app === "claude-code" || isClaude(fg.length ? fg : argv);
  if (!claude) return "";
  return flag(fg) ?? flag(argv) ?? t.labels?.["herdr.model"] ?? defaultModel();
}
// Codex in this terminal: its own report, else the foreground process or what the terminal started with.
export function isCodex(address, app) {
  if (!address) return false;
  const t = terminals().find((x) => x.address === address);
  if (!t) return false;
  const fg = t.foreground?.argv ?? [], argv = t.argv ?? [];
  return app === "codex" || t.report?.app === "codex" || (fg.length ? fg : argv).some((a) => /(^|\/)codex$/.test(String(a)));
}
// A model's family: fable, opus, sonnet, haiku, other.
export function family(model) {
  const m = String(model || "").toLowerCase();
  return ["fable", "opus", "sonnet", "haiku"].find((f) => m.includes(f)) || (m ? "other" : "");
}
// Fable (amber) and Sonnet (teal) stand out, Opus is quieter (violet); the light theme gets deeper shades.
export function modelColors(dark) {
  return { fable: dark ? "#f0a020" : "#b86e00", sonnet: dark ? "#2ec4a6" : "#0b8a73", opus: dark ? "#a78bfa" : "#6d4fd8" };
}
// The families whose tabs and panes are highlighted in their color, and the text on their filled tag.
export const HIGHLIGHT = { fable: "#1a1205", sonnet: "#04201b" };
// Claude under sudo (the server's sclaude): the terminal's foreground process or what it started with says so.
// Its tabs and panes get a red "root" tag: what it does there, it does as the superuser.
export const ROOT = "#e5484d";
export function rootOf(address, app) {
  if (!modelOf(address, app)) return false;
  const t = terminals().find((x) => x.address === address);
  return [...(t?.foreground?.argv ?? []), ...(t?.argv ?? [])].some((a) => /(^|[\s\/;'"])(sclaude|sudo)(\s|$)/.test(String(a)));
}
