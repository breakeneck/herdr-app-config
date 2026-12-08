// Voice typing into Herdr's terminals through OpenAI, local and remote alike.
// F5 (wb-status.press): a short press starts recording the Mac's microphone (sox `rec`), F5 again stops it: the
// audio goes to OpenAI's transcription API and the text is pasted into the terminal that had
// the keyboard when recording started (terminal.paste: works for terminals on other machines
// too), without Enter. A long F5 press (held over LONG ms) is push-to-talk: it listens while held (the status
// bar takes the keyboard to see the release), and on release transcribes, pastes and presses Enter
// (hc keys). Shift-F5 (wb-status.cancel) or the pill's ✕ drops the recording.
// The key: ~/.config/herdr-dictate/openai_key (outside this repo). Optional
// ~/.config/herdr-dictate/config.json: { "model", "language", "prompt", "chunking" }.
// The last KEEP recordings stay in ~/.config/herdr-dictate/last/ (<time>.wav + <time>.txt, what came
// back): when a phrase goes missing, the WAV says whether the recording or the model lost it.
// The status bar (wb-status) extends this class and puts dictateView() right after its agent count:
// a mic button when idle; while recording, level bars that scroll in from the right (read from the
// growing WAV), like the ChatGPT composer. Keys: wb-status.press (F5), wb-status.cancel (F6, Shift-F5; also drops a running transcription);
// wb-status.toggle starts / stops without the press logic.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { nextCommand, exec, hc, run, focused, theme, home, readTextFile, checking } from "herdr";

const DIR = () => `${home()}/.config/herdr-dictate`;
const DEFAULTS = {
  model: "gpt-4o-transcribe",
  language: "",
  // gpt-4o-transcribe takes the whole file as one piece and sometimes drops what follows a pause
  // (the second sentence of two); "auto": the server evens the loudness and cuts at pauses (VAD) first.
  chunking: "auto",
  prompt: "Диктування в термінал, переважно українською, іноді англійською. Технічні слова пиши англійською: git, commit, push, Claude, Herdr, Fable, Opus, Sonnet.",
};
const MAX_SECONDS = 300;
const KEEP = 5;
const LONG = 400; // ms: an F5 held at least this long is push-to-talk, a shorter one starts / stops
// Enter as a real keystroke, only while Herdr is in front (the terminal has the keyboard by then): instant,
// unlike `hc keys`, which waits for ~3 s of quiet in the terminal. Needs Herdr allowed in Accessibility.
const ENTER = `tell application "System Events"
  if name of first application process whose frontmost is true is not "Herdr" then return "away"
  key code 36
end tell
return "ok"`;
const BARS = 34, WINDOW = 1600; // bars shown; bytes per bar (50 ms of 16 kHz 16-bit mono)
// The RMS of each 50 ms window added to the WAV since byte $2 (after its 44-byte header); then the new size.
const LEVELS = `s=$(stat -f%z "$1" 2>/dev/null || echo 0); o=$2; [ "$o" -lt 44 ] && o=44
if [ "$s" -gt "$o" ]; then tail -c +$((o + 1)) "$1" | head -c $(( (s - o) / ${WINDOW} * ${WINDOW} )) | od -An -v -t d2 |
  awk '{for(i=1;i<=NF;i++){t+=$i*$i;n++; if(n==${WINDOW / 2}){printf "%.4f ", sqrt(t/n)/32768; t=0;n=0}}}'; fi
echo; echo $(( o + (s > o ? (s - o) / ${WINDOW} * ${WINDOW} : 0) ))`;

// Records until SIGINT (sox then finishes the WAV) or MAX_SECONDS; its pid goes to a file for stopping.
const RECORD = `echo $$ > "$1"; R=$(command -v rec || echo /opt/homebrew/bin/rec); exec "$R" -q --buffer 1600 -c 1 -r 16000 -b 16 "$2" trim 0 ${MAX_SECONDS}`;
// The key stays out of argv: curl reads the header from stdin.
const TRANSCRIBE = `k=$(tr -d ' \\r\\n' < "$1") || exit 3; [ -n "$k" ] || exit 3
printf 'Authorization: Bearer %s\\n' "$k" | curl -sS --fail-with-body --max-time 120 -H @- \\
  https://api.openai.com/v1/audio/transcriptions -F "model=$2" -F response_format=text -F "prompt=$3" \${4:+-F "language=$4"} \${6:+-F "chunking_strategy=$6"} -F "file=@$5"`;

