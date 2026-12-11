# The warm microphone for dictate.js: `rec` streams raw 16 kHz 16-bit mono into this; it keeps
# the last RING seconds in memory, so a recording starts with what was said just before F5 reached
# Herdr (sox needs ~250 ms to open the mic, Herdr's key delivery and exec add more) and ends a
# little after the release.
#   rec -q -t raw -e signed-integer -c 1 -r 16000 -b 16 - | python3 -I ring.py <dir> <warm seconds>
# Commands, one per line, on the FIFO <dir>/ctl:
#   start <wav> <preroll ms>   a new WAV: the last <preroll> ms, then everything live
#   stop <tail ms>             keep writing <tail> ms more, then finish the WAV and create <wav>.done
#   cancel                     drop the recording and its file
#   quit                       exit (rec then stops on its broken pipe)
# Without a recording for <warm seconds> it exits too: the mic (and macOS's orange dot) goes off.
import os, sys, threading, time, struct

DIR, WARM = sys.argv[1], float(sys.argv[2])
RATE = 32000          # bytes per second
RING = 2 * RATE
MAX = 300 * RATE      # a recording stops itself after 5 minutes
CTL, PID = os.path.join(DIR, "ctl"), os.path.join(DIR, "pid")

lock = threading.Lock()
ring = bytearray()
rec = None            # {"f", "path", "n", "stop_at"}
last = time.time()
heard = time.time()   # when rec last delivered audio


def header(n):
    return (b"RIFF" + struct.pack("<I", 36 + n) + b"WAVEfmt " +
            struct.pack("<IHHIIHH", 16, 1, 1, 16000, RATE, 2, 16) + b"data" + struct.pack("<I", n))


def finish():
    global rec, last
    r, rec, last = rec, None, time.time()
    if not r: return
    r["f"].seek(0); r["f"].write(header(r["n"])); r["f"].close()
    open(r["path"] + ".done", "w").close()


def write(data):
    rec["f"].write(data); rec["f"].flush(); rec["n"] += len(data)


def command(line):
    global rec, last
    p = line.split()
    if not p: return
    with lock:
        if p[0] == "start" and len(p) == 3:
            if rec:
                rec["f"].close()
                try: os.unlink(rec["path"])
                except OSError: pass
                rec = None
            f = open(p[1], "wb"); f.write(header(0xFFFFFFFF - 36))
            rec = {"f": f, "path": p[1], "n": 0, "stop_at": None}
            pre = min(len(ring), int(int(p[2]) * RATE / 1000)) & ~1
            if pre: write(bytes(ring[-pre:]))
            last = time.time()
        elif p[0] == "stop" and rec:
            rec["stop_at"] = time.time() + (int(p[1]) if len(p) > 1 else 0) / 1000
        elif p[0] == "cancel" and rec:
            rec["f"].close()
            try: os.unlink(rec["path"])
            except OSError: pass
            rec, last = None, time.time()
        elif p[0] == "quit":
            bye()


def bye():
    try:
        if open(PID).read().strip() == str(os.getpid()): os.unlink(PID)
    except OSError: pass
    try: finish()
    except Exception: pass
    os._exit(0)


def control():
    # Opened read-write: no EOF when a writer goes, and writers never block once we're here.
    fd = os.open(CTL, os.O_RDWR)
    buf = b""
    while True:
        buf += os.read(fd, 4096)
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            try: command(line.decode())
            except Exception: pass   # a bad command must not end this thread: later ones would go unheard


def idle():
    while True:
        time.sleep(0.5)
        with lock:
            if not rec and time.time() - last > WARM: bye()
            # rec went quiet (the Mac slept, the input device changed): a recording would never grow or finish.
            # Leave, keeping what there is; the next command starts a fresh rec.
            if time.time() - heard > 3: bye()


open(PID, "w").write(str(os.getpid()))
threading.Thread(target=control, daemon=True).start()
threading.Thread(target=idle, daemon=True).start()
odd = b""
while True:
    data = os.read(0, 3200)
    if not data: bye()
    heard = time.time()
    data, odd = odd + data, b""
    if len(data) % 2: data, odd = data[:-1], data[-1:]   # whole samples only
    with lock:
        ring += data
        if len(ring) > RING: del ring[:len(ring) - RING]
        if rec:
            write(data)
            if (rec["stop_at"] and time.time() >= rec["stop_at"]) or rec["n"] >= MAX: finish()
