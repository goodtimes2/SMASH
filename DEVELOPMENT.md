# Development & releases

SMASH uses two branches, two release channels and two live Stash instances.
The short version:

| Thing | Where |
| --- | --- |
| Integration branch | `dev` - all work lands here first |
| Release branch | `main` - only touched by a release |
| Dev instance | Stash on **port 9992**, runs this working folder |
| Main instance | Stash on **port 9999**, installs SMASH from a channel (currently the dev one) |
| Dev channel | `https://goodtimes2.github.io/SMASH/dev/index.yml` |
| Main channel | `https://goodtimes2.github.io/SMASH/main/index.yml` |

## The loop

1. Work on a feature branch (or straight on `dev` for small things).
2. Test on the dev instance:
   - `scripts/reload-plugins.sh` (defaults to 9992), then open
     `http://localhost:9992/subscriptions`.
3. When it looks good, merge the feature into `dev` and push:
   `git push origin dev` - CI rebuilds the Pages **dev** channel, so a dev
   release is available at the dev channel URL too.
4. Keep testing on 9992 as more changes land on `dev`.

## Cutting a release (every few days)

`scripts/cut-release.sh` merges `dev` -> `main`, bumps the plugin version and
pushes. CI then:

- tags `v<version>` and creates the GitHub release with **generated notes** -
  that is the summary of every dev change since the last release;
- republishes the Pages **main** channel (and refreshes **dev**).

Installed users pick the release up via **Settings -> Plugins -> Check for
updates** (their source URL points at the main channel).

## Instances

- **9992** (dev): bind-mounts `plugins/smash` from this working folder.
  Anything checked out here is what the dev instance runs after a reload.
- **9999** (main): installs SMASH from a release channel through Stash's
  plugin sources - currently the **dev** channel, so it tests dev releases
  on real data. To move it to stable, change the source URL in the
  `stash-test` project's `config/config.yml` (`plugins.package_sources`) to
  the main channel and reinstall/update from the Plugins page.
- Other throwaway test instances (9995, 9996, 9998, 9977) are ad-hoc; point
  them at whatever checkout you are testing.

## Using a local checkout instead of a channel

To run an instance from a local checkout, mount a worktree into its
container. For example:

```bash
git worktree add ../smash-main main
# then, in the stash-test compose, mount:
#   - ../smash-main/plugins/smash:/root/.stash/plugins/smash
```

## Notes for AI sessions

- Develop on the `dev` branch. Test on the dev instance (9992) with
  `scripts/reload-plugins.sh` before calling anything done.
- Release notes are generated from commit subjects, so keep them
  user-facing (`covers: ...`, `logins: ...`).
- `assets/mockups` and `assets/screenshots` are not tracked in git (working
  material).
