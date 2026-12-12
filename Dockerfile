# syntax=docker/dockerfile:1
#
# Subscription Manager & External Launcher - test image.
#
# Extends the official Stash image with a Python runtime and the Python
# packages used by the plugin's background tasks.
#
# The official stashapp/stash image intentionally ships without Python
# (see docs.stashapp.cc "Docker" page: "No Python manager included"), so
# Python plugin tasks would fail with "python executable not in PATH".
# We fix that here so plugin tasks work out of the box.

FROM stashapp/stash:latest

USER root

# 1) Python interpreter (Stash resolves `python3` from PATH for interpreted tasks)
# 2) requests, used by the plugin's Python task
RUN apk add --no-cache python3 py3-requests \
    && python3 -c "import requests; print('subscription-manager: python dependencies OK')"

# Lightweight healthcheck against the Stash UI (busybox wget is present in alpine).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${STASH_PORT:-9999}/" >/dev/null 2>&1 || exit 1

# The base image already provides:
#   ENV STASH_CONFIG_FILE=/root/.stash/config.yml
#   EXPOSE 9999
#   ENTRYPOINT ["stash"]
