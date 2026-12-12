<img src="assets/icon-violet.svg" width="72" alt="">

# Smash

**S**ubscription **M**anager **A**nd **S**tream **H**andler - a
production-ready [Stash](https://github.com/stashapp/stash) plugin that
brings your paid studio subscriptions into your library, next to your
local files.

## Why use it

- **One library: stream what you pay for, play what you own.** Group the
  StashDB studios and networks you subscribe to (Brazzers, Mofos, Reality
  Kings, ...) under subscription accounts and toggle each network or
  sub-studio on/off. Their scenes appear in Stash as a browsable,
  metadata-only collection - no files are downloaded. With **no local
  file**, play opens the studio's official page so you can stream it with
  your active subscription; **with a local file**, Stash's normal player
  takes over and you just get a small "Open on `<Studio>`" chip.
- **Filter what you pay for.** A `Subscribed` tag (plus per-account
  `Sub: <name>` tags) is kept in sync on scenes and studios, and a
  **Subscribed Only** button in the scenes toolbar jumps straight to your
  subscribed content.
- **Complete stats, even for streams.** Every Watch/Stream/Open-on click
  records a play on the scene (play count, last played, history), so
  sessions streamed on studio sites show up in your Stash stats and
  sorting just like local playback.
- **Kind to StashDB.** Syncs are incremental and paced to the rate
  StashDB's [API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336)
  ask for (default 60 requests/min) - a steady-state run costs about one
  page per subscription, gentle on the shared database and no risk to
  your API access.

---

## 1. Install into your existing Stash

`plugins/smash/` is a self-contained Stash plugin - copy it
into your plugins directory and reload.

**Requirements**

* Stash **v0.27 or newer** (developed and verified against v0.32).
* **Python 3 with the `requests` package**, available to the Stash process as
  `python3` - the sync runs as a Python plugin task. The official
  `stashapp/stash` Docker image ships without Python, so add `python3` +
  `requests` to your own image, or install them on your Stash host.

**Steps**

1. Copy the folder into your Stash plugins directory:
   - Bare metal: `~/.stash/plugins/smash/` (or whatever `plugins_path`
     points to in your `config.yml`).
   - Docker: the folder you mapped to `/root/.stash/plugins`, e.g.
     `docker cp plugins/smash <container>:/root/.stash/plugins/`.
2. In Stash open **Settings → Plugins** and click **Reload plugins** (or
   restart Stash). The plugin appears as *Smash*.
3. Continue with [Configure StashDB](#2-configure-stashdb) below to connect
   the plugin to StashDB, then set up your subscriptions.

To update later, replace the folder and reload again.

## 2. Configure StashDB

1. Create a free account on **https://stashdb.org** and copy your API key from
   *My Profile → API Key*.
2. In Stash go to **Settings → Metadata Providers → Stash-boxes**, click
   **Add** and enter:
   - Endpoint: `https://stashdb.org/graphql`
   - API key: *(the key you copied)*
   - Name: `StashDB`
3. Click **Save**. The plugin reads this configuration automatically (you can
   also paste an override directly on the Smash page).

## 3. Manage your subscriptions

Open the Smash page at `<your Stash URL>/subscriptions` (there is
also a **Subscriptions** link in the top navigation).

1. Click **+ Add subscription account** and give it a name, e.g. `Brazzers`.
2. In the account, use **Search StashDB** and look for a network such as
   `Brazzers` or `Mofos`.
   - **Studio** adds that single studio.
   - **Network** adds the parent studio and prefetches its sub-studios
     (Brazzers Exxtra, Real Wife Stories, Mofos B Sides, ...). Expanding the
     network lets you toggle individual sub-studios; while a network toggle is
     ON all of its sub-studios are included.
3. Use **Local Stash studios** to add a studio you already have locally - the
   plugin reuses its existing StashDB link (no duplicates).
4. Every change is saved immediately (watch the "Saving…" badge). Leave the
   account and the studios you want **Enabled**.

### Optional: keep the import small while testing

On the same page (or **Settings → Plugins → Smash**):

| Setting | Default | Purpose |
| --- | --- | --- |
| Max scenes per studio per sync | `25` | Fast test runs; `0` = no limit |
| Only scenes released after | *(empty)* | e.g. `2024-01-01` |
| Subscribed tag name | `Subscribed` | Tag applied to subscribed content |
| Tag scenes & studios | on | Applies `Subscribed` + `Sub: <account>` tags |

## 4. Run the sync

Either click **Sync now** on the plugin page, or go to
**Settings → Tasks** and run **Sync Subscriptions (StashDB)**.

* **Dry run** logs everything it would do without writing to Stash.
* **Apply subscription tags** only reconciles the `Subscribed` tag (no StashDB
  import).
* Task logs are available under **Settings → Tasks → Logs**.

Manual run (same code path, CLI flags) - for a bare-metal install:

```bash
python3 ~/.stash/plugins/smash/smash.py --mode status
# resolves studios, prints scene counts, changes nothing
```

After the task finishes, open **Scenes**: the newly imported metadata-only
scenes have covers, performers, tags, studios and the `Subscribed` tag.

### Incremental sync

The first sync of a subscription walks the whole catalog once ("starting
sync"). After that every run is incremental: the sync stores a per-target
watermark (endpoint + studio/network id) in the `sync_watermarks` plugin
setting and asks StashDB for scenes sorted by **last updated**, stopping at
the first scene older than the watermark - with a 15-minute overlap so edits
made during the previous run are never missed. A steady-state run therefore
costs ~1 StashDB page per target and still picks up both new releases and
edits to old scenes, while failed targets keep their previous watermark (and
a full retry next run).

* Newly added subscriptions do a full first sync automatically.
* `--full` forces a full walk for every target (e.g. after changing the
  "only scenes released after" filter); watermarks still advance afterwards.
* The library already imported before upgrading seeds the watermarks from
  the last sync report, so no extra full pass is needed.
* Requests are paced at the stash-box rate limit configured in Stash
  (default 60/min - the rate StashDB's
  [API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336)
  ask for, so access is not at risk).

### Optional: route addon networks through your bundle

If your subscription gives you addon networks via your main site (e.g. a
Brazzers account that includes Digital Playground and FakeHub), use **Stream
URL rewrites** (plugin page or Settings → Plugins → Smash) so
the Watch buttons open the member area instead of the tour/login side. On
Brazzers the member area lives on `site-ma.brazzers.com/scene/<id>/<slug>`,
while the canonical URLs StashDB stores use `www.brazzers.com/video/…` (and
per-addon domains like `digitalplayground.com`); the rules below map
everything onto the member-area form:

```json
[
  {"match": "www.brazzers.com", "set_host": "site-ma.brazzers.com", "path_replace": [["/video/", "/scene/"]]},
  {"match": "digitalplayground.com", "set_host": "site-ma.brazzers.com"},
  {"match": "fakehub.com", "set_host": "site-ma.brazzers.com"},
  {"match": "faketaxi.com", "set_host": "site-ma.brazzers.com"},
  {"match": "fakehostel.com", "set_host": "site-ma.brazzers.com"},
  {"match": "fakehuboriginals.com", "set_host": "site-ma.brazzers.com"},
  {"match": "fakedrivingschool.com", "set_host": "site-ma.brazzers.com"},
  {"match": "publicagent.com", "set_host": "site-ma.brazzers.com"},
  {"match": "naughtyamerica.com", "set_host": "members.naughtyamerica.com"}
]
```

Rules apply at the next sync (new and existing scenes both get re-ordered);
the rewritten URL is placed first and the original URLs are kept below it as
alternate links. Beyond `set_host` you can use `add_query` (extra query
parameters), `path_replace` (as above) or `target` to send a match to one
fixed URL (e.g. an addon's browse page).

## 5. Test the smart launcher

* **Scene cards** - fileless scenes show a **"Stream on `<Studio>`"** badge;
  clicking it opens the official scene page directly.
* **Scene page (no local file)** - the missing-video player area is overlaid
  with a big **"Watch on `<Studio>` ↗"** button that opens `scene.urls[0]` in
  a new tab (`stream with your active subscription`).
* **Scene page (local file attached)** - Stash's player works exactly as
  usual, and a small **"Open on `<Studio>` ↗"** chip appears next to the
  scene actions.
* **Play tracking** - each link open calls `sceneAddPlay`, so the scene's
  play count, last played and play history update immediately (visible on the
  scene page, and usable in the list's sort/filter options).

To also test the local-file path: drop a video into your library, run
**Settings → Tasks → Scan** in Stash, open the scene and use *Edit →
identify by URL* or assign the file; the plugin will detect
`files.length > 0` and never hijack it.

### Filter integration

* Click **Subscribed Only** in the scenes toolbar to jump to a scene list
  filtered by the `Subscribed` tag.
* Or click the **Subscribed** tag itself, or use `Sub: <account>` tags to
  filter per account.

---

## How it works

```
plugins/smash/
├── smash.yml   # manifest: UI assets, settings, tasks (exec: python3)
├── smash.py    # StashDB + Stash GraphQL clients, sync engine, tagging
├── smash.js    # zero-build React UI (window.PluginApi, createElement)
└── smash.css   # theme styling for page, badge, overlay, toolbar button
```

* `smash.py` picks up the running server connection from the
  raw plugin interface (stdin JSON sent by Stash), reads plugin settings from
  `configuration.plugins`, and reads the StashDB endpoint/key from your
  stash-box configuration. Scenes are matched by `stash_id` first, then by
  URL, so re-runs never duplicate.
* Syncs are incremental: `sync_watermarks` remembers each target's last
  `updated` timestamp (seeded from `last_sync_report` after an upgrade) and
  the fetch stops as soon as it walks past it; `--full`, a new subscription
  or a missing/invalid watermark falls back to a full catalog walk.
* New scenes are created fileless with `sceneCreate` (cover downloaded and
  passed as a data URI); existing scenes are enriched additively - titles,
  details, dates, URLs, performers and tags are never cleared, and scenes
  with local files keep their user-edited metadata.
* `Subscribed` (and `Sub: <account>`) tags are reconciled with
  `bulkSceneUpdate` / `bulkStudioUpdate` after every sync.
* External watch links record a play via `sceneAddPlay` before opening the
  studio page, so play count / history include streaming sessions.
* The UI uses `PluginApi.patch.after` on `SceneCard.Overlays`, `ScenePage`,
  `FilteredSceneList` and `MainNavBar.MenuItems`, and portals the watch
  overlay into the unpatched `.scene-player-container` DOM region.

### Plugin tasks

| Task | Mode | Description |
| --- | --- | --- |
| Sync Subscriptions (StashDB) | `sync` | Import/update scenes + reconcile tags |
| Apply Subscription Tags | `reconcile` | Tags only, no StashDB import |
| Subscription Status | `status` | Resolve studios, print counts, no changes |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Plugin missing under Settings → Plugins | Check the folder exists under your Stash plugins directory and is named `smash`, then click **Reload plugins**. |
| "python executable not in PATH" in task logs | Stash cannot find `python3` - install Python 3 + `requests` on your Stash host (see *Install into your existing Stash*). |
| "No StashDB API key configured" | Add the key under Settings → Metadata Providers, or use the override fields on the plugin page. |
| Sync imports 0 scenes | Check the studio is enabled, the date filter is not too new, and the studio actually has scenes on StashDB. Use **Dry run** and read the task log. |
| "Subscribed Only" button is disabled | The tag does not exist yet - run the sync task or click **Create tag now** on the plugin page. |
| Fileless scene shows no Watch button | The scene needs at least one URL (`urls.length > 0`). Scrape/refresh the scene from StashDB first. |

## Notes

* Target is Stash v0.27+ (plugin API, `SceneCreateInput.cover_image`,
  `BulkSceneUpdateInput.tag_ids`, `configuration.plugins` settings map).
  Verified end-to-end against Stash v0.32, including a headless-browser UI
  pass over the badge, watch overlay, toolbar toggle and manager page.
* The manager page lives at **`/subscriptions`** and is fully deep-linkable.
  The alias `/plugin/smash` also works through in-app
  navigation (the "Subscriptions" nav link), but pasting/refreshing that URL
  is a server 404: Stash reserves the whole `/plugin/*` namespace for plugin
  assets (JS/CSS/assets), which never falls back to the SPA.
* No JSX/npm build step: the UI is plain `React.createElement` against
  `window.PluginApi`.

## License

MIT - see [LICENSE](LICENSE).
