'use strict';
// Notifications, as the desktop's (wb-bell, wb-toast, Settings > Alerts): when an agent needs you (blocked) or
// finishes while nobody looks at it (done), a sound plays and a card appears that goes there when tapped; a blocked
// card stays until the agent is answered anywhere. The bell lists every unread agent (blocked first) with what was
// asked, how long ago and the money (this request / the whole session). With the page in the background a system
// notification is posted too (needs permission and the https address). Loaded before app.js; uses its helpers at call time.

const I_BELL = '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/></svg>'; // Lucide bell (ISC)
const usd = (c) => c == null ? '' : c >= 10 ? `$${Math.round(c)}` : c >= 1 ? `$${c.toFixed(1)}` : `$${c.toFixed(2)}`;
const noteAgo = (ms) => {
  if (!ms) return '';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
};
const allTerms = () => state.spaces.flatMap((s) => s.tabs.flatMap((t) => t.terminals));
const unreadList = () => allTerms().filter((x) => x.status === 'done' || x.status === 'blocked')
  .sort((a, b) => (b.status === 'blocked') - (a.status === 'blocked') || (b.since || 0) - (a.since || 0));
const noteSay = (x) => ({
  head: `${ownerName(x.address) || 'Project'} · ${x.status === 'blocked' ? 'needs you' : 'finished'}`,
  line: x.ask || (x.app && !/^Claude Code$/i.test(x.title) ? x.title.replace(/^[^\p{L}\p{N}]+/u, '').trim() : '') || x.msg || progName(x),
  cost: x.cost ? `${usd(x.req)} / ${usd(x.cost)}` : '',
});
const bellBtn = (cls) => { const n = unreadList().length; return `<button class="${cls} bell${n ? ' has' : ''}" data-act="bell" aria-label="Notifications" title="Notifications">${I_BELL}${n ? `<span class="bn">${n}</span>` : ''}</button>`; };

// ---- settings (per browser) ----
const noteSoundOn = () => { try { return localStorage.getItem('hm-sound') !== '0'; } catch { return true; } };
const sysState = () => !('Notification' in window) || !isSecureContext ? 'unavailable' : Notification.permission; // default | granted | denied

// ---- sound: two short tones for done, three for blocked. A browser plays audio only after a first tap or key. ----
let noteCtx = null;
function noteUnlock() { try { noteCtx = noteCtx || new (window.AudioContext || window.webkitAudioContext)(); if (noteCtx.state === 'suspended') noteCtx.resume(); } catch {} }
addEventListener('pointerdown', noteUnlock, { capture: true, passive: true });
addEventListener('keydown', noteUnlock, { capture: true, passive: true });
function noteSound(kind) {
  if (!noteSoundOn()) return;
  try { navigator.vibrate && navigator.vibrate(kind === 'blocked' ? [120, 80, 120, 80, 200] : [120, 80, 120]); } catch {}
  if (!noteCtx || noteCtx.state !== 'running') return;
  const tones = kind === 'blocked' ? [[660, 0], [660, 0.2], [880, 0.4]] : [[587, 0], [880, 0.16]];
  for (const [hz, at] of tones) {
    const o = noteCtx.createOscillator(), g = noteCtx.createGain(), t = noteCtx.currentTime + at;
    o.type = 'sine'; o.frequency.value = hz;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.22, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    o.connect(g).connect(noteCtx.destination); o.start(t); o.stop(t + 0.2);
  }
}

// ---- system notifications (page in the background) ----
async function sysNote(x, say) {
  if (sysState() !== 'granted') return;
  const opt = { body: say.line + (say.cost ? `\n${say.cost}` : ''), tag: 'hm-' + x.address, renotify: true, icon: '/icon-192.png', data: { go: '/t/' + x.address }, requireInteraction: x.status === 'blocked' };
  try { const reg = await navigator.serviceWorker.ready; await reg.showNotification(say.head, opt); }
  catch { try { const n = new Notification(say.head, opt); n.onclick = () => { window.focus(); location.hash = opt.data.go; n.close(); }; } catch {} }
}
async function sysClear(addr) {
  if (sysState() !== 'granted' || !navigator.serviceWorker) return;
  try { const reg = await navigator.serviceWorker.ready; for (const n of await reg.getNotifications({ tag: 'hm-' + addr })) n.close(); } catch {}
}
if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data && e.data.go) location.hash = e.data.go; });

