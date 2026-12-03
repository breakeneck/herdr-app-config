// Voice typing into Herdr's terminals through OpenAI, local and remote alike.
// F5 (dictate.toggle) starts recording the Mac's microphone (sox `rec`), F5 again stops it: the
// audio goes to OpenAI's transcription API and the text is pasted into the terminal that had
// the keyboard when recording started (terminal.paste: works for terminals on other machines
// too), without Enter. Shift-F5 (dictate.cancel) or the pill's ✕ drops the recording.
// The key: ~/.config/herdr-dictate/openai_key (outside this repo). Optional
// ~/.config/herdr-dictate/config.json: { "model", "language", "prompt" }.
// Shown as a floating pill at the bottom of the layout while it listens or transcribes.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { nextCommand, exec, run, focused, theme, home, readTextFile, checking } from "herdr";

const DIR = () => `${home()}/.config/herdr-dictate`;
const DEFAULTS = {
  model: "gpt-4o-transcribe",
  language: "",
  prompt: "Диктування в термінал, переважно українською, іноді англійською. Технічні слова пиши англійською: git, commit, push, Claude, Herdr, Fable, Opus, Sonnet.",
};
const MAX_SECONDS = 300;

// Records until SIGINT (sox then finishes the WAV) or MAX_SECONDS; its pid goes to a file for stopping.
const RECORD = `echo $$ > "$1"; R=$(command -v rec || echo /opt/homebrew/bin/rec); exec "$R" -q -c 1 -r 16000 -b 16 "$2" trim 0 ${MAX_SECONDS}`;
// The key stays out of argv: curl reads the header from stdin.
const TRANSCRIBE = `k=$(tr -d ' \\r\\n' < "$1") || exit 3; [ -n "$k" ] || exit 3
printf 'Authorization: Bearer %s\\n' "$k" | curl -sS --fail-with-body --max-time 120 -H @- \\
  https://api.openai.com/v1/audio/transcriptions -F "model=$2" -F response_format=text -F "prompt=$3" \${4:+-F "language=$4"} -F "file=@$5"`;

export default class Dictate extends View {
  init(_props, cx) {
    this.state = "idle"; // idle | recording | transcribing | error
    this.message = "";
    this.run = 0;
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle") this.state === "recording" ? this.stop(cx) : this.state !== "transcribing" && this.start(cx);
        else if (c === "cancel") this.cancel(cx);
        cx.notify();
      }
    });
  }

  start(cx) {
    const id = ++this.run, stamp = `${Date.now()}`;
    this.target = focused()?.terminal ?? null;
    this.wav = `/tmp/herdr-dictate-${stamp}.wav`;
    this.pid = `/tmp/herdr-dictate-${stamp}.pid`;
    this.state = "recording"; this.message = "";
    this.recording = exec("sh", ["-c", RECORD, "_", this.pid, this.wav], { timeout: (MAX_SECONDS + 20) * 1000 });
    // Hit the limit on its own: transcribe what there is.
    cx.spawn(async (cx) => {
      try { await this.recording; } catch {}
      if (this.run === id && this.state === "recording") this.stop(cx);
    });
  }

  async kill() {
    if (this.pid) await exec("sh", ["-c", `[ -s "$1" ] && kill -INT "$(cat "$1")" 2>/dev/null; rm -f "$1"`, "_", this.pid]).catch(() => {});
  }

  cancel(cx) {
    if (this.state === "idle") return;
    this.run++;
    const wav = this.wav;
    this.state = "idle";
    cx.spawn(async () => { await this.kill(); if (wav) await exec("rm", ["-f", wav]).catch(() => {}); });
  }

  fail(cx, id, text) {
    if (this.run !== id) return;
    this.state = "error"; this.message = text; cx.notify();
    cx.timer.after(5000, (cx) => { if (this.run === id && this.state === "error") { this.state = "idle"; cx.notify(); } });
  }

  stop(cx) {
    const id = this.run, wav = this.wav, target = this.target;
    this.state = "transcribing"; cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.kill();
        try { await this.recording; } catch {}
        const size = await exec("sh", ["-c", `wc -c < "$1" 2>/dev/null || echo 0`, "_", wav]);
        if (Number(size.stdout.trim()) < 16000) throw new Error("Запис закороткий або мікрофон недоступний (дозволь Herdr мікрофон у System Settings → Privacy → Microphone)");
        let cfg = DEFAULTS;
        try { cfg = { ...DEFAULTS, ...JSON.parse((await readTextFile(`${DIR()}/config.json`)) ?? "{}") }; } catch {}
        const r = await exec("sh", ["-c", TRANSCRIBE, "_", `${DIR()}/openai_key`, cfg.model, cfg.prompt, cfg.language || "", wav], { timeout: 130000 });
        if (r.code === 3) throw new Error(`Немає ключа OpenAI у ${DIR()}/openai_key`);
        if (r.code !== 0) {
          let why = (r.stdout || r.stderr).trim();
          try { why = JSON.parse(why).error?.message ?? why; } catch {}
          throw new Error(`OpenAI: ${why.slice(0, 200)}`);
        }
        // Like BarKit: no final period on a dictated phrase.
        const text = r.stdout.trim().replace(/(?<!\.)\.$/, "");
        if (this.run !== id) return;
        if (!text) throw new Error("Нічого не почуто");
        await this.paste(text, target);
        this.state = "idle"; cx.notify();
      } catch (e) {
        this.fail(cx, id, String(e.message ?? e));
      } finally {
        exec("rm", ["-f", wav]).catch(() => {});
      }
    });
  }

  // Through the clipboard, which terminal.paste reads (bracketed paste, any machine); the person's
  // text clipboard is put back after.
  async paste(text, target) {
    const before = await exec("pbpaste").catch(() => null);
    await exec("sh", ["-c", `printf %s "$1" | pbcopy`, "_", text]);
    if (target) run("pane.focus", { terminal: target });
    run("terminal.paste", {});
    await exec("sleep", ["0.6"]);
    if (before?.stdout) await exec("sh", ["-c", `printf %s "$1" | pbcopy`, "_", before.stdout]);
  }

  async close() { await this.kill(); }

  render() {
    if (this.state === "idle") return div();
    const t = theme();
    const pill = h_flex().id("dictate").h(30).px(12).gap(8).items_center().text_size(12.5).text_color(t.foreground);
    const x = div().id("dictate-x").size(20).flex().items_center().justify_center().rounded(5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click((_e, cx) => { this.cancel(cx); cx.notify(); }).child("✕");
    if (this.state === "recording")
      return pill.child(div().size(9).rounded(5).bg(t.blocked).loop("opacity", { from: 0.3, to: 1, period: 900 }))
        .child("Слухаю…").child(div().text_color(t.dim).child("F5 — готово")).child(x);
    if (this.state === "transcribing")
      return pill.child(svg("mods/wb-tabs/icons/spinner.svg").size(13).text_color(t.accent).spin(900)).child("Розпізнаю…");
    return pill.max_w(520).child(div().size(9).rounded(5).bg(t.blocked)).child(div().truncate().child(this.message)).child(x);
  }
}
