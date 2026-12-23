# The images of a Claude Code session, as files: what the person pasted and what tools returned
# (screenshots, files read), taken from the session's transcript, where they sit as base64.
#   python3 -I images.py <pid> <base dir | ""> <limit>
# <pid>: the terminal's foreground process; Claude Code is it or one of its parents.
# Run on the machine the terminal is on (main.js hands this file's text to `python3 -c` there).
# The session: <config dir>/sessions/<pid>.json names it; the config dir is the process's
# CLAUDE_CONFIG_DIR, else any ~/.claude* that has that file. Its transcript:
# <config dir>/projects/*/<session id>.jsonl.
# Writes the newest <limit> images into <base dir>/<session id> ("" = ~/.cache/herdr-images) as
# <n>.<ext>, n = the image's place in the session (files already there are kept; an image repeated right
# after itself counts once; other sessions' folders untouched for 14 days go), and prints
# { session, name, dir, images: [{ file, n, ts, label, bytes, w, h }] } (oldest first), or { error }.
import base64, glob, json, os, shutil, struct, subprocess, sys, time


def fail(text):
    print(json.dumps({"error": text}))
    sys.exit(0)


def config_dirs(pid):
    out = []
    try:
        env = open(f"/proc/{pid}/environ", "rb").read().split(b"\0")
        out += [e.split(b"=", 1)[1].decode() for e in env if e.startswith(b"CLAUDE_CONFIG_DIR=")]
    except OSError:
        pass
    if os.environ.get("CLAUDE_CONFIG_DIR"): out.append(os.environ["CLAUDE_CONFIG_DIR"])
    out += sorted(glob.glob(os.path.expanduser("~/.claude*")))
    return [d for i, d in enumerate(out) if os.path.isdir(d) and d not in out[:i]]


def size(data):
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n": return struct.unpack(">II", data[16:24])
        if data[:6] in (b"GIF87a", b"GIF89a"): return struct.unpack("<HH", data[6:10])
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            if data[12:16] == b"VP8X": return (int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1)
            if data[12:16] == b"VP8 ": return tuple(x & 0x3FFF for x in struct.unpack("<HH", data[26:30]))
            if data[12:16] == b"VP8L":
                b = int.from_bytes(data[21:25], "little")
                return ((b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1)
        if data[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF: i += 1; continue
                m = data[i + 1]
                if m in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    h, w = struct.unpack(">HH", data[i + 5:i + 9])
                    return (w, h)
                if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7: i += 2; continue
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    except Exception:
        pass
    return (0, 0)


def main():
    pid, base, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
    session = None
    for _ in range(6):
        for d in config_dirs(pid):
            try:
                session = json.load(open(os.path.join(d, "sessions", f"{pid}.json")))
                cfg = d
                break
            except (OSError, ValueError):
                continue
        if session: break
        try: pid = subprocess.run(["ps", "-o", "ppid=", "-p", pid], capture_output=True, text=True).stdout.strip()
        except OSError: break
        if not pid.isdigit() or int(pid) <= 1: break
    if not session: fail("No Claude Code session is running in this terminal")
    sid = session.get("sessionId")
    logs = glob.glob(os.path.join(cfg, "projects", "*", f"{sid}.jsonl"))
    if not logs: fail("This session has no transcript yet")
    base = base or os.path.expanduser("~/.cache/herdr-images")
    out = os.path.join(base, sid)
    for d in glob.glob(os.path.join(base, "*-*-*-*-*")):
        try:
            if d != out and time.time() - os.path.getmtime(d) > 14 * 86400: shutil.rmtree(d)
        except OSError: pass

    tools, found = {}, []  # tool_use id -> tool name; (ts, label, media type, base64)
    with open(logs[0], encoding="utf-8", errors="replace") as f:
        for line in f:
            has_image = '"type":"image"' in line
            if not has_image and '"type":"tool_use"' not in line: continue
            try: o = json.loads(line)
            except ValueError: continue
            content = (o.get("message") or {}).get("content")
            if not isinstance(content, list): continue
            for c in content:
                if not isinstance(c, dict): continue
                if c.get("type") == "tool_use": tools[c.get("id")] = c.get("name") or "tool"
                elif c.get("type") == "image": found.append((o.get("timestamp"), "pasted", c.get("source") or {}))
                elif c.get("type") == "tool_result" and isinstance(c.get("content"), list):
                    name = tools.get(c.get("tool_use_id"), "tool")
                    if name.startswith("mcp__"): name = name.split("__")[1]
                    for x in c["content"]:
                        if isinstance(x, dict) and x.get("type") == "image": found.append((o.get("timestamp"), name, x.get("source") or {}))

    found = [x for i, x in enumerate(found) if i == 0 or x[2].get("data") != found[i - 1][2].get("data")]
    os.makedirs(out, exist_ok=True)
    os.utime(out)
    images = []
    for n, (ts, label, src) in list(enumerate(found, 1))[-limit:]:
        if src.get("type") != "base64" or not src.get("data"): continue
        ext = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}.get(src.get("media_type"), "png")
        path = os.path.join(out, f"{n}.{ext}")
        try:
            if not os.path.exists(path):
                data = base64.b64decode(src["data"])
                with open(path + ".part", "wb") as w: w.write(data)
                os.replace(path + ".part", path)
            with open(path, "rb") as r: head = r.read(65536)
            w, h = size(head)
            images.append({"file": f"{n}.{ext}", "n": n, "ts": ts, "label": label, "bytes": os.path.getsize(path), "w": w, "h": h})
        except Exception:
            continue
    print(json.dumps({"session": sid, "name": session.get("name") or "", "dir": out, "images": images}))


main()
