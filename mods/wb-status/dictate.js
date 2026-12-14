// Voice typing into Herdr's terminals through OpenAI, local and remote alike.
// F5 (wb-status.press): a short press starts recording the Mac's microphone, F5 again stops it: the
// audio goes to OpenAI's transcription API and the text is pasted into the terminal that had
// the keyboard when recording started (terminal.paste: works for terminals on other machines
// too), without Enter. A long F5 press (held over LONG ms) is push-to-talk: it listens while held (the status
// bar takes the keyboard to see the release), and on release transcribes, pastes and, GRACE ms later, presses
// Enter, unless a key was pressed meanwhile (the status bar holds the keyboard for that and hands the keys to the
// terminal): typing means the person finishes and sends it. F6 / Shift-F5 (wb-status.cancel) during push-to-talk (held F5,
// then while transcribing) only cancels that Enter: the text is still pasted. Otherwise it, like the pill's ✕, drops the recording.
// The microphone is ./ring.py, fed by sox `rec`: it stays open for warm_minutes after a recording and keeps the
// last 2 s, so a recording starts preroll_ms before F5 reached the mod (sox needs ~250 ms to open the mic; key
// delivery and exec add more, especially while a remote machine keeps Herdr busy) and ends tail_ms after the
// release. The first press after the mic went cold has no pre-roll.
// If push-to-talk loses the keyboard while the key is held (its release then never arrives), the recording turns
// into a plain one that F5 finishes; ring.py leaves when rec stops delivering audio, so the next press starts a fresh one.
// The key: ~/.config/herdr-dictate/openai_key (outside this repo). Optional
// ~/.config/herdr-dictate/config.json: { "model", "language", "prompt", "chunking", "warm_minutes", "preroll_ms", "tail_ms" }.
// The last KEEP recordings stay in ~/.config/herdr-dictate/last/ (<time>.wav + <time>.txt, what came
// back): when a phrase goes missing, the WAV says whether the recording or the model lost it.
// The status bar (wb-status) extends this class and puts dictateView() right after its agent count:
// a mic button when idle; while recording, level bars that scroll in from the right (read from the
// growing WAV), like the ChatGPT composer. Keys: wb-status.press (F5), wb-status.cancel (F6, Shift-F5; also drops a running transcription);
// wb-status.toggle starts / stops without the press logic.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { nextCommand, exec, run, focused, theme, home, appHome, readTextFile, checking } from "herdr";

const DIR = () => `${home()}/.config/herdr-dictate`;
const DEFAULTS = {
  // Not gpt-4o-transcribe: on the same WAV it returns the whole text one time and drops the last phrase (what
  // follows a pause) the next, with or without chunking. gpt-transcribe returned all of it 30 times of 30, faster.
  model: "gpt-transcribe",
  language: "",
  chunking: "auto", // sent to gpt-4o* models only: the server cuts at pauses (VAD) first
  warm_minutes: 10, // the mic stays open (macOS's orange dot) this long after a recording; 0: closed right after
  preroll_ms: 600,
  tail_ms: 400,
  prompt: "Диктування в термінал, переважно українською, іноді англійською. Технічні слова пиши англійською: git, commit, push, Claude, Herdr, Fable, Opus, Sonnet.",
};
const MAX_SECONDS = 300;
const KEEP = 5;
const LONG = 400; // ms: an F5 held at least this long is push-to-talk, a shorter one starts / stops
const GRACE = 2000; // ms between pasting a push-to-talk phrase and its Enter: a key in between cancels the Enter
const RING = "/tmp/herdr-dictate-ring";
const BARS = 34, WINDOW = 1600; // bars shown; bytes per bar (50 ms of 16 kHz 16-bit mono)
// The RMS of each 50 ms window added to the WAV since byte $2 (after its 44-byte header); then the new size.
const LEVELS = `s=$(stat -f%z "$1" 2>/dev/null || echo 0); o=$2; [ "$o" -lt 44 ] && o=44
if [ "$s" -gt "$o" ]; then tail -c +$((o + 1)) "$1" | head -c $(( (s - o) / ${WINDOW} * ${WINDOW} )) | od -An -v -t d2 |
  awk '{for(i=1;i<=NF;i++){t+=$i*$i;n++; if(n==${WINDOW / 2}){printf "%.4f ", sqrt(t/n)/32768; t=0;n=0}}}'; fi
echo; echo $(( o + (s > o ? (s - o) / ${WINDOW} * ${WINDOW} : 0) ))`;

