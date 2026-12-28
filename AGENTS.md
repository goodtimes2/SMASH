# Agent notes

SMASH is a Stash subscription plugin, developed on the `dev` branch and
tested on the bleeding-edge Stash instance (port 9998) before anything is
called done. The full workflow lives in `DEVELOPMENT.md`; the rules below
are the ones that have bitten sessions before.

- **Sync before touching anything**: run `scripts/sync-dev.sh` (or
  `git pull --ff-only`). This checkout is **not auto-pulled** and pushes
  also land on `origin/dev` from other environments - `dev` can sit days
  behind while sessions keep working from the checkout as-is. A feature has
  already been built on a week-old base and had to be ported afterwards.
  A dirty tree stops the script on purpose: review uncommitted changes,
  never reset them away - they may be another session's work in progress.
- Test with `scripts/reload-plugins.sh` (defaults to 9998), then open
  `http://localhost:9998/subscriptions`.
- Commit subjects follow `prefix: what - why` (e.g. `links: ...`,
  `rewrites: ...`), with a body when the why needs more than one line; push
  `dev` once the work looks good - CI rebuilds the dev channel. Pushes are
  already authenticated here (the origin remote answers through the
  configured git credential helper): `git push origin dev` needs no key and
  no prompt - do not ask for credentials for it.
- Keep `README.md` (user docs) and `smash.yml` task/setting descriptions in
  step with behaviour changes; `release-notes.md` is git-ignored and only
  written at release time.
