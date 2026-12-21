#!/usr/bin/env python3
"""HPC Lab GPU agent: reports one host's GPU, CPU and memory to the lab website.

Standard library only, Python 3.6+. Installed by install.sh as a systemd service
on Linux, or by install.ps1 as a SYSTEM scheduled task on Windows.

Stability rules this file keeps:
- GPUs are read by running nvidia-smi each cycle, never by linking a driver
  library, so a driver upgrade needs no reinstall. Until the host is rebooted
  after an upgrade, nvidia-smi itself reports "Driver/library version mismatch";
  the agent reports exactly that and keeps sending CPU and memory.
- A hung nvidia-smi is killed after 4 s and never waited on again; no second
  copy is started while one is still stuck.
- Query fields a driver does not know are dropped and retried with the basic
  set, so old and new drivers both work.
- The network backs off on failure (5 s up to 60 s) and stops for 10 minutes
  when the website rejects the token, instead of retrying hard.
- Logs only state changes. Never logs the token.
"""
import argparse
import json
import os
import re
import shlex
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

VERSION = "1.1.0"
PROTOCOL = 1
WINDOWS = os.name == "nt"
_DATA = os.path.join(os.environ.get("ProgramData", r"C:\ProgramData"), "hpclab-agent")
CONFIG = os.environ.get("HPCLAB_AGENT_CONFIG", os.path.join(_DATA, "config.json") if WINDOWS else "/etc/hpclab-agent/config.json")
STATE_DIR = os.environ.get("STATE_DIRECTORY", os.path.join(_DATA, "state") if WINDOWS else "/var/lib/hpclab-agent")
LOG_FILE = None   # set by "run --log" (Windows scheduled task has no journal)
INTERVAL = 5.0
SMI_TIMEOUT = 4.0
HTTP_TIMEOUT = 8.0

FULL_FIELDS = ["index", "uuid", "name", "driver_version", "utilization.gpu", "memory.used",
               "memory.total", "temperature.gpu", "power.draw", "power.limit"]
BASIC_FIELDS = ["index", "uuid", "name", "driver_version", "utilization.gpu", "memory.used", "memory.total"]
IP = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b")


def log(msg):
    line = "hpclab-agent: %s\n" % msg
    if LOG_FILE:
        try:
            # Keep the file small: start over past 1 MB, keeping one old copy.
            if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 1048576:
                os.replace(LOG_FILE, LOG_FILE + ".1")
            with open(LOG_FILE, "a", encoding="utf-8") as f:
                f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + line)
            return
        except OSError:
            pass
    try:
        sys.stdout.write(line)
        sys.stdout.flush()
    except (OSError, ValueError, AttributeError):
        pass


def clean(text, limit=200):
    text = IP.sub("<addr>", " ".join(str(text).split()))
    return text[:limit]


