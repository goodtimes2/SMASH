#!/usr/bin/env python3
"""Keep the local Stash test instance up to date on a schedule.

Runs the same chain you would click through by hand:

1. Scan the library (`metadataScan`) so newly added local files show up.
2. Run the plugin task "Sync Subscriptions (StashDB)" - import or refresh
   the StashDB scenes for every enabled subscription (scenes, performers,
   tags, studios, cover images).
3. Refresh every performer and studio still missing an image via the
   StashDB batch update (the Tagger's "Batch Update"), which also fills in
   details, birthdates, measurements, urls, parent links, ...

Install a daily 8pm cron entry (host local time):

    0 20 * * * /usr/bin/flock -n /tmp/stash-scheduled-update.lock \
        /usr/bin/python3 /path/to/tools/scheduled_update.py \
        >> /path/to/logs/scheduled_update.log 2>&1

The script talks to the running Stash instance over its GraphQL API
(`STASH_URL`, default http://localhost:9999/graphql), so it does not need
Docker access and works while the browser UI is closed.

Options:
    --dry-run    query Stash, print the plan, change nothing
    --no-scan    skip the library scan (step 1)
    --full       refresh all performers/studios, not just ones missing images
    --max N      only refresh the first N performers/studios (for testing)
    --timeout M  minutes to wait for each Stash job (default 90)
"""

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_FILE = os.path.join(ROOT, "config", "config.yml")
STASH_URL = os.environ.get("STASH_URL", "http://localhost:9999/graphql")

PLUGIN_ID = "subscription_manager"
SYNC_TASK = "Sync Subscriptions (StashDB)"

# Substrings used to spot an already queued/running job of the same kind.
SCAN_MATCH = "scan"
SYNC_MATCH = "sync subscriptions"
BATCH_MATCH = {"performers": "performer tag", "studios": "studio tag"}


