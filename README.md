## <img src="assets/icon-violet.svg" width="56" height="64" align="middle" alt=""> &nbsp;&nbsp;&nbsp; SMASH

**S**ubscription **M**anager **A**nd **S**tream **H**andler - a
[Stash](https://github.com/stashapp/stash) plugin. Your paid studio subscriptions, next to your local files.

**✨ AI usage** - this project was enabled by AI.  

Setup help? Point your AI of choice at this README. The [route addons](#optional-route-addon-networks-through-your-bundle) are the trickiest part.

## Features

- **Remote and local content.**
  Quick links to every subscribed studio and network.
  Metadata only - no files are downloaded.
  No local file? Play opens the studio page.
  Local file? Stash plays it as usual.
- **Blazing-fast search, powered by Stash.**
  Your normal Stash experience, upgraded with links where needed.
  No more bs websites.
- **Quick scene tags.**
  A clock, bolt and fire button in the scene page's details toolbar, next
  to the play / O / organized icons: Watch Later plus a quick good / best
  rating, one click each. The defaults (`1_watch_later`, `1_good_bolt`,
  `1_best_fire`) sort to the top of Stash's tag picker. Personal tags - the
  sync and StashDB never touch them.
- **Studio logos and performer photos.**
  Imported studios and performers get their StashDB image automatically:
  new ones at import, the covered studios' missing logos on every sync, and
  the rest from the **Fetch Performer Images** pass (one paced lookup per
  performer, resumable, queued after each sync). Only the image URL is
  handed to Stash, which downloads and stores it.
- **Stats for streams, not just local plays.**
  Play count, last played, history - tracked.
- **Link repair handling.**
  Finds and fixes broken streaming links from your subs; verified fixes sync
  to StashDB. A link the checker cannot judge - a dead page that still looks
  right, say - can be flagged by hand from its scene page (a pill over a
  stream-only scene's watch overlay, a link in the actions row when you own
  the file).
- **Missing content help.**
  Mark content that's gone from the site and export links + a ready-to-send
  e-mail to ask the studio for it back.
- **Purge a studio.**
  Each linked studio/sub-studio has a confirmed **Purge** action: it deletes
  the studio's fileless scenes and removes it from the SMASH account so the
  next sync cannot re-import it. Local-file scenes are kept unless you
  explicitly tick **Delete local files too**.
- **Careful manual link validation.**
  A **Check links** button (whole next batch, or one studio) validates each
  scene's actual watch link - normally the member-area link - with a cache,
  strict pacing, no credentials/cookies, archive/metadata protection, and
  429/503 host cooldowns. The panel lists failed/unverified member links from
  the last run; only a clear 404/410 marks a scene `Dead link`.
- **Blocked tags.**
  A tag selector for content you do not want to see: scenes carrying a
  blocked tag are skipped on import, and fileless ones already imported are
  deleted on the next tag run (downloaded scenes keep a `Blocked` tag).
- **Missing or Removed handling.**
  StashDB scenes tagged `Missing or Removed` are skipped on import by
  default, with a panel listing every skipped scene and its StashDB link so
  you can inspect or fix false tags. An optional cleanup handles scenes
  imported before this check - fileless matches are deleted, local-file
  scenes are kept and listed.
- **Bundle addons.**
  Sites your subscription includes through the member area sit in the same
  account, and their Watch links open the member area automatically.
- **Studio pages link back.**
  Each covered studio's page in Stash carries a link to its page on the
  bundle site (a URL template with the studio name/slug, plus per-studio
  overrides).
- **Coverage reports and missing-download exports.**
  See how much of each subscription you have locally and export the missing
  list (JSON/CSV/TXT) from the page.
- **Kind to StashDB.**
  Incremental syncs, following the [API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336).

---

## 1. Install into your existing Stash

**Requirements**

* Stash **v0.27 or newer** (developed and verified against v0.32).
* **Python 3 with the `requests` package**, available to the Stash process as
  `python3` - the sync runs as a Python plugin task. The official
  `stashapp/stash` Docker image ships without Python, so add `python3` +
  `requests` to your own image, or install them on your Stash host.

**Option A - from the plugin source (easiest, and updates come free):**

1. In Stash open **Settings → Plugins** and click **Add Source**.
2. Name it `SMASH`, paste this URL, and save:
   `https://goodtimes2.github.io/SMASH/main/index.yml`
3. **SMASH** appears under **Available Plugins** - click **Install**.
   Later updates show up there too (**Check for updates**).
4. **Hard-refresh the page** (Shift+F5 / Ctrl+Shift+R) - then look for the
   **Subscriptions** link at the top of the page. That means the plugin is live.
5. Continue with [Configure StashDB](#2-configure-stashdb) below.

**Option B - manually (copy the folder):**

1. Copy `plugins/smash/` into your Stash plugins directory:
   - Bare metal: `~/.stash/plugins/smash/` (or whatever `plugins_path`
     points to in your `config.yml`).
   - Docker: the folder you mapped to `/root/.stash/plugins`, e.g.
     `docker cp plugins/smash <container>:/root/.stash/plugins/`.
2. In Stash open **Settings → Plugins** and click **Reload plugins** (or
   restart Stash). The plugin appears as *SMASH*.
3. **Hard-refresh the page** (Shift+F5 / Ctrl+Shift+R) - then look for the
   **Subscriptions** link at the top of the page. That means the plugin is live.
4. Continue with [Configure StashDB](#2-configure-stashdb) below to connect
   the plugin to StashDB, then set up your subscriptions.

To update a manual install later, replace the folder and reload again.

## 2. Configure StashDB

1. Create a free account on **https://stashdb.org** and copy your API key from
   *My Profile → API Key*.
2. In Stash go to **Settings → Metadata Providers → Stash-boxes**, click
   **Add** and enter:
   - Endpoint: `https://stashdb.org/graphql`
   - API key: *(the key you copied)*
   - Name: `StashDB`
3. Click **Save**. The plugin reads this configuration automatically (you can
   also paste an override directly on the SMASH page).

## 3. Manage your subscriptions

Open the SMASH page at `<your Stash URL>/subscriptions` (there is
also a **Subscriptions** link in the top navigation).

1. Click **+ Add subscription account** and give it a name (e.g. the studio
   or network it covers).
2. In the account, use **Search StashDB** and look for a studio or network
   you're subscribed to.
   - **Studio** adds that single studio.
   - **Network** adds the parent studio and prefetches its sub-studios.
     Sub-studios are listed by default in a compact grid (with a filter and
     All/None); **Hide sub-studios** collapses the list - the row then shows
     `N sub-studios · X enabled` and an `Off: ...` summary of anything
     unchecked. The hidden state is remembered in your browser. While a
     network toggle is ON all of its sub-studios are included; uncheck any
     to leave it out.
   - **+ Add site** on a network row searches StashDB: sub-studios of the
     network join its grid; other studios and networks (for example an
     addon included in your bundle) are added as their own entry in the
     same account, with **Add as studio** / **Add as network**.
3. Use **Local Stash studios** to add a studio you already have locally - the
   plugin reuses its existing StashDB link (no duplicates).
4. Every change is saved immediately (watch the "Saving…" badge). Leave the
   account and the studios you want **Enabled**.

Long lists of accounts fold down: the **Collapse** button on an account's
title line folds it to its header row, and the **Subscription accounts** panel
has a **Collapse all / Expand all** control. Collapsing only hides an
account's settings and studio list - a network's sub-studio grid keeps
whatever open/closed state it had.

Studio names in the account list open that studio's page in Stash. Unchecking
a sub-studio (or disabling an entry/account) does not remove its scenes - the
account's **Remove disabled content** button deletes the fileless scenes of its
disabled studios on request, after showing the count and asking to confirm
(local files are never touched). The **Blocked tags** row has the same
**Remove blocked content** action for scenes carrying a blocked tag.

Each linked studio, sub-studio and network entry also has a **Purge** action
(the sub-studio grid row carries its own **Purge** link). It first counts the
local studio's fileless and local-file scenes and opens a confirmation box:
confirming deletes the fileless scenes, deletes empty studio records, and
removes the entry from this SMASH account so the next sync cannot re-import
it. Scenes with local files are kept - and the studio record is kept with
them - unless you tick **Delete local files too** (permanent). If no local
studio exists, **Purge** only removes the entry from SMASH. **Remove disabled
content** remains the bulk cleanup for disabled studios.

Optionally, give the account a **login** - the member-area user id/password
you type when a Watch link opens the member site: click **Set credentials**
on the account card, and the card and every entry row then offer one-tap
**Copy user ID** / **Copy password** buttons (the password stays hidden
until you click **Show**). It is only for copying - nothing in SMASH needs
it - and it is stored in plain text in the plugin settings.

### Optional: keep the import small while testing

On the same page (or **Settings → Plugins → SMASH**):

| Setting | Default | Purpose |
| --- | --- | --- |
| Max scenes per studio per sync | `0` (no limit) | Optional cap for test runs - the full catalog imports by default |
| Only scenes released after | *(empty)* | e.g. `2024-01-01` |
| Subscribed tag name | `Subscribed` | Tag applied to subscribed content |
| Tag scenes & studios | on | Applies `Subscribed` + `Sub: <account>` tags |

More tag names (`Missing download tag`, `Locked tag`, `Off-site link tag`,
`No link tag`, `Dead link tag`, `Blocked tag name`, plus the quick-tag names
`Watch later tag name`, `Quick rating tag - good` and `Quick rating tag -
best`), **Links per manual check** (default `20`, maximum `100`), **Skip
Missing or Removed scenes** (on by default), the
server-side `Export directory`, and the `Fetch covers after each sync` /
`Fetch performer images after each sync` switches live in the same settings
list - see
[Expiry, coverage & prospects](#6-expiry-coverage--prospects),
[Blocked tags](#blocked-tags),
[Broken or missing links](#broken-or-missing-links),
[Missing or Removed](#missing-or-removed) and
[Covers](#covers).

## 4. Run the sync

Either click **Sync now** on the plugin page, or go to
**Settings → Tasks** and run **Sync Subscriptions (StashDB)**.

* **Sync:** the dropdown next to the buttons limits **Sync now**,
  **Full sync** and **Dry run** to one studio or network - or leaves them on
  every enabled subscription. Handy for re-importing a single studio after
  adding it, or after changing the import limit for one target. The full
  studios and networks are listed first; a network's sub-studios follow below
  them, grouped under their network and labelled with it (e.g.
  `Site Name (sub-studio) - Network Name`), so one of them can be synced (or
  repaired) on its own while the network stays enabled. The account name is
  only appended when two accounts offer the same label.
* **Dry run** logs everything it would do without writing to Stash.
* **Fetch covers** downloads the cover images for imported scenes that are
  missing one - rate-limited, resumable, and queued automatically after every
  sync (see [Covers](#covers)).
* **Fetch performers** fills the photos missing from performers linked to
  StashDB - one paced lookup per performer, resumable, and queued
  automatically after every sync too (see [Performer photos](#performer-photos)).
* **Fetch studios** fills the missing logos of the studios your subscriptions
  cover - the same quick backfill every sync runs, there for starting it on
  its own.
* **Apply subscription tags** only reconciles the `Subscribed` tag and runs
  the blocked-tags cleanup (fileless matches deleted, kept ones tagged) - no
  StashDB import.
* **Repair URLs** re-applies the **Stream URL rewrites (JSON)** rules to
  already-imported scenes, so they open the new link - run it after editing
  the rules, since a sync only revisits scenes StashDB has updated. The Sync
  dropdown limits it to one studio or sub-studio, and only scenes whose URL
  list actually changes are touched.
* Task logs are available under **Settings → Tasks → Logs**.

Manual run (same code path, CLI flags) - for a bare-metal install:

```bash
python3 ~/.stash/plugins/smash/smash.py --mode status
# resolves studios, prints scene counts and account expiry, changes nothing

python3 ~/.stash/plugins/smash/smash.py --mode sync --target <studio-id>
# syncs only that studio/network (the id is the value of the Sync dropdown)

python3 ~/.stash/plugins/smash/smash.py --mode covers
# fetches the covers missing from imported scenes (resumable)

python3 ~/.stash/plugins/smash/smash.py --mode export --export-path /tmp/smash-exports
# writes smash_missing.{json,csv,txt}; changes nothing in your library

python3 ~/.stash/plugins/smash/smash.py --mode rewrite
# re-applies the Stream URL rewrites rules to already-imported scenes

python3 ~/.stash/plugins/smash/smash.py --mode links --limit 20
# validates one small paced batch of stream links; add --studio-id <id>
# (with --depth -1 for the studio and its descendants) to scope it

python3 ~/.stash/plugins/smash/smash.py --mode cleanup_missing
# optional cleanup: deletes fileless scenes tagged Missing or Removed,
# keeps local-file scenes, and records the affected list
```

After the sync finishes, open **Scenes**: the newly imported metadata-only
scenes have performers, tags, studios and the `Subscribed` tag. Covers arrive
right after, from the automatic **Fetch Cover Images** pass - it starts as
soon as the sync task ends.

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
* **Full sync** on the plugin page (or `--full` on the CLI) forces a full
  walk for every target - use it after raising the import limit or clearing
  the "only scenes released after" filter, since incremental runs only pick
  up new/updated scenes. Watermarks still advance afterwards.
* The library already imported before upgrading seeds the watermarks from
  the last sync report, so no extra full pass is needed.
* Requests are paced at the stash-box rate limit configured in Stash
  (default 60/min - the rate StashDB's
  [API rules](https://discourse.stashapp.cc/t/rules-for-api-access/21336)
  ask for, so access is not at risk).

### Covers

Cover images are fetched by the separate **Fetch Cover Images** task, not
during the import: a sync run stays local and fast, and the (much slower)
cover downloads are rate-limited to the same StashDB requests/min budget.

* After every sync finishes, the sync queues **Fetch Cover Images**
  automatically, so you don't have to run anything by hand. Turn that off
  with `Fetch covers after each sync` on the plugin page (or under
  **Settings → Plugins → SMASH**) to fetch covers only when you ask.
* The pass is resumable: it recomputes the missing set from your library each
  run, so stopping it (or a failed download) costs nothing - the next run
  continues where the last one stopped, and scenes that already have a cover
  are skipped.
* Only metadata-only scenes with a StashDB link are touched. Scenes with
  local files keep their own screenshots.
* The page shows the last run's result next to the sync buttons ("Covers: +N
  fetched ..."), and the **Fetch covers** button starts a pass yourself.

### Performer photos

Performer photos are filled by the separate **Fetch Performer Images** task:
for every performer linked to the active stash-box that has no photo, it looks
the performer up on StashDB (one paced request per performer) and hands the
image URL to Stash, which downloads and stores it.

* Only the URL goes to Stash - SMASH never downloads the photos itself.
* Resumable: performers that already have a photo are skipped, so an
  interrupted run continues where it stopped and later runs are quick.
* Queued automatically after every sync unless **Fetch performer images after
  each sync** is off; the page shows the last run's result ("Performers: +N
  fetched ...") and the **Fetch performers** button starts a pass yourself.

### Optional: route addon networks through your bundle

If your subscription includes addon networks (extra sites served from your
main site's member area), two ways to make the Watch buttons open the member
area instead of the tour/login side:

**The easy way (per account):** set **Member area host** on the account
(e.g. `members.example.com`) and click **via member** on each entry the
subscription includes through that member area. The sync then rewrites
those sites' URLs to the member host automatically (the original URL stays
below as an alternate link). Entries added with **+ Add site** are flagged
automatically.

Next to it, the **Member search URL** field is optional: the repair box's
**Search the member site for "…"** link (shown on every repair box) defaults
to `<Member area host>/searchvideos?q={query}` - so
Brazzers-style member sites work with no setup; sites that search
differently can override the template here. `{query}` becomes the
URL-encoded scene title, and if the account has no member host the studio's
rewrite-rule member route is used instead. The same template also powers the
repair box's per-performer search links - one link per performer, `{query}`
becoming the performer's name - so a scene whose title search comes up empty
can be found through any of its performers. When the title contains special
characters, the repair box also offers the title search again with them
dropped (`Sexy Schoolgirl Fuck Frenzy!` becomes `Sexy Schoolgirl Fuck
Frenzy`) - member-site searches often miss a title because of `! ? :` and
similar.

**The precise way (JSON):** use **Stream URL rewrites** for edge cases
(custom paths, query parameters, multiple hosts). These rules take
precedence over the member host. Each rule maps a site's canonical URLs
onto its member-area form:

```json
[
  {"match": "www.example.com", "set_host": "members.example.com", "path_replace": [["/video/", "/scene/"]]},
  {"match": "addon.example.com", "set_host": "members.example.com"}
]
```

Rules apply to new imports automatically; for scenes already in your library
press **Repair URLs** (or run the **Repair Stream URLs** task) after editing
the rules - a sync only revisits scenes StashDB has updated. The rewritten URL
is placed first and the original URLs are kept below it as alternate links.
The rewrite box checks the JSON as you type: a green line counts the rules
that will apply, a red line names the parse error (the text is saved either
way, and tasks ignore the rewrites until it parses again), and an amber line
lists entries that will not apply (such as a rule without a `match`). The
leading `www.` in `match` is optional on both sides -
`"match": "www.example.com"` also matches `example.com` URLs (and a rule
written as `example.com` matches `www.example.com`), so no rule editing is
needed when StashDB mixes the two forms. Beyond `set_host` you can use
`add_query` (extra query parameters), `path_replace` (as above) or `target`
to send a match to one fixed URL (e.g. an addon's browse page).

### Optional: link each studio back to its page on the bundle site

On a network whose sub-sites live under one site (e.g.
`example.com/studios/videos?website=Damntight`), **Studio page URL** on the
account adds a link to the main account to each covered studio's **URLs**
list in Stash - so the studio page itself links back to the site. The
template takes two placeholders:

- `{name}` - the studio name, URL-encoded;
- `{slug}` - the name with the spaces and punctuation dropped, which is the
  sub-site slug form these sites filter on (case-insensitive). For example,
  `https://example.com/studios/videos?website={slug}` becomes
  `...?website=Damntight` for DamnTight and `...?website=4KCFNM` for 4K CFNM.

It applies at the next sync, to the entry's own studio and - for a network -
its sub-studios; existing URLs are kept and the link is never added twice.
A sub-studio whose site slug does not match its name can be fixed from the
network's sub-studio grid: its **link** button opens a small editor for that
one studio (empty clears the override and the template is used again).

## 5. Test the smart launcher

* **Scene cards** - fileless scenes show a **"Stream on `<Studio>`"** badge;
  clicking it opens the official scene page directly.
* **Scene page (no local file)** - the missing-video player area is overlaid
  with a big **"Watch `<Studio>` on `<Network>` ↗"** button that opens
  `scene.urls[0]` in a new tab (`stream with your active subscription`). The
  kicker names the network the scene streams from (a Perfect 18 scene says
  Adult Prime), and when the account sets a **Studio page URL template** the
  overlay also links the studio's own page on the member site
  (**"`<Studio>` studio on `<Network>` ↗"**).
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

* Click **Subscribed Only** in the scenes toolbar to filter the current
  scene list by the `Subscribed` tag. **Local only** narrows the same view to
  the scenes that have a local file (a file-count criterion, no tags
  involved); it refines the current filter and clicks off the same way.
* Click **Missing downloads** to see subscribed scenes with no local file
  (the `Missing` tag) in the current list.
* All of these are refinements: when a search or another filter is already
  applied they add their tag criterion to it (and clicking the active toggle
  takes only that criterion off again). They stay on the page you are viewing
  - including a studio, tag, performer or group's Scenes tab - so the studio
  view is never replaced by the main scenes search.
* Or click the **Subscribed** tag itself, or use `Sub: <account>` tags to
  filter per account.
* Use the `Off-site link` and `No link` tags to find scenes whose watch
  link leaves the studio's own sites (or has no usable link) - see
  [Expiry, coverage & prospects](#6-expiry-coverage--prospects).
* Use the `Blocked` tag to review scenes kept because they have a local file
  while their tags are blocked - see [Blocked tags](#blocked-tags).

---

## 6. Expiry, coverage & prospects

### Lifetime and dated subscriptions

Every account is either **Lifetime** (the default - never expires) or
**Until date** (with +1m / +3m / +1y presets or a date picker). Any entry
can override that: click its status chip and pick **Follow account**,
**Lifetime** or **Until date** - so one site can expire on its own date
while the account stays lifetime. The manager page shows a status
chip per account and per entry:

| Status | Meaning |
| --- | --- |
| Lifetime | No expiry date - never locks anything. |
| Active | More than `remind_days` (default 14) left. |
| Expiring | Within the warn window: amber chip and a dot on the nav link. |
| Expired | The date has passed - stream-only scenes get the locked treatment. |

When an account expires:

* Stream-only scenes of that account show a locked badge on scene cards and
  a **"Subscription expired - renew on ..."** overlay on the scene page. The
  button opens the account's **renew link** (or the scene URL if none is set).
* The `Locked` tag is applied to those scenes, so you can filter them natively
  in Stash.
* Scenes with a local file are untouched - downloaded stays yours.

Renewing is just editing the date (or switching back to Lifetime); the next
**Apply Subscription Tags** run removes `Locked` again. Badges and overlays
are derived live from the account state, so they flip as soon as you change
the date - no task run needed for the visual treatment.

### Coverage report and missing downloads

The **Export Coverage & Missing List** task computes downloaded-vs-subscribed
coverage per account and studio and stores the summary for the page:

* The **Coverage report** view shows local vs cloud videos: a totals line
  plus one row per studio/network, each with its own status pill (Lifetime /
  Expires ...) and catalog size. Sub-studios collapse per network (**Hide
  sub-studios**) to keep the list short. **Recompute** re-runs the task;
  every sync also refreshes it (and the server files) at the end.
* Per studio, the StashDB catalog size sits next to the coverage
  ("25 of 983 imported") with a hint when the import is behind - typically
  the "Max scenes per studio per sync" limit or the release-date filter -
  and a link that jumps to the import settings on the same page.
  Catalog sizes cost one count query per subscription target.
* **Export JSON / CSV / TXT** downloads the missing (stream-only) scene list
  straight from the browser as `smash_missing_<studio>_<date>.<ext>` - the
  studio name is sanitized with underscores, and multi-studio exports use
  `<N>_studios` instead. The TXT is one URL per line, ready for
  `yt-dlp -a smash_missing_<studio>_<date>.txt`. Rows carry
  scene id, title, studio, account, access state, expiry, play count and the
  stream URL. Metadata-site links (theporndb/data18/iafd) are left out; the
  stream URL prefers the rewritten members link when a rule matched,
  otherwise the site URL.
* Set an **export directory** (Settings → Plugins → SMASH, or the page) and
  the task also writes `smash_missing.{json,csv,txt}` there on every run -
  handy for a script or downloader that polls the file. SMASH never downloads
  anything itself and uses no credentials of its own; bring your own cookies
  for tools like yt-dlp. (The optional **Notes** on a studio *are* stored -
  plain text, in the plugin state - so keep only what you would keep in your
  Stash config.)
* The scenes toolbar has a **Missing downloads** toggle backed by the
  `Missing` tag, which the tag task reconciles.

### Blocked tags

The blocked-tags row sits in **Setup & sync**, right above *Show advanced
settings*: its search box blocks a tag on the spot - click the empty box and
all your tags drop down, most-used first, to pick from (scroll it), or type
to search (each result shows its scene count, and the term stays put so a run
of tags can be blocked with one click each). The **Blocked tags** button next
to it unfolds the picked tags as chips with an × to remove them and how the
cleanup works (the open state sticks per browser; the button shows the count
while folded). **Remove blocked content** sits in the row: it counts the
fileless scenes carrying the blocked tags, asks, and deletes them on the spot.
Matching
is by name, case-insensitively, and applies across all accounts.

* **Nothing new appears.** The sync skips a StashDB scene carrying one of the
  tags - it is never imported or updated, on incremental and full walks alike
  (a tag picked before any local scene carries it works too: block it by
  name).
* **What is already imported gets cleaned up later** - on the next sync or
  **Apply Subscription Tags** run, whichever comes first:
  * a fileless scene carrying a blocked tag is **deleted**;
  * a scene with a local file is never deleted (downloaded is yours) - it
    loses the `Subscribed` / `Sub: <account>` tags and keeps the configurable
    `Blocked` tag instead.
* The deletion sticks: a deleted scene is skipped by the import check even if
  a full sync walks past it again on StashDB.
* **Remove blocked content** counts the matching fileless scenes and deletes
  them after a confirm - no task run needed. The tag task (or **Apply
  Subscription Tags**) does the same cleanup automatically and shows the last
  result (`N deleted`, `N kept (local file)`, marker removals) in the panel.
* Unblocking stops future blocking; anything left with the `Blocked` marker
  drops it on the next tag run (its regular tags are untouched).

### Broken or missing links

Some StashDB scenes only carry a link that doesn't open the studio's own
site - typically a `web.archive.org` snapshot of a dead studio page, or a
legacy/network domain that is not in the studio's URL list. SMASH judges
every subscribed scene against the studio's own domains (studio plus parent
network, from the local studio URLs) and the hosts your rewrites/member area
route to:

* **Scene cards** - an off-site link shows an amber **"⚠ Archived link"** or
  **"⚠ External link"** badge instead of "Stream on `<Studio>`", with the
  actual target host in the tooltip.
* **Scene page** - the watch overlay explains where the link really goes
  and the button reads **"Open archived copy"** / **"Open external link"**
  (the same treatment appears on the "Open on `<Studio>`" chip for scenes
  with a local file).
* **Report broken by hand** - the scene page carries a **"⚑ Report broken
  link"** action. On a stream-only scene it is a pill over the watch overlay;
  on a scene you have locally it is a link in the actions row, so nothing
  floats over the video you are watching. One click flags the
  scene into the repair list: the matching tag goes on (`Off-site link`, or
  `No link` when there is nothing the watch button can open) and its row in
  the panel reads **"Flagged manually"**. The flagged scenes get their own
  **Reported broken links** block at the top of the panel (below the
  totals line, open by default): each report carries the same **Repair**,
  **Open** and **Delete** actions as the studio lists plus **Unflag**, so
  the fix is one click away instead of buried in a studio's scene list.
  The totals line counts them too. That is the path for links the
  automatic check cannot judge: a studio page that is dead, a link that
  opens the wrong scene, and so on.
  The flag is a manual override - the tag task leaves those tags alone
  while a flag is set, so the scene stays listed until you resolve it.
  Clicking the scene page button again or **Unflag** in the block clears
  the flag (and the link-state tags that no longer fit the link);
  **Repair** and **Delete** in the list clear it as well.
* **Work the scenes list around broken links** - two toggles sit next to
  *Subscribed Only* and *Missing downloads*: **Hide broken** adds an
  "Off-site link / No link excluded" filter (every known-broken streaming
  link out of the way until it is repaired), **Show broken** adds the
  opposite (only the scenes carrying those tags - the repair list's working
  set). They **refine the current view instead of replacing it**: a search
  or saved filter stays, the toolbar shows the extra "Tags
  excludes/includes Off-site link, No link" chip (its × removes just that
  criterion), the active toggle turns blue, and clicking it again takes only
  its criterion off. The two are opposites, so switching one on switches the
  other off - the filter never carries an include and an exclude of the same
  tags. Plain Stash filters, no Stash or SMASH settings touched.
* **Tags** - `Off-site link` marks those scenes and `No link` marks
  subscribed scenes with nothing the watch button can open (no URLs, or
  metadata sites such as theporndb/data18/iafd only). `Dead link` marks
  scenes whose live check returned a clear 404/410 (the name is
  configurable; clear it to stop tagging). All three names are configurable.
* **Link validation** - a manual **Check links (next N)** button at the top
  of the panel, plus **Check links** on every studio row, queues the **Check
  Stream Links** task; nothing crawls automatically. It checks the scene's
  actual watch link - normally the rewritten member-area link
  (`site-ma...` / `members...`), then the studio's public page - and checks
  at most 20 links per run by default (max 100). Member/rewrite hosts are
  included (they are the links this is meant to verify); metadata sites and
  archive snapshots are skipped. To stay polite and avoid account/API bans:
  * one request at a time, two seconds apart globally and four seconds per
    host, using HEAD then a ranged GET only when HEAD is refused;
  * a fresh session with **no cookies or credentials**, no StashDB calls,
    private/local URLs rejected and redirects capped;
  * results cached (dead links rechecked after 7 days, alive after 30 days,
    login walls/errors after 3 days); a 429/503 parks the host for a day (or
    its `Retry-After`, capped at a week);
  * only a clear 404/410 is marked dead - login walls (401/403 or a redirect
    to a login page), 429s, 5xx and transport errors stay unverified; a
    later alive check removes the `Dead link` tag. The panel's **Link check
    issues** block lists the last run's non-alive results (each marked
    `member link` where applicable) with a direct link to the scene and the
    checked URL, and **Dead links** gets its own group for tagged scenes.
* **Report** - a **Broken or missing links** panel (its own section, next to
  the coverage report) shows a totals line with percentages of the whole
  subscribed catalog (the header badge carries the overall share) plus
  **Off-site links** and **No link** groups, with an **Expand all / Collapse
  all** control on the totals line. The counts come live from the two tag
  groups themselves (the same lists the rows expand to), so scenes repaired
  or re-tagged since the last coverage run drop off without waiting for a
  recompute - the stored coverage report only seeds the panel until the
  lists load (and stays the fallback if they cannot). Inside, studios nest
  under their network
  exactly like the coverage report (network rollup, host chips, **Show/Hide
  sub-studios**), and expanding a studio lists its scenes (fetched live via
  the tag) with the target host per scene - the scene title and the **Open**
  link both open the scene in Stash. A studio with fewer than three scenes
  opens the first scene's repair box straight away (one click less).
* **Repair** - each listed scene has a **Repair** action: the suggested URL
  is the archive snapshot unwrapped and run through your
  `stream_url_rewrites` rules (so it becomes the member-area link when a
  rule matches). When no rule names the host (a legacy/network domain, say),
  the suggestion falls back to the studio's own member route - learned from
  the rule that covers the studio's domains - provided the URL has the path
  shape that rule translates. "use the original" stays available as an
  alternative. Every repair box also offers a **Search the member site for
  "…"** link (default `<member host>/searchvideos?q={query}`, overridable
  per account) - any suggestion can turn out dead, so you can find the
  current page and paste its URL back. Next to it sits one search link per
  performer on that same site (the template with the performer's name as
  `{query}`) for the scenes whose title search misses, and the scene's
  release year is shown on the repair title and search lines so results are
  easy to filter. A title with special characters gets an extra search line
  with them dropped from the term (`Sexy Schoolgirl Fuck Frenzy!` becomes
  `Sexy Schoolgirl Fuck Frenzy`) - site searches often miss titles with `!`,
  `?` or `:` in them. The scene's cover from Stash sits beside the fix
  options and search lines (click it for the full-size image), so the page
  opened with **verify** can be compared against the scene before saving.
  The box
  also carries an **Open the next scene after
  saving or Link not present** checkbox (on by default, remembered in the
  browser): saving a link or marking it **Link not present**
  closes the box and opens the next scene's repair box in its place, so a
  sub-site can be worked through one scene at a time. Untick it to stay
  on the scene after a save.
  Saving writes the URL back to the
  scene as its first URL
  (old links stay as alternates), removes the `Off-site link` tag and drops
  the scene from the list.
* **Known missing links** - when the page is genuinely gone from the
  studio's site (the archive snapshot is all that is left), the repair box's
  **Link not present** action moves the scene out of the off-site/no-link
  lists and counts (per studio and host) into a **Known missing links**
  group at the bottom of the panel. It stays there with its scene name, the
  expected/archived/member links and the marked date, and **Restore** puts
  it back any time. The group carries the studio outreach outputs: **Copy
  e-mail template** (a ready-to-send subject + greeting + listing, copied to
  the clipboard), **Download e-mail TXT**, **Download listing TXT**,
  **Export CSV** and **Export JSON**. Every scene is ticked for the export
  by default; untick single scenes or a whole studio (or use **All** /
  **None**) to tailor the e-mail before copying - the ticks decide what all
  the outputs contain. Rows carry the scene name, release
  date, performers and the expected/archived/member URLs; profile and info
  links are built only from stash-box ids on endpoints other than StashDB
  (ThePornDB and other known sites) - the outputs never point at StashDB.
  The CSV keeps performer names, performer links and scene info links in
  separate columns; the JSON uses structured performer objects. The export
  task writes the same data to
  `smash_known_missing_links.{json,csv,txt}` plus the ready-to-send
  `smash_known_missing_links_email.txt` in the export directory (the text
  formats carry no plugin/source line, and the browser downloads use neutral
  `missing_scenes_*` / `restore_request_*` names, so a forwarded file does
  not reveal the plugin). The ticks only affect the panel's exports - the
  export task's server-side files still cover every entry.
* **Silence a sub-site** - a studio row's **Silence** action opens a
  confirmation box instead of hiding anything right away: it names the
  current count it would silence and offers **verify ↗** to open the
  studio's scenes in Stash and check them first (optional - **Silence**
  works right away); **Cancel** closes the box untouched.
  Confirming hides the sub-site's *current* scenes from the lists and
  counts (per studio and host) without touching the scenes or their tags -
  anything that appears later still shows up. Silenced sub-sites stay
  visible in a **Silenced** block at the bottom of the panel (scene count +
  silenced date) with a **Restore** action.
* **Cleanup** - a fileless scene can be **deleted** straight from the list
  (with a confirmation). A future full sync can re-import it while it still
  exists on StashDB, so treat it as tidying rather than permanent removal.
* **StashDB update** - the repair box has two saves. **Save link** writes
  the URL locally and, when the scene has a StashDB entry, keeps the public
  URL as a **pending submission** in the **StashDB updates** box pinned at
  the top of the panel (blue while repairs are waiting) - each pending row
  carries the scene title (links to its Stash page), release year and
  performers (each linking to Stash), the target host, a **Repair** action,
  an **Open to check** link and a **verified** box. **Repair** reopens the
  repair box for that scene - it has left the lists by then, so this is
  where a wrong link gets corrected (and **Link not present** there drops
  the pending record too, since a missing page has nothing to submit).
  Nothing is sent; **Submit verified** sends
  the ticked ones whenever you are ready and **Discard all** drops them -
  each row also has its own **Discard**, for a record that should just go
  (e.g. a repair already submitted from another Stash instance, since each
  instance keeps its own list).
  **Save & sync to
  StashDB** stays greyed out until you open the link with **verify** (any
  edit to the URL re-locks it), then saves and sends it right away.
  Submissions run server-side via the
  **Submit StashDB Updates** task (the browser cannot reach StashDB - Stash's
  CSP blocks external connections). The member link never goes there: the
  public form is derived by inverting the rewrite rule (e.g.
  `site-ma.../scene/...` back to `www.../video/...`), archive snapshots are
  replaced by it, and the edit goes through StashDB's usual review (the edit
  comment links back to the project). Failed queue entries are retried on
  the next run; the panel shows the last result. Requires
  an API key with edit permission.
* The missing-list exports (`smash_missing.json/.csv`) carry a
  `link_state` column (`ok` / `archived` / `external` / `no_link`), so
  downloaders can skip or prioritise them.

The check needs the studio URLs to be known: the sync stores them on the
local studios (additively - existing URLs are never changed) and keeps a
`studio_hosts` map in the plugin settings for the UI. Studios without known
URLs are left unjudged rather than flagged.

### Missing or Removed

StashDB has an editorial **`Missing or Removed`** scene tag meaning “the
scene is no longer available from its original studio, or its original studio
no longer exists.” It is not SMASH's `Missing` download tag - `Missing` just
means the subscribed scene has no local file.

SMASH handles `Missing or Removed` as unavailable by default:

* **Skip on import** - StashDB scenes carrying the tag are not created or
  updated. Turn off **Skip Missing or Removed scenes on import** in the
  **Missing or Removed** panel to import them again.
* **See what was skipped** - the panel lists the scenes skipped by the last
  sync with title, studio, date and a direct **StashDB** link, plus a filter
  box, so you can check the tag or fix a scene that was marked by mistake.
  Network and scene groups start folded; **Expand all** / **Collapse all**
  opens or rolls up the whole list in one click.
* **Optional cleanup** - for scenes imported before this check existed, use
  **Preview cleanup** to load a filterable list of local matches grouped by
  network, sub-studio and studio - the same folding flow as the broken-links
  panel - with their StashDB links and fileless/local status. Scenes with no
  studio roll into their own **Unknown studio** group. Expand a studio
  to see its scenes; each preview row has **Repair** helpers like the
  broken-link repair box: the scene's cover and performers, member-site
  title/plain-title and performer search links, a URL input with **Save
  link**, and an **Open on StashDB** link for fixing a wrong tag. Scenes that
  also carry one of your **Blocked tags** are marked `blocked tag`; blocked
  wins over Missing or Removed as the skip reason. **Clean up existing** then queues
  **Clean Up Missing or Removed**: fileless matches are deleted; scenes with
  local files are kept (your downloads are untouched) and listed separately
  under a collapsed **Kept with local files** section with their StashDB
  links, so the deleted result stays the main list. Each network, sub-studio
  and studio row in the preview also has its own **Clean up** action, which
  limits the deletion to that studio and its sub-studios. The task makes no
  StashDB calls.

### "Worth it?" stats

Before subscribing (or renewing), the **Prospects** panel and the
**Worth it?** expander on StashDB search results show, per studio/network:

* StashDB catalog size and scenes released in the last 30 days (the pace),
* the latest release date,
* your local scene count, your newest local scene and an approximate
  missing count,
* coverage by decade - where the catalog lives vs how much of each era
  you already have,
* how many StashDB scenes tagged `Missing or Removed` were excluded from
  the catalog counts.

The StashDB numbers run through the plugin's own backend: the page queues
the **Check Worth-It Stats** task (the browser cannot reach StashDB -
Stash's CSP blocks external connections) and picks the result up from the
plugin settings once it lands, so the numbers can take a couple of seconds
to appear; the **Refresh** link re-runs a check on demand. Lookups are a
handful of count queries, cached for ten minutes, so the stash-box rate
limit stays happy. Scenes tagged `Missing or Removed` on StashDB are left
out of the catalog, pace, latest-release and decade counts (the excluded
count is shown separately), so they do not inflate what the subscription is
worth. A studio that actually has sub-studios is measured as a
network, so its catalog number covers the whole family. The exact missing
list only exists for content you already imported. Expired accounts also
get a **"Renew? See what you'd get"** expander with the same numbers plus
*"N scenes released since it ended"* and *"Available since your last
sub"* - how many of those releases are not in your library yet (no local
file).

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
* New scenes are created fileless with `sceneCreate` - the sync writes no
  covers. The covers pass recomputes the missing set with Stash's
  `is_missing` filter and fills each scene's `cover_image` from StashDB
  (throttled to the stash-box rate limit); existing scenes are enriched
  additively - titles, details, dates, URLs, performers and tags are never
  cleared, and scenes with local files keep their user-edited metadata.
  The same sync fills a studio's or performer's missing image from StashDB
  (the URL is handed to Stash, which downloads and stores it), and every run
  backfills the covered studios' missing logos - so studio logos and
  performer photos arrive without a manual step.
* `Subscribed`, `Sub: <account>` and `Missing` tags are reconciled with
  `bulkSceneUpdate` / `bulkStudioUpdate` after every sync; the `Locked` tag
  follows the account expiry state, and a local-studio → account map
  (`studio_map` setting) is stored so the UI can derive expired treatments
  live.
* Blocked tags work in both places: the sync skips StashDB scenes whose tag
  names match the `blocked_tags` list, and the tag reconcile deletes matching
  fileless scenes (`sceneDestroy`) or, for scenes with a local file, drops
  the subscription tags and applies the `Blocked` name instead. The result is
  stored in the `blocked_report` setting for the page's panel.
* The link check compares each scene's URLs against the studio's own domains
  (local studio URLs plus parent studios) and the configured rewrite/member
  hosts. `Off-site link` and `No link` follow the same reconcile lifecycle
  as `Missing`, the coverage summary carries per-studio counts and the host
  breakdown, and the report's **Repair** action writes the suggested URL
  back to the scene with `sceneUpdate` (the old links stay as alternates).
* The export mode computes coverage entirely locally (no StashDB calls) and
  writes `smash_missing.{json,csv,txt}` when `export_path` is set; the
  summary lands in the `coverage_report` setting for the page.
* External watch links record a play via `sceneAddPlay` before opening the
  studio page, so play count / history include streaming sessions.
* The UI uses `PluginApi.patch.after` on `SceneCard.Overlays`, `ScenePage`,
  `FilteredSceneList` and `MainNavBar.MenuItems`, and portals the watch
  overlay into the unpatched `.scene-player-container` DOM region.

### Plugin tasks

| Task | Mode | Description |
| --- | --- | --- |
| Sync Subscriptions (StashDB) | `sync` | Import/update scenes (blocked-tag scenes skipped) + reconcile tags and the blocked-tags cleanup (queues the covers pass at the end) |
| Fetch Cover Images | `covers` | Download covers for imported scenes missing one (rate-limited, resumable; queued automatically after each sync) |
| Fetch Performer Images | `performers` | Fill the photos missing from StashDB-linked performers (one paced lookup per performer, resumable; queued automatically after each sync) |
| Fetch Studio Images | `studio_images` | Fill the covered studios' missing StashDB logos (the same backfill each sync runs) |
| Apply Subscription Tags | `reconcile` | Tags only (`Subscribed`, `Sub:`, `Missing`, `Locked`, `Off-site link`, `No link`) plus the blocked-tags cleanup (fileless matches deleted, kept ones `Blocked`-tagged), no StashDB import |
| Clean Up Missing or Removed | `cleanup_missing` | Optional cleanup for already-imported scenes tagged `Missing or Removed`: deletes fileless matches, keeps local files, saves the affected list with StashDB links; no StashDB calls |
| Export Coverage & Missing List | `export` | Coverage per account/studio + missing-list and known-missing-links (studio outreach) files, no library changes |
| Check Stream Links | `links` | Manual paced batch validation of each scene's actual watch/member link (cached, no credentials or StashDB calls; 404/410 gets the `Dead link` tag), queued from the Broken or missing links panel |
| Submit StashDB Updates | `submit` | URL edits queued from the panel, submitted to StashDB server-side (no library changes) |
| Check Worth-It Stats | `probe` | One studio/network worth-it lookup for the page's "Worth it?" buttons (catalog size, 30-day pace, latest release, since-date count, excluding StashDB `Missing or Removed` scenes), cached in `stashdb_stats`; no library changes |
| Subscription Status | `status` | Resolve studios, print counts and account expiry, no changes |

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Plugin missing under Settings → Plugins | Check the folder exists under your Stash plugins directory and is named `smash`, then click **Reload plugins**. |
| "python executable not in PATH" in task logs | Stash cannot find `python3` - install Python 3 + `requests` on your Stash host (see *Install into your existing Stash*). |
| "No StashDB API key configured" | Add the key under Settings → Metadata Providers, or use the override fields on the plugin page. |
| Sync imports 0 scenes | Check the studio is enabled, the date filter is not too new, and the studio actually has scenes on StashDB. Use **Dry run** and read the task log. |
| "Subscribed Only" button is disabled | The tag does not exist yet - run the sync task or click **Create tag now** on the plugin page. |
| "Missing downloads" button is disabled | The `Missing` tag does not exist yet - run the tag task (or the sync) on the plugin page. |
| Locked badges / `Locked` tag stay after renewing | Run **Apply Subscription Tags** - the `Locked` tag only changes on task runs (the visual treatment already flips immediately). |
| Prospects / "Worth it?" stats show a red error or stay queued | The numbers come from the **Check Worth-It Stats** task running server-side. Red text is what the task hit - usually a missing StashDB API key, or the Stash host cannot reach stashdb.org. "Check queued" means it is waiting behind other Stash tasks; reopen the stats in a moment. The sync task can still import the studio. |
| Coverage report says "No coverage report yet" | Run **Recompute** (or the **Export Coverage & Missing List** task). |
| Off-site links report says the tag does not exist | Run the sync or **Apply Subscription Tags** task - it creates the `Off-site link` / `No link` tags and tags the scenes. |
| Fileless scene shows no Watch button | The scene needs at least one URL (`urls.length > 0`). Scrape/refresh the scene from StashDB first. |
| Subscriptions link missing from the nav (or no badges) right after install | Hard-refresh the page (Shift+F5 / Ctrl+Shift+R) so the browser reloads the plugin JS. |

## Notes

* Target is Stash v0.27+ (plugin API, `SceneCreateInput.cover_image`,
  `BulkSceneUpdateInput.tag_ids`, `configuration.plugins` settings map).
  Verified end-to-end against Stash v0.32, including a headless-browser UI
  pass over the badge, watch overlay, toolbar toggle and manager page; the
  expiry/coverage features were verified against a live v0.32 instance
  (tag reconciliation, exports, task registration and asset loading).
* Expiry is derived from a per-account `expires_at` date (lifetime = no
  date). Both the task (tags) and the UI (badges, chips) compute status with
  local-time end-of-day semantics, so a subscription is still valid on its
  expiry day.
* The manager page lives at **`/subscriptions`** and is fully deep-linkable.
  The alias `/plugin/smash` also works through in-app
  navigation (the "Subscriptions" nav link), but pasting/refreshing that URL
  is a server 404: Stash reserves the whole `/plugin/*` namespace for plugin
  assets (JS/CSS/assets), which never falls back to the SPA.
* No JSX/npm build step: the UI is plain `React.createElement` against
  `window.PluginApi`.

## Feature requests

No code contributions - suggestions are welcome.
Open an issue and describe it in your own words. Please be concise, and feel free to add images to illustrate your point.

[![Open a feature request](https://img.shields.io/badge/Feature_request-Open_an_issue-2ea44f?style=for-the-badge&logo=github&logoColor=white)](https://github.com/goodtimes2/SMASH/issues/new)

## License

MIT - see [LICENSE](LICENSE).
