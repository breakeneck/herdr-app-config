import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Scrollbar } from "gpui-base";
import { spaces, panes, exec, watchFolder, appHome, readTextFile, notify, theme, settings, run, shared, setShared, props, openOverlay, closeOverlay } from "herdr";
import * as S from "./section.js";
import * as Shelf from "./shelf.js";
import { openConflicts } from "./gitsync.js";
import { Log, remoteOf, installed, location, READ, getPrefs, setPrefs, getAuthor, setAuthor, nameColor, prHintFor, pushPlan } from "./log.js";
import { migrate, models, modelFor, settingsFor, setUse, projectKey, projectName, languageLine, NO_TRAILERS, runModel, describe } from "./ai.js";
const key = () => JSON.stringify(location());

// Commit message drafts survive switching windows, spaces and folders: shared "wb.commit.drafts" = { [repoId]: { text, at } },
// repoId = "<machine|local>:<git toplevel>". A running generation is shared "wb.commit.generating" = { [repoId]: startedAt },
// so every copy (and a return to that repo) shows it; its result always lands in that repo's draft.
const COMMIT_ACTION = "wb.commit.action"; // "commit" | "push": what the Commit button does
const commitAction = () => (shared(COMMIT_ACTION) === "push" ? "push" : "commit");
const GEN_ACTION = "wb.generate.action"; // "generate" | "push": Generate only writes the message, or then commits and pushes it
const genAction = () => (shared(GEN_ACTION) === "push" ? "push" : "generate");
const DRAFTS = "wb.commit.drafts", GENERATING = "wb.commit.generating";
const BOOT = Date.now(); // module load: a flag started before it belongs to code that no longer runs (hot reload, restart)
const repoIdOf = (on, root) => `${on ?? "local"}:${root}`;
const running = (id) => { const at = id && (shared(GENERATING) ?? {})[id]; return Boolean(at) && at >= BOOT && Date.now() - at < 660000; };
const setGenerating = (id, on) => {
  const all = { ...(shared(GENERATING) ?? {}) };
  if (on) all[id] = Date.now(); else delete all[id];
  setShared(GENERATING, all);
};
const storeDraft = (id, text) => {
  const all = { ...(shared(DRAFTS) ?? {}) };
  if (!String(text ?? "").trim()) { if (!(id in all)) return; delete all[id]; }
  else if (all[id]?.text === text) return;
  else all[id] = { text, at: Date.now() };
  setShared(DRAFTS, all);
};

// The base for "Branch changes", chosen per repo in the ⋯ menu: shared "wb.changes.baseFor" = { [repoId]: "origin/production" }.
// Absent: picked automatically (the closest of the usual names). "wb.changes.base" = { [repoId]: the base in use } for the menu's label.
const BASE_FOR = "wb.changes.baseFor", BASE_NOW = "wb.changes.base";
const pinnedBase = (id) => (id && (shared(BASE_FOR) ?? {})[id]) || null;
const setPinnedBase = (id, ref) => {
  const all = { ...(shared(BASE_FOR) ?? {}) };
  if (ref) all[id] = ref; else delete all[id];
  setShared(BASE_FOR, all);
};
const baseNow = (id) => { const b = shared(BASE_NOW); return id && b && typeof b === "object" ? b[id] ?? null : null; };
const BASE_NAMES = ["main", "master", "production", "prod", "develop", "dev", "staging"];

const ITEM = 22, INDENT = 10; // ITEM: changed-file list row, INDENT: per tree level
const COMMIT_MIN = 40, COMMIT_MAX = 420; // commit message box height, px
const LOG_MIN = 80, LOG_MAX = 700; // log body height, px
// Per-project generation settings (model, language, template) live in shared("wb.ai.project"), edited in the wb-ai window.
const openGenSettings = () => openOverlay({ mod: "wb-ai", kind: "window", key: "wb-ai", width: 580 });
const openCommitSettings = (project) => openOverlay({ mod: "wb-ai", kind: "dialog", width: 560, props: { use: "commit", project, projectName: projectName(project) } });

