import { exec, panes, spaces } from "herdr";

// The last thing you asked an agent, from its Claude Code transcript on its
// machine (~/.claude*/projects/<folder>/<session>.jsonl): the session file
// written closest to when the agent's status changed. Null if not found.
const PY = String.raw`
import sys, os, re, json, glob
cwd, since = sys.argv[1], float(sys.argv[2] or 0) / 1000
home = os.path.expanduser("~")
slug = re.sub(r"[^A-Za-z0-9]", "-", cwd)
files = glob.glob(f"{home}/.claude*/projects/{slug}/*.jsonl")
if not files:
    files = [f for f in glob.glob(f"{home}/.claude*/projects/*/*.jsonl") if abs(os.path.getmtime(f) - since) < 600]
if not files: sys.exit(0)
f = min(files, key=lambda p: abs(os.path.getmtime(p) - since)) if since else max(files, key=os.path.getmtime)
with open(f, "rb") as h:
    h.seek(0, 2); n = h.tell(); h.seek(max(0, n - 1500000)); lines = h.read().decode("utf-8", "replace").splitlines()
for l in reversed(lines):
    try: o = json.loads(l)
    except Exception: continue
    if o.get("type") != "user" or o.get("isMeta") or o.get("isSidechain"): continue
    c = o.get("message", {}).get("content")
    if isinstance(c, list):
        c = " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
    c = (c or "").strip()
    if not c or c.startswith("<") or c.startswith("[Request interrupted"): continue
    print(" ".join(c.split())[:200]); break
`;

const cache = new Map();

export function lastPrompt(a) {
  const key = `${a.address}@${a.since ?? ""}`;
  if (cache.has(key)) return cache.get(key);
  const cwd = panes().find((p) => p.pane === a.pane)?.cwd;
  const on = spaces().find((s) => s.id === a.space)?.machine ?? null;
  const job = !cwd ? Promise.resolve(null)
    : exec("python3", ["-c", PY, cwd, String(a.since ?? 0)], { on, timeout: 8000 })
        .then((r) => r.stdout.trim() || null).catch(() => null);
  const entry = { value: undefined, job };
  job.then((v) => { entry.value = v; });
  cache.set(key, entry);
  return entry;
}