// One command to ./ring.py ($3), started first if it isn't running ($4: seconds it stays warm).
// A bigger sox buffer than before: with 1600 CoreAudio dropped audio ("buffer overrun. Data discarded").
const RING_CMD = `D=$1; mkdir -p "$D"; [ -p "$D/ctl" ] || { rm -f "$D/ctl"; mkfifo "$D/ctl"; }
p=$(cat "$D/pid" 2>/dev/null)
if [ -z "$p" ] || ! kill -0 "$p" 2>/dev/null; then
  [ "$2" = quit ] || [ "$2" = cancel ] && exit 0
  rm -f "$D/pid"; R=$(command -v rec || echo /opt/homebrew/bin/rec)
  nohup sh -c '"$1" -q --buffer 3200 -c 1 -r 16000 -b 16 -e signed-integer -t raw - 2>/dev/null | exec python3 -I "$2" "$3" "$4"' _ "$R" "$3" "$D" "$4" >/dev/null 2>&1 </dev/null &
  i=0; while [ ! -s "$D/pid" ] && [ $i -lt 100 ]; do sleep 0.02; i=$((i + 1)); done
  # Not running after all (no rec, no microphone): writing to the FIFO would wait forever for a reader.
  p=$(cat "$D/pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null || { echo "rec (sox) не запустився" >&2; exit 1; }
fi
printf '%s\n' "$2" > "$D/ctl"`;
// The key stays out of argv: curl reads the header from stdin.
const TRANSCRIBE = `k=$(tr -d ' \\r\\n' < "$1") || exit 3; [ -n "$k" ] || exit 3
printf 'Authorization: Bearer %s\\n' "$k" | curl -sS --fail-with-body --max-time 120 -H @- \\
  https://api.openai.com/v1/audio/transcriptions -F "model=$2" -F response_format=text -F "prompt=$3" \${4:+-F "language=$4"} \${6:+-F "chunking_strategy=$6"} -F "file=@$5"`;

