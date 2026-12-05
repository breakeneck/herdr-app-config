# Agent costs and last request

Each Claude Code session shows what it has cost so far, and notices about an agent say
which project it is, what you last asked it and what that request cost. Same numbers
everywhere, matching the Telegram notices' prices.

## What you see

- **Tabs** (desktop tab bar, mobile wide tab pills): after the name, the session's total,
  rounded to whole dollars: `Claude · Opus $22`. Hidden when nothing was spent (mobile: under $0.50).
  "Claude Code" is shortened to "Claude" in tab names.
- **Notices** (desktop toast, desktop bell list): first line `project · завершив | чекає на тебе ·
  $0.71 / $20` (this request / whole session), second line the last thing you asked the agent.
- **Mobile phone**: each agent row shows `$7` after the model tag, and the last request as its
  second line; the terminal screen's title shows the total too.

## Rules

- **Which session.** The terminal's foreground pid → `~/.claude*/sessions/<pid>.json` →
  `sessionId` → `~/.claude*/projects/*/<sessionId>.jsonl` (all config dirs: home, corp, local).
  A session file without a transcript is a new session: $0, no request. Without a session file
  (an older Claude Code), fall back to the transcript in the terminal's folder written closest to
  the agent's last status change.
- **Cost.** Sum over assistant rows of `usage` × list API price of `message.model`:
  input, output, cache write 5 m, cache write 1 h, cache read (USD per million tokens), plus
  $0.01 per web search. Price table: the one in `claude-notify.py` on `server`
  (`~/.local/lib/claude-notify.py`); unknown models price as Opus 4.x ($5/$25).
- **Count each message once.** One reply is several rows (one per content block) with the same
  `message.id`, each repeating the full usage. Skipping repeats roughly halves the naive sum.
- **Subagents** (`<sessionId>/subagents/*.jsonl`) add to the session total, deduplicated the same way.
- **This request** = cost since the last real user prompt.
- **Last request** = the last `user` row that is not meta or sidechain, not a tool result, not a
  `<command…>` / `<task-notification>` / `[Request interrupted…]`, and not a compaction summary
  ("This session is being continued…"). Tags stripped, whitespace collapsed, 200 chars.
- **Refresh.** Desktop: the shown space's sessions every 45 s and on switching space; notices
  look up once when shown. Mobile: every 45 s while someone is connected, and at once for a new
  viewer; a transcript is re-read only when its size or mtime changed.

## Edge cases

- A fresh session showed a neighbour's total when matched by folder: match by pid.
- Totals were ~2× too high before deduplicating by message id. The Telegram script
  (`claude-notify.py`) still sums every row, so its numbers are higher.
- Several agents in one folder: only the pid match tells them apart.

## Status

| Platform | Where |
|---|---|
| desktop | `mods/wb-*/agentinfo.js` (one copy each in wb-bell, wb-toast, wb-tabs; keep them the same), tab bar `mods/wb-tabs/main.js`, toast `mods/wb-toast/main.js`, bell `mods/wb-bell/main.js` |
| mobile | `mobile/lib/cost.js`, state fields `cost`, `req`, `ask` in `server.js`, UI `public/app.js` (`costTag`), `public/wide.js` |
| telegram | `server:~/.local/lib/claude-notify.py`: not deduplicated yet |