// Stash = git stash (with untracked files), like PhpStorm's Stash Changes / Unstash Changes. A stash commit never changes, so its file list is cached by hash.
const stashCache = new Map();
const gitAt = (root, on, args, timeout = 15000) => exec("git", [...READ, ...args], { cwd: root, on, timeout });
const lines = (r) => (r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : null);
async function stashFiles(root, on, ref, hash) {
  if (stashCache.has(hash)) return stashCache.get(hash);
  // git >= 2.32 lists untracked files too; older ones need the stash's ^3 commit (untracked part, absent when there are none).
  let files = lines(await gitAt(root, on, ["stash", "show", "--include-untracked", "--name-only", ref]));
  if (!files) {
    files = lines(await gitAt(root, on, ["stash", "show", "--name-only", ref])) ?? [];
    files = [...files, ...(lines(await gitAt(root, on, ["show", "--name-only", "--format=", `${ref}^3`])) ?? [])];
  }
  files = [...new Set(files)];
  stashCache.set(hash, files);
  return files;
}
// [{ ref, hash, at (unix s), msg, files }] newest first; [] when none or not a repo.
async function loadStash(root, on) {
  const r = await gitAt(root, on, ["stash", "list", "--format=%gd%x09%H%x09%ct%x09%gs"]);
  if (r.code !== 0) return [];
  return Promise.all(r.stdout.split("\n").filter(Boolean).map(async (l) => {
    const [ref, hash, ct, ...msg] = l.split("\t");
    return { ref, hash, at: Number(ct) || 0, msg: msg.join("\t").replace(/^(WIP on|On) [^:]*: /, ""), files: await stashFiles(root, on, ref, hash).catch(() => []) };
  }));
}
const stashCounts = (list) => ({ k: list.length, n: list.reduce((s, e) => s + e.files.length, 0) });
const ago = (s) => { const d = Math.max(0, Date.now() / 1000 - s); return d < 90 ? "just now" : d < 5400 ? `${Math.round(d / 60)} min ago` : d < 129600 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86400)} d ago`; };
const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

export default class Changes extends View {
  init(_props, cx) {
    // Popups (menus) are separate copies: they only draw, the panel copy does all the work.
    if (props()?.menu || props()?.commitMenu || props()?.viewMenu || props()?.authorMenu) return;
    if (props()?.basePicker) { this.branches = null; this.loadBranches(props().basePicker, cx); return; }
    if (props()?.stash) { this.entries = null; this.err = null; this.sure = null; this.openRef = null; this.working = false; this.loadEntries(cx); return; }
    if (props()?.shelf) { this.entries = null; this.err = null; this.sure = null; this.openRef = null; this.working = false; this.dir = null; this.loadShelfEntries(cx); return; }
    if (props()?.fileMenu) { this.confirming = false; this.reverting = false; return; }
    S.migrateKeys(["sections.collapsed"]);
    migrate();
    this.files = []; this.collapsed = new Set(); this.unchecked = new Map(); this.prHint = null;
    // view/scope/log prefs live in shared state (the ⋯ popup is another copy); the old per-copy keys are migrated once.
    // v2: everyone starts on uncommitted changes (what the IDE's Commit window shows), even if an earlier build saved "base".
    if (!shared("wb.changes.prefs")?.v2) {
      const patch = { v2: true, scope: "head" };
      try { if (localStorage.getItem("view") === "tree") patch.view = "tree"; } catch {}
      setPrefs(patch);
    }
    this.scope = getPrefs().scope;
    this.log = new Log({ pushed: (root, on, cx) => this.showPrHint(root, on, cx) });
    this.log.init(cx);
    this.logH = Math.min(LOG_MAX, Math.max(LOG_MIN, Number(localStorage.getItem("logH")) || 240));
    this.message = ""; this.handle = cx.focus_handle(); this.repoId = null; this.lastSet = null; this.draftTimer = null; this.pending = new Map();
    this.input = TextareaState.new({ placeholder: "Commit message" });
    // The box height (px) is a splitter choice: drag the handle above it up to grow it, remembered per person.
    // The textarea is sized by this height, not by rows (a Textarea's layout height is its element's).
    this.commitH = Math.min(COMMIT_MAX, Math.max(COMMIT_MIN, Number(localStorage.getItem("commitH")) || 72));
    this.splitDrag = null; // { kind: "commit" | "log", y, h }
    this.input.set_rows(16);
    this.input.on("change", (_e, cx) => {
      const hadMessage = Boolean(this.message.trim());
      this.message = this.input.value();
      if (hadMessage !== Boolean(this.message.trim())) cx.notify();
      // Programmatic values (a loaded or generated draft) are already stored; an edit is saved shortly after the last key.
      if (this.message === this.lastSet) return;
      this.lastSet = null;
      this.draftTimer?.cancel?.();
      this.draftTimer = cx.timer.after(300, () => this.saveDraft());
    });
    this.input.on("submit", (e, cx) => { if (!e.modifiers?.shift) this.commit(cx); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; this.saveDraft(); cx.notify(); });
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  // The textarea's text, set from code (not typed).
  setText(text) { this.lastSet = text; this.input.set_value(text); this.message = text; }
  saveDraft() {
    this.draftTimer?.cancel?.(); this.draftTimer = null;
    if (this.repoId) storeDraft(this.repoId, this.message);
  }

  watch(root, gitDir, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    // A worktree's index and HEAD live outside it (the main repo's .git/worktrees/<name>), so commits
    // and staging there would only show on the 10 s timer: watch that folder too.
    for (const dir of gitDir.startsWith(root + "/") ? [root] : [root, gitDir]) cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(dir);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { if (dir === root) this.watched = null; }
    });
  }

  refresh(cx) {
    if (this.loading || this.busy) return;
    const { cwd, on } = location(), context = key();
    if (context !== this.context) {
      this.saveDraft(); this.repoId = null;
      this.context = context; this.collapsed = new Set(); this.root = null; this.files = []; this.open = null;
      this.pk = null; this.setText(""); this.error = null; this.note = null; this.watched = null; this.closed = false; this.limited = false; this.stash = null; this.shelf = null;
    }
    if (!cwd) return;
    this.loading = true;
    const scope = this.scope, stale = () => key() !== context || this.scope !== scope;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir"], { cwd, on });
        if (stale()) return;
        if (top.code !== 0) { this.root = null; this.files = []; this.open = null; this.error = "Not a git repository"; return; }
        const [root, gitDir] = top.stdout.trim().split("\n"), git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
        if (status.code !== 0) throw new Error(status.stderr);
        const head = await git(["rev-parse", "--verify", "HEAD"]);
        let against = head.code === 0 ? "HEAD" : null, base = null;
        // Branch scope: everything since the branch left its base (like a PR), including uncommitted work.
        const pinned = pinnedBase(repoIdOf(on, root));
        if (scope === "base" && against && pinned) {
          // A base chosen in the ⋯ menu wins; one that no longer resolves falls back to the automatic pick.
          const mb = await git(["merge-base", "HEAD", pinned]);
          if (mb.code === 0) { base = pinned; against = mb.stdout.trim(); }
        }
        if (scope === "base" && against && !base) {
          // The base is the candidate the branch is closest to (fewest commits ahead), like a PR's target:
          // the repo's recent MR targets first, then the usual names, then the newest remote branches.
          let recent = [];
          try {
            const o = await git(["remote", "get-url", "origin"]), rm = o.code === 0 ? remoteOf(o.stdout.trim()) : null;
            if (rm) recent = ((shared("wb.mr.recent") ?? {})[`${rm.host}|${rm.path}`] ?? []).map((b) => `origin/${b}`);
          } catch {}
          const [up, cur, newest] = await Promise.all([git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]), git(["rev-parse", "--abbrev-ref", "HEAD"]),
            git(["for-each-ref", "--sort=-committerdate", "--count=10", "--format=%(refname:short)", "refs/remotes/origin"])]);
          const skip = new Set(["origin", "origin/HEAD", up.code === 0 ? up.stdout.trim() : "", `origin/${cur.stdout.trim()}`]);
          const cands = [...new Set([...recent, "origin/HEAD", ...BASE_NAMES.map((b) => `origin/${b}`), ...BASE_NAMES, ...newest.stdout.split("\n").map((l) => l.trim())])]
            .filter((c) => c && (c === "origin/HEAD" || !skip.has(c)));
          const scored = await Promise.all(cands.map(async (ref) => {
            const [name, n, b] = await Promise.all([git(["rev-parse", "--abbrev-ref", ref]), git(["rev-list", "--count", `${ref}..HEAD`]), git(["rev-list", "--count", `HEAD..${ref}`])]);
            return name.code === 0 && n.code === 0 ? { name: name.stdout.trim(), n: Number(n.stdout.trim()), behind: Number(b.stdout.trim()) || 0 } : null;
          }));
          // Ties: the one with fewer commits of its own (a sibling feature branch cut from the same base loses), then candidate order; origin/HEAD resolves to its target's name, so a duplicate of it ties and loses.
          let best = null;
          for (const c of scored) if (c && (!best || c.n < best.n || (c.n === best.n && c.behind < best.behind)) && c.name !== `origin/${cur.stdout.trim()}` && c.name !== (up.stdout.trim() || "\0")) best = c;
          if (best) {
            const mb = await git(["merge-base", "HEAD", best.name]);
            if (mb.code === 0) { base = best.name; against = mb.stdout.trim(); }
          }
        }
        const stats = {};
        const results = against ? [await git(["diff", against, "--numstat", "-z", "--no-renames"])] : [await git(["diff", "--cached", "--numstat", "-z", "--no-renames"]), await git(["diff", "--numstat", "-z", "--no-renames"])];
        for (const result of results) {
          if (result.code !== 0) throw new Error(result.stderr);
          for (const entry of result.stdout.split("\0")) {
            const [a, d, ...parts] = entry.split("\t");
            if (!parts.length) continue;
            const path = parts.join("\t"), old = stats[path] ?? { add: 0, del: 0 };
            stats[path] = { add: old.add + (Number(a) || 0), del: old.del + (Number(d) || 0), binary: a === "-" };
          }
        }
        const files = [];
        let entries = status.stdout.split("\0").filter(Boolean);
        if (base) {
          // Tracked changes come from the diff against the merge-base; untracked files from status.
          const ns = await git(["diff", against, "--name-status", "-z", "--no-renames"]);
          if (ns.code !== 0) throw new Error(ns.stderr);
          const parts = ns.stdout.split("\0"), tracked = [];
          for (let i = 0; i + 1 < parts.length; i += 2) tracked.push(`${parts[i][0] === "U" ? "UU" : parts[i][0] + " "} ${parts[i + 1]}`);
          entries = [...tracked, ...entries.filter((e) => e.startsWith("??"))];
        }
        // In branch scope the list holds committed work too: only what status reports can be committed.
        const uncommitted = new Set(status.stdout.split("\0").filter(Boolean).map((e) => e.slice(3)));
        for (const entry of entries.slice(0, 1000)) {
          const xy = entry.slice(0, 2), path = entry.slice(3), fresh = xy === "??";
          const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
          const s = conflict ? "U" : xy.includes("D") ? "D" : fresh || xy.includes("A") ? "A" : "M";
          const stat = stats[path] ?? { add: 0, del: 0 };
          files.push({ path, status: s, fresh, dirty: !base || uncommitted.has(path), ...stat });
        }
        if (stale()) return;
        { const id = repoIdOf(on, root); if (baseNow(id) !== base) setShared(BASE_NOW, { ...(typeof shared(BASE_NOW) === "object" ? shared(BASE_NOW) : {}), [id]: base }); }
        this.pinSeen = pinned;
        this.root = root; this.on = on; this.hasHead = head.code === 0; this.against = against; this.base = base; this.files = files; this.limited = entries.length > 1000; this.error = null;
        const id = repoIdOf(on, root);
        if (this.repoId !== id) {
          this.repoId = id;
          // The repo's draft comes back; text typed before the repo was known (and no draft yet) is kept and stored.
          const saved = (shared(DRAFTS) ?? {})[id]?.text ?? "";
          if (saved || !this.message.trim()) this.setText(saved); else this.saveDraft();
          const failed = this.pending.get(id);
          if (failed) { this.note = failed; this.pending.delete(id); }
        }
        this.watch(root, gitDir, cx);
        // The project (repo) key for per-project AI settings; cached in ai.js after the first lookup.
        // The stash summary rides the same reload (cached per stash, so only the list command runs again).
        const stash = await loadStash(root, on).catch(() => []);
        if (stale()) return;
        this.stash = stashCounts(stash);
        // The shelf summary rides the same reload (a few small json files in the git dir).
        const shelf = await Shelf.loadShelf(root, on, gitDir).catch(() => []);
        if (stale()) return;
        this.shelf = Shelf.shelfCounts(shelf);
        const pk = await projectKey({ cwd: root, on });
        if (stale()) return;
        this.pk = pk;
        const unc = this.unc(), have = new Set(files.map((f) => f.path));
        for (const p of unc) if (!have.has(p)) unc.delete(p);
        if (this.open && !files.some((f) => f.path === this.open)) this.open = null;
        // The first changed file is highlighted; its diff itself opens in the main area on click.
        if (!this.open && !this.closed && files.length) this.open = files[0].path;
      } catch (e) { if (!stale()) this.error = String(e); }
      finally { this.loading = false; if (this.scope !== scope) this.refresh(cx); cx.notify(); }
    });
  }


  // Commit selection: paths the person unchecked, per repo, in memory (so new files start checked).
  unc() { const k = this.repoId ?? ""; if (!this.unchecked.has(k)) this.unchecked.set(k, new Set()); return this.unchecked.get(k); }
  checkedFiles() { const u = this.unc(); return this.files.filter((f) => !u.has(f.path)); }
  // What Commit takes: the checked files with uncommitted changes (branch scope lists committed ones too).
  toCommit() { return this.checkedFiles().filter((f) => f.dirty !== false); }
  // Branch changes vs a base: a read-only view (no checkboxes, no Generate or Commit).
  branchView() { return this.scope === "base" && Boolean(this.base); }
  setChecked(paths, on, cx) {
    const u = this.unc();
    for (const p of paths) if (on) u.delete(p); else u.add(p);
    cx.notify();
  }

  // The "Create pull request?" hint after a push that created the upstream.
  showPrHint(root, on, cx) {
    if (!installed("wb-prs")) return;
    cx.spawn(async (cx) => { try { const h = await prHintFor(root, on); if (h) { this.prHint = h; cx.notify(); } } catch {} });
  }

  // 13px rounded square: state 0 none, 1 all (✓), 2 some (–).
  checkbox(id, state, t, toggle) {
    return div().id(id).size(13).flex_none().rounded(3).border_1().flex().items_center().justify_center().cursor_pointer().text_size(9).font_semibold()
      .border_color(state ? t.accent : t.input).when(state > 0, (e) => e.bg(t.accent).text_color(t.accent_foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); toggle(cx); }).child(state === 1 ? "✓" : state === 2 ? "–" : "");
  }

  toggleDir(path, cx) {
    if (!this.collapsed.delete(path)) this.collapsed.add(path);
    cx.notify();
  }

  // Flat file rows, or folders-first tree rows (single-child folder chains are merged: a/b/c).
  listRows() {
    if (this.view !== "tree") return this.files.map((f) => ({ file: f, depth: 0 }));
    const top = { dirs: new Map(), files: [] };
    for (const f of this.files) {
      const parts = f.path.split("/"), name = parts.pop();
      let node = top;
      for (const part of parts) {
        if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
        node = node.dirs.get(part);
      }
      node.files.push({ file: f, name });
    }
    const count = (n) => n.files.length + [...n.dirs.values()].reduce((sum, d) => sum + count(d), 0);
    const rows = [];
    const walk = (node, prefix, depth) => {
      for (const [name, first] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
        let label = name, dir = first, path = prefix + name;
        while (dir.files.length === 0 && dir.dirs.size === 1) {
          const [k, v] = [...dir.dirs][0];
          label += "/" + k; path += "/" + k; dir = v;
        }
        const open = !this.collapsed.has(path);
        rows.push({ dir: true, path, label, depth, open, count: count(dir) });
        if (open) walk(dir, path + "/", depth + 1);
      }
      for (const entry of node.files.sort((a, b) => a.name.localeCompare(b.name))) rows.push({ ...entry, depth });
    };
    walk(top, "", 0);
    return rows;
  }

  dirRow(r, t) {
    const under = this.files.filter((f) => f.path.startsWith(r.path + "/")), u = this.unc();
    const n = under.filter((f) => !u.has(f.path)).length, state = n === 0 ? 0 : n === under.length ? 1 : 2;
    return h_flex().id(`dir-${r.path}`).h(ITEM).flex_none().pl(8 + r.depth * INDENT).pr(8).gap(6).items_center().rounded(5).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.toggleDir(r.path, cx))
      .on_mouse_down("right", (_e, cx) => this.fileMenu(under.map((f) => f.path), r.label, false, cx, r.path))
      .child(div().w(12).text_size(10).text_color(t.muted).child(r.open ? "▾" : "▸"))
      .when(!this.branchView(), (e) => e.child(this.checkbox(`dcb-${r.path}`, state, t, (cx) => this.setChecked(under.map((f) => f.path), state !== 1, cx))))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(r.label))
      .child(div().text_size(10).text_color(t.dim).child(String(r.count)));
  }

  // A click always opens that file's diff (and re-opens it, if its tab was closed).
  pick(path, cx) {
    this.open = path; this.note = null; this.closed = false;
    this.openMain(path);
    cx.notify();
  }

  // A clicked file opens its PhpStorm-style side-by-side diff wide in the main area, as a tab.
  // Each file's diff is a tab of its own; a diff already open in the space is gone to and reloaded
  // (wb-diff keeps tab id -> what it shows in wb.view.tabs, and takes the request for its own file).
  async openMain(path) {
    if (!this.root) return;
    if (!installed("wb-diff") && !(await installed("wb-diff", true))) { notify({ title: "Install wb-diff to see diffs", body: path, level: "info" }); return; }
    const file = this.files.find((f) => f.path === path);
    const space = spaces().find((s) => s.active);
    // `space`: each space's diff tab takes only its own space's requests.
    const req = { space: space?.id ?? null, root: this.root, on: this.on ?? null, path, against: this.against ?? null, status: file?.status ?? "M", fresh: Boolean(file?.fresh), ts: Date.now() };
    const open = shared("wb.view.tabs") ?? {}, vkey = `d:${req.on ?? ""}:${req.root}/${req.path}@${req.commit ?? req.against ?? ""}`;
    const existing = (space?.tabs ?? []).find((t) => open[t.id] === vkey && panes().some((p) => p.tab === t.id && p.mod === "wb-diff"));
    setShared("wb.diff.request", req);
    // The tab is named after the file it shows.
    if (existing) run("tab.select", { id: existing.id });
    else run("tab.new", { name: path.split("/").pop(), mod: "wb-diff", props: req, space: space?.id ?? undefined });
  }

  // Ask the configured model for a commit message from the current diff, and drop it into the textarea.
  // Claude rides the person's subscription and starts inside the repo folder; local goes to the endpoint.
  generate(cx) {
    if (this.branchView() || !this.root || running(this.repoId) || this.busy || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, id = this.repoId, hasHead = this.hasHead, against = this.against, context = this.context, andPush = genAction() === "push";
    // Only the checked files are described; all checked: the whole tree.
    const picked = this.checkedFiles(), only = picked.length < this.files.length ? ["--", ...picked.map((f) => f.path)] : [];
    this.note = null;
    setGenerating(id, true);
    cx.spawn(async (cx) => {
      try {
        const cfg = settingsFor("commit", await projectKey({ cwd: root, on })), model = cfg.model;
        const git = (args) => exec("git", ["--literal-pathspecs", ...READ, ...args], { cwd: root, on });
        const [st, df] = await Promise.all([
          git(["status", "--short", ...only]),
          git(["diff", ...(hasHead ? [against ?? "HEAD"] : []), "--no-color", ...only]),
        ]);
        const fresh = (st.stdout || "").split("\n").filter((l) => l.startsWith("?? ")).map((l) => l.slice(3)).slice(0, 20);
        let text = `Git status:\n${st.stdout}\n\nDiff:\n${(df.stdout || "").slice(0, 60000)}`;
        if (fresh.length) text += `\n\nNew untracked files (contents not shown): ${fresh.join(", ")}`;
        // The project's template (wb-ai settings) says how the message looks; blank lines are dropped unless allowed.
        const prompt = `Write one git commit message for these changes in this repository. Format: ${cfg.template}${cfg.noBlank !== false ? " No blank lines anywhere." : ""} Reply with the message only — no quotes, no code fences, no explanations. ${NO_TRAILERS} ${languageLine(cfg.language)}`;
        let msg = await runModel(model, `${prompt}\n\n${text}`, { cwd: root, on, language: cfg.language });
        if (cfg.noBlank !== false) msg = msg.split("\n").filter((l) => l.trim()).join("\n");
        if (!msg) throw new Error("the model returned nothing");
        // Always kept in that repo's draft; also in the box when that repo is the one shown now.
        storeDraft(id, msg);
        if (this.repoId === id) this.setText(msg);
        // Generate and Push: commit the checked files with it and push, if this repo is still the one shown.
        if (andPush && this.repoId === id && this.context === context) { setGenerating(id, false); this.commit(cx, true); return; }
        if (this.repoId !== id) notify({ title: "Commit message ready", body: id.replace(/^[^:]*:/, "").split("/").pop(), level: "success" });
      } catch (e) {
        const failed = `Generate failed: ${e}`;
        if (this.repoId === id) this.note = failed;
        else { this.pending.set(id, failed); notify({ title: "Commit message failed", body: String(e.message ?? e), level: "error" }); }
      }
      finally { setGenerating(id, false); cx.notify(); }
    });
  }

  // The thin dropdown beside the Generate button.
  menuView() {
    const t = theme();
    const item = (id, label, action) => h_flex().id(id).h(30).px(10).gap(8).items_center().rounded(6).cursor_pointer()
      .text_size(12.5).text_color(t.foreground).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => { closeOverlay(props()?.overlay); action(); })
      .child(svg("mods/wb-changes/icons/settings.svg").size(13).text_color(t.muted)).child(label);
    // Same shape as AI review's ▾ in wb-prs: the model that writes commit messages, then settings.
    const pk = props()?.project, cur = modelFor("commit", pk), act = genAction();
    return v_flex().p(6).gap(1).w_full().bg(t.raised).text_color(t.foreground)
      .children([["generate", "Generate"], ["push", "Generate and Push"]].map(([id, label]) => h_flex().id(`ga-${id}`).h(30).px(10).gap(8).items_center().rounded(6).cursor_pointer()
        .text_size(12.5).hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => { setShared(GEN_ACTION, id); closeOverlay(props()?.overlay); })
        .child(div().w(14).text_size(12).text_color(t.accent).child(id === act ? "✓" : "")).child(label)))
      .child(div().h(1).my(2).bg(t.border))
      .when(installed("wb-ai"), (e) => e
        .child(div().px(8).py(4).text_size(10).font_semibold().text_color(t.dim).child("COMMIT WITH"))
        .children(models().map((m) => h_flex().id(`cm-${m.id}`).h(26).px(8).gap(6).items_center().rounded(5).cursor_pointer()
          .when(m.id === cur?.id, (s) => s.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => { setUse("commit", m.id, pk); closeOverlay(props()?.overlay); })
          .child(div().flex_1().truncate().text_size(12).child(m.name)).child(div().text_size(11).text_color(t.dim).child(describe(m)))))
        .child(div().h(1).my(2).bg(t.border))
        .when(Boolean(pk), (e) => e.child(item("gen-project", "Commit message settings…", () => openCommitSettings(pk))))
        .child(item("gen-settings", "AI models…", openGenSettings)))
      .when(!installed("wb-ai"), (e) => e.child(div().px(10).py(6).text_size(12).text_color(t.dim).child("Install wb-ai to pick models; using the default Claude CLI.")));
  }

  // The ▾ beside Commit: Commit or Commit and Push, the current one checked.
  commitMenuView() {
    const t = theme(), cur = commitAction();
    return v_flex().p(6).gap(1).w_full().bg(t.raised).text_color(t.foreground)
      .children([["commit", "Commit"], ["push", "Commit and Push"]].map(([id, label]) => h_flex().id(`ca-${id}`).h(30).px(10).gap(8).items_center().rounded(6).cursor_pointer()
        .text_size(12.5).hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => { setShared(COMMIT_ACTION, id); closeOverlay(props()?.overlay); })
        .child(div().w(14).text_size(12).text_color(t.accent).child(id === cur ? "✓" : "")).child(label)));
  }

  // push: true pushes after committing whatever the Commit button is set to (Generate and Push).
  commit(cx, forcePush = false) {
    if (this.branchView() || !this.message.trim() || !this.toCommit().length || !this.root || this.busy || this.loading || this.context !== key()) return;
    const root = this.root, on = this.on, context = this.context, message = this.message.trim(), id = this.repoId, push = forcePush || commitAction() === "push";
    // Everything checked: stage all. Otherwise stage and commit just the checked paths (literal, not globs).
    const picked = this.toCommit().map((f) => f.path), partial = picked.length < this.files.filter((f) => f.dirty !== false).length;
    this.busy = true; this.note = null; this.phase = "Committing…";
    cx.spawn(async (cx) => {
      try {
        const cmds = partial ? [["--literal-pathspecs", "add", "-A", "--", ...picked], ["--literal-pathspecs", "commit", "-m", message, "--", ...picked]] : [["add", "-A"], ["commit", "-m", message]];
        for (const args of cmds) {
          const r = await exec("git", args, { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
        storeDraft(id, "");
        if (key() === context) this.setText("");
      } catch (e) { if (key() === context) this.note = `Commit failed: ${e}`; this.busy = false; this.refresh(cx); cx.notify(); return; }
      if (push) {
        try {
          this.phase = "Pushing…"; cx.notify();
          const plan = await pushPlan(root, on);
          const r = await exec("git", plan.args, { cwd: root, on, timeout: 600000 });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
          if (plan.fresh) this.showPrHint(root, on, cx);
        } catch (e) { if (key() === context) this.note = `Committed, but push failed: ${e}`; }
      }
      this.busy = false; this.refresh(cx); cx.notify();
    });
    cx.notify();
  }

  endSplit() {
    if (!this.splitDrag) return;
    const kind = this.splitDrag.kind;
    this.splitDrag = null;
    try { localStorage.setItem(kind === "log" ? "logH" : "commitH", String(kind === "log" ? this.logH : this.commitH)); } catch {}
  }

  // Stash changes: stash everything (untracked too) with a message naming the branch and time. Runs in the menu popup, which closes after.
  async stash({ root, on }, cx) {
    cx.spawn(async (cx) => {
      try {
        const b = (await gitAt(root, on, ["branch", "--show-current"])).stdout.trim() || "detached HEAD";
        const r = await exec("git", ["stash", "push", "--include-untracked", "-m", `On ${b} ${stamp()}`], { cwd: root, on, timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        notify({ title: "Changes stashed", body: /No local changes/.test(r.stdout) ? r.stdout.trim() : `Stashed from ${b}`, level: "success", timeout: 3000 });
      } catch (e) { notify({ title: "Stash failed", body: String(e.message ?? e), level: "error" }); }
      setShared("wb.changes.reverted", Date.now());
      closeOverlay(props()?.overlay);
    });
  }

  // Shelve changes (PhpStorm's Shelf): patch kept in the git dir, files reverted. paths null = everything changed. Runs in a popup, which closes after.
  async shelveAll({ root, on }, paths, cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await Shelf.shelve(root, on, paths);
        notify({ title: "Changes shelved", body: `${r.files.length} file${r.files.length === 1 ? "" : "s"}: ${r.name}`, level: "success", timeout: 3000 });
      } catch (e) { notify({ title: "Shelve failed", body: String(e.message ?? e), level: "error" }); }
      setShared("wb.changes.reverted", Date.now());
      closeOverlay(props()?.overlay);
    });
  }

  // The Shelf popup: Unshelve (applies, then removes the entry) and Delete (asks twice). The popup copy runs git itself.
  loadShelfEntries(cx) {
    const { root, on } = props().shelf;
    cx.spawn(async (cx) => {
      this.dir = await Shelf.gitDirOf(root, on).catch(() => null);
      this.entries = await Shelf.loadShelf(root, on, this.dir).catch(() => []);
      cx.notify();
    });
  }

  shelfAct(kind, e, cx) {
    if (this.working || !this.dir) return;
    const { root, on } = props().shelf;
    this.working = true; this.err = null; this.sure = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (kind === "delete") await Shelf.removeEntry(root, on, this.dir, e);
        else {
          const r = await Shelf.unshelve(root, on, this.dir, e);
          if (!r.ok) this.err = r.conflict
            ? `${r.out.slice(0, 400)}\n\nThe shelf entry is kept. Resolve them from the Resolve button in the Changes header.`
            : `${r.out.slice(0, 500)}\n\nThe shelf entry is kept.`;
        }
        this.entries = await Shelf.loadShelf(root, on, this.dir).catch(() => this.entries);
      } catch (x) { this.err = String(x.message ?? x); }
      this.working = false;
      setShared("wb.changes.reverted", Date.now());
      cx.notify();
    });
  }

  shelfView() {
    const t = theme(), list = this.entries;
    const btn = (id, label, act, color = t.foreground) => div().id(id).h(22).px(8).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(color).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => act(cx)).child(label);
    return v_flex().p(6).gap(4).w_full().h_full().bg(t.raised).text_color(t.foreground)
      .child(div().px(6).py(2).text_size(11).text_color(t.dim).child("Shelf"))
      .when(Boolean(this.err), (e) => e.child(div().id("shelf-err").px(8).py(6).max_h(120).overflow_y_scroll().rounded(5).border_1().border_color(t.ansi1).text_size(11).text_color(t.ansi1).child(this.err)))
      .child(v_flex().id("shelf-list").flex_1().min_h(0).gap(4).overflow_y_scroll()
        .when(list === null, (e) => e.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("Loading…")))
        .when(list?.length === 0, (e) => e.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("Nothing shelved")))
        .children((list ?? []).map((en) => {
          const open = this.openRef === en.id, n = en.files.length;
          return v_flex().id(`sv-${en.id}`).flex_none().p(6).gap(4).rounded(6).border_1().border_color(t.border)
            .child(h_flex().id(`sv-head-${en.id}`).gap(6).items_start().cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { this.openRef = open ? null : en.id; cx.notify(); })
              .child(div().w(10).flex_none().mt(2).text_size(10).text_color(t.muted).child(open ? "▾" : "▸"))
              .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).child(en.name)))
            .when(open, (e) => e.child(v_flex().pl(16).max_h(110).overflow_y_scroll().id(`sv-files-${en.id}`).children(en.files.slice(0, 200).map((f, i) => div().id(`svf-${i}`).truncate().text_size(11).text_color(t.muted).child(f)))))
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).pl(16).truncate().text_size(10.5).text_color(t.dim).child(`${n} file${n === 1 ? "" : "s"} · ${ago(en.at)}`))
              .child(btn(`svu-${en.id}`, this.working ? "Working…" : "Unshelve", (cx) => this.shelfAct("unshelve", en, cx), t.accent))
              .child(btn(`svd-${en.id}`, this.sure === en.id ? "Delete?" : "Delete", (cx) => {
                if (this.sure === en.id) this.shelfAct("delete", en, cx); else { this.sure = en.id; cx.notify(); }
              }, t.ansi1)));
        })));
  }

  // The Unstash popup: stash entries with Pop, Apply (keeps it) and Drop (asks twice). The popup copy runs git itself.
  loadEntries(cx) {
    const { root, on } = props().stash;
    cx.spawn(async (cx) => { this.entries = await loadStash(root, on).catch(() => []); cx.notify(); });
  }

  stashAct(kind, e, cx) {
    if (this.working) return;
    const { root, on } = props().stash;
    this.working = true; this.err = null; this.sure = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["stash", kind, e.ref], { cwd: root, on, timeout: 60000 });
        if (r.code !== 0) {
          const out = (r.stderr || r.stdout).trim();
          this.err = kind === "drop" ? out : `${out.slice(0, 500)}\n\nThe stash is kept. Resolve conflicts from the Resolve button in the Changes header.`;
        }
        this.entries = await loadStash(root, on).catch(() => this.entries);
      } catch (x) { this.err = String(x.message ?? x); }
      this.working = false;
      setShared("wb.changes.reverted", Date.now());
      cx.notify();
    });
  }

  stashView() {
    const t = theme(), list = this.entries;
    const btn = (id, label, act, color = t.foreground) => div().id(id).h(22).px(8).flex().items_center().rounded(5).border_1().border_color(t.border).text_size(11).text_color(color).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => act(cx)).child(label);
    return v_flex().p(6).gap(4).w_full().h_full().bg(t.raised).text_color(t.foreground)
      .child(div().px(6).py(2).text_size(11).text_color(t.dim).child("Stashes"))
      .when(Boolean(this.err), (e) => e.child(div().id("stash-err").px(8).py(6).max_h(120).overflow_y_scroll().rounded(5).border_1().border_color(t.ansi1).text_size(11).text_color(t.ansi1).child(this.err)))
      .child(v_flex().id("stash-list").flex_1().min_h(0).gap(4).overflow_y_scroll()
        .when(list === null, (e) => e.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("Loading…")))
        .when(list?.length === 0, (e) => e.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("No stashes")))
        .children((list ?? []).map((en) => {
          const open = this.openRef === en.hash, n = en.files.length;
          return v_flex().id(`sh-${en.hash}`).flex_none().p(6).gap(4).rounded(6).border_1().border_color(t.border)
            .child(h_flex().id(`sh-head-${en.hash}`).gap(6).items_start().cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { this.openRef = open ? null : en.hash; cx.notify(); })
              .child(div().w(10).flex_none().mt(2).text_size(10).text_color(t.muted).child(open ? "▾" : "▸"))
              .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).child(en.msg)))
            .when(open, (e) => e.child(v_flex().pl(16).max_h(110).overflow_y_scroll().id(`sh-files-${en.hash}`).children(en.files.slice(0, 200).map((f, i) => div().id(`sf-${i}`).truncate().text_size(11).text_color(t.muted).child(f)))))
            .child(h_flex().gap(6).items_center()
              .child(div().flex_1().min_w(0).pl(16).truncate().text_size(10.5).text_color(t.dim).child(`${n} file${n === 1 ? "" : "s"} · ${ago(en.at)}`))
              .child(btn(`su-${en.hash}`, "Pop", (cx) => this.stashAct("pop", en, cx), t.accent))
              .child(btn(`sa-${en.hash}`, "Apply", (cx) => this.stashAct("apply", en, cx)))
              .child(btn(`sd-${en.hash}`, this.sure === en.hash ? "Drop?" : "Drop", (cx) => {
                if (this.sure === en.hash) this.stashAct("drop", en, cx); else { this.sure = en.hash; cx.notify(); }
              }, t.ansi1)));
        })));
  }

  // The ⋯ dropdown: every display pref, checkmarked (shared prefs; the panel copy reacts).
  viewMenuView() {
    const t = theme(), p = getPrefs(), repo = typeof props().viewMenu === "object" ? props().viewMenu : null;
    const pinned = pinnedBase(repo?.id), baseName = (pinned ?? baseNow(repo?.id))?.replace(/^origin\//, "") ?? null;
    const item = (id, label, on, pick, { color = null, off = false, keep = false } = {}) => h_flex().id(id).h(28).px(10).gap(8).items_center().rounded(6).text_size(12.5)
      .when(off, (e) => e.text_color(t.dim)).when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { if (off) return; pick(cx); if (!keep) closeOverlay(props()?.overlay); })
      .child(div().w(14).text_size(12).text_color(t.accent).child(on ? "✓" : "")).child(div().flex_1().truncate().when(Boolean(color), (e) => e.text_color(color).font_semibold()).child(label));
    const sh = repo?.stash ?? { k: 0, n: 0 }, sv = repo?.shelf ?? { k: 0, n: 0 };
    const files = (n) => `${n} file${n === 1 ? "" : "s"}`;
    const line = () => div().h(1).my(3).bg(t.border);
    return v_flex().p(6).gap(1).w_full().bg(t.raised).text_color(t.foreground)
      .child(item("vm-head", "Uncommitted changes", p.scope === "head", () => setPrefs({ scope: "head" })))
      .child(item("vm-base", baseName ? `Branch changes vs ${baseName}` : "Branch changes vs base", p.scope === "base", () => setPrefs({ scope: "base" })))
      .when(Boolean(repo), (e) => e.child(item("vm-pick", pinned ? "Compare with… (chosen)" : "Compare with… (auto)", false, () => openOverlay({ mod: "wb-changes", kind: "popup", width: 260, height: 360, props: { basePicker: repo } }))))
      .child(line())
      .when(Boolean(repo), (e) => e
        .child(item("vm-shelve", "Shelve changes", false, (cx) => this.shelveAll(repo, null, cx), { off: !repo.dirty, keep: true }))
        .child(item("vm-shelf", sv.n ? `Shelf (${files(sv.n)})` : "Shelf", false, () => openOverlay({ mod: "wb-changes", kind: "popup", width: 400, height: 440, props: { shelf: { root: repo.root, on: repo.on } } }), { color: sv.n ? t.accent : null }))
        .child(line())
        .child(item("vm-stash", "Stash changes", false, (cx) => this.stash(repo, cx), { off: !repo.dirty, keep: true }))
        .child(item("vm-unstash", sh.n ? `Unstash changes (${files(sh.n)})` : "Unstash changes…", false, () => openOverlay({ mod: "wb-changes", kind: "popup", width: 400, height: 440, props: { stash: { root: repo.root, on: repo.on } } }), { color: sh.n ? t.accent : null }))
        .child(line()))
      .child(item("vm-list", "List", p.view === "list", () => setPrefs({ view: "list" })))
      .child(item("vm-tree", "Tree", p.view === "tree", () => setPrefs({ view: "tree" })))
      .child(line())
      .child(item("vm-branch", "Log: this branch", !p.logAll, () => setPrefs({ logAll: false })))
      .child(item("vm-all", "Log: all branches", p.logAll, () => setPrefs({ logAll: true })))
      .child(line())
      .child(item("vm-log", "Show log", p.logOpen, () => setPrefs({ logOpen: !p.logOpen })));
  }

  // "Compare with…": the repo's branches (remote first), Auto on top; the choice is kept per repo and switches to branch changes.
  loadBranches({ root, on }, cx) {
    cx.spawn(async (cx) => {
      const r = await exec("git", ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes", "refs/heads"], { cwd: root, on });
      const all = r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter((b) => b && b !== "origin" && !b.endsWith("/HEAD")) : [];
      const rank = (b) => { const i = BASE_NAMES.indexOf(b.replace(/^[^/]+\//, "")); return i < 0 ? 99 : i; };
      const remote = all.filter((b) => b.startsWith("origin/")), local = all.filter((b) => !b.startsWith("origin/") && !all.includes(`origin/${b}`));
      this.branches = [...remote, ...local].map((b, i) => ({ b, i })).sort((x, y) => rank(x.b) - rank(y.b) || x.i - y.i).map((x) => x.b).slice(0, 300);
      cx.notify();
    });
  }

  basePickerView() {
    const t = theme(), repo = props().basePicker, cur = pinnedBase(repo.id);
    const pick = (ref) => { setPinnedBase(repo.id, ref); setPrefs({ scope: "base" }); closeOverlay(props()?.overlay); };
    const item = (id, label, on, ref, hint) => h_flex().id(id).h(26).px(8).gap(6).flex_none().items_center().rounded(5).cursor_pointer().text_size(12).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => pick(ref))
      .child(div().w(12).text_color(t.accent).child(on ? "✓" : "")).child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(hint), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(hint)));
    return v_flex().id("base-picker").p(6).gap(1).w_full().h_full().overflow_y_scroll().bg(t.raised).text_color(t.foreground)
      .child(div().px(8).py(4).text_size(11).text_color(t.dim).child("Compare branch changes with"))
      .child(item("bp-auto", "Auto", !cur, null, cur ? "" : (baseNow(repo.id) ?? "").replace(/^origin\//, "")))
      .when(this.branches === null, (e) => e.child(div().px(8).py(4).text_size(12).text_color(t.dim).child("Loading branches…")))
      .children((this.branches ?? []).map((b, i) => item(`bp-${i}`, b, cur === b, b)));
  }

  // The author filter's list: All, me, then the log's authors by commit count.
  authorMenuView() {
    const t = theme(), cur = getAuthor(), { authors = [], me = "" } = props() ?? {};
    const item = (id, label, name, hint) => h_flex().id(id).h(26).px(8).gap(6).items_center().rounded(5).cursor_pointer().flex_none().text_size(12).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => { setAuthor(name); closeOverlay(props()?.overlay); })
      .child(div().w(12).text_size(12).text_color(t.accent).child(cur === name ? "✓" : "")).child(div().flex_1().min_w(0).truncate().child(label))
      .when(Boolean(hint), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(hint)));
    return v_flex().id("author-menu").p(6).gap(1).w_full().h_full().overflow_y_scroll().bg(t.raised).text_color(t.foreground)
      .child(item("au-all", "All authors", null))
      .when(Boolean(me), (e) => e.child(item("au-me", "Me", me, me)))
      .children(authors.map((a, i) => item(`au-${i}`, a, a)));
  }

  // Right-click on a changed file or folder: its menu, a popup copy of this mod (see fileMenuView).
  fileMenu(paths, label, single, cx, dir = null) {
    cx.stop_propagation();
    if (!this.root || !paths.length) return;
    openOverlay({ mod: "wb-changes", kind: "popup", width: 280, height: single ? 192 : 158, props: { fileMenu: { root: this.root, on: this.on ?? null, paths, label, single, dir } } });
  }

  // Add to .gitignore: the file (or the folder, from a folder row) as a root-anchored entry in the repo's
  // .gitignore, skipping lines already there. Tracked files are then untracked (kept on disk), or the
  // ignore would do nothing; that removal is staged, like `git rm --cached`.
  async ignore({ root, on, paths, dir }) {
    const esc = (p) => p.replace(/([\\*?\[\]])/g, "\\$1").replace(/ $/, "\\ ");
    const want = dir ? [`/${esc(dir)}/`] : paths.map((p) => `/${esc(p)}`);
    let cur = "";
    try { cur = (await readTextFile(`${root}/.gitignore`, { on })) ?? ""; } catch { cur = ""; }
    const have = new Set(cur.split(/\r?\n/).map((l) => l.trim()));
    const add = want.filter((e) => !have.has(e));
    if (add.length) {
      const text = (cur && !cur.endsWith("\n") ? "\n" : "") + add.join("\n") + "\n";
      const w = await exec("sh", ["-c", 'printf %s "$1" >> .gitignore', "sh", text], { cwd: root, on });
      if (w.code !== 0) throw new Error((w.stderr || w.stdout || "could not write .gitignore").trim());
    }
    const tracked = await exec("git", ["--literal-pathspecs", "ls-files", "-z", "--", ...paths], { cwd: root, on });
    const untrack = tracked.code === 0 ? tracked.stdout.split("\0").filter(Boolean) : [];
    if (untrack.length) {
      const r = await exec("git", ["--literal-pathspecs", "rm", "-r", "-q", "--cached", "-f", "--ignore-unmatch", "--", ...untrack], { cwd: root, on });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    }
    return { added: add, untracked: untrack.length };
  }

  // Rollback, like the IDE's: tracked files go back to HEAD (index and working tree); files HEAD doesn't
  // have (new, untracked) are removed from the index and deleted. Runs in the popup, which closes after.
  async rollback({ root, on, paths }) {
    const git = (args) => exec("git", ["--literal-pathspecs", ...args], { cwd: root, on });
    // A failed lookup must not make every file look new (and get deleted): only a repo without commits has no HEAD.
    const ls = await git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD", "--", ...paths]);
    if (ls.code !== 0 && (await git(["rev-parse", "--verify", "-q", "HEAD"])).code === 0) throw new Error((ls.stderr || "git ls-tree failed").trim());
    const inHead = new Set(ls.code === 0 ? ls.stdout.split("\0").filter(Boolean) : []);
    const old = paths.filter((p) => inHead.has(p)), fresh = paths.filter((p) => !inHead.has(p));
    if (old.length) {
      const r = await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...old]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    }
    if (fresh.length) {
      await git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "-f", "--", ...fresh]);
      const r = await exec("rm", ["-f", "--", ...fresh], { cwd: root, on });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
    }
    return { old: old.length, fresh: fresh.length };
  }

  fileMenuView() {
    const t = theme(), m = props().fileMenu, n = m.paths.length;
    const close = () => closeOverlay(props()?.overlay);
    const item = (id, label, action, danger = false) => h_flex().id(id).h(30).px(10).gap(8).items_center().rounded(6).cursor_pointer()
      .text_size(12.5).text_color(danger ? t.ansi1 : t.foreground).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => action(cx)).child(label);
    const what = n === 1 ? m.label : `${n} files in ${m.label}`;
    if (this.confirming) return v_flex().p(8).gap(6).w_full().bg(t.raised).text_color(t.foreground)
      .child(div().text_size(12).font_semibold().child(`Roll back ${what}?`))
      .child(div().text_size(11).text_color(t.muted).child("Local changes are lost; files not in HEAD are deleted."))
      .child(h_flex().gap(6).justify_end()
        .child(item("rb-cancel", "Cancel", () => close()))
        .child(item("rb-go", this.reverting ? "Rolling back…" : "Roll back", (cx) => {
          if (this.reverting) return;
          this.reverting = true; cx.notify();
          cx.spawn(async (cx) => {
            try { await this.rollback(m); }
            catch (e) { notify({ title: "Rollback failed", body: String(e.message ?? e), level: "error" }); }
            setShared("wb.changes.reverted", Date.now());
            close();
          });
        }, true)));
    return v_flex().p(6).gap(1).w_full().bg(t.raised).text_color(t.foreground)
      .when(m.single, (e) => e.child(item("fm-diff", "Show diff", () => { setShared("wb.changes.openDiff", { path: m.paths[0], ts: Date.now() }); close(); })))
      .when(m.single, (e) => e.child(item("fm-copy", "Copy path", (cx) => { cx.write_to_clipboard(`${m.root}/${m.paths[0]}`); close(); })))
      .child(item("fm-ignore", m.dir ? "Add folder to .gitignore" : n === 1 ? "Add to .gitignore" : `Add ${n} files to .gitignore`, (cx) => cx.spawn(async () => {
        try {
          const r = await this.ignore(m);
          const body = (r.added.length ? r.added.join(", ") : "Already listed") + (r.untracked ? ` · ${r.untracked} tracked file${r.untracked === 1 ? "" : "s"} untracked (kept on disk)` : "");
          notify({ title: "Added to .gitignore", body, level: "info", timeout: 3000 });
        } catch (e) { notify({ title: "Couldn't add to .gitignore", body: String(e.message ?? e), level: "error" }); }
        setShared("wb.changes.reverted", Date.now());
        close();
      })))
      .child(item("fm-shelve", "Shelve changes", (cx) => { this.shelveAll(m, m.paths, cx); }))
      .child(item("fm-rollback", n === 1 ? "Rollback…" : `Rollback ${n} files…`, (cx) => { this.confirming = true; cx.notify(); }, true));
  }

  render(cx) {
    if (props()?.fileMenu) return this.fileMenuView();
    if (props()?.menu) return this.menuView();
    if (props()?.commitMenu) return this.commitMenuView();
    if (props()?.viewMenu) return this.viewMenuView();
    if (props()?.stash) return this.stashView();
    if (props()?.shelf) return this.shelfView();
    if (props()?.authorMenu) return this.authorMenuView();
    if (props()?.basePicker) return this.basePickerView();
    if (key() !== this.context) this.refresh(cx);
    if (this.repoId && this.scope === "base" && pinnedBase(this.repoId) !== (this.pinSeen ?? null)) { this.pinSeen = pinnedBase(this.repoId); this.refresh(cx); }
    // The file menu's actions: a rollback reloads the list; Show diff opens it like a click.
    const rev = shared("wb.changes.reverted") ?? 0, od = shared("wb.changes.openDiff");
    if (rev > (this.revSeen ?? BOOT)) { this.revSeen = rev; this.refresh(cx); }
    if (od && od.ts > (this.odSeen ?? BOOT)) { this.odSeen = od.ts; if (this.files.some((f) => f.path === od.path)) cx.spawn(async (cx) => this.pick(od.path, cx)); }
    // Prefs changed in the ⋯ popup: a new scope reloads the list (the log follows its own pref in log.sync).
    const pr = getPrefs();
    this.view = pr.view;
    if (pr.scope !== this.scope) { this.scope = pr.scope; this.files = []; this.open = null; this.closed = false; this.note = null; this.refresh(cx); }
    this.log.sync(cx);
    const t = theme();
    const rows = this.listRows(), tree = this.view === "tree", unc = this.unc();
    const nChecked = this.files.filter((f) => !unc.has(f.path)).length, total = this.files.length, allState = nChecked === 0 ? 0 : nChecked === total ? 1 : 2;
    const ro = this.branchView(), roTip = "Branch changes are shown: switch to Uncommitted changes (⋯) to commit";
    const nCommit = this.toCommit().length, stash = this.stash ?? { k: 0, n: 0 }, shelf = this.shelf ?? { k: 0, n: 0 }, stashN = stash.n + shelf.n;
    const enabled = Boolean(!ro && this.message.trim() && nCommit && this.root && !this.busy && !this.loading);
    const generating = running(this.repoId);
    const genEnabled = Boolean(!ro && this.root && !generating && !this.busy && !this.loading && this.context === key());
    const noBase = this.scope === "base" && Boolean(this.root) && !this.base && !this.loading;
    const sec = S.sectionOf("wb-changes"), ov = S.overlay(sec);
    const nConflicts = (this.files ?? []).filter((f) => f.status === "U").length;
    const lr = this.log.current();
    // The hint goes away when the repo or branch it was for is no longer the one shown.
    if (this.prHint && (this.prHint.id !== this.repoId || (lr?.branch && lr.branch !== this.prHint.branch))) this.prHint = null;
    const hint = this.prHint;
    const hbtn = (id, label, tip, icon, act, extra = null) => h_flex().id(id).h(22).px(7).gap(4).flex_none().items_center().rounded(6).cursor_pointer().border_1().border_color(t.border)
      .text_size(11).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { cx.stop_propagation(); act(cx); })
      .child(icon).child(label).when(Boolean(extra), (e) => e.child(extra));
    // The popup gets this place and its origin remote, found here: a popup copy starts with empty storage,
    // and its own lookup on start proved unreliable, so it would sit on "open a project folder".
    const popup = (mod, width) => (cx) => cx.spawn(async () => {
      const loc = location(), lk = `${loc.on}|${loc.cwd}`;
      const o = this.root ? await exec("git", ["remote", "get-url", "origin"], { cwd: this.root, on: this.on ?? null }).catch(() => null) : null;
      const remote = o?.code === 0 ? remoteOf(o.stdout.trim()) : null;
      openOverlay({ mod, kind: "popup", width, height: 620, props: { popup: true, lk, remote } });
    });
    return v_flex().id("changes").size_full().min_h(0).relative().rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.typing) { this.typing = false; this.handle.focus(); cx.stop_propagation(); cx.notify(); return; }
      })
      // The splitters (commit box, log): the handle grabs, the panel tracks the drag even outside it.
      .on_mouse_move((e, cx) => {
        const d = this.splitDrag;
        if (!d) return;
        const z = settings().zoom || 1, log = d.kind === "log", lo = log ? LOG_MIN : COMMIT_MIN, hi = log ? LOG_MAX : COMMIT_MAX;
        // The handle sits above what it sizes: dragging up grows it.
        const h = Math.round(Math.max(lo, Math.min(hi, d.h - (e.position.y - d.y) / z)));
        if (h !== (log ? this.logH : this.commitH)) { if (log) this.logH = h; else this.commitH = h; cx.notify(); }
      })
      .on_mouse_up("left", () => this.endSplit())
      .on_hover((hovered) => { if (!hovered) this.endSplit(); })
      .child(S.header(h_flex().h(42).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border), sec, 44)
        .child(S.mark(sec))
        .child(div().font_semibold().child("Changes"))
        .child(div().id("file-count").px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted).flex_none().tooltip(nChecked < total ? `${nChecked} of ${total} files checked` : `${total} files`).child(String(total)))
        .when(installed("wb-tasks"), (e) => e.child(hbtn("open-tasks", "Tasks", "Tasks", svg("mods/wb-changes/icons/jira.svg").size(12), popup("wb-tasks", 440))))
        .when(installed("wb-prs"), (e) => e.child(hbtn("open-prs", "PR", "Pull requests", svg("mods/wb-changes/icons/pr.svg").size(12), popup("wb-prs", 460))))
        // Only while files are unmerged (a rebase/merge stopped, or an autostash that didn't apply): opens wb-conflicts.
        .when(nConflicts > 0 && Boolean(this.root), (e) => e.child(h_flex().id("resolve").h(22).px(8).gap(5).flex_none().items_center().rounded(6).cursor_pointer()
          .bg(t.blocked).text_size(11).font_semibold().text_color(t.solid_foreground).hover((s) => s.opacity(0.85))
          .tooltip(`${nConflicts} conflicted file${nConflicts === 1 ? "" : "s"}: open the conflicts dialog`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); openConflicts(this.root, this.on); })
          .child(`Resolve ${nConflicts}`)))
        .child(div().flex_1())
        .child(div().id("view-menu").size(22).flex_none().relative().flex().items_center().justify_center().rounded(6).cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover)).tooltip(stashN ? [shelf.n ? `${shelf.n} shelved file${shelf.n === 1 ? "" : "s"} in ${shelf.k} shelf${shelf.k === 1 ? "" : "s"}` : "", stash.n ? `${stash.n} stashed file${stash.n === 1 ? "" : "s"} in ${stash.k} stash${stash.k === 1 ? "" : "es"}` : ""].filter(Boolean).join(" · ") : noBase ? "No base branch (origin/HEAD, main, master) · showing uncommitted" : "View options")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => openOverlay({ mod: "wb-changes", kind: "popup", width: 240, height: this.root ? 400 : 250, props: { viewMenu: this.root ? { root: this.root, on: this.on ?? null, id: this.repoId, stash, shelf, dirty: this.files.some((f) => f.dirty !== false) } : true } })).child("⋯")
          .when(stashN > 0, (e) => e.child(div().absolute().top(-3).right(-4).h(12).min_w(12).px(3).rounded(6).flex().items_center().justify_center().bg(t.accent).text_color(t.accent_foreground).text_size(8.5).font_semibold().child(stashN > 99 ? "99+" : String(stashN))))))
      .when(total > 0, (e) => e.child(h_flex().h(26).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .when(!ro, (e) => e.child(this.checkbox("cb-all", allState, t, (cx) => this.setChecked(this.files.map((f) => f.path), allState !== 1, cx))))
        .child(div().text_size(11).text_color(t.dim).child(this.base && this.scope === "base" ? `Changes vs ${this.base}` : "Select all"))))
      // overflow_y_scrollbar() wraps the list, so its flex sizing never reached the panel's layout.
      .child(div().flex_1().min_h(44).relative()
        .child(v_flex().id("changes-list").absolute().inset_0().overflow_y_scroll().p(6).children(rows.map((r) => {
        if (r.dir) return this.dirRow(r, t);
        const f = r.file, parts = tree ? [] : f.path.split("/"), name = tree ? r.name : parts.pop();
        const kind = f.status === "U" ? "X" : f.fresh ? "U" : f.status;
        return h_flex().id(`change-${f.path}`).h(ITEM).flex_none().px(8).pl(tree ? 8 + r.depth * INDENT + 18 : 8).gap(6).items_center().rounded(5).cursor_pointer().when(this.open === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pick(f.path, cx))
          .on_mouse_down("right", (_e, cx) => this.fileMenu([f.path], f.path.split("/").pop(), true, cx))
          .when(!ro, (e) => e.child(this.checkbox(`cb-${f.path}`, unc.has(f.path) ? 0 : 1, t, (cx) => this.setChecked([f.path], unc.has(f.path), cx))))
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : "")).child(div().max_w(260).min_w(0).truncate().text_color(nameColor(kind)).when(kind === "D", (s) => s.line_through()).child(name)))
          .when(f.add > 0, (e) => e.child(div().text_size(11).text_color(t.ansi2).child(`+${f.add}`))).when(f.del > 0, (e) => e.child(div().text_size(11).text_color(t.ansi1).child(`−${f.del}`)));
      })).when(!this.files.length, (e) => e.child(div().p(8).text_color(t.dim).child(this.error || (this.loading ? "Loading changes…" : this.root ? (this.base ? `No changes since ${this.base}` : "No uncommitted changes") : "No folder")))))
        .child(Scrollbar.vertical("changes-list").absolute().inset_0()))
      .when(this.limited, el => el.child(div().px(12).py(4).text_size(11).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .when(Boolean(this.note), (e) => e.child(div().px(10).pb(8).text_size(11).text_color(t.ansi1).child(this.note)))
      // Explicit height: the layout under-measures the Textarea inside, which pushed the buttons off the bottom.
      // 10+10 padding, 8 handle, 8+8 gaps, 30 buttons, 1 border (+ 26 and a gap for the PR hint).
      .child(v_flex().flex_none().h(this.commitH + 75 + (hint ? 34 : 0)).overflow_hidden().p(10).gap(8).border_t(1).border_color(t.border)
        .child(div().id("commit-split").h(12).flex_none().ml(-10).mr(-10).mt(-4).flex().items_center().justify_center().cursor_row_resize().tooltip("Drag to resize the message box").hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (e, cx) => { this.splitDrag = { kind: "commit", y: e.position.y, h: this.commitH }; cx.stop_propagation(); })
          .child(div().w(36).h(4).rounded(2).bg(t.border)))
        .child(div().id("commit-message").w_full().h(this.commitH).flex_none().overflow_hidden().px(10).py(6).rounded(8).border_1().border_color(this.typing ? t.accent : t.border).cursor_text().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Textarea.new(this.input).w_full().h(this.commitH - 14).text_size(12).text_color(t.foreground)))
        .when(Boolean(hint), (e) => e.child(h_flex().h(26).flex_none().rounded(8).border_1().border_color(t.accent).bg(t.selected).items_center().overflow_hidden()
          .child(h_flex().id("pr-hint").flex_1().min_w(0).h_full().px(10).items_center().cursor_pointer().text_size(11.5).text_color(t.accent).hover((s) => s.bg(t.hover)).tooltip("Open the pull request dialog")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              const h = this.prHint; if (!h) return;
              this.prHint = null; cx.notify();
              openOverlay({ mod: "wb-prs", kind: "dialog", modal: true, width: 620, height: 0.85, props: { create: { repo: h.repo } } });
            }).child(div().truncate().child(`Pushed ${hint?.branch} · Create pull request?`)))
          .child(div().id("pr-hint-x").w(26).h_full().flex().items_center().justify_center().cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover)).tooltip("Dismiss")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { this.prHint = null; cx.notify(); }).child("✕"))))
        .child(h_flex().gap(8).items_center()
          .child(h_flex().id("generate").h(30).flex_none().rounded(8).overflow_hidden().border_1().border_color(genEnabled ? t.accent : t.border)
            .child(h_flex().id("generate-run").px(12).h_full().items_center().gap(6).text_size(12).text_color(generating ? t.accent : genEnabled ? t.accent : t.dim).when(genEnabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover))).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.generate(cx)).tooltip(ro ? roTip : `Write the commit message from the ${nChecked < total ? "checked files' " : ""}diff with ${modelFor("commit", this.pk)?.name ?? "no model"} (${describe(modelFor("commit", this.pk))})${genAction() === "push" ? ", then commit the checked files with it and push" : ""}`)
              .child(generating ? svg("mods/wb-changes/icons/spinner.svg").size(12).text_color(t.accent).spin(900) : svg("mods/wb-changes/icons/layers.svg").size(12))
              .child(generating ? "Generating…" : genAction() === "push" ? "Gen & Push" : "Generate"))
            .child(div().id("generate-menu").w(26).h_full().flex().items_center().justify_center().border_l(1).border_color(t.border).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("More").on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => openOverlay({ mod: "wb-changes", kind: "popup", width: 300, height: 26 * Math.max(1, models().length) + 197, props: { menu: true, project: this.pk } })).child(svg("mods/wb-changes/icons/chevron-down.svg").size(12))))
          .child(div().flex_1())
          .child(h_flex().id("commit").h(30).flex_none().rounded(8).overflow_hidden().bg(enabled ? t.solid : t.raised)
            .child(h_flex().id("commit-run").px(14).h_full().items_center().text_size(12).text_color(enabled ? t.solid_foreground : t.dim).when(enabled, (e) => e.cursor_pointer()).when(ro, (e) => e.tooltip(roTip)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => this.commit(cx))
              .tooltip((commitAction() === "push" ? "Commit the checked files with this message, then push to the same-named branch on origin" : "Commit the checked files with this message") + (nChecked ? "" : " · nothing checked"))
              .child(this.busy ? (this.phase ?? "Committing…") : commitAction() === "push" ? "Commit & Push" : "Commit"))
            .child(div().id("commit-menu").w(26).h_full().flex().items_center().justify_center().border_l(1).border_color(t.border).text_color(enabled ? t.solid_foreground : t.muted).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip("Commit or Commit and Push").on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => openOverlay({ mod: "wb-changes", kind: "popup", width: 190, height: 74, props: { commitMenu: true } })).child(svg("mods/wb-changes/icons/chevron-down.svg").size(12))))))
      .child(this.log.view(t, { open: pr.logOpen, h: this.logH, startDrag: (e) => { this.splitDrag = { kind: "log", y: e.position.y, h: this.logH }; }, toggle: () => setPrefs({ logOpen: !pr.logOpen }) }))
      .when(Boolean(ov), (e) => e.child(ov));
  }
}