# ---------------------------------------------------------------- nvidia-smi
class Smi(object):
    def __init__(self):
        self.stuck = None          # a Popen we killed but could not reap
        self.fields = list(FULL_FIELDS)

    def command(self):
        override = os.environ.get("HPCLAB_NVIDIA_SMI")
        if override:
            return shlex.split(override, posix=(os.name != "nt"))
        found = shutil.which("nvidia-smi")
        if not found:
            if WINDOWS:
                windir = os.environ.get("SystemRoot", r"C:\Windows")
                places = [os.path.join(windir, "System32", "nvidia-smi.exe"),
                          os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "NVIDIA Corporation", "NVSMI", "nvidia-smi.exe")]
            else:
                places = ["/usr/bin/nvidia-smi"]
            found = next((p for p in places if os.path.exists(p)), None)
        return [found] if found else None

    def run(self, args):
        """Returns (returncode, output) or raises FileNotFoundError / TimeoutError."""
        if self.stuck is not None:
            if self.stuck.poll() is None:
                raise TimeoutError("previous nvidia-smi still not finished")
            self.stuck = None
        cmd = self.command()
        if not cmd:
            raise FileNotFoundError("nvidia-smi not found")
        extra = {"creationflags": 0x08000000} if WINDOWS else {}   # CREATE_NO_WINDOW
        proc = subprocess.Popen(cmd + args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                stdin=subprocess.DEVNULL, universal_newlines=True, **extra)
        try:
            out, _ = proc.communicate(timeout=SMI_TIMEOUT)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.communicate(timeout=1)
            except subprocess.TimeoutExpired:
                self.stuck = proc   # uninterruptible; leave it, check next cycle
            raise TimeoutError("nvidia-smi did not answer within %ss" % SMI_TIMEOUT)
        return proc.returncode, out or ""

    def read(self):
        """Returns (status, message, driver, gpus)."""
        try:
            code, out = self.run(["--query-gpu=" + ",".join(self.fields), "--format=csv,noheader,nounits"])
            if code != 0 and self.fields != BASIC_FIELDS and re.search(r"not a valid field|Invalid combination", out, re.I):
                self.fields = list(BASIC_FIELDS)
                code, out = self.run(["--query-gpu=" + ",".join(self.fields), "--format=csv,noheader,nounits"])
        except FileNotFoundError:
            return "no-driver", "nvidia-smi is not installed", None, []
        except TimeoutError as e:
            return "timeout", str(e), None, []
        except OSError as e:
            return "error", clean(e), None, []
        if code != 0:
            return classify(out), clean(out), None, []
        gpus, driver = [], None
        for line in out.splitlines():
            parts = [p.strip() for p in line.split(",")]
            if len(parts) != len(self.fields):
                continue
            row = dict(zip(self.fields, parts))
            if not re.match(r"^\d{1,2}$", row["index"]) or not row["uuid"]:
                continue
            driver = driver or value_text(row.get("driver_version"))
            util = number(row.get("utilization.gpu"))
            mem_used, mem_total = number(row.get("memory.used")), number(row.get("memory.total"))
            gpus.append({
                "index": int(row["index"]), "uuid": row["uuid"][:80], "name": row["name"][:80],
                "util": None if util is None else min(util, 100.0) / 100.0,
                "memUsed": None if mem_used is None else mem_used * 1024 * 1024,
                "memTotal": None if mem_total is None else mem_total * 1024 * 1024,
                "temp": number(row.get("temperature.gpu")),
                "power": number(row.get("power.draw")),
                "powerLimit": number(row.get("power.limit")),
            })
        if not gpus:
            if re.search(r"No devices were found", out, re.I) or not out.strip():
                return "no-gpu", "no NVIDIA GPU found", driver, []
            return "error", clean(out), driver, []
        return "ok", None, driver, gpus


def classify(out):
    if re.search(r"Driver/library version mismatch", out, re.I):
        return "driver-mismatch"
    if re.search(r"couldn't communicate with the NVIDIA driver|NVIDIA-SMI has failed|Failed to initialize NVML", out, re.I):
        return "driver-unavailable"
    if re.search(r"No devices were found", out, re.I):
        return "no-gpu"
    return "error"


def value_text(v):
    return None if v is None or v.startswith("[") or v in ("N/A", "") else v[:40]


def number(v):
    if v is None or v.startswith("[") or v in ("N/A", ""):
        return None
    try:
        n = float(v)
    except ValueError:
        return None
    return n if n >= 0 and n == n and n != float("inf") else None


# ---------------------------------------------------------------- system
class System(object):
    def __init__(self):
        self.prev = None

    def read(self):
        if WINDOWS:
            return self.read_windows()
        out = {"cpuPercent": None, "memTotal": None, "memAvailable": None}
        try:
            with open("/proc/stat") as f:
                fields = [float(x) for x in f.readline().split()[1:]]
            idle = fields[3] + (fields[4] if len(fields) > 4 else 0)
            total = sum(fields[:8])
            if self.prev and total > self.prev[0]:
                out["cpuPercent"] = max(0.0, min(100.0, 100.0 * (1 - (idle - self.prev[1]) / (total - self.prev[0]))))
            self.prev = (total, idle)
        except (OSError, ValueError, IndexError):
            pass
        try:
            info = {}
            with open("/proc/meminfo") as f:
                for line in f:
                    key, _, rest = line.partition(":")
                    info[key] = float(rest.split()[0]) * 1024
            out["memTotal"] = info.get("MemTotal")
            out["memAvailable"] = info.get("MemAvailable")
        except (OSError, ValueError, IndexError):
            pass
        return out

    def read_windows(self):
        out = {"cpuPercent": None, "memTotal": None, "memAvailable": None}
        try:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.windll.kernel32
            idle, kernel, user = wintypes.FILETIME(), wintypes.FILETIME(), wintypes.FILETIME()
            if k32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
                ticks = lambda ft: (ft.dwHighDateTime << 32) | ft.dwLowDateTime
                i, total = ticks(idle), ticks(kernel) + ticks(user)   # kernel time includes idle
                if self.prev and total > self.prev[0]:
                    out["cpuPercent"] = max(0.0, min(100.0, 100.0 * (1 - (i - self.prev[1]) / float(total - self.prev[0]))))
                self.prev = (total, i)

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
            mem = MEMORYSTATUSEX()
            mem.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if k32.GlobalMemoryStatusEx(ctypes.byref(mem)):
                out["memTotal"], out["memAvailable"] = float(mem.ullTotalPhys), float(mem.ullAvailPhys)
        except (OSError, AttributeError, ValueError):
            pass
        return out