export default class Dictate extends View {
  init(_props, cx) {
    this.state = "idle"; // idle | recording | transcribing | error
    this.message = "";
    this.run = 0; this.sends = 0; this.queue = [];
    this.handle = cx.focus_handle();
    if (checking()) return;
    // The bars: what the recording added since the last look, a bar per 50 ms.
    cx.timer.every(100, (cx) => {
      if (this.state !== "recording" || !this.wav) return;
      // Push-to-talk lost the keyboard (a click, a dialog): the key's release won't be seen. It becomes a plain
      // recording, which F5 finishes (without Enter), instead of one that nothing ends.
      if (this.grabbed) {
        this.lost = this.handle.is_focused() ? 0 : (this.lost ?? 0) + 1;
        if (this.lost >= 3) { this.grabbed = false; this.mode = "toggle"; cx.notify(); }
      }
      const id = this.run;
      if (this.reading) return;
      this.reading = true;
      cx.spawn(async (cx) => {
        try {
          const r = await exec("sh", ["-c", LEVELS, "_", this.wav, String(this.offset)]);
          const [vals, off] = r.stdout.split("\n");
          if (this.run !== id) return;
          this.offset = Number(off) || this.offset;
          for (const v of vals.trim().split(/\s+/).filter(Boolean)) this.levels.push(Math.min(1, Math.sqrt(Number(v)) * 3.2));
          if (this.levels.length > BARS) this.levels.splice(0, this.levels.length - BARS);
          cx.notify();
        } catch {} finally { this.reading = false; }
      });
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.state === "recording" ? this.stop(cx) : this.state !== "transcribing" && this.start(cx);
        // A held key repeats its command: only the first press acts; the release (on_key_up) decides.
        else if (c === "hold" || c === "press") {
          if (this.state === "idle" || this.state === "error" || this.state === "sending") {
            this.start(cx, c === "hold", true);
            // The status bar takes the keyboard to see the release.
            this.mode = c; this.key = c === "hold" ? "f6" : "f5"; this.pressedAt = Date.now(); this.grabbed = true; this.handle.focus();
          } else if (c === "press" && this.state === "recording" && this.mode === "toggle") this.stop(cx);
        }
        else if (c === "cancel") this.cancel(cx);
        cx.notify();
      }
    });
  }

  config() {
    return this.cfg ?? DEFAULTS;
  }

  async loadConfig() {
    try { this.cfg = { ...DEFAULTS, ...JSON.parse((await readTextFile(`${DIR()}/config.json`)) ?? "{}") }; }
    catch { this.cfg = DEFAULTS; }
  }

  ring(command) {
    const warm = Math.max(1, Math.round(Number(this.config().warm_minutes) * 60) || 1);
    return exec("sh", ["-c", RING_CMD, "_", RING, command, `${appHome()}/mods/wb-status/ring.py`, String(warm)], { timeout: 5000 })
      .then((r) => { if (r.code !== 0) throw new Error((r.stderr || "").trim() || `ring ${r.code}`); return r; });
  }

  // grab: the caller takes the keyboard for the status bar right after (to see the key's release).
  start(cx, submit = false, grab = false) {
    // Still counting down to the last phrase's Enter: it goes out now. run() acts after this script returns, so a
    // pane.focus here would land after the caller's handle.focus() and take the keyboard away: the release would
    // never be seen and the recording would never end.
    const pending = this.state === "sending" ? this.sendTarget : null;
    if (pending) this.sendNow(!grab);
    const id = ++this.run, stamp = `${Date.now()}`;
    this.submit = submit; this.noSend = false; this.mode = submit ? "hold" : "toggle"; this.grabbed = false; this.lost = 0;
    this.target = pending ?? focused()?.terminal ?? null;
    this.wav = `/tmp/herdr-dictate-${stamp}.wav`;
    this.state = "recording"; this.message = ""; this.levels = []; this.offset = 44;
    const wav = this.wav;
    cx.spawn(async (cx) => {
      try {
        await this.ring(`start ${wav} ${Number(this.config().preroll_ms) || 0}`);
        // Hit the limit on its own (ring.py finishes the WAV): transcribe what there is.
        await exec("sh", ["-c", `while [ -e "$1" ] && [ ! -e "$1.done" ]; do sleep 0.2; done`, "_", wav], { timeout: (MAX_SECONDS + 20) * 1000 });
      } catch (e) {
        if (this.run === id && this.state === "recording") return this.fail(cx, id, `Мікрофон: ${String(e.message ?? e).slice(0, 160)}`);
      }
      if (this.run === id && this.state === "recording") this.stop(cx);
    });
    cx.spawn(async () => { await this.loadConfig(); });
  }

  // F6: in push-to-talk only "no Enter" (still paste); full (the pill's ✕) or otherwise: drop it all.
  cancel(cx, full = false) {
    if (this.state === "sending") return this.abortSend();
    if (!full && !this.noSend && ((this.state === "recording" && this.mode !== "toggle") || (this.state === "transcribing" && this.submit))) {
      this.noSend = true;
      return;
    }
    if (this.state === "idle") return;
    this.run++;
    const wav = this.wav;
    if (this.grabbed && this.target && this.state === "recording") run("pane.focus", { terminal: this.target });
    this.grabbed = false;
    this.state = "idle";
    cx.spawn(async () => { await this.ring("cancel").catch(() => {}); if (wav) await exec("rm", ["-f", wav, `${wav}.done`]).catch(() => {}); });
  }

  fail(cx, id, text) {
    if (this.run !== id) return;
    this.state = "error"; this.message = text; cx.notify();
    cx.timer.after(5000, (cx) => { if (this.run === id && this.state === "error") { this.state = "idle"; cx.notify(); } });
  }

  stop(cx) {
    const id = this.run, wav = this.wav, target = this.target, submit = this.submit;
    this.state = "transcribing"; cx.notify();
    // Push-to-talk had the keyboard: give it back to the terminal now.
    if (this.grabbed && target) run("pane.focus", { terminal: target });
    this.grabbed = false;
    cx.spawn(async (cx) => {
      try {
        await this.ring(`stop ${Number(this.config().tail_ms) || 0}`).catch(() => {});
        await exec("sh", ["-c", `i=0; while [ -e "$1" ] && [ ! -e "$1.done" ] && [ $i -lt 60 ]; do sleep 0.05; i=$((i + 1)); done`, "_", wav]).catch(() => {});
        const size = await exec("sh", ["-c", `wc -c < "$1" 2>/dev/null || echo 0`, "_", wav]);
        if (Number(size.stdout.trim()) < 16000) throw new Error("Запис закороткий або мікрофон недоступний (дозволь Herdr мікрофон у System Settings → Privacy → Microphone)");
        const cfg = this.config();
        const r = await exec("sh", ["-c", TRANSCRIBE, "_", `${DIR()}/openai_key`, cfg.model, cfg.prompt, cfg.language || "", wav,
          /^gpt-4o/.test(cfg.model) ? cfg.chunking || "" : ""], { timeout: 130000 });
        if (r.code === 3) throw new Error(`Немає ключа OpenAI у ${DIR()}/openai_key`);
        if (r.code !== 0) {
          let why = (r.stdout || r.stderr).trim();
          try { why = JSON.parse(why).error?.message ?? why; } catch {}
          throw new Error(`OpenAI: ${why.slice(0, 200)}`);
        }
        // Like BarKit: no final period on a dictated phrase.
        const text = r.stdout.trim().replace(/(?<!\.)\.$/, "");
        await this.keep(wav, r.stdout);
        if (this.run !== id) return;
        if (!text) throw new Error("Нічого не почуто");
        await this.paste(text, target);
        if (this.run !== id) return;
        if (submit && !this.noSend && target) this.beginSend(cx, target);
        else this.state = "idle";
        cx.notify();
      } catch (e) {
        this.fail(cx, id, String(e.message ?? e));
      } finally {
        exec("rm", ["-f", wav, `${wav}.done`]).catch(() => {});
      }
    });
  }

  // pbcopy/pbpaste get a UTF-8 locale: Herdr's exec has none, and they'd read the bytes as Mac Roman
  // (Харе → –•–∞—Ä–µ).
  // Through the clipboard, which terminal.paste reads (bracketed paste, any machine); the person's
  // text clipboard is put back after.
  async paste(text, target) {
    const before = await exec("sh", ["-c", `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbpaste`]).catch(() => null);
    await exec("sh", ["-c", `printf %s "$1" | LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbcopy`, "_", text]);
    if (target) run("pane.focus", { terminal: target });
    run("terminal.paste", {});
    await exec("sleep", ["0.3"]);
    if (before?.stdout) await exec("sh", ["-c", `printf %s "$1" | LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbcopy`, "_", before.stdout]);
  }

  // Push-to-talk's phrase is in the terminal: Enter in GRACE ms, unless a key comes first. The status bar holds
  // the keyboard meanwhile; a key cancels the Enter and goes on to the terminal (keys typed before the keyboard is
  // back there are queued, in order), Enter sends now, Escape only cancels.
  beginSend(cx, target) {
    const seq = ++this.sends;
    this.state = "sending"; this.sendTarget = target; this.queue = [];
    this.grabbed = true; this.handle.focus();
    this.sendEnds = Date.now() + GRACE;
    cx.timer.after(GRACE, (cx) => {
      if (this.state !== "sending" || this.sends !== seq) return;
      // Clicked somewhere else meanwhile (to type there): no Enter either.
      if (!this.handle.is_focused()) { this.state = "idle"; this.grabbed = false; }
      else this.sendNow();
      cx.notify();
    });
  }

  sendNow(refocus = true) {
    const target = this.sendTarget;
    this.state = "idle"; this.grabbed = false;
    if (refocus) run("pane.focus", { terminal: target });
    run("terminal.send_key", { keys: "enter", terminal: target });
  }

  abortSend() {
    this.state = "idle"; this.grabbed = false;
    run("pane.focus", { terminal: this.sendTarget });
  }

  // A key while "sending" (or while its queue drains): cancels the Enter and reaches the terminal.
  typed(e, cx) {
    const m = e.modifiers ?? {};
    if (this.state === "sending" && e.keystroke === "enter") return this.sendNow();
    if (this.state === "sending" && e.keystroke === "escape") return this.abortSend();
    this.state = "forwarding";
    if (m.platform) { if (!this.draining) this.abortSend(); return; }
    const ch = !m.control && !m.alt ? e.key_char : null;
    this.queue.push(ch ? { text: ch } : { key: e.keystroke });
    if (this.draining) return;
    this.draining = true;
    const target = this.sendTarget;
    cx.spawn(async (cx) => {
      try {
        while (this.queue.length) {
          const item = this.queue.shift();
          if (item.key) { run("terminal.send_key", { keys: item.key, terminal: target }); continue; }
          if (/^[a-z0-9]$/.test(item.text)) { run("terminal.send_key", { keys: item.text, terminal: target }); continue; }
          if (/^[A-Z]$/.test(item.text)) { run("terminal.send_key", { keys: `shift-${item.text.toLowerCase()}`, terminal: target }); continue; }
          if (item.text === " ") { run("terminal.send_key", { keys: "space", terminal: target }); continue; }
          // Anything else (Cyrillic, punctuation): this and the text right after it, pasted as one.
          let text = item.text;
          while (this.queue[0]?.text) text += this.queue.shift().text;
          await this.paste(text, target);
        }
      } finally {
        this.draining = false;
        if (this.state === "forwarding") this.abortSend();
        cx.notify();
      }
    });
  }

  // The recording and its text into last/, the oldest beyond KEEP dropped. Before the finally's rm.
  keep(wav, text) {
    const dir = `${DIR()}/last`, stamp = wav.match(/(\d+)\.wav$/)?.[1] ?? `${Date.now()}`;
    return exec("sh", ["-c", `mkdir -p "$1" && cp "$2" "$1/$3.wav" && printf %s "$4" > "$1/$3.txt"
ls -1t "$1"/*.wav | tail -n +$(($5 + 1)) | while read f; do rm -f "$f" "\${f%.wav}.txt"; done`, "_", dir, wav, stamp, text, String(KEEP)]).catch(() => {});
  }

  async close() { await exec("sh", ["-c", RING_CMD, "_", RING, "quit", "", "1"], { timeout: 200 }).catch(() => {}); }

  dictateView(t) {
    const bar = h_flex().id("dictate").gap(8).items_center().flex_shrink(1).min_w(0)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.state !== "sending" && this.state !== "forwarding") return;
        this.typed(e, cx);
        cx.stop_propagation();
        cx.notify();
      })
      .on_key_up((e, cx) => {
        if (this.state !== "recording" || !this.grabbed || e.key !== this.key) return;
        // F5 let go quickly: keep listening until F5 again (keyboard back to the terminal); held: send with Enter.
        if (this.mode === "press" && Date.now() - this.pressedAt < LONG) {
          this.mode = "toggle"; this.grabbed = false;
          if (this.target) run("pane.focus", { terminal: this.target });
        } else { this.submit = true; this.stop(cx); }
        cx.notify();
      });
    const button = (id, child, tip, action) => h_flex().id(id).h(20).px(6).gap(5).rounded(5).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { action(cx); cx.notify(); }).child(child);
    const mic = (color) => svg("mods/wb-status/mic.svg").size(13).text_color(color);
    if (this.state === "recording") {
      // Newest on the right, padded with flat bars until there are enough.
      const lv = [...Array(Math.max(0, BARS - this.levels.length)).fill(0), ...this.levels];
      return bar
        .child(h_flex().h(18).gap(2).items_center().children(lv.map((v) => div().w(2).h(Math.max(2, Math.round(v * 16))).rounded(1).bg(t.foreground))))
        .child(button("dictate-done", h_flex().gap(5).items_center().text_color(t.foreground).child(div().size(7).rounded(4).bg(t.blocked).loop("opacity", { from: 0.35, to: 1, period: 900 })).child(this.mode === "toggle" ? "F5 — готово" : this.noSend ? "Відпусти F5 — вставити без Enter" : "Відпусти F5 — надіслати · F6 — без Enter"), this.mode === "toggle" ? "Розпізнати й вставити, без Enter (F5)" : this.noSend ? "Розпізнати й вставити, без Enter" : "Розпізнати, вставити й натиснути Enter", (cx) => this.stop(cx)))
        .child(button("dictate-x", this.mode === "toggle" ? "F6 — скасувати ✕" : "✕", "Скасувати запис", (cx) => this.cancel(cx, true)));
    }
    if (this.state === "sending" || this.state === "forwarding")
      return bar.child(div().size(7).rounded(4).flex_none().bg(t.accent).loop("opacity", { from: 0.35, to: 1, period: 900 }))
        .child(div().text_color(t.foreground).child("Enter за 2 с"))
        .child(div().text_color(t.dim).child("друкуй / F6 / Esc — не надсилати"));
    if (this.state === "transcribing")
      return bar.child(svg("mods/wb-tabs/icons/spinner.svg").size(12).text_color(t.accent).spin(900)).child(div().text_color(t.foreground).child(this.submit && this.noSend ? "Розпізнаю… (без Enter)" : "Розпізнаю…"))
        .when(this.submit && !this.noSend, (el) => el.child(button("dictate-noenter", "F6 — без Enter", "Вставити, але не надсилати", (cx) => this.cancel(cx))))
        .child(button("dictate-x", this.submit ? "✕" : "F6 — скасувати ✕", "Скасувати, нічого не вставляти", (cx) => this.cancel(cx, true)));
    if (this.state === "error")
      return bar.child(div().size(7).rounded(4).flex_none().bg(t.blocked)).child(div().min_w(0).truncate().text_color(t.blocked).child(this.message))
        .child(button("dictate-x", "✕", "Закрити", (cx) => { this.state = "idle"; }));
    return bar.child(button("dictate-start", h_flex().gap(5).items_center().child(mic(t.muted)).child("Диктувати").child(div().text_color(t.dim).child("F5")),
      "Голосовий набір у термінал (OpenAI). F5 коротко — почати, F5 ще раз — вставити без Enter; F5 тримати — слухає, відпустив — вставити й Enter; F6 — скасувати", (cx) => this.start(cx)));
  }
}
