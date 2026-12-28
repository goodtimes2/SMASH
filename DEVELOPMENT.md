# Development & releases

SMASH uses two branches, two release channels and three live Stash instances.
The short version:

| Thing | Where |
| --- | --- |
| Integration branch | `dev` - all work lands here first |
| Release branch | `main` - only touched by a release |
| Bleeding-edge instance | Stash on **port 9998**, runs this working folder on a copy of the main instance's data |
| Main instance | Stash on **port 9999**, installs SMASH from a channel (currently the dev one) |
| Greenfield/demo instance | Stash on **port 9992**, a small demo setup (not for real-data tests) |
| Dev channel | `https://goodtimes2.github.io/SMASH/dev/index.yml` |
| Main channel | `https://goodtimes2.github.io/SMASH/main/index.yml` |

## The loop

1. Start from a current `dev`: `scripts/sync-dev.sh` (fetch + fast-forward;
   it refuses to run with a dirty tree so nothing in progress is touched).
2. Work on a feature branch (or straight on `dev` for small things).
3. Test on the bleeding-edge instance (real data, local checkout):
   - `scripts/reload-plugins.sh` (defaults to 9998), then open
     `http://localhost:9998/subscriptions`.
4. When it looks good, merge the feature into `dev` and push:
   `git push origin dev` - CI rebuilds the Pages **dev** channel, so a dev
   release is available at the dev channel URL too.
5. Keep testing on 9998 as more changes land on `dev`; update 9999 from the
   Plugins page when you want the released build on the live data.

## Cutting a release (every few days)

Two equivalent ways to start one:

- **Actions tab:** run the **Cut release** workflow (on `dev`). It stamps
  the version on `dev`, pushes it and opens the dev -> main pull request.
  (Workflow buttons only appear for workflows on the default branch, so it
  becomes clickable once the next release has carried it to main.)
- **Locally:** `scripts/cut-release.sh` does the same from your machine.

Merging the PR is the release: CI sees the new version on main and

- tags `v<version>` and creates the GitHub release with the notes from the
  version commit - a TL;DR feature list written to `release-notes.md` at the
  repo root before the cut (git-ignored, so an AI session or a human writes
  it), or the commit subjects since the last release when there is none;
- republishes the Pages **main** channel (and refreshes **dev**).

Versions are date-based: **`YY.MM.DD`** (e.g. `26.12.19`), with `.2`, `.3`,
... appended for a second release on the same day. Stash decides whether an
update is available from the package **date** (the timestamp of the last
commit touching the plugin), not the version string - so every new commit
already advances it; the version exists to name the release and its tag, and
the suffix keeps every tag unique. The stamp lives on dev, so once the PR
merges both branches carry it - no sync step.

Installed users pick the release up via **Settings -> Plugins -> Check for
updates** (their source URL points at the main channel).

## Instances

- **9998** (bleeding edge): the `stash-test-9998` stack - a copy of the
  9999 data (its own config/DB/blobs) that bind-mounts `plugins/smash`
  from this working folder, so anything checked out here is what it runs
  after a reload. Use it to test unreleased changes against real data.
- **9999** (main): installs SMASH from a release channel through Stash's
  plugin sources - currently the **dev** channel, so it tests dev releases
  on real data. To move it to stable, change the source URL in the
  `stash-test` project's `config/config.yml` (`plugins.package_sources`) to
  the main channel and reinstall/update from the Plugins page.
- **9992** (greenfield/demo): the `smash-logins-test` instance - a small
  demo setup (a couple of demo accounts and scenes) for first-run and
  screen-recording flows; it also runs this working folder.
- **9977** (screen recordings): the `smash-demo` stack - a fresh, empty
  instance used only for screen recordings.
- Other throwaway test instances (9995, 9996) are ad-hoc; point them at
  whatever checkout you are testing.

## Using a local checkout instead of a channel

The 9998 stack does this by default: it mounts this working folder into its
container (see `stash-test-9998/docker-compose.yml`). To point another
instance at a checkout instead, mount it into the container, e.g.:

```bash
git worktree add ../smash-main main
# then, in the instance's compose, mount:
#   - ../smash-main/plugins/smash:/root/.stash/plugins/smash
```

## Notes for AI sessions

- **Sync the checkout before touching anything**: `scripts/sync-dev.sh` (or
  `git pull --ff-only`). This copy is not auto-pulled and pushes also land
  on `origin/dev` from other environments, so `dev` can sit days behind -
  that is how a session once built a feature on a week-old base and the
  work had to be ported afterwards. The script refuses a dirty tree: look
  at any uncommitted changes before deciding anything about them.
- Develop on the `dev` branch. Test on the bleeding-edge instance (9998)
  with `scripts/reload-plugins.sh` before calling anything done.
- Release notes: write a TL;DR feature list to `release-notes.md` (repo
  root, git-ignored) before cutting - `scripts/cut-release.sh` carries it
  into the version commit and CI uses it as the GitHub release notes.
  Without it the commit subjects since the last release are listed, so
  keep those user-facing (`covers: ...`, `logins: ...`). Keep the TL;DR
  generic - no personal studio/subscription names or member hosts; the
  notes ship to everyone (SMASH is a generic tool), so describe what
  changed, not whose subscriptions it was tested with.
- `assets/mockups` and `assets/screenshots` are not tracked in git (working
  material).
