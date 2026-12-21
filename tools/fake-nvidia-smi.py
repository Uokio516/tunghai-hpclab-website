#!/usr/bin/env python3
"""Stand-in for nvidia-smi in tests. The mode is read from the file named by
FAKE_SMI_MODE_FILE on every call, so a test can switch it while an agent runs.

Modes: ok, two (a second card added), mismatch, unavailable, nodriver,
nogpu, timeout (hangs), oldfield (rejects power fields like an old driver),
garbage, gb10 (DGX Spark: unified memory, no memory total).
"""
import os
import sys
import time

mode = open(os.environ["FAKE_SMI_MODE_FILE"]).read().strip()
query = next((a.split("=", 1)[1] for a in sys.argv[1:] if a.startswith("--query-gpu=")), "")
fields = [f for f in query.split(",") if f]
CARDS = [
    {"index": "0", "uuid": "GPU-aaaa-0000", "name": "NVIDIA GeForce RTX 4090", "driver_version": "580.95.05",
     "utilization.gpu": "61", "memory.used": "12000", "memory.total": "24564", "temperature.gpu": "55",
     "power.draw": "301.50", "power.limit": "450.00"},
    {"index": "1", "uuid": "GPU-bbbb-1111", "name": "NVIDIA GeForce RTX 5090", "driver_version": "580.95.05",
     "utilization.gpu": "[N/A]", "memory.used": "1000", "memory.total": "32607", "temperature.gpu": "40",
     "power.draw": "[Not Supported]", "power.limit": "575.00"},
]

if mode == "timeout":
    time.sleep(30)
if mode == "mismatch":
    print("Failed to initialize NVML: Driver/library version mismatch\nNVML library version: 580.105")
    sys.exit(18)
if mode == "unavailable":
    print("NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver. Make sure that the latest NVIDIA driver is installed and running.")
    sys.exit(9)
if mode == "nogpu":
    print("No devices were found")
    sys.exit(6)
if mode == "garbage":
    print("something unexpected 192.0.2.75 happened")
    sys.exit(1)
if mode == "oldfield" and any(f.startswith("power.") for f in fields):
    print('Field "power.draw" is not a valid field to query.')
    sys.exit(2)
if mode == "gb10":
    CARDS = [{"index": "0", "uuid": "GPU-gb10-0000", "name": "NVIDIA GB10", "driver_version": "580.95.05",
              "utilization.gpu": "96", "memory.used": "[N/A]", "memory.total": "[N/A]", "temperature.gpu": "64",
              "power.draw": "37.22", "power.limit": "[N/A]"}]
cards = CARDS if mode == "two" else CARDS[:1]
for card in cards:
    print(", ".join(card[f] for f in fields))