def windows_facts(facts):
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") as k:
            name = winreg.QueryValueEx(k, "ProductName")[0]
            build = int(winreg.QueryValueEx(k, "CurrentBuildNumber")[0])
            try:
                release = winreg.QueryValueEx(k, "DisplayVersion")[0]
            except OSError:
                release = ""
        if build >= 22000:   # Windows 11 still says "Windows 10" in ProductName
            name = name.replace("Windows 10", "Windows 11")
        facts["os"] = ("%s %s" % (name, release)).strip()[:80]
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as k:
            facts["cpu"] = " ".join(winreg.QueryValueEx(k, "ProcessorNameString")[0].split())[:120]
    except (OSError, ValueError, ImportError):
        pass


def host_facts():
    facts = {"hostname": socket.gethostname()[:64], "os": None, "cpu": None, "cpuThreads": os.cpu_count(), "ramBytes": None}
    if WINDOWS:
        windows_facts(facts)
        facts["ramBytes"] = System().read()["memTotal"]
        return facts
    try:
        with open("/etc/os-release") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    facts["os"] = line.split("=", 1)[1].strip().strip('"')[:80]
    except OSError:
        pass
    try:
        with open("/proc/cpuinfo") as f:
            for line in f:
                if line.startswith("model name"):
                    facts["cpu"] = " ".join(line.split(":", 1)[1].split())[:120]
                    break
    except OSError:
        pass
    facts["ramBytes"] = System().read()["memTotal"]
    return facts


# ---------------------------------------------------------------- HTTP
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_server(url):
    parsed = urllib.parse.urlparse(url)
    local = parsed.hostname in ("localhost", "127.0.0.1", "::1")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and local):
        raise ValueError("server must use https")
    return url.rstrip("/")