export default class Dictate extends View {
  init(_props, cx) {
    this.state = "idle"; // idle | recording | transcribing | error
    this.message = "";
    this.run = 0;
    this.handle = cx.focus_handle();
    if (checking()) return;
    // The bars: what the recording added since the last look, a bar per 50 ms.
    cx.timer.every(100, (cx) => {
      if (this.state !== "recording" || !this.wav) return;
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
          if (this.state === "idle" || this.state === "error") {
            this.start(cx, c === "hold");
            // The status bar takes the keyboard to see the release.
            this.mode = c; this.key = c === "hold" ? "f6" : "f5"; this.pressedAt = Date.now(); this.grabbed = true; this.handle.focus();
          } else if (c === "press" && this.state === "recording" && this.mode === "toggle") this.stop(cx);
        }
        else if (c === "cancel") this.cancel(cx);
        cx.notify();
      }
    });
  }

  start(cx, submit = false) {
    const id = ++this.run, stamp = `${Date.now()}`;
    this.submit = submit; this.mode = submit ? "hold" : "toggle"; this.grabbed = false;
    this.target = focused()?.terminal ?? null;
    this.wav = `/tmp/herdr-dictate-${stamp}.wav`;
    this.pid = `/tmp/herdr-dictate-${stamp}.pid`;
    this.state = "recording"; this.message = ""; this.levels = []; this.offset = 44;
    this.recording = exec("sh", ["-c", RECORD, "_", this.pid, this.wav], { timeout: (MAX_SECONDS + 20) * 1000 });
    // Hit the limit on its own: transcribe what there is.
    cx.spawn(async (cx) => {
      try { await this.recording; } catch {}
      if (this.run === id && this.state === "recording") this.stop(cx);
    });
  }

  // Stop the recorder: SIGINT (sox finishes the WAV), then again, then TERM / KILL if it's still there,
  // found by its pid file or by its command line (the pid file can be gone after a reload).
  async kill() {
    if (!this.pid) return;
    await exec("sh", ["-c", `p=$(cat "$1" 2>/dev/null); rm -f "$1"; m="^[^ ]*rec -q .*$2"
for sig in INT INT TERM KILL; do
  a=""; [ -n "$p" ] && kill -0 "$p" 2>/dev/null && a=1; pgrep -f "$m" >/dev/null && a=1
  [ -z "$a" ] && exit 0
  [ -n "$p" ] && kill -$sig "$p" 2>/dev/null; pkill -$sig -f "$m" 2>/dev/null; sleep 0.4
done`, "_", this.pid, this.wav ?? "/nonexistent"], { timeout: 5000 }).catch(() => {});
  }

  cancel(cx) {
    if (this.state === "idle") return;
    this.run++;
    const wav = this.wav;
    if (this.grabbed && this.target && this.state === "recording") run("pane.focus", { terminal: this.target });
    this.grabbed = false;
    this.state = "idle";
    cx.spawn(async () => { await this.kill(); if (wav) await exec("rm", ["-f", wav]).catch(() => {}); });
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
        await this.kill();
        await Promise.race([this.recording.catch(() => {}), exec("sleep", ["2"])]);
        const size = await exec("sh", ["-c", `wc -c < "$1" 2>/dev/null || echo 0`, "_", wav]);
        if (Number(size.stdout.trim()) < 16000) throw new Error("Запис закороткий або мікрофон недоступний (дозволь Herdr мікрофон у System Settings → Privacy → Microphone)");
        let cfg = DEFAULTS;
        try { cfg = { ...DEFAULTS, ...JSON.parse((await readTextFile(`${DIR()}/config.json`)) ?? "{}") }; } catch {}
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
        await this.paste(text, target, submit);
        this.state = "idle"; cx.notify();
      } catch (e) {
        this.fail(cx, id, String(e.message ?? e));
      } finally {
        exec("rm", ["-f", wav]).catch(() => {});
      }
    });
  }

  // pbcopy/pbpaste get a UTF-8 locale: Herdr's exec has none, and they'd read the bytes as Mac Roman
  // (Харе → –•–∞—Ä–µ).
  // Through the clipboard, which terminal.paste reads (bracketed paste, any machine); the person's
  // text clipboard is put back after.
  async paste(text, target, submit = false) {
    const before = await exec("sh", ["-c", `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbpaste`]).catch(() => null);
    await exec("sh", ["-c", `printf %s "$1" | LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbcopy`, "_", text]);
    if (target) run("pane.focus", { terminal: target });
    run("terminal.paste", {});
    await exec("sleep", ["0.15"]);
    if (submit && target) {
      const r = await exec("osascript", ["-e", ENTER]).catch(() => null);
      // No permission (or another app in front): the slow way, still into the right terminal.
      if (r?.stdout.trim() !== "ok") await hc(["keys", target, "enter"]);
    }
    await exec("sleep", ["0.3"]);
    if (before?.stdout) await exec("sh", ["-c", `printf %s "$1" | LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pbcopy`, "_", before.stdout]);
  }

  // The recording and its text into last/, the oldest beyond KEEP dropped. Before the finally's rm.
  keep(wav, text) {
    const dir = `${DIR()}/last`, stamp = wav.match(/(\d+)\.wav$/)?.[1] ?? `${Date.now()}`;
    return exec("sh", ["-c", `mkdir -p "$1" && cp "$2" "$1/$3.wav" && printf %s "$4" > "$1/$3.txt"
ls -1t "$1"/*.wav | tail -n +$(($5 + 1)) | while read f; do rm -f "$f" "\${f%.wav}.txt"; done`, "_", dir, wav, stamp, text, String(KEEP)]).catch(() => {});
  }

  async close() { await this.kill(); }

  dictateView(t) {
    const bar = h_flex().id("dictate").gap(8).items_center().flex_shrink(1).min_w(0)
      .track_focus(this.handle)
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
        .child(button("dictate-done", h_flex().gap(5).items_center().text_color(t.foreground).child(div().size(7).rounded(4).bg(t.blocked).loop("opacity", { from: 0.35, to: 1, period: 900 })).child(this.mode === "toggle" ? "F5 — готово" : `Відпусти ${this.mode === "hold" ? "F6" : "F5"} — надіслати`), this.mode === "toggle" ? "Розпізнати й вставити, без Enter (F5)" : "Розпізнати, вставити й натиснути Enter", (cx) => this.stop(cx)))
        .child(button("dictate-x", "F6 — скасувати ✕", "Скасувати запис", (cx) => this.cancel(cx)));
    }
    if (this.state === "transcribing")
      return bar.child(svg("mods/wb-tabs/icons/spinner.svg").size(12).text_color(t.accent).spin(900)).child(div().text_color(t.foreground).child("Розпізнаю…"))
        .child(button("dictate-x", "F6 — скасувати ✕", "Скасувати, нічого не вставляти", (cx) => this.cancel(cx)));
    if (this.state === "error")
      return bar.child(div().size(7).rounded(4).flex_none().bg(t.blocked)).child(div().min_w(0).truncate().text_color(t.blocked).child(this.message))
        .child(button("dictate-x", "✕", "Закрити", (cx) => { this.state = "idle"; }));
    return bar.child(button("dictate-start", h_flex().gap(5).items_center().child(mic(t.muted)).child("Диктувати").child(div().text_color(t.dim).child("F5")),
      "Голосовий набір у термінал (OpenAI). F5 коротко — почати, F5 ще раз — вставити без Enter; F5 тримати — слухає, відпустив — вставити й Enter; F6 — скасувати", (cx) => this.start(cx)));
  }
}
