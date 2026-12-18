'use strict';
// Tasks for a repo, as the desktop's wb-tasks shows them: the repo's source (shared "wb.tasks.sources"
// mirrored into workbench.json) is Jira (the project's board by its columns, or "Mine": my open issues by
// board column; a scrum board also gets its backlog) or
// a Trello board (its lists and cards). Tokens come from secrets.json.

const MINE_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY Rank ASC';
// The board's own issues (Done only from the last 14 days, as a kanban board shows them); a scrum board: its open sprints.
const boardJql = (type) => type === 'scrum' ? 'sprint in openSprints() ORDER BY Rank ASC'
  : 'statusCategory != Done OR statusCategoryChangedDate >= -14d ORDER BY Rank ASC';
const backlogJql = (project) => `project = "${project}" AND sprint is EMPTY AND statusCategory != Done ORDER BY rank ASC`;
const TRELLO = 'https://api.trello.com/1';
const qs = (o) => Object.entries(o).filter(([, v]) => v != null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

function make(conf) {
  const accounts = () => (conf.wb().tasks || {}).accounts || {};
  const jiraAcc = (id) => (accounts().jira || []).find((a) => a.id === id) || null;
  const trelloAcc = (id) => (accounts().trello || []).find((a) => a.id === id) || null;
  function source(repoKey) {
    const s = (((conf.wb().tasks || {}).sources) || {})[repoKey] || { kind: 'none' };
    if (s.kind === 'jira' && !jiraAcc(s.account)) return { kind: 'none' };
    if (s.kind === 'trello' && !trelloAcc(s.account)) return { kind: 'none' };
    return s;
  }
  function setSource(repoKey, next) {
    const wb = conf.wb(), tasks = wb.tasks || {};
    conf.setWb({ tasks: { ...tasks, sources: { ...(tasks.sources || {}), [repoKey]: next } } });
  }

  // ---- Jira ----
  function jiraCreds(acc) {
    const token = conf.secret('jira', acc.id) || conf.secret('jira', acc.email);
    if (!token) throw new Error(`No Jira token for ${acc.email} on this server (run the desktop sync)`);
    return { base: acc.base || acc.site, auth: 'Basic ' + Buffer.from(`${acc.email}:${token}`).toString('base64') };
  }
  async function jira(c, p, body) {
    const r = await fetch(c.base + p, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(30000),
      headers: { Authorization: c.auth, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw Object.assign(new Error(`Jira ${r.status}: ${(await r.text()).slice(0, 200)}`), { status: r.status });
    return r.status === 204 ? null : r.json();
  }
  // A project's boards; the one that belongs to the project (its location) wins over one that merely shows it.
  const projectBoards = async (c, project) => (await jira(c, `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(project)}&maxResults=50`)).values || [];
  const pickBoard = (list, project) => list.find((b) => b.location && b.location.projectKey === project) || list[0] || null;
  const boards = new Map(); // base|project|board -> { columns, estimate }, for 10 minutes
  // A board's columns in board order and its estimation field; without a board id, the project's own board.
  async function boardConfig(c, project, boardId) {
    const k = c.base + '|' + project + '|' + (boardId || ''), hit = boards.get(k);
    if (hit && Date.now() - hit.at < 600000) return hit.cfg;
    let cfg = null;
    try {
      const board = boardId ? { id: boardId } : pickBoard(await projectBoards(c, project), project);
      if (board) {
        const x = await jira(c, `/rest/agile/1.0/board/${board.id}/configuration`);
        cfg = { columns: ((x.columnConfig || {}).columns || []).map((col) => ({ name: col.name, statuses: (col.statuses || []).map((s) => String(s.id)) })),
          estimate: x.estimation && x.estimation.type === 'field' ? (x.estimation.field || {}).fieldId || null : null };
      }
    } catch {}
    boards.set(k, { cfg, at: Date.now() });
    return cfg;
  }
  function estimateText(fields, field) {
    const v = field ? (fields || {})[field] : null;
    if (v == null || v === '') return null;
    if (field === 'timeoriginalestimate' || field === 'timeestimate') { const h = Number(v) / 3600; return h >= 8 && h % 8 === 0 ? `${h / 8}d` : `${+h.toFixed(1)}h`; }
    if (typeof v === 'number') return `${+v.toFixed(1)} SP`;
    return String(v.value ?? v.name ?? v);
  }
  const slim = (i, est) => ({ id: i.key, key: i.key, title: i.fields.summary, status: (i.fields.status || {}).name || '', statusId: String((i.fields.status || {}).id || ''),
    cat: ((i.fields.status || {}).statusCategory || {}).key || '', type: (i.fields.issuetype || {}).name || '', project: (i.fields.project || {}).key || '', estimate: estimateText(i.fields, est) });

  // The account's saved board (desktop ⚙: project, board, show), else the project's own; null without a project.
  const soleProject = new Map(); // base -> the site's only project key ('' when it has several)
  async function accBoard(c, acc) {
    // No project saved: a site with exactly one project means that one (as the desktop).
    if (!acc.project) {
      if (!soleProject.has(c.base)) {
        const { values = [] } = await jira(c, '/rest/api/3/project/search?maxResults=2').catch(() => ({}));
        soleProject.set(c.base, values.length === 1 ? values[0].key : '');
      }
      acc = { ...acc, project: soleProject.get(c.base) };
      if (!acc.project) return null;
    }
    if (acc.board && acc.board.id) return { ...acc.board, project: acc.project };
    const b = pickBoard(await projectBoards(c, acc.project).catch(() => []), acc.project);
    return b ? { id: b.id, name: b.name, type: b.type, project: acc.project } : null;
  }
  // As the desktop's wb-tasks: the board by its columns unless "Mine" (here, or the account's show: "mine").
  async function jiraList(acc, mine) {
    const c = jiraCreds(acc), board = await accBoard(c, acc);
    if (board && !acc.project) acc = { ...acc, project: board.project };
    if (board && !mine && acc.show !== 'mine') return jiraBoard(acc, c, board);
    const r = await jiraMine(acc, c, board);
    return { ...r, canBoard: Boolean(board) };
  }
  async function jiraBoard(acc, c, board) {
    const fields = ['summary', 'status', 'issuetype', 'labels', 'project'];
    const cfg = await boardConfig(c, acc.project, board.id), est = cfg && cfg.estimate;
    const f = [...fields, ...(est ? [est] : [])].join(',');
    const backlogP = board.type === 'scrum'
      ? jira(c, '/rest/api/3/search/jql', { jql: backlogJql(acc.project), fields: f.split(','), maxResults: 50 }).catch(() => ({ issues: [] })) : { issues: [] };
    // The board's issues (its own filter), paged until all are in (up to 500).
    const issues = [];
    for (let startAt = 0; issues.length < 500;) {
      const r = await jira(c, `/rest/agile/1.0/board/${board.id}/issue?jql=${encodeURIComponent(boardJql(board.type))}&fields=${f}&maxResults=100&startAt=${startAt}`);
      issues.push(...(r.issues || [])); startAt += (r.issues || []).length;
      if (!(r.issues || []).length || startAt >= (r.total || 0)) break;
    }
    const groups = ((cfg && cfg.columns) || []).map((col) => ({ id: `${acc.project}:${col.name}`, name: col.name, statuses: col.statuses, items: [] }));
    for (const i of issues) {
      const sid = String((i.fields.status || {}).id || '');
      let g = groups.find((x) => x.statuses.includes(sid));
      if (!g) { const name = (i.fields.status || {}).name || 'No status'; g = groups.find((x) => x.id === `${acc.project}:?${name}`); if (!g) groups.push(g = { id: `${acc.project}:?${name}`, name, statuses: [sid], items: [] }); }
      g.items.push(slim(i, est));
    }
    const { issues: backlog = [] } = await backlogP;
    if (backlog.length) groups.push({ id: 'backlog', name: `Backlog · ${acc.project}`, statuses: [], items: backlog.map((i) => slim(i, est)), backlog: true });
    return { kind: 'jira', account: acc.email, site: acc.site, board: board.name, show: 'board', canBoard: true, groups, count: issues.length };
  }
  async function jiraMine(acc, c, board) {
    const fields = ['summary', 'status', 'issuetype', 'labels', 'project'];
    const search = (jql, f, maxResults) => jira(c, '/rest/api/3/search/jql', { jql, fields: f, maxResults });
    let { issues = [] } = await search(MINE_JQL, fields, 100);
    const keys = [...new Set([...issues.map((i) => (i.fields.project || {}).key), acc.project].filter(Boolean))];
    const cfgs = {}; for (const k of keys) cfgs[k] = await boardConfig(c, k, k === acc.project && board ? board.id : undefined);
    const est = [...new Set(Object.values(cfgs).map((x) => x && x.estimate).filter(Boolean))];
    if (est.length) ({ issues = [] } = await search(MINE_JQL, [...fields, ...est], 100));
    const backlog = acc.project && (!board || board.type === 'scrum') ? (await search(backlogJql(acc.project), [...fields, ...est], 50)).issues || [] : [];
    // Columns per project (projects with most of my issues first); unmapped statuses get a group at the end.
    const byProject = new Map();
    for (const i of issues) { const k = (i.fields.project || {}).key || '?'; if (!byProject.has(k)) byProject.set(k, []); byProject.get(k).push(i); }
    const many = byProject.size > 1, groups = [];
    for (const [project, list] of [...byProject].sort((a, b) => b[1].length - a[1].length)) {
      const cfg = cfgs[project], mine = ((cfg && cfg.columns) || []).map((col) => ({ id: `${project}:${col.name}`, name: many ? `${project} · ${col.name}` : col.name, statuses: col.statuses, items: [] }));
      for (const i of list) {
        const sid = String((i.fields.status || {}).id || '');
        let g = mine.find((x) => x.statuses.includes(sid));
        if (!g) { const name = (i.fields.status || {}).name || 'No status'; g = mine.find((x) => x.id === `${project}:?${name}`); if (!g) mine.push(g = { id: `${project}:?${name}`, name: many ? `${project} · ${name}` : name, statuses: [sid], items: [] }); }
        g.items.push(slim(i, cfg && cfg.estimate));
      }
      groups.push(...mine);
    }
    if (backlog.length) groups.push({ id: 'backlog', name: `Backlog · ${acc.project}`, statuses: [], items: backlog.map((i) => slim(i, (cfgs[acc.project] || {}).estimate)), backlog: true });
    return { kind: 'jira', account: acc.email, site: acc.site, show: 'mine', groups, count: issues.length };
  }
  async function jiraDetail(acc, key) {
    const c = jiraCreds(acc), est = (await boardConfig(c, key.split('-')[0]) || {}).estimate;
    const f = 'summary,status,issuetype,priority,assignee,reporter,labels,description,comment,created,updated,parent,project,attachment' + (est ? `,${est}` : '');
    const d = await jira(c, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${f}`), x = d.fields;
    return { kind: 'jira', key, title: x.summary, url: `${acc.site}/browse/${key}`, status: (x.status || {}).name, type: (x.issuetype || {}).name,
      meta: [['Status', (x.status || {}).name], ['Type', (x.issuetype || {}).name], ['Priority', (x.priority || {}).name], ['Assignee', (x.assignee || {}).displayName],
        ['Reporter', (x.reporter || {}).displayName], ['Estimate', estimateText(x, est)], ['Parent', x.parent ? `${x.parent.key} ${(x.parent.fields || {}).summary || ''}` : null],
        ['Labels', (x.labels || []).join(', ')], ['Updated', x.updated]].filter((m) => m[1]),
      // Image and video attachments are shown inline; Jira serves them only with the account's auth, so through /api/task-att.
      attachments: (x.attachment || []).map((a) => ({ id: String(a.id), name: a.filename, mime: a.mimeType || '', size: a.size || 0, image: /^image\//.test(a.mimeType || ''), video: /^video\//.test(a.mimeType || '') || /\.(mp4|mov|m4v|webm)$/i.test(a.filename || '') })),
      body: adf(x.description), comments: ((x.comment || {}).comments || []).slice(-30).map((cm) => ({ author: (cm.author || {}).displayName, at: cm.created, body: adf(cm.body) })) };
  }
  // Moves an issue to a column: the transition that leads to one of the column's statuses.
  async function jiraMove(acc, key, statuses) {
    const c = jiraCreds(acc);
    const { transitions = [] } = await jira(c, `/rest/api/3/issue/${key}/transitions`);
    const tr = transitions.find((x) => statuses.includes(String((x.to || {}).id)));
    if (!tr) throw new Error(`No transition to that column for ${key}`);
    await jira(c, `/rest/api/3/issue/${key}/transitions`, { transition: { id: tr.id } });
  }

  // An attachment's bytes (Jira redirects to its media store with a signed URL).
  async function jiraAttachment(acc, id) {
    const c = jiraCreds(acc);
    const r = await fetch(`${c.base}/rest/api/3/attachment/content/${encodeURIComponent(id)}`, { headers: { Authorization: c.auth }, signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error(`Jira ${r.status}`);
    let type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    // A generic type is replaced by the one the filename's extension (content-disposition) tells.
    if (!type || /^(binary|application)\/octet-stream$/.test(type)) {
      const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(r.headers.get('content-disposition') || ''), ext = m && /\.(\w+)$/.exec(decodeURIComponent(m[1]).trim());
      type = (ext && { mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm' }[ext[1].toLowerCase()]) || r.headers.get('content-type') || 'application/octet-stream';
    }
    return { type, buf: Buffer.from(await r.arrayBuffer()) };
  }

  // ---- Trello ----
  function trelloCreds(acc) {
    const v = conf.secret('trello', acc.id) || '', at = v.indexOf(':');
    if (at <= 0) throw new Error(`No Trello token for ${acc.name} on this server (run the desktop sync)`);
    return { key: v.slice(0, at), token: v.slice(at + 1) };
  }
  async function trello(c, p, query = {}, method = 'GET') {
    const r = await fetch(`${TRELLO}${p}?${qs({ ...query, key: c.key, token: c.token })}`, { method, headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw Object.assign(new Error(`Trello ${r.status}: ${(await r.text()).slice(0, 160)}`), { status: r.status });
    return r.json();
  }
  const ESTIMATE = /estimat|story ?points?|^sp$|^points?$|оцінк|естімейт/i;
  function estimateOf(items, field) {
    const it = field && (items || []).find((i) => i.idCustomField === field.id);
    if (!it) return null;
    if (it.idValue) { const o = (field.options || []).find((x) => x.id === it.idValue); return o ? o.value.text : null; }
    const v = it.value && (it.value.number ?? it.value.text);
    return v == null || v === '' ? null : String(v);
  }
  async function trelloList(acc, board, mine) {
    const c = trelloCreds(acc);
    const [lists, fields] = await Promise.all([
      trello(c, `/boards/${board.id}/lists`, { filter: 'open', fields: 'name,pos', cards: 'open', card_fields: 'name,idMembers,labels,pos,due,dueComplete,idShort,shortUrl' }),
      trello(c, `/boards/${board.id}/customFields`).catch(() => []),
    ]);
    const field = (fields || []).find((f) => ESTIMATE.test(f.name || ''));
    let est = {};
    if (field) est = Object.fromEntries((await trello(c, `/boards/${board.id}/cards`, { filter: 'open', fields: 'id', customFieldItems: 'true' })).map((x) => [x.id, estimateOf(x.customFieldItems, field)]));
    const groups = lists.map((l) => ({ id: l.id, name: l.name, items: l.cards.filter((x) => !mine || x.idMembers.includes(acc.id)).map((x) => ({
      id: x.id, key: `#${x.idShort}`, title: x.name, estimate: est[x.id] || null, due: x.due, dueComplete: x.dueComplete, labels: (x.labels || []).map((lb) => lb.color).slice(0, 4) })) }));
    return { kind: 'trello', account: acc.name, board: board.name, groups, count: groups.reduce((n, g) => n + g.items.length, 0) };
  }
  async function trelloDetail(acc, id) {
    const c = trelloCreds(acc);
    const x = await trello(c, `/cards/${id}`, { fields: 'name,desc,due,dueComplete,labels,shortUrl,idShort,dateLastActivity,idBoard', members: 'true', member_fields: 'fullName',
      list: 'true', list_fields: 'name', board: 'true', board_fields: 'name', checklists: 'all', actions: 'commentCard', actions_limit: 30 });
    let body = x.desc || '';
    for (const cl of x.checklists || []) body += `\n\n**${cl.name}**\n` + [...cl.checkItems].sort((a, b) => a.pos - b.pos).map((i) => `- [${i.state === 'complete' ? 'x' : ' '}] ${i.name}`).join('\n');
    return { kind: 'trello', key: `#${x.idShort}`, title: x.name, url: x.shortUrl, status: (x.list || {}).name,
      meta: [['List', (x.list || {}).name], ['Board', (x.board || {}).name], ['Members', (x.members || []).map((m) => m.fullName).join(', ')], ['Labels', (x.labels || []).map((l) => l.name || l.color).join(', ')],
        ['Due', x.due ? `${x.due}${x.dueComplete ? ' · done' : ''}` : null], ['Activity', x.dateLastActivity]].filter((m) => m[1]),
      body, comments: (x.actions || []).map((a) => ({ author: (a.memberCreator || {}).fullName, at: a.date, body: (a.data || {}).text || '' })).reverse() };
  }

  return {
    source, setSource,
    options() {
      const a = accounts();
      return { jira: (a.jira || []).map((x) => ({ id: x.id, name: `${x.email} · ${String(x.site || '').replace(/^https?:\/\//, '')}` })), trello: (a.trello || []).map((x) => ({ id: x.id, name: x.name })) };
    },
    async trelloBoards(accountId) {
      const acc = trelloAcc(accountId); if (!acc) throw new Error('Unknown Trello account');
      const b = await trello(trelloCreds(acc), '/members/me/boards', { filter: 'open', fields: 'name,dateLastActivity' });
      return b.sort((x, y) => String(y.dateLastActivity || '').localeCompare(String(x.dateLastActivity || ''))).map((x) => ({ id: x.id, name: x.name }));
    },
    async list(repoKey, { mine } = {}) {
      const s = source(repoKey);
      if (s.kind === 'jira') return jiraList(jiraAcc(s.account), mine);
      if (s.kind === 'trello') return s.board ? trelloList(trelloAcc(s.account), s.board, mine) : { kind: 'trello', needBoard: true, account: s.account };
      return { kind: 'none' };
    },
    async detail(repoKey, id) {
      const s = source(repoKey);
      if (s.kind === 'jira') return jiraDetail(jiraAcc(s.account), id);
      if (s.kind === 'trello') return trelloDetail(trelloAcc(s.account), id);
      throw new Error('No task source');
    },
    async move(repoKey, id, groupId) {
      const s = source(repoKey);
      if (s.kind === 'trello') return trello(trelloCreds(trelloAcc(s.account)), `/cards/${id}`, { idList: groupId, pos: 'top' }, 'PUT');
      if (s.kind === 'jira') {
        const acc = jiraAcc(s.account);
        let g = (await jiraList(acc, false)).groups.find((x) => x.id === groupId);
        if (!g) g = (await jiraList(acc, true)).groups.find((x) => x.id === groupId);
        if (!g || g.backlog) throw new Error('Unknown column');
        return jiraMove(jiraAcc(s.account), id, g.statuses);
      }
      throw new Error('No task source');
    },
    async attachment(repoKey, id) {
      const s = source(repoKey);
      if (s.kind !== 'jira' || !/^\d+$/.test(String(id))) throw new Error('No such attachment');
      return jiraAttachment(jiraAcc(s.account), id);
    },
    // "PROJ-123 summary" for a branch's Jira key (MR titles), or null.
    async jiraSummary(repoKey, key) {
      const s = source(repoKey); if (s.kind !== 'jira') return null;
      try { const c = jiraCreds(jiraAcc(s.account)); return (await jira(c, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary`)).fields.summary; } catch { return null; }
    },
  };
}

// Atlassian Document Format → markdown.
function adf(node) {
  if (!node) return '';
  const kids = (n, sep = '') => (n.content || []).map((c) => adf(c)).join(sep);
  const item = (li, marker) => { const [first, ...rest] = li.content || []; const tail = rest.map(adf).filter(Boolean).map((x) => x.replace(/^/gm, '  ')).join('\n'); return `${marker} ${first ? adf(first) : ''}${tail ? '\n' + tail : ''}`; };
  switch (node.type) {
    case 'doc': return kids(node, '\n\n');
    case 'paragraph': return kids(node);
    case 'text': {
      let t = node.text || '';
      for (const m of node.marks || []) {
        if (m.type === 'strong') t = `**${t}**`; else if (m.type === 'em') t = `*${t}*`; else if (m.type === 'code') t = '`' + t + '`';
        else if (m.type === 'strike') t = `~~${t}~~`; else if (m.type === 'link') t = `[${t}](${(m.attrs || {}).href})`;
      }
      return t;
    }
    case 'hardBreak': return '\n';
    case 'heading': return `${'#'.repeat(Math.min(6, (node.attrs || {}).level || 2))} ${kids(node)}`;
    case 'bulletList': return (node.content || []).map((li) => item(li, '-')).join('\n');
    case 'orderedList': return (node.content || []).map((li, i) => item(li, `${((node.attrs || {}).order || 1) + i}.`)).join('\n');
    case 'taskList': return (node.content || []).map((li) => `- [${(li.attrs || {}).state === 'DONE' ? 'x' : ' '}] ${kids(li)}`).join('\n');
    case 'codeBlock': return '```\n' + (node.content || []).map((c) => c.text || '').join('') + '\n```';
    case 'blockquote': case 'panel': return kids(node, '\n\n').replace(/^/gm, '> ');
    case 'rule': return '---';
    case 'mention': return `**@${String((node.attrs || {}).text || '').replace(/^@/, '')}**`;
    case 'emoji': return (node.attrs || {}).text || '';
    case 'status': return `\`${(node.attrs || {}).text || ''}\``;
    case 'inlineCard': case 'blockCard': case 'embedCard': return (node.attrs || {}).url || '';
    case 'mediaSingle': case 'mediaGroup': return kids(node, '\n');
    case 'media': case 'mediaInline': return `*[${(node.attrs || {}).alt || 'attachment'}, see Attachments]*`;
    default: return kids(node);
  }
}

module.exports = { make };
