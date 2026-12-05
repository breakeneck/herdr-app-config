import { exec, panes, spaces, terminals } from "herdr";

// What an agent was last asked and what it cost, from its Claude Code
// transcript on its machine. The session is the one its own process runs:
// Claude Code keeps ~/.claude*/sessions/<pid>.json with its sessionId, and
// the terminal knows the foreground pid. Only without that (an older Claude):
// the transcript in its folder written closest to the last status change.
// Prices: list API prices per model, the table claude-notify.py (the
// Telegram notices) uses, so the numbers match. One call per machine.
// Copied in wb-bell, wb-toast and wb-tabs: keep the copies the same.
const PY = String.raw`
import sys, os, re, json, glob
TIERS = {"t2":(2,10,2.5,4,0.2),"t3":(3,15,3.75,6,0.3),"t5":(5,25,6.25,10,0.5),"t15":(15,75,18.75,30,1.5),
  "t10":(10,50,12.5,20,1),"t10r":(10,50,12.5,20,0.25),"t4":(4,20,5,8,0.2),
  "h35":(0.8,4,1,1.6,0.08),"h45":(1,5,1.25,2,0.1),"h55":(0.1,0.5,0.125,0.2,0.01)}
MODEL = {"claude-opus-5-5":"t4","claude-opus-5":"t5","claude-opus-4-8":"t5","claude-opus-4-7":"t5","claude-opus-4-6":"t5",
  "claude-opus-4-5":"t5","claude-opus-4-1":"t15","claude-opus-4-0":"t15","claude-sonnet-5-5":"t2","claude-sonnet-5":"t2",
  "claude-sonnet-4-6":"t3","claude-sonnet-4-5":"t3","claude-sonnet-4-0":"t3","claude-fable-5-1":"t10r","claude-fable-5":"t10",
  "claude-mythos-5":"t10","claude-haiku-5-5":"h55","claude-haiku-4-5":"h45","claude-3-5-haiku":"h35","qwen":"t2"}
def tier(m):
    m = (m or "").lower().split("/")[-1]
    best = max((p for p in MODEL if m.startswith(p)), key=len, default=None)
    return TIERS[MODEL[best] if best else "t5"]
def cost(u, model):
    ti, to, cw5, cw1, cr = tier(model)
    ccw = u.get("cache_creation_input_tokens", 0); cc = u.get("cache_creation") or {}
    h1 = cc.get("ephemeral_1h_input_tokens", 0); c5 = ccw - h1 if ccw >= h1 else cc.get("ephemeral_5m_input_tokens", 0)
    web = (u.get("server_tool_use") or {}).get("web_search_requests", 0) * 0.01
    return (u.get("input_tokens", 0)*ti + u.get("output_tokens", 0)*to + c5*cw5 + h1*cw1 + u.get("cache_read_input_tokens", 0)*cr) / 1e6 + web
home = os.path.expanduser("~")
def pick(cwd, since):
    slug = re.sub(r"[^A-Za-z0-9]", "-", cwd or "")
    files = glob.glob(f"{home}/.claude*/projects/{slug}/*.jsonl") if cwd else []
    if not files and since:
        files = [f for f in glob.glob(f"{home}/.claude*/projects/*/*.jsonl") if abs(os.path.getmtime(f) - since) < 600]
    if not files: return None
    return min(files, key=lambda p: abs(os.path.getmtime(p) - since)) if since else max(files, key=os.path.getmtime)
def by_pid(pid):
    for sf in glob.glob(f"{home}/.claude*/sessions/{int(pid)}.json"):
        try: sid = json.load(open(sf)).get("sessionId")
        except Exception: continue
        if not sid: continue
        found = glob.glob(f"{os.path.dirname(os.path.dirname(sf))}/projects/*/{sid}.jsonl")
        return found[0] if found else ""   # "": a new session, nothing written yet
    return None
# One reply is written as several rows (one per content block) with the same
# message id, each repeating its usage: count every message once.
def scan(f):
    total = req = 0.0; prompt = None; seen = set()
    for line in open(f, encoding="utf-8", errors="replace"):
        if '"usage"' not in line and '"user"' not in line: continue
        try: o = json.loads(line)
        except Exception: continue
        t = o.get("type")
        if t == "assistant":
            m = o.get("message") or {}; u = m.get("usage")
            if m.get("id") in seen: continue
            if m.get("id"): seen.add(m["id"])
            if isinstance(u, dict): c = cost(u, m.get("model")); total += c; req += c
        elif t == "user" and not o.get("isMeta") and not o.get("isSidechain"):
            c = (o.get("message") or {}).get("content")
            if isinstance(c, list): c = " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
            c = (c or "").strip()
            if not c or c.startswith("<") or c.startswith("[Request interrupted") or "<task-notification>" in c: continue
            if c.startswith("This session is being continued"): continue   # a compaction summary, not you
            c = re.sub(r"<[^>]+>", " ", c)
            prompt = " ".join(c.split())[:200]; req = 0.0
    for s in glob.glob(f[:-6] + "/subagents/*.jsonl"):
        sub = set()
        for line in open(s, encoding="utf-8", errors="replace"):
            if '"usage"' not in line: continue
            try: o = json.loads(line)
            except Exception: continue
            m = o.get("message") or {}
            if m.get("id") in sub: continue
            if m.get("id"): sub.add(m["id"])
            if o.get("type") == "assistant" and isinstance(m.get("usage"), dict): total += cost(m["usage"], m.get("model"))
    return {"prompt": prompt, "req": round(req, 4), "total": round(total, 4)}
out = {}
for q in json.loads(sys.argv[1]):
    try:
        f = by_pid(q["pid"]) if q.get("pid") else None
        if f is None: f = pick(q.get("cwd"), (q.get("since") or 0) / 1000)
        if f == "": out[q["k"]] = {"prompt": None, "req": 0, "total": 0}
        elif f: out[q["k"]] = scan(f)
    except Exception: pass
print(json.dumps(out))
`;

const cache = new Map(); // address@since -> { prompt, req, total } (a finished agent doesn't change)

// { address: { prompt, req, total } } for these agents; fresh: skip the cache (working agents).
export async function agentInfo(list, fresh = false) {
  const out = {}, byMachine = new Map();
  for (const a of list) {
    const key = `${a.address}@${a.since ?? ""}`;
    if (!fresh && cache.has(key)) { out[a.address] = cache.get(key); continue; }
    const on = spaces().find((s) => s.id === a.space)?.machine ?? null;
    const cwd = panes().find((p) => p.pane === a.pane)?.cwd ?? null;
    const pid = terminals().find((t) => t.address === a.address)?.foreground?.pid ?? null;
    if (!byMachine.has(on)) byMachine.set(on, []);
    byMachine.get(on).push({ k: a.address, key, cwd, pid, since: a.since ?? 0 });
  }
  await Promise.all([...byMachine].map(async ([on, qs]) => {
    try {
      const r = await exec("python3", ["-c", PY, JSON.stringify(qs.map(({ k, cwd, pid, since }) => ({ k, cwd, pid, since })))], { on, timeout: 20000 });
      const got = JSON.parse(r.stdout.trim() || "{}");
      for (const q of qs) if (got[q.k]) { out[q.k] = got[q.k]; cache.set(q.key, got[q.k]); }
    } catch { /* unreachable machine or no python: nothing to add */ }
  }));
  return out;
}

export const usd = (c) => c == null ? "" : c >= 10 ? `$${Math.round(c)}` : c >= 1 ? `$${c.toFixed(1)}` : `$${c.toFixed(2)}`;
export const usdWhole = (c) => c == null ? "" : `$${Math.round(c)}`;