// ---- cards ----
const noteCards = new Map(); // address -> { el, status, timer }
function noteDrop(addr) { const c = noteCards.get(addr); if (!c) return; clearTimeout(c.timer); c.el.remove(); noteCards.delete(addr); }
function noteCard(x, say) {
  noteDrop(x.address);
  const el = document.createElement('div');
  el.className = 'note ' + x.status;
  el.innerHTML = `<span class="dot ${x.status}"></span><div class="main"><div class="nh"><b>${esc(say.head)}</b>${say.cost ? `<span class="nc">${esc(say.cost)}</span>` : ''}</div><div class="nl">${esc(say.line)}</div></div><button class="xbtn" aria-label="Dismiss">×</button>`;
  el.onclick = (e) => { noteDrop(x.address); if (!e.target.closest('.xbtn')) location.hash = '/t/' + x.address; };
  $('#notes').appendChild(el);
  // A finished agent's card leaves by itself; one that waits for you stays until it is answered or tapped.
  noteCards.set(x.address, { el, status: x.status, timer: x.status === 'blocked' ? 0 : setTimeout(() => noteDrop(x.address), 9000) });
}
// Looking at it: its terminal is on this screen and the page is in front.
const noteLooking = (addr) => !document.hidden && (isWide() ? tviews.has(addr) : view && view.kind === 't' && view.id === addr);

// ---- every state push ----
let noteLast = null; // address -> status at the previous push
function notesOnState() {
  const now = new Map(allTerms().map((x) => [x.address, x]));
  if (noteLast) for (const [a, x] of now) {
    const was = noteLast.get(a);
    if (was === undefined || was === x.status) continue;
    if (x.status === 'blocked' || x.status === 'done') {
      const say = noteSay(x);
      noteSound(x.status);
      if (!noteLooking(a)) { noteCard(x, say); if (document.hidden) sysNote(x, say); }
    } else if (was === 'blocked' || was === 'done') sysClear(a);
  }
  for (const [a, c] of noteCards) { const x = now.get(a); if (!x || x.status !== c.status) noteDrop(a); }
  noteLast = new Map([...now].map(([a, x]) => [a, x.status]));
  const n = unreadList().length;
  try { if (navigator.setAppBadge) n ? navigator.setAppBadge(n) : navigator.clearAppBadge(); } catch {}
  if ($('#bellbody')) bellRender();
}

// ---- the bell ----
function bellRender() {
  const el = $('#bellbody'); if (!el) return;
  const list = unreadList(), sys = sysState();
  el.innerHTML = (list.length ? list.map((x) => { const say = noteSay(x); return `<div class="brow" data-go="/t/${esc(x.address)}"><span class="dot ${x.status}"></span><div class="main"><div class="nh"><b>${esc(ownerName(x.address) || 'Project')}</b><span class="st ${x.status}">${x.status === 'blocked' ? 'needs you' : 'finished'}</span>${modelTag(x)}</div><div class="nl">${esc(say.line)}</div></div><div class="br"><span>${noteAgo(x.since)}</span><span title="This request / the whole session">${esc(say.cost)}</span></div></div>`; }).join('') : '<div class="cnote" style="padding:16px">All read</div>')
    + `<div class="noteset"><button class="small" data-act="notesound">Sound: ${noteSoundOn() ? 'on' : 'off'}</button><button class="small" data-act="notesys"${sys === 'granted' ? ' disabled' : ''}>System notifications: ${sys === 'granted' ? 'on' : sys === 'denied' ? 'blocked in the browser' : sys === 'unavailable' ? 'need https' : 'turn on'}</button><button class="small" data-act="notetest">Test</button></div>`;
  bind(el);
}
const noteActs = {
  bell() { sheetList = null; sheetPrev = null; const n = unreadList().length; openSheet('Notifications' + (n ? ` · ${n} unread` : ''), '<div id="bellbody"></div>'); bellRender(); },
  notesound() { try { localStorage.setItem('hm-sound', noteSoundOn() ? '0' : '1'); } catch {} bellRender(); noteSound('done'); },
  async notesys() {
    const s = sysState();
    if (s === 'unavailable') return toast('System notifications need the https address (port 7682, install the CA once) or the installed app', 8000);
    if (s === 'denied') return toast('Notifications are blocked for this site in the browser settings', 6000);
    try { await Notification.requestPermission(); } catch {}
    bellRender();
  },
  notetest() {
    const x = { address: 'test', status: 'done' }, say = { head: 'Herdr · test', line: 'This is how a finished agent looks', cost: '' };
    noteSound('done'); noteCard(x, say); if (sysState() === 'granted') sysNote({ address: 'test', status: 'done' }, say);
  },
};
