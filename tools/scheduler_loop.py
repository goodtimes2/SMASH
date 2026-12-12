#!/usr/bin/env python3
"""Run tools/scheduled_update.py every day at a fixed wall-clock time.

Used by the `scheduler` service in docker-compose.yml so the daily refresh
travels with the stack instead of living in a host crontab:

    python3 /tools/scheduler_loop.py --time 20:00 --log /logs/scheduled_update.log

The container timezone (`TZ` in docker-compose.yml) decides what "20:00"
means. The script output goes to stdout (`docker compose logs -f scheduler`)
and, when `--log` is set, is also appended to that file.

Options:
    --time HH:MM    wall-clock time to run every day (default 20:00)
    --script PATH   script to run (default: scheduled_update.py next to this file)
    --log PATH      also append the script output to this file
    --once          exit after the first run (for testing)
    --print-next    print the next run time and exit

Any other options are passed straight through to the script, e.g.:

    python3 scheduler_loop.py --print-next       # just show the next fire time
    python3 scheduler_loop.py --once --dry-run   # test: one dry run, then exit
"""

import argparse
import os
import signal
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path

STOP = False


def handle_signal(_signum, _frame):
    global STOP
    STOP = True


def log(message):
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {message}", flush=True)


def next_run_time(hours, minutes):
    now = datetime.now()
    run_at = now.replace(hour=hours, minute=minutes, second=0, microsecond=0)
    if run_at <= now:
        run_at += timedelta(days=1)
    return run_at


def sleep_until(target):
    """Sleep until the target time, staying responsive to stop requests."""
    while not STOP:
        remaining = (target - datetime.now()).total_seconds()
        if remaining <= 0:
            return
        time.sleep(min(remaining, 1))


def run_script(script, script_args, log_path):
    command = [sys.executable, "-u", script] + script_args
    log("running: " + " ".join(command))
    log_file = open(log_path, "a", encoding="utf-8") if log_path else None
    try:
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
        )
        for line in process.stdout:
            sys.stdout.write(line)
            if log_file:
                log_file.write(line)
                log_file.flush()
            if STOP and process.poll() is None:
                process.terminate()
        sys.stdout.flush()
        code = process.wait()
    finally:
        if log_file:
            log_file.close()
    log(f"finished with exit code {code}")
    return code


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--time", default="20:00", metavar="HH:MM",
        help="wall-clock time to run every day (default 20:00)",
    )
    parser.add_argument(
        "--script", default=str(Path(__file__).with_name("scheduled_update.py")),
        help="script to run",
    )
    parser.add_argument("--log", default=None, help="also append the script output to this file")
    parser.add_argument("--once", action="store_true", help="exit after the first run (for testing)")
    parser.add_argument("--print-next", action="store_true", help="print the next run time and exit")
    args, script_args = parser.parse_known_args()

    try:
        hours, minutes = (int(part) for part in args.time.split(":", 1))
        if not (0 <= hours < 24 and 0 <= minutes < 60):
            raise ValueError
    except (ValueError, IndexError):
        parser.error(f"invalid --time {args.time!r}, expected HH:MM")

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    if args.print_next:
        print(next_run_time(hours, minutes).strftime("%Y-%m-%d %H:%M:%S"))
        return 0

    timezone = os.environ.get("TZ") or "local"
    log(f"scheduler started (timezone {timezone}): {args.script} daily at {hours:02d}:{minutes:02d}")

    while not STOP:
        run_at = next_run_time(hours, minutes)
        log(f"next run at {run_at:%Y-%m-%d %H:%M:%S}")
        sleep_until(run_at)
        if STOP:
            break
        run_script(args.script, script_args, args.log)
        if args.once:
            return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
