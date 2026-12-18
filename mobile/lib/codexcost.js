// What a Codex session has cost at API prices, and what you last asked it: the Codex twin of cost.js.
//
// Codex writes one rollout file per thread: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl.
// Its first row (session_meta) has the thread id, the session id (the root thread's id: helper threads of a
// session, such as subagents and the approval reviewer, carry their root's) and the folder. Each model
// reply is a `token_usage_record` row with its model and token counts; a session costs the sum over all of
// its threads' files. What you typed is an `item_completed` row with a `UserMessage` item.
//
// Which session a terminal's codex process runs: the rollout file it holds open (/proc/<pid>/fd) when it
// does; else the root thread made in that process's folder after the process started (and before the next
// codex process started in the same folder), the most recently written one.
//
// Prices: USD per million tokens [input, cached input, cache write, output]. They are from price lists
// published by others, not from OpenAI's own page: check them when a model is added. A model not in the
// table (codex-auto-review) counts at the `sol` rate.
const fs = require('fs');
const path = require('path');
const os = require('os');

const RATES = { astra: [8, 0.4, 10, 40], sol: [2, 0.1, 2.5, 10], terra: [1, 0.05, 1.25, 5], luna: [0.1, 0.01, 0.125, 0.5] };
function rate(model) {
  const m = String(model || '').toLowerCase();
  for (const k of Object.keys(RATES)) if (m.includes(k)) return RATES[k];
  return RATES.sol;
}
// input_tokens includes the cached and the cache-write tokens; output_tokens includes reasoning.
function price(u, model) {
  const [ri, rc, rw, ro] = rate(model);
  const cached = u.cached_input_tokens || 0, cw = u.cache_write_input_tokens || 0;
  const fresh = Math.max(0, (u.input_tokens || 0) - cached - cw);
  return (fresh * ri + cached * rc + cw * rw + (u.output_tokens || 0) * ro) / 1e6;
}

const ROOT = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');

// Every rollout file written on or after the day `sinceMs` falls on (UTC, one day of slack for time zones).
function rollouts(sinceMs) {
  const d = new Date(sinceMs - 864e5), min = d.getUTCFullYear() * 1e4 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  const ls = (p) => { try { return fs.readdirSync(p); } catch { return []; } };
  const out = [];
  for (const y of ls(ROOT)) for (const m of ls(path.join(ROOT, y))) for (const day of ls(path.join(ROOT, y, m))) {
    if (+y * 1e4 + +m * 100 + +day < min) continue;
    for (const n of ls(path.join(ROOT, y, m, day))) if (n.startsWith('rollout-') && n.endsWith('.jsonl')) out.push(path.join(ROOT, y, m, day, n));
  }
  return out;
}

// A rollout's head: { id, session, parent, cwd, born } (never changes once written, so read once).
const metas = new Map();
function meta(f) {
  if (metas.has(f)) return metas.get(f);
  let head = '';
  try { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(4096); head = b.toString('utf8', 0, fs.readSync(fd, b, 0, 4096, 0)); fs.closeSync(fd); } catch { return null; }
  const pick = (k) => { const m = head.match(new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.)*)"`)); if (!m) return ''; try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; } };
  const id = pick('id');
  if (!id || !head.includes('"session_meta"')) return null; // not written yet: ask again next time
  const m = { id, session: pick('session_id') || id, parent: pick('parent_thread_id'), cwd: pick('cwd'), born: Date.parse(pick('timestamp')) || 0 };
  metas.set(f, m);
  return m;
}

// One file's replies and prompts, re-read only when it changed.
const scans = new Map(); // file -> { key, rows: [{ ms, cost, id }], prompts: [{ ms, text }] }
function scan(f) {
  let key;
  try { const st = fs.statSync(f); key = `${st.size}:${st.mtimeMs}`; } catch { return null; }
  const hit = scans.get(f);
  if (hit && hit.key === key) return hit;
  const rows = [], prompts = [];
  let text = '';
  try { text = fs.readFileSync(f, 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    const usage = line.includes('"token_usage_record"'), user = line.includes('"UserMessage"');
    if (!usage && !user) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const p = o.payload || {}, ms = Date.parse(o.timestamp) || 0;
    if (o.type === 'token_usage_record' && p.usage) rows.push({ ms, cost: price(p.usage, p.model), id: p.response_id || '' });
    else if (o.type === 'event_msg' && p.type === 'item_completed' && p.item && p.item.type === 'UserMessage') {
      const t = (p.item.content || []).filter((x) => x && x.type === 'text').map((x) => x.text || '').join(' ').split(/\s+/).filter(Boolean).join(' ');
      if (t) prompts.push({ ms, text: t.slice(0, 200) });
    }
  }
  const r = { key, rows, prompts };
  scans.set(f, r);
  return r;
}

const startMs = (pid) => { try { return fs.statSync(`/proc/${pid}`).ctimeMs; } catch { return 0; } };
const cwdOf = (pid) => { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return ''; } };
function openRollout(pid) {
  let fds = [];
  try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch {}
  for (const n of fds) { try { const l = fs.readlinkSync(`/proc/${pid}/fd/${n}`); if (l.startsWith(ROOT) && l.endsWith('.jsonl')) return l; } catch {} }
  return '';
}

// pid -> { prompt, req, total } or null. `others`: the pids of every codex process (to tell two in one folder apart).
function codexCost(pid, others = []) {
  if (!pid) return null;
  const began = startMs(pid); if (!began) return null;
  const files = rollouts(began), cwd = cwdOf(pid);
  let root = meta(openRollout(pid) || '');
  if (root && root.parent) root = files.map(meta).find((m) => m && m.id === root.session) || root;
  if (!root) {
    // The next codex process started in the same folder: its threads are not ours.
    const next = others.filter((p) => p !== pid && cwdOf(p) === cwd).map(startMs).filter((t) => t > began).sort((a, b) => a - b)[0] || Infinity;
    let best = null, bestAt = 0;
    for (const f of files) {
      const m = meta(f);
      if (!m || m.parent || m.session !== m.id || m.cwd !== cwd || m.born < began - 5000 || m.born >= next) continue;
      let at = 0; try { at = fs.statSync(f).mtimeMs; } catch {}
      if (at > bestAt) { best = m; bestAt = at; }
    }
    root = best;
  }
  if (!root) return { prompt: null, req: 0, total: 0 }; // a new session, nothing written yet
  let total = 0, req = 0, prompt = null, asked = 0;
  const parts = [];
  for (const f of files) { const m = meta(f); if (m && m.session === root.session) { const s = scan(f); if (s) parts.push({ m, s }); } }
  for (const { m, s } of parts) if (m.id === root.id) for (const p of s.prompts) if (p.ms >= asked) { asked = p.ms; prompt = p.text; }
  const seen = new Set();
  for (const { s } of parts) for (const r of s.rows) {
    if (r.id) { if (seen.has(r.id)) continue; seen.add(r.id); }
    total += r.cost; if (r.ms >= asked) req += r.cost;
  }
  return { prompt, req: Math.round(req * 1e4) / 1e4, total: Math.round(total * 1e4) / 1e4 };
}

module.exports = { codexCost };