def post(server, path, body, token=None, proxy=None):
    """Returns (http_status, parsed_json_or_None). Network failures raise OSError."""
    handlers = [NoRedirect(), urllib.request.ProxyHandler({"https": proxy, "http": proxy} if proxy else {}),
                urllib.request.HTTPSHandler(context=ssl.create_default_context())]
    opener = urllib.request.build_opener(*handlers)
    headers = {"Content-Type": "application/json", "User-Agent": "hpclab-agent/" + VERSION}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(server + path, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with opener.open(req, timeout=HTTP_TIMEOUT) as resp:
            raw = resp.read(65536)
            status = resp.status
    except urllib.error.HTTPError as e:
        raw, status = e.read(4096), e.code
    try:
        return status, json.loads(raw.decode() or "null")
    except ValueError:
        return status, None


# ---------------------------------------------------------------- config / state
def load_config():
    with open(CONFIG) as f:
        cfg = json.load(f)
    for key in ("server", "nodeId", "token"):
        if not isinstance(cfg.get(key), str) or not cfg[key]:
            raise ValueError("config is missing %s" % key)
    cfg["server"] = check_server(cfg["server"])
    return cfg


def save_state(state):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = os.path.join(STATE_DIR, "state.json.tmp")
        with open(tmp, "w") as f:
            json.dump(state, f)
        os.replace(tmp, os.path.join(STATE_DIR, "state.json"))
    except OSError:
        pass


def load_state():
    try:
        with open(os.path.join(STATE_DIR, "state.json")) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def build_report(smi, system):
    status, message, driver, gpus = smi.read()
    return {"v": PROTOCOL, "agentVersion": VERSION, "sampledAt": now_iso(), "gpuStatus": status,
            "gpuMessage": message, "driver": driver, "gpus": gpus, "system": system.read()}


# ---------------------------------------------------------------- commands
def cmd_enroll(args):
    server = check_server(args.server)
    if os.path.exists(CONFIG) and not args.force:
        log("already enrolled (%s); use --force to enrol again" % CONFIG)
        return 0
    status, message, driver, gpus = Smi().read()
    body = dict(host_facts(), code=args.code, name=args.name, place=args.place or "", agentVersion=VERSION,
                gpus=[{"index": g["index"], "uuid": g["uuid"], "name": g["name"], "memTotal": g["memTotal"]} for g in gpus])
    try:
        code, reply = post(server, "/api/agent/enroll", body, proxy=args.proxy)
    except (OSError, ValueError) as e:
        log("cannot reach %s: %s" % (server, clean(e)))
        return 3
    if code != 200 or not isinstance(reply, dict) or "token" not in reply:
        err = reply.get("error") if isinstance(reply, dict) else None
        log("enrolment refused (HTTP %s): %s" % (code, err or "no detail"))
        return 4
    cfg = {"server": server, "nodeId": reply["nodeId"], "token": reply["token"]}
    if args.proxy:
        cfg["proxy"] = args.proxy
    directory = os.path.dirname(CONFIG)
    if directory:
        os.makedirs(directory, exist_ok=True)
    fd = os.open(CONFIG + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cfg, f)
    os.replace(CONFIG + ".tmp", CONFIG)
    log("enrolled as %s (GPU: %s%s); %s" % (
        reply["nodeId"], status, ", %d card(s)" % len(gpus) if gpus else "",
        "now shown on the website" if reply.get("status") == "approved" else "waiting for admin approval"))
    return 0


def cmd_collect(_args):
    system = System()
    system.read()
    time.sleep(1)
    print(json.dumps(build_report(Smi(), system), indent=2))
    return 0


def send(cfg, report):
    return post(cfg["server"], "/api/agent/report", report, token=cfg["token"], proxy=cfg.get("proxy"))


def cmd_once(_args):
    cfg = load_config()
    system = System()
    system.read()
    time.sleep(1)
    report = build_report(Smi(), system)
    print("GPU: %s%s" % (report["gpuStatus"], "" if not report["gpuMessage"] else " (%s)" % report["gpuMessage"]))
    print("GPUs: %d, driver: %s" % (len(report["gpus"]), report["driver"] or "-"))
    try:
        code, reply = send(cfg, report)
    except (OSError, ValueError) as e:
        print("website: unreachable (%s)" % clean(e))
        return 3
    if code == 200:
        print("website: accepted, node %s is %s" % (cfg["nodeId"], (reply or {}).get("status", "?")))
        return 0
    print("website: HTTP %s %s" % (code, (reply or {}).get("error", "") if isinstance(reply, dict) else ""))
    return 4


def cmd_deregister(_args):
    cfg = load_config()
    try:
        code, _ = post(cfg["server"], "/api/agent/deregister", {}, token=cfg["token"], proxy=cfg.get("proxy"))
    except (OSError, ValueError) as e:
        print("website: unreachable (%s); ask the admin to delete node %s" % (clean(e), cfg["nodeId"]))
        return 3
    if code in (200, 401):
        print("node %s removed from the website" % cfg["nodeId"])
        return 0
    print("website: HTTP %s; ask the admin to delete node %s" % (code, cfg["nodeId"]))
    return 4


def cmd_status(_args):
    ok = True
    try:
        cfg = load_config()
        print("config     : ok, node %s -> %s" % (cfg["nodeId"], cfg["server"]))
    except (OSError, ValueError) as e:
        print("config     : PROBLEM (%s)" % clean(e))
        ok, cfg = False, None
    status, message, driver, gpus = Smi().read()
    print("nvidia-smi : %s%s" % (status, "" if not message else " - " + message))
    if status == "driver-mismatch":
        print("             driver was upgraded but the host was not rebooted: reboot to fix")
    for g in gpus:
        print("             GPU %s %s, %s MiB" % (g["index"], g["name"], int((g["memTotal"] or 0) / 1048576)))
    state = load_state()
    if state:
        print("service    : last attempt %s, last success %s" % (state.get("lastAttempt", "-"), state.get("lastSuccess", "-")))
        print("             website said: %s" % state.get("lastResult", "-"))
    else:
        print("service    : no state yet (is %s running?)" % ("the \"HPC Lab Agent\" scheduled task" if WINDOWS else "hpclab-agent.service"))
    if cfg:
        try:
            code, reply = send(cfg, build_report(Smi(), System()))
            if code == 429:
                print("website    : reachable; the service is already reporting (normal)")
            else:
                print("website    : HTTP %s, %s" % (code, (reply or {}).get("status") or (reply or {}).get("error", "") if isinstance(reply, dict) else ""))
            ok = ok and code in (200, 429)
        except (OSError, ValueError) as e:
            print("website    : unreachable (%s)" % clean(e))
            ok = False
    return 0 if ok and status in ("ok", "no-gpu") else 1


def cmd_run(args):
    global LOG_FILE
    LOG_FILE = getattr(args, "log", None)
    cfg = load_config()
    smi, system = Smi(), System()
    stop = {"now": False}

    def handle(_sig, _frame):
        stop["now"] = True
    for sig in (signal.SIGTERM, signal.SIGINT, getattr(signal, "SIGBREAK", None)):
        if sig is not None:
            signal.signal(sig, handle)

    log("version %s started for node %s" % (VERSION, cfg["nodeId"]))
    delay, last_note, state = INTERVAL, None, load_state()
    while not stop["now"]:
        started = time.monotonic()
        report = build_report(smi, system)
        state["lastAttempt"] = now_iso()
        try:
            code, reply = send(cfg, report)
            if code == 200:
                note = "accepted (%s), GPU %s" % ((reply or {}).get("status", "?"), report["gpuStatus"])
                state["lastSuccess"], delay = state["lastAttempt"], INTERVAL
            elif code in (401, 403):
                note, delay = "token rejected: node revoked or deleted; retrying in 10 min", 600.0
            elif code == 429:
                note, delay = "website asked to slow down", 10.0
            else:
                note, delay = "website answered HTTP %s" % code, min(max(delay * 2, 10.0), 60.0)
        except (OSError, ValueError) as e:
            note, delay = "website unreachable: %s" % clean(e, 120), min(max(delay * 2, 10.0), 60.0)
        state["lastResult"] = note
        if note != last_note:
            log(note)
            last_note = note
        save_state(state)
        wait = max(0.5, delay - (time.monotonic() - started))
        end = time.monotonic() + wait
        while not stop["now"] and time.monotonic() < end:
            time.sleep(min(0.5, max(0.0, end - time.monotonic())))
    log("stopped")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description="HPC Lab GPU agent " + VERSION)
    sub = p.add_subparsers(dest="command")
    e = sub.add_parser("enroll", help="register this host with the website")
    e.add_argument("--server", default="https://hpclab.thu.edu.tw")
    e.add_argument("--code", required=True)
    e.add_argument("--name", required=True)
    e.add_argument("--place", help="location shown on the website, e.g. an office name")
    e.add_argument("--proxy")
    e.add_argument("--force", action="store_true")
    run = sub.add_parser("run", help="report every 5 seconds (systemd / scheduled task)")
    run.add_argument("--log", help="append state changes to this file instead of stdout")
    sub.add_parser("once", help="send one report and print the result")
    sub.add_parser("status", help="diagnose config, nvidia-smi and the website")
    sub.add_parser("collect", help="print one report without sending it")
    sub.add_parser("deregister", help="remove this host from the website")
    sub.add_parser("version")
    args = p.parse_args(argv)
    if args.command == "version":
        print(VERSION)
        return 0
    handler = {"enroll": cmd_enroll, "run": cmd_run, "once": cmd_once, "status": cmd_status, "collect": cmd_collect, "deregister": cmd_deregister}.get(args.command)
    if not handler:
        p.print_help()
        return 2
    try:
        return handler(args)
    except (OSError, ValueError) as e:
        log("error: %s" % clean(e))
        return 2


if __name__ == "__main__":
    sys.exit(main())
