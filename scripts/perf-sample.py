#!/usr/bin/env python3
"""macOS sampler for the opt-in native Ollie benchmark. No third-party packages."""

import argparse
from contextlib import closing
import json
from pathlib import Path
import platform
import sqlite3
import subprocess
import time


def processes():
    # Read executable names, never arguments, environments or prompt text.
    rows = subprocess.check_output(["ps", "-axo", "pid=,ppid=,rss=,time=,comm="], text=True)
    result = {}
    for row in rows.splitlines():
        fields = row.split(None, 4)
        if len(fields) != 5:
            continue
        pid, ppid, rss, elapsed, command = fields
        days, _, elapsed = elapsed.rpartition("-")
        seconds = 0.0
        for part in elapsed.split(":"):
            seconds = seconds * 60 + float(part)
        seconds += int(days or 0) * 86400
        result[int(pid)] = (int(ppid), round(int(rss) / 1024, 2), seconds, command)
    return result


def summarize(events, samples):
    summary = []
    for event in events:
        if "end" not in event:
            continue
        begin = next(m["at"] for m in events if m.get("start") == event["end"])
        batch = [s for s in samples if begin <= s["at"] <= event["at"] and "host" in s and "web" in s]
        if len(batch) < 2:
            raise RuntimeError("Missing process samples")
        sec = (batch[-1]["at"] - batch[0]["at"]) / 1000
        entry = event.copy()
        for key in ("host", "web"):
            cpu_time = batch[-1][key][2] - batch[0][key][2]
            entry[key + "Cpu"] = round(cpu_time * 100 / sec, 2)
            entry[key + "MiB"] = round(max(b[key][1] for b in batch), 1)
        entry["peakMiB"] = round(max(b["host"][1] + b["web"][1] for b in batch), 1)
        summary.append(entry)
    return summary


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("fixture", type=Path)
    parser.add_argument("app", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--interactive", action="store_true", help="sample manual CLI requests")
    args = parser.parse_args()
    root = args.fixture.resolve()
    app = args.app.resolve()
    exe = str(app / "Contents/MacOS/ollie-desktop")
    arch = subprocess.check_output(["lipo", "-archs", exe], text=True).split()
    if platform.machine() not in arch:
        raise SystemExit(f"Expected a native {platform.machine()} app, got {arch}")
    with closing(sqlite3.connect(f"file:{root}/home/state/ollie.db?mode=ro", uri=True)) as db:
        if db.execute("SELECT COUNT(*) FROM turns WHERE thread_id='thr_perf_long'").fetchone() != (5000,):
            raise SystemExit("Use the isolated data from perf-fixture.py")

    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    log = out / "events.log"
    log.touch()
    old = processes()
    start = time.monotonic()
    subprocess.run([
        "open", "-n", "--env", f"OLLIE_HOME={root}/home", "--env", "RUST_LOG=info",
        "--stdout", str(out / "app.log"), "--stderr", str(log), str(app)
    ], check=True)
    pid = None
    renderers = set()
    events = []
    samples = []
    try:
        with (out / "samples.jsonl").open("w") as stream, log.open() as reader:
            while time.monotonic() - start < (900 if args.interactive else 240):
                current = processes()
                if pid and pid not in current:
                    break
                if not pid:
                    pid = next((i for i, v in current.items() if i not in old and v[3] == exe), None)
                    if pid:
                        print("Ollie pid", pid, flush=True)
                    elif time.monotonic() - start > 15:
                        raise RuntimeError("The selected app did not start")
                renderers.update(i for i, v in current.items()
                                 if i not in old and v[3].endswith("/com.apple.WebKit.WebContent"))
                if len(renderers) > 1:
                    raise RuntimeError("Multiple new WebContent processes. Rerun with no other webviews opening.")
                sample = {"at": round(time.time() * 1000)}
                for i, (parent, rss, cpu, cmd) in current.items():
                    if i == pid:
                        group = "host"
                    elif i in renderers:
                        group = "web"
                    elif parent == pid and Path(cmd).name in ("agy", "codex"):
                        group = Path(cmd).name
                    else:
                        continue
                    sample[group] = [i, rss, cpu]
                samples.append(sample)
                print(json.dumps(sample), file=stream, flush=True)
                for line in reader:
                    if line.startswith("OLLIE_BENCH "):
                        event = json.loads(line.split(" ", 1)[1])
                        events.append(event)
                        print(json.dumps(event), flush=True)
                if events and ("failed" in events[-1] or "done" in events[-1]):
                    break
                time.sleep(0.16)
    except KeyboardInterrupt:
        pass
    finally:
        # Only terminate the isolated process launched above.
        if pid and not args.interactive and processes().get(pid, (None,) * 4)[3] == exe:
            subprocess.run(["kill", "-TERM", str(pid)], check=False)

    summary = summarize(events, samples)
    (out / "summary.json").write_text(json.dumps(summary, indent=2))
    if not args.interactive and (not summary or not events[-1].get("done") or any(e["hidden"] for e in summary)):
        raise SystemExit("Incomplete run or occluded window. Keep the benchmark visible.")


if __name__ == "__main__":
    main()
