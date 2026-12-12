#!/usr/bin/env python3
"""Mock StashDB (stash-box) server for offline testing of the
Subscription Manager & External Launcher plugin.

It serves a tiny GraphQL API (queryScenes / queryStudios / searchStudio /
findStudio) with one fake network, one fake studio and two fake scenes, plus
a cover image, so you can exercise the whole import + tagging pipeline
without a real StashDB account.

Usage (inside the test container - see README "Test without a StashDB
account"):

    docker cp tools/mock_stashdb.py stash-subscription-manager:/tmp/mock_stashdb.py
    docker exec -d stash-subscription-manager python3 /tmp/mock_stashdb.py

Then point the plugin's StashDB override at http://localhost:8999/graphql
(the port is published by docker-compose.yml, so the same URL works from the
browser UI and from the plugin task inside the container).
"""

import base64
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)

SCENE_ONE = {
    "id": "box-scene-0001",
    "title": "Test Scene One From MockDB",
    "details": "Imported by the subscription manager test suite.",
    "code": "MOCK-001",
    "director": "Test Director",
    "duration": 1800,
    "release_date": "2025-11-30",
    "date": "2025-11-30",
    "urls": [{"url": "https://example.com/scenes/0001"}],
    "images": [{"url": "http://localhost:8999/cover.jpg"}],
    "studio": {
        "id": "box-studio-1",
        "name": "Mock Studio",
        "parent": {"id": "box-net-1", "name": "Mock Network", "parent": None},
    },
    "performers": [{"as": None, "performer": {"id": "box-perf-1", "name": "Alice Mock"}}],
    "tags": [{"id": "box-tag-1", "name": "Mock Tag"}],
}

SCENE_TWO = {
    "id": "box-scene-0002",
    "title": "Test Scene Two From MockDB",
    "details": None,
    "code": None,
    "director": None,
    "duration": 900,
    "release_date": "2025-10-01",
    "date": "2025-10-01",
    "urls": [{"url": "https://example.com/scenes/0002"}],
    "images": [],
    "studio": {"id": "box-studio-1", "name": "Mock Studio", "parent": None},
    "performers": [{"as": None, "performer": {"id": "box-perf-1", "name": "Alice Mock"}}],
    "tags": [],
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        # CORS so the Stash UI (a different origin) can query the mock directly.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, ApiKey")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, b"", "text/plain")

    def do_GET(self):
        if self.path == "/cover.jpg":
            self._send(200, PNG, "image/png")
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        try:
            payload = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            payload = {}
        query = payload.get("query") or ""
        variables = payload.get("variables") or {}

        if "queryScenes" in query:
            page = ((variables.get("input") or {}).get("page")) or 1
            scenes = [SCENE_ONE, SCENE_TWO] if page == 1 else []
            data = {"queryScenes": {"count": 2, "scenes": scenes}}
        elif "queryStudios" in query:
            studios = [
                {"id": "box-net-1", "name": "Mock Network", "parent": None, "sub_studios": {"count": 1}},
                {
                    "id": "box-studio-1",
                    "name": "Mock Studio",
                    "parent": {"id": "box-net-1", "name": "Mock Network"},
                    "sub_studios": {"count": 0},
                },
            ]
            data = {"queryStudios": {"count": len(studios), "studios": studios}}
        elif "searchStudio" in query:
            data = {"searchStudio": [{"id": "box-net-1", "name": "Mock Network", "parent": None}]}
        elif "findStudio" in query:
            data = {
                "findStudio": {
                    "id": "box-net-1",
                    "name": "Mock Network",
                    "sub_studios": {"count": 1, "studios": [{"id": "box-studio-1", "name": "Mock Studio"}]},
                    "child_studios": [{"id": "box-studio-1", "name": "Mock Studio"}],
                }
            }
        else:
            data = {}

        body = json.dumps({"data": data}).encode()
        self._send(200, body, "application/json")


if __name__ == "__main__":
    # 0.0.0.0 so the port mapping in docker-compose.yml (8999:8999) works
    # for both the browser UI and the plugin task inside the container.
    HTTPServer(("0.0.0.0", 8999), Handler).serve_forever()
