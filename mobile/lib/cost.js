// What a Claude Code session has cost, and what you last asked it. Spec: ../specs/agent-costs.md
// (the desktop's mods/wb-*/agentinfo.js does the same in Python; keep them in step).
//
// The session is the one the terminal's own process runs: Claude Code keeps
// ~/.claude*/sessions/<pid>.json with its sessionId; the transcript is
// ~/.claude*/projects/*/<sessionId>.jsonl (+ <sessionId>/subagents/*.jsonl).
// Prices: list API prices per model (the table the Telegram notices use).
// One reply is several rows with the same message id, each repeating its usage:
// every message counts once.
const fs = require('fs');
const path = require('path');
const os = require('os');

const TIERS = {
  t2: [2, 10, 2.5, 4, 0.2], t3: [3, 15, 3.75, 6, 0.3], t5: [5, 25, 6.25, 10, 0.5], t15: [15, 75, 18.75, 30, 1.5],
  t10: [10, 50, 12.5, 20, 1], t10r: [10, 50, 12.5, 20, 0.25], t4: [4, 20, 5, 8, 0.2],
  h35: [0.8, 4, 1, 1.6, 0.08], h45: [1, 5, 1.25, 2, 0.1], h55: [0.1, 0.5, 0.125, 0.2, 0.01],
};
const MODEL = {
  'claude-opus-5-5': 't4', 'claude-opus-5': 't5', 'claude-opus-4-8': 't5', 'claude-opus-4-7': 't5', 'claude-opus-4-6': 't5',
  'claude-opus-4-5': 't5', 'claude-opus-4-1': 't15', 'claude-opus-4-0': 't15', 'claude-sonnet-5-5': 't2', 'claude-sonnet-5': 't2',
  'claude-sonnet-4-6': 't3', 'claude-sonnet-4-5': 't3', 'claude-sonnet-4-0': 't3', 'claude-fable-5-1': 't10r', 'claude-fable-5': 't10',
  'claude-mythos-5': 't10', 'claude-haiku-5-5': 'h55', 'claude-haiku-4-5': 'h45', 'claude-3-5-haiku': 'h35', qwen: 't2',
};
function tier(model) {
  const m = String(model || '').toLowerCase().split('/').pop();
  let best = null;
  for (const p of Object.keys(MODEL)) if (m.startsWith(p) && (!best || p.length > best.length)) best = p;
  return TIERS[best ? MODEL[best] : 't5'];
}
function price(u, model) {
  const [ti, to, cw5, cw1, cr] = tier(model);
  const ccw = u.cache_creation_input_tokens || 0, cc = u.cache_creation || {};
  const h1 = cc.ephemeral_1h_input_tokens || 0;
  const c5 = ccw >= h1 ? ccw - h1 : cc.ephemeral_5m_input_tokens || 0;
  const web = ((u.server_tool_use || {}).web_search_requests || 0) * 0.01;
  return ((u.input_tokens || 0) * ti + (u.output_tokens || 0) * to + c5 * cw5 + h1 * cw1 + (u.cache_read_input_tokens || 0) * cr) / 1e6 + web;
}

const HOME = os.homedir();
const configDirs = () => fs.readdirSync(HOME).filter((n) => /^\.claude/.test(n)).map((n) => path.join(HOME, n));

// The transcript file of the session process `pid` runs: a path, "" (a new session, nothing written yet),
// or null (no session file: not Claude, or an older Claude Code).
function transcriptOf(pid) {
  for (const d of configDirs()) {
    let sid;
    try { sid = JSON.parse(fs.readFileSync(path.join(d, 'sessions', `${pid}.json`), 'utf8')).sessionId; } catch { continue; }
    if (!sid) continue;
    let dirs = [];
    try { dirs = fs.readdirSync(path.join(d, 'projects')); } catch {}
    for (const p of dirs) {
      const f = path.join(d, 'projects', p, `${sid}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
    return '';
  }
  return null;
}

function rows(f, fn) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"') && !line.includes('"user"')) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    fn(o);
  }
}

function scan(f) {
  let total = 0, req = 0, prompt = null;
  const seen = new Set();
  rows(f, (o) => {
    if (o.type === 'assistant') {
      const m = o.message || {};
      if (m.id) { if (seen.has(m.id)) return; seen.add(m.id); }
      if (m.usage && typeof m.usage === 'object') { const c = price(m.usage, m.model); total += c; req += c; }
    } else if (o.type === 'user' && !o.isMeta && !o.isSidechain) {
      let c = (o.message || {}).content;
      if (Array.isArray(c)) c = c.filter((x) => x && x.type === 'text').map((x) => x.text || '').join(' ');
      c = String(c || '').trim();
      if (!c || c.startsWith('<') || c.startsWith('[Request interrupted') || c.includes('<task-notification>')) return;
      if (c.startsWith('This session is being continued')) return; // a compaction summary, not you
      prompt = c.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).join(' ').slice(0, 200); req = 0;
    }
  });
  let subs = [];
  try { subs = fs.readdirSync(f.slice(0, -6) + '/subagents').filter((n) => n.endsWith('.jsonl')); } catch {}
  for (const n of subs) {
    const ids = new Set();
    rows(path.join(f.slice(0, -6), 'subagents', n), (o) => {
      const m = o.message || {};
      if (o.type !== 'assistant' || !m.usage) return;
      if (m.id) { if (ids.has(m.id)) return; ids.add(m.id); }
      total += price(m.usage, m.model);
    });
  }
  return { prompt, req: Math.round(req * 1e4) / 1e4, total: Math.round(total * 1e4) / 1e4 };
}

// pid -> { prompt, req, total } or null; transcripts are re-read only when they changed.
const cache = new Map(); // file -> { key, info }
function sessionCost(pid) {
  if (!pid) return null;
  const f = transcriptOf(pid);
  if (f === null) return null;
  if (f === '') return { prompt: null, req: 0, total: 0 };
  let key = '';
  try {
    const st = fs.statSync(f);
    key = `${st.size}:${st.mtimeMs}`;
    const sub = f.slice(0, -6) + '/subagents';
    if (fs.existsSync(sub)) key += ':' + fs.statSync(sub).mtimeMs;
  } catch { return null; }
  const hit = cache.get(f);
  if (hit && hit.key === key) return hit.info;
  const info = scan(f);
  cache.set(f, { key, info });
  return info;
}

// "$22": a session total, rounded to whole dollars. "$0.71": a request.
const usdWhole = (c) => (c ? `$${Math.round(c)}` : '');
module.exports = { sessionCost, usdWhole };