def log(message):
    print(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {message}", flush=True)


def api_key():
    """Read the API key from the test config, if one is set."""
    try:
        with open(CONFIG_FILE, encoding="utf-8") as fh:
            match = re.search(r"^api_key:\s*(\S+)", fh.read(), re.MULTILINE)
        return match.group(1) if match else None
    except OSError:
        return None


def gql(query, variables=None, timeout=180):
    payload = {"query": query}
    if variables:
        payload["variables"] = variables
    headers = {"Content-Type": "application/json"}
    key = api_key()
    if key:
        headers["ApiKey"] = key
    request = urllib.request.Request(
        STASH_URL, data=json.dumps(payload).encode("utf-8"), headers=headers
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        data = json.load(response)
    if data.get("errors"):
        raise RuntimeError(data["errors"][0].get("message", "unknown GraphQL error"))
    return data["data"]


def job_state(job_id):
    data = gql(
        "query($id: ID!) { findJob(input: { id: $id }) { id status progress error } }",
        {"id": str(job_id)},
    )
    return data.get("findJob")


def wait_for_job(job_id, label, timeout_min):
    """Poll a Stash job until it finishes. Returns True on success."""
    deadline = time.monotonic() + timeout_min * 60
    while time.monotonic() < deadline:
        job = job_state(job_id)
        if job is None:
            log(f"{label}: job {job_id} completed")
            return True
        status = job["status"]
        if status in ("FINISHED", "FAILED", "CANCELLED"):
            if status == "FINISHED":
                log(f"{label}: job {job_id} finished")
            else:
                error = f" - {job['error']}" if job.get("error") else ""
                log(f"{label}: job {job_id} {status.lower()}{error}")
            return status == "FINISHED"
        time.sleep(3)
    log(f"{label}: job {job_id} still running after {timeout_min} min, giving up waiting")
    return False


def queued(description_part):
    """True if a job whose description contains the given text is queued/running."""
    data = gql("{ jobQueue { description } }")
    return any(
        description_part.lower() in (job.get("description") or "").lower()
        for job in data.get("jobQueue") or []
    )


def stash_box_index():
    """Index of the StashDB stash-box in Settings -> Metadata Providers."""
    data = gql("{ configuration { general { stashBoxes { endpoint } } } }")
    boxes = data["configuration"]["general"]["stashBoxes"]
    for index, box in enumerate(boxes):
        if box["endpoint"].rstrip("/") == "https://stashdb.org/graphql":
            return index
    return 0 if boxes else None


def trigger_scan():
    return gql("mutation { metadataScan(input: {}) }")["metadataScan"]


def trigger_plugin_task(task_name):
    query = (
        "mutation($plugin: ID!, $task: String!) "
        "{ runPluginTask(plugin_id: $plugin, task_name: $task) }"
    )
    return gql(query, {"plugin": PLUGIN_ID, "task": task_name})["runPluginTask"]


def entity_ids(kind, missing_only):
    """All performer/studio ids, or only those still missing an image."""
    if kind == "performers":
        node, root = "findPerformers", "performers"
        entity_filter = 'performer_filter: { is_missing: "image" },' if missing_only else ""
    else:
        node, root = "findStudios", "studios"
        entity_filter = 'studio_filter: { is_missing: "image" },' if missing_only else ""
    query = f"{{ {node}({entity_filter} filter: {{ per_page: -1 }}) {{ {root} {{ id }} }} }}"
    data = gql(query)
    return [entity["id"] for entity in data[node][root]]


def batch_tag(kind, endpoint_index, ids):
    """Queue a Tagger-style batch update for the given performers/studios."""
    variables = {"endpoint": endpoint_index, "ids": ids}
    if kind == "performers":
        query = """
            mutation($endpoint: Int, $ids: [ID!]) {
              stashBoxBatchPerformerTag(input: {
                endpoint: $endpoint, ids: $ids, refresh: true,
                createParent: false, exclude_fields: ["name"]
              })
            }
        """
        return gql(query, variables)["stashBoxBatchPerformerTag"]
    query = """
        mutation($endpoint: Int, $ids: [ID!]) {
          stashBoxBatchStudioTag(input: {
            endpoint: $endpoint, ids: $ids, refresh: true,
            createParent: true, exclude_fields: ["name"]
          })
        }
    """
    return gql(query, variables)["stashBoxBatchStudioTag"]


def run(args):
    log(f"scheduled update starting ({'dry run' if args.dry_run else 'live'})")

    endpoint = stash_box_index()
    if endpoint is None:
        log("no stash-box configured; add StashDB under Settings -> Metadata Providers first")
        return 1
    log(f"using stash-box endpoint #{endpoint}")

    # 1. library scan
    if args.no_scan:
        log("scan: skipped (--no-scan)")
    elif args.dry_run:
        log("scan: would run metadataScan")
    elif queued(SCAN_MATCH):
        log("scan: a scan is already queued/running, skipping")
    else:
        job = trigger_scan()
        log(f"scan: started (job {job})")
        if not wait_for_job(job, "scan", args.timeout):
            log("scan did not finish cleanly; continuing with the sync")

    # 2. subscription sync
    sync_ready = True
    if args.dry_run:
        log(f"sync: would run plugin task '{SYNC_TASK}'")
    elif queued(SYNC_MATCH):
        log("sync: a subscription sync is already queued/running, skipping this trigger")
    else:
        job = trigger_plugin_task(SYNC_TASK)
        log(f"sync: started plugin task '{SYNC_TASK}' (job {job})")
        sync_ready = wait_for_job(job, "sync", args.timeout)
    if not sync_ready:
        log("sync did not complete; skipping performer/studio refresh (next run will catch up)")
        return 1

    # 3. refresh performers/studios that are still bare
    for kind in ("performers", "studios"):
        ids = entity_ids(kind, missing_only=not args.full)
        if args.max:
            ids = ids[: args.max]
        label = "to refresh (full)" if args.full else "missing an image"
        if not ids:
            log(f"{kind}: nothing {label}, skipping")
            continue
        if args.dry_run:
            log(f"{kind}: would refresh {len(ids)} ({label})")
            continue
        if queued(BATCH_MATCH[kind]):
            log(f"{kind}: a batch update is already queued/running, skipping")
            continue
        job = batch_tag(kind, endpoint, ids)
        log(f"{kind}: refreshing {len(ids)} ({label}) (job {job})")

    log("scheduled update done")
    return 0


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="print the plan without changing anything"
    )
    parser.add_argument("--no-scan", action="store_true", help="skip the library scan")
    parser.add_argument(
        "--full",
        action="store_true",
        help="refresh all performers/studios instead of only ones missing images",
    )
    parser.add_argument(
        "--max", type=int, default=None, metavar="N",
        help="cap the number of performers/studios refreshed (for testing)",
    )
    parser.add_argument(
        "--timeout", type=int, default=90, metavar="MIN",
        help="minutes to wait for each Stash job (default 90)",
    )
    args = parser.parse_args()

    try:
        return run(args)
    except urllib.error.URLError as exc:
        log(f"cannot reach Stash at {STASH_URL}: {exc}")
        return 1
    except RuntimeError as exc:
        log(f"Stash reported an error: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
