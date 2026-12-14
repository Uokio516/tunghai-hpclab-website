#!/usr/bin/env python3
"""Merge the parsed spreadsheet with the reachability probe into the file the
website actually serves: lab-inventory.default.json at the repo root.

Policy (from the lab):
  * every machine that can be reached is shown;
  * machines that answer nothing have been physically relocated, so they are
    carried in the file with include=false and never rendered;
  * guest VMs and display-only cards never count toward the capacity totals,
    because the card they expose is the host's and would be counted twice.
"""
import json, io, os, datetime

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, ".."))
INV = os.path.join(ROOT, "tools", "data", "lab-inventory.raw.json")
REACH = os.path.join(ROOT, "tools", "data", "lab-reachability.json")
OUT = os.path.join(ROOT, "lab-inventory.default.json")

GROUPS = {
    "LIB Server Room": ("lib", "圖書館機房"),
    "LIB Corridor":    ("lib", "圖書館機房"),
    "ST312":           ("st312", "ST312 研究室"),
    "ST429":           ("st429", "ST429 研究室"),
    "ST430":           ("st430", "ST430 機房"),
    "Office":          ("office", "辦公室"),
}
# ST430 holds both the cluster hardware and members' workstations; split them so
# the page can show "叢集實體節點" apart from "個人工作站".
CLUSTER_TYPES = {"Server"}
# Machines the lab confirmed are still on site even though the probe gets no answer
# (e.g. firewalled). They are shown and counted like reachable ones.
CONFIRMED_PRESENT = {
    "192.0.2.25",   # RTX 5090 hpc-5090; confirmed by member 2026-10-29
    "192.0.2.23",      # gpu-cluster node gpu-3060
    "192.0.2.42",      # gpu-cluster node gpu-5090; the probe host cannot route 192.0.2.52/24
}
# Machines that moved to a new address keep their ID, because pushed telemetry
# and the history database are keyed by it. New address -> ID.
ID_ALIASES = {
    "192.0.2.35": "inv-25",   # Privnurse RTX 4090 laptop, was 172.23.2.149
    "192.0.2.41": "inv-57",   # asset 3140104-07-311 (amd, RTX 3060), was 192.0.2.53
}
# Machines the lab has taken off the page for good, whatever the probe says.
RETIRED = {
    "192.0.2.43",      # Jetson Xavier NX; removed by member 2026-10-29
    "192.0.2.44",      # Jetson Orin Nano; removed by member 2026-10-29
}

def stable_ids(machines):
    """Keep each machine's inv-xx across spreadsheet reorderings.

    Exporter targets, GPU capabilities and the history database are keyed by
    these IDs, so a machine keeps the ID the previous file gave its address (or,
    without an address, its label). New machines take numbers after the highest.
    """
    try:
        previous = json.load(io.open(OUT, encoding="utf-8"))["machines"]
    except (OSError, ValueError, KeyError):
        previous = []
    by_ip = {m["ip"]: m["id"] for m in previous if m.get("ip")}
    by_label = {m["label"]: m["id"] for m in previous if not m.get("ip")}
    used = set()
    ids = []
    for m in machines:
        known = ID_ALIASES.get(m.get("ip")) or (by_ip.get(m.get("ip")) if m.get("ip") else by_label.get(m["label"]))
        ids.append(known if known and known not in used else None)
        if ids[-1]: used.add(ids[-1])
    top = max([int(i[4:]) for i in list(by_ip.values()) + list(by_label.values())] or [0])
    for n, known in enumerate(ids):
        if not known:
            top += 1
            ids[n] = "inv-%02d" % top
    return ids

def main():
    inv = json.load(io.open(INV, encoding="utf-8"))
    reach = json.load(io.open(REACH, encoding="utf-8"))
    hosts = reach["hosts"]

    out = []
    ids = stable_ids(inv["machines"])
    for i, m in enumerate(inv["machines"]):
        ip = m.get("ip")
        r = hosts.get(ip) if ip else None
        reachable = bool(r and r["reachable"]) or ip in CONFIRMED_PRESENT
        gid, gname = GROUPS.get(m["location"], ("other", m["location"] or "其他"))
        if gid == "st430" and m["type"] in CLUSTER_TYPES:
            gid, gname = "cluster", "叢集實體節點"
        real_gpus = [g for g in m["gpus"] if g["class"] not in ("display-only", "edge")]
        out.append({
            "id": ids[i],
            "ip": ip,
            "label": m["label"],
            "owner": m["owner"],
            "type": m["type"],
            "os": m["os"],
            "location": m["location"],
            "group": gid,
            "groupName": gname,
            "cpu": m["cpu"],
            "cpuThreads": m["cpuThreads"],
            "ramGB": m["ramGB"],
            "gpus": m["gpus"],
            "virtual": m["virtual"],
            "reachable": reachable,
            # Ports that answered during the sweep. The server re-probes these at
            # runtime so the page shows live up/down rather than a frozen verdict.
            "ports": (r or {}).get("ports", []),
            # No IP recorded at all means the sheet never had one; those boxes are
            # the ones that were moved and re-cabled, so they stay hidden too.
            "include": reachable and ip not in RETIRED,
            "excludeReason": "retired" if ip in RETIRED else None if reachable else ("relocated" if ip else "no-address"),
            "countsForCapacity": reachable and ip not in RETIRED and not m["virtual"] and bool(real_gpus or m["cpuThreads"]),
            "edge": m["type"] == "Edge",
        })

    counted = [m for m in out if m["countsForCapacity"] and not m["edge"]]
    edge = [m for m in out if m["include"] and m["edge"]]
    by_model = {}
    for m in counted:
        for g in m["gpus"]:
            if g["class"] in ("display-only", "edge"):
                continue
            e = by_model.setdefault(g["model"], {"model": g["model"], "count": 0, "vramGB": g["vramGB"], "class": g["class"]})
            e["count"] += 1
    gpus = sorted(by_model.values(), key=lambda e: (-(e["vramGB"] or 0), e["model"]))
    totals = {
        "machines": len(counted),
        "gpus": sum(e["count"] for e in gpus),
        "vramGB": sum((e["vramGB"] or 0) * e["count"] for e in gpus),
        "cpuThreads": sum(m["cpuThreads"] or 0 for m in counted),
        "ramGB": sum(m["ramGB"] or 0 for m in counted),
        "hidden": sum(1 for m in out if not m["include"]),
        "edgeDevices": len(edge),
    }
    data = {
        "updatedAt": datetime.date.today().isoformat(),
        "probedAt": reach["probedAt"],
        "source": "inventory",
        "totals": totals,
        "gpuModels": gpus,
        "machines": out,
    }
    json.dump(data, io.open(OUT, "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("wrote", OUT)
    for k, v in totals.items(): print("  %-12s %s" % (k, v))
    print()
    for e in gpus: print("  %-22s x%-3d %sGB" % (e["model"], e["count"], e["vramGB"]))

main()
