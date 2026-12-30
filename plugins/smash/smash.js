/*
 * SMASH (Subscription Manager And Stream Handler) - UI plugin (zero build).
 *
 * Everything in here runs against window.PluginApi from the stock Stash UI:
 *   - a manager page (registered at /subscriptions) where you
 *     group studios/networks under subscription accounts and toggle them,
 *   - a "Stream on <Studio>" badge on scene cards without local files,
 *   - a "Watch on <Studio>" overlay on the scene page player area for
 *     fileless scenes (opening the official scene URL in a new tab),
 *   - an "Open on Site" button next to the scene actions when a local file
 *     exists,
 *   - a "Report broken link" action on the scene page - a pill over the
 *     watch overlay of a stream-only scene, or a chip in the actions row for
 *     a scene with a local file (so nothing floats over the video you are
 *     watching): one click flags the scene into the "Broken or missing
 *     links" repair list, marked "Flagged manually" there,
 *   - quick scene tags in the scene details toolbar, next to the play / O /
 *     organized icons: a clock toggles "Watch Later" and a bolt / fire pair
 *     is a quick good / best rating. Personal tags - the sync, the tag
 *     reconcile and StashDB never touch them.
 *   - a "Subscribed Only" toggle in the scenes list toolbar that filters the
 *     wall down to the subscription tag, plus a "Missing downloads" toggle
 *     for subscribed scenes without a local file, a "Local only" toggle for
 *     scenes with a file, and "Hide broken" / "Show broken" toggles around
 *     the link-state tags (out of the way, or only the broken streaming
 *     links),
 *   - expiry-aware treatments: stream-only scenes of expired accounts get a
 *     locked badge / renew overlay, and the nav link shows a dot when a
 *     subscription is expired or expiring,
 *   - manager-page coverage reports (downloaded vs subscribed) with
 *     browser exports of the missing-scene list,
 *   - a "Broken or missing links" report with in-place repair, silenced
 *     sub-sites (a confirm box with an optional verify), known missing
 *     links (kept for a studio outreach export) and verified StashDB URL
 *     edits, and
 *   - "Worth it?" stats for prospective subscriptions: StashDB catalog size,
 *     recent release pace, local coverage and an approximate missing count.
 *
 * No JSX / bundler required: React.createElement only.
 */
(function () {
  "use strict";

  var api = window.PluginApi;
  if (!api) {
    console.error("[smash] window.PluginApi is unavailable; plugin UI not loaded.");
    return;
  }

  var React = api.React;
  var ReactDOM = api.ReactDOM;
  var h = React.createElement;
  var Fragment = React.Fragment;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useMemo = React.useMemo;
  var useCallback = React.useCallback;
  var useRef = React.useRef;

  var Router = api.libraries.ReactRouterDOM;
  var Bootstrap = api.libraries.Bootstrap;
  var Apollo = api.libraries.Apollo;

  var StashService = api.utils.StashService;
  var NavUtils = api.utils.NavUtils;

  var Button = Bootstrap.Button;
  var ButtonGroup = Bootstrap.ButtonGroup;
  var Form = Bootstrap.Form;
  var Alert = Bootstrap.Alert;
  var Badge = Bootstrap.Badge;
  var Spinner = Bootstrap.Spinner;

  var gql = Apollo && Apollo.gql;
  if (!gql) {
    console.error("[smash] Apollo Client 'gql' tag is unavailable; plugin UI not loaded.");
    return;
  }

  var PLUGIN_ID = "smash";
  /*
   * Canonical route for the manager page. It lives outside the /plugin/
   * prefix on purpose: Stash serves the whole /plugin/* namespace from the
   * plugin-asset router (JS/CSS/assets), so a route registered there only
   * works through in-app navigation - deep links and refreshes hit a 404.
   * A plain top-level path goes through Stash's SPA fallback and is fully
   * deep-linkable.
   */
  var PLUGIN_ROUTE = "/subscriptions";
  /* Alias under the documented /plugin/ prefix (in-app navigation only). */
  var PLUGIN_ROUTE_ALIAS = "/plugin/smash";
  var TASK_SYNC = "Sync Subscriptions (StashDB)";
  var TASK_COVERS = "Fetch Cover Images";
  var TASK_PERFORMERS = "Fetch Performer Images";
  var TASK_STUDIOS = "Fetch Studio Images";
  var TASK_RECONCILE = "Apply Subscription Tags";
  var TASK_REWRITE = "Repair Stream URLs";
  var TASK_EXPORT = "Export Coverage & Missing List";
  var TASK_PROBE = "Check Worth-It Stats";
  var TASK_LINKS = "Check Stream Links";
  var TASK_CLEANUP_MISSING = "Clean Up Missing or Removed";

  var DEFAULT_TAG_NAME = "Subscribed";
  var DEFAULT_MISSING_TAG = "Missing";
  var DEFAULT_LOCKED_TAG = "Locked";
  var DEFAULT_OFFSITE_TAG = "Off-site link";
  var DEFAULT_NOLINK_TAG = "No link";
  var DEFAULT_DEAD_TAG = "Dead link";
  var DEFAULT_LINK_BATCH = 20;
  var DEFAULT_BLOCKED_TAG = "Blocked";
  /* The "1_" prefixes sort these to the top of Stash's tag picker (the
     picker queries tags by name, ascending). Rename them in the plugin
     settings if you prefer other names. */
  var DEFAULT_WATCH_LATER_TAG = "1_watch_later";
  var DEFAULT_GOOD_TAG = "1_good_bolt";
  var DEFAULT_BEST_TAG = "1_best_fire";
  var LINK_CHECK_TITLE = "Broken or missing links";
  var DEFAULT_REMIND_DAYS = 14;
  var DEFAULT_MAX_SCENES = 0;
  var DEFAULT_ENDPOINT = "https://stashdb.org/graphql";
  var DEFAULT_ACCOUNT_NAME = "New account";

  /* ------------------------------------------------------------------ gql -- */

  function getClient() {
    return StashService.getClient();
  }

  var CONFIG_DOC = gql(
    "query SM_UIConfiguration { configuration { general { stashBoxes { name endpoint api_key } } plugins(include: [\"" +
      PLUGIN_ID +
      "\"]) } }"
  );

  var CONFIGURE_PLUGIN_DOC = gql(
    "mutation SM_ConfigurePlugin($plugin_id: ID!, $input: Map!) { configurePlugin(plugin_id: $plugin_id, input: $input) }"
  );

  var RUN_TASK_DOC = gql(
    "mutation SM_RunPluginTask($plugin_id: ID!, $task_name: String!, $args_map: Map) { runPluginTask(plugin_id: $plugin_id, task_name: $task_name, args_map: $args_map) }"
  );

  var FIND_TAG_DOC = gql(
    "query SM_FindSubscribedTag($name: String!) { findTags(tag_filter: { name: { value: $name, modifier: EQUALS } }, filter: { per_page: 1 }) { tags { id name } } }"
  );

  /* Blocked-tags selector: search the local library's tags by name. */
  var SEARCH_TAGS_DOC = gql(
    "query SM_SearchTags($term: String!, $per_page: Int!) { findTags(tag_filter: { name: { value: $term, modifier: INCLUDES } }, filter: { per_page: $per_page }) { count tags { id name scene_count } } }"
  );

  /* Blocked-tags browser: all tags, most-used first, for blocking without
     typing. */
  var BROWSE_TAGS_DOC = gql(
    "query SM_BrowseTags($per_page: Int!) { findTags(filter: { per_page: $per_page, sort: \"scenes_count\", direction: DESC }) { count tags { id name scene_count } } }"
  );

  var CREATE_TAG_DOC = gql(
    "mutation SM_CreateSubscribedTag($input: TagCreateInput!) { tagCreate(input: $input) { id name } }"
  );

  /* Record a play (count / history) when an external watch link is clicked. */
  var ADD_PLAY_DOC = gql(
    "mutation SM_AddExternalPlay($id: ID!) { sceneAddPlay(id: $id) { count } }"
  );

  /* Repair: replace the scene's URL list (new link first, old kept as
     alternates), then drop the Off-site link tag when the link is fixed. */
  var SCENE_UPDATE_DOC = gql(
    "mutation SM_SceneUpdate($input: SceneUpdateInput!) { sceneUpdate(input: $input) { id } }"
  );

  var BULK_SCENE_TAGS_DOC = gql(
    "mutation SM_BulkSceneTags($input: BulkSceneUpdateInput!) { bulkSceneUpdate(input: $input) { id } }"
  );

  var SCENE_DESTROY_DOC = gql(
    "mutation SM_SceneDestroy($id: ID!) { sceneDestroy(input: { id: $id }) }"
  );

  /* The standard Stash bulk delete - the same mutation the UI uses for a
     selection of scenes. */
  var SCENES_DESTROY_DOC = gql(
    "mutation SM_ScenesDestroy($input: ScenesDestroyInput!) { scenesDestroy(input: $input) }"
  );

  var LOCAL_STUDIOS_BY_BOX_IDS_DOC = gql(
    "query SM_LocalStudiosByBoxIds($endpoint: String!, $ids: [String!]!) { findStudios(studio_filter: { stash_ids_endpoint: { endpoint: $endpoint, stash_ids: $ids, modifier: EQUALS } }, filter: { per_page: -1 }) { studios { id stash_ids { endpoint stash_id } } } }"
  );

  var COUNT_FILELESS_BY_STUDIOS_DOC = gql(
    "query SM_CountFilelessByStudios($ids: [ID!]!) { findScenes(scene_filter: { studios: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: EQUALS } }, filter: { per_page: 1 }) { count } }"
  );

  var FILELESS_SCENES_BY_STUDIOS_DOC = gql(
    "query SM_FilelessScenesByStudios($ids: [ID!]!, $page: Int!) { findScenes(scene_filter: { studios: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: EQUALS } }, filter: { page: $page, per_page: 100 }) { count scenes { id } } }"
  );

  var COUNT_LOCAL_SCENES_BY_STUDIOS_DOC = gql(
    "query SM_CountLocalScenesByStudios($ids: [ID!]!) { findScenes(scene_filter: { studios: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: GREATER_THAN } }, filter: { per_page: 1 }) { count } }"
  );

  var LOCAL_SCENES_BY_STUDIOS_DOC = gql(
    "query SM_LocalScenesByStudios($ids: [ID!]!, $page: Int!) { findScenes(scene_filter: { studios: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: GREATER_THAN } }, filter: { page: $page, per_page: 100 }) { count scenes { id } } }"
  );

  var STUDIO_DESTROY_DOC = gql(
    "mutation SM_StudioDestroy($id: ID!) { studioDestroy(input: { id: $id }) }"
  );

  var COUNT_BLOCKED_FILELESS_DOC = gql(
    "query SM_CountBlockedFileless($ids: [ID!]!) { findScenes(scene_filter: { tags: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: EQUALS } }, filter: { per_page: 1 }) { count } }"
  );

  var BLOCKED_FILELESS_SCENES_DOC = gql(
    "query SM_BlockedFilelessScenes($ids: [ID!]!, $page: Int!) { findScenes(scene_filter: { tags: { value: $ids, modifier: INCLUDES }, file_count: { value: 0, modifier: EQUALS } }, filter: { page: $page, per_page: 100 }) { count scenes { id } } }"
  );

  /* Scenes carrying a tag within one studio (for the link-check report). */
  var TAG_STUDIO_SCENES_DOC = gql(
    "query SM_TagStudioScenes($tagId: ID!, $studioId: ID!, $depth: Int!, $page: Int!) { findScenes(scene_filter: { tags: { value: [$tagId], modifier: INCLUDES_ALL, depth: 0 }, studios: { value: [$studioId], modifier: INCLUDES, depth: $depth } }, filter: { page: $page, per_page: 500 }) { count scenes { id title date urls files { id } performers { id name } stash_ids { endpoint stash_id } studio { id name } paths { screenshot } } } }"
  );

  /* Every scene carrying one link-state tag (off-site / no link) - what the
     Broken or missing links panel's counts are built from, so repaired or
     re-tagged scenes drop off without waiting for a coverage recompute. */
  var TAG_SCENES_DOC = gql(
    "query SM_TagScenes($tagId: ID!, $page: Int!) { findScenes(scene_filter: { tags: { value: [$tagId], modifier: INCLUDES_ALL, depth: 0 } }, filter: { page: $page, per_page: 500 }) { count scenes { id urls studio { id } } } }"
  );

  /* Just the count, for the section badge. */
  var TAG_SCENE_COUNT_DOC = gql(
    "query SM_TagSceneCount($tagId: ID!) { findScenes(scene_filter: { tags: { value: [$tagId], modifier: INCLUDES_ALL, depth: 0 } }, filter: { page: 1, per_page: 1 }) { count } }"
  );

  /* Local scenes tagged Missing or Removed, for the cleanup preview. */
  var MISSING_REMOVED_SCENES_DOC = gql(
    "query SM_MissingRemovedScenes($tagId: ID!, $page: Int!) { findScenes(scene_filter: { tags: { value: [$tagId], modifier: INCLUDES, depth: 0 } }, filter: { page: $page, per_page: 500 }) { count scenes { id title date urls files { id } tags { id name } performers { id name } paths { screenshot } stash_ids { endpoint stash_id } studio { id name } } } }"
  );

  /* Fresh scene details (performers + their cross-site ids, release date) for
     the known-missing-links studio outreach export and the StashDB pending
     rows (which link each performer to their Stash page). */
  var SCENES_BY_IDS_DOC = gql(
    "query SM_ScenesByIds($ids: [Int!], $page: Int!) { findScenes(scene_ids: $ids, filter: { page: $page, per_page: 500 }) { count scenes { id title date urls performers { id name stash_ids { endpoint stash_id } } studio { id name } stash_ids { endpoint stash_id } paths { screenshot } } } }"
  );

  /* Single-scene fallback for the outreach export (older schemas without the
     findScenes batch argument). */
  var FIND_SCENE_DOC = gql(
    "query SM_FindScene($id: ID!) { findScene(id: $id) { id title date urls performers { name stash_ids { endpoint stash_id } } studio { id name } stash_ids { endpoint stash_id } paths { screenshot } } }"
  );

  var FIND_LOCAL_STUDIOS_DOC = gql(
    "query SM_FindLocalStudios($term: String!) { findStudios(filter: { q: $term, per_page: 25, sort: \"name\", direction: ASC }) { count studios { id name parent_studio { id name } stash_ids { endpoint stash_id } } } }"
  );

  var FIND_STUDIO_BY_STASH_ID_DOC = gql(
    "query SM_FindStudioByStashId($endpoint: String!, $stash_id: String!) { findStudios(studio_filter: { stash_ids_endpoint: { endpoint: $endpoint, stash_ids: [$stash_id], modifier: EQUALS } }, filter: { per_page: 1 }) { studios { id name } } }"
  );

  var LOCAL_SCENE_COUNT_DOC = gql(
    "query SM_LocalSceneCount($scene_filter: SceneFilterType) { findScenes(scene_filter: $scene_filter, filter: { per_page: 1 }) { count } }"
  );

  /* Local stats for the worth-it panel: the count plus the newest scene's
     date ("latest here" next to StashDB's latest release). */
  var LOCAL_SCENE_STATS_DOC = gql(
    "query SM_LocalSceneStats($scene_filter: SceneFilterType) { findScenes(scene_filter: $scene_filter, filter: { per_page: 1, direction: DESC, sort: \"date\" }) { count scenes { date } } }"
  );

  /* Subscribed scenes (with file info) for the browser-side missing export. */
  var SUBSCRIBED_SCENES_DOC = gql(
    "query SM_SubscribedScenes($tagId: ID!, $page: Int!) { findScenes(scene_filter: { tags: { value: [$tagId], modifier: INCLUDES, depth: 0 } }, filter: { page: $page, per_page: 500 }) { count scenes { id title date play_count urls files { id } studio { id name } } } }"
  );

  var SCRAPE_STUDIO_DOC = gql(
    "query SM_ScrapeStudio($source: ScraperSourceInput!, $input: ScrapeSingleStudioInput!) { scrapeSingleStudio(source: $source, input: $input) { name remote_site_id parent { name remote_site_id } } }"
  );

  /* StashDB documents (raw fetch - the stock UI queries stash-box the same way). */
  var BOX_STUDIO_SEARCH_V1 =
    "query SM_BoxStudioSearch($term: String!, $page: Int!, $per_page: Int!) { queryStudios(input: { names: $term, page: $page, per_page: $per_page }) { count studios { id name parent { id name } sub_studios(input: { per_page: 1 }) { count } } } }";
  var BOX_STUDIO_SEARCH_V2 =
    "query SM_BoxStudioSearch($term: String!, $page: Int!, $per_page: Int!) { queryStudios(input: { names: $term, page: $page, per_page: $per_page }) { count studios { id name parent { id name } } } }";
  var BOX_STUDIO_SEARCH_V3 =
    "query SMLegacyStudioSearch($term: String!, $limit: Int!) { searchStudio(term: $term, limit: $limit) { id name parent { id name } } }";
  var BOX_SUB_STUDIOS =
    "query SM_BoxSubStudios($id: ID!, $page: Int!, $per_page: Int!) { findStudio(id: $id) { sub_studios(input: { page: $page, per_page: $per_page }) { count studios { id name } } } }";
  var BOX_SUB_STUDIOS_LEGACY =
    "query SM_BoxSubStudiosLegacy($id: ID!) { findStudio(id: $id) { child_studios { id name } } }";

  /* ------------------------------------------------------- settings/state -- */

  function extractSettings(configuration) {
    if (!configuration || !configuration.plugins || typeof configuration.plugins !== "object") {
      return {};
    }
    var map = configuration.plugins;
    var entry = map[PLUGIN_ID];
    if (entry && typeof entry === "object") {
      return entry;
    }
    // Defensive fallback: some Stash versions may serialize the map flat.
    var keys = Object.keys(map);
    var everyScalar = keys.length > 0 && keys.every(function (k) {
      var v = map[k];
      return v === null || typeof v !== "object";
    });
    return everyScalar ? map : {};
  }

  function readConfiguration() {
    return getClient()
      .query({ query: CONFIG_DOC, fetchPolicy: "network-only" })
      .then(function (result) {
        return (result && result.data && result.data.configuration) || {};
      });
  }

  function saveSettingsPatch(patch) {
    return readConfiguration().then(function (configuration) {
      var current = extractSettings(configuration);
      var input = Object.assign({}, current, patch);
      return getClient().mutate({
        mutation: api.GQL && api.GQL.ConfigurePluginDocument ? api.GQL.ConfigurePluginDocument : CONFIGURE_PLUGIN_DOC,
        variables: { plugin_id: PLUGIN_ID, input: input },
      });
    });
  }

  function runPluginTask(taskName, argsMap) {
    return getClient().mutate({
      mutation: RUN_TASK_DOC,
      variables: { plugin_id: PLUGIN_ID, task_name: taskName, args_map: argsMap || {} },
    });
  }

  function emptyState() {
    return { version: 1, accounts: [] };
  }

  /* Returns null when the stored state is malformed so we can offer a reset. */
  function parseState(raw) {
    if (raw && typeof raw === "object") {
      return ensureStateShape(raw);
    }
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return ensureStateShape(parsed);
        }
        return null;
      } catch (e) {
        return null;
      }
    }
    return emptyState();
  }

  function ensureStateShape(state) {
    if (!Array.isArray(state.accounts)) {
      state.accounts = [];
    }
    return state;
  }

  function uid(prefix) {
    return prefix + Math.random().toString(36).slice(2, 10);
  }

  function toInt(value, fallback) {
    var parsed = parseInt(value, 10);
    return isNaN(parsed) ? fallback : parsed;
  }

  function settingsNamedTag(settings, key, fallback) {
    var name = settings && settings[key];
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
    return fallback;
  }

  function settingsTagName(settings) {
    return settingsNamedTag(settings, "subscribed_tag_name", DEFAULT_TAG_NAME);
  }

  function settingsMissingTagName(settings) {
    return settingsNamedTag(settings, "missing_tag_name", DEFAULT_MISSING_TAG);
  }

  function settingsLockedTagName(settings) {
    return settingsNamedTag(settings, "locked_tag_name", DEFAULT_LOCKED_TAG);
  }

  function settingsOffsiteTagName(settings) {
    return settingsNamedTag(settings, "offsite_tag_name", DEFAULT_OFFSITE_TAG);
  }

  function settingsNoLinkTagName(settings) {
    return settingsNamedTag(settings, "nolink_tag_name", DEFAULT_NOLINK_TAG);
  }

  function settingsBlockedTagName(settings) {
    return settingsNamedTag(settings, "blocked_tag_name", DEFAULT_BLOCKED_TAG);
  }

  /* The dead-link tag follows the quick-tag convention: an explicitly
     cleared value disables it, an unset one keeps the default. */
  function settingsDeadLinkTagName(settings) {
    var name = settings && settings.dead_link_tag_name;
    if (typeof name === "string") {
      return name.trim();
    }
    return DEFAULT_DEAD_TAG;
  }

  function settingsLinkCheckBatch(settings) {
    var batch = toInt(settings && settings.link_check_batch, DEFAULT_LINK_BATCH);
    if (batch < 1) {
      return DEFAULT_LINK_BATCH;
    }
    return Math.min(batch, 100);
  }

  function settingSkipMissingRemoved(settings) {
    var value = settings && settings.skip_missing_removed;
    if (value === false || String(value).toLowerCase() === "false") {
      return false;
    }
    return true;
  }

  /* Quick-tag names: unlike the tag-name settings above, an explicitly
     cleared value hides the button instead of falling back to the default
     (an unset setting keeps the default). */
  function settingsQuickTagName(settings, key, fallback) {
    var name = settings && settings[key];
    if (typeof name === "string") {
      return name.trim();
    }
    return fallback;
  }

  function settingsWatchLaterTagName(settings) {
    return settingsQuickTagName(settings, "watch_later_tag_name", DEFAULT_WATCH_LATER_TAG);
  }

  function settingsGoodTagName(settings) {
    return settingsQuickTagName(settings, "good_tag_name", DEFAULT_GOOD_TAG);
  }

  function settingsBestTagName(settings) {
    return settingsQuickTagName(settings, "best_tag_name", DEFAULT_BEST_TAG);
  }

  /* ------------------------------------------------- expiry / lifecycle -- */

  function parseDateOnly(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
      return null;
    }
    var parts = value.trim().split("-");
    var y = parseInt(parts[0], 10);
    var m = parseInt(parts[1], 10);
    var d = parseInt(parts[2], 10);
    var date = new Date(Date.UTC(y, m - 1, d));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
      return null;
    }
    return date;
  }

  /* Mirrors account_status() in smash.py (local-time end-of-day semantics). */
  function accountStatus(account) {
    account = account || {};
    var remind = toInt(account.remind_days, DEFAULT_REMIND_DAYS);
    if (remind < 0) {
      remind = DEFAULT_REMIND_DAYS;
    }
    var expires = parseDateOnly(account.expires_at);
    var status = {
      expires_at: expires ? account.expires_at.trim() : null,
      renew_url: typeof account.renew_url === "string" && account.renew_url.trim() ? account.renew_url.trim() : null,
      remind_days: remind,
      days_left: null,
      status: "lifetime",
    };
    if (expires) {
      var now = new Date();
      var todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      var daysLeft = Math.round((expires.getTime() - todayUTC) / 86400000);
      status.days_left = daysLeft;
      if (daysLeft < 0) {
        status.status = "expired";
      } else if (daysLeft <= remind) {
        status.status = "expiring";
      } else {
        status.status = "active";
      }
    }
    return status;
  }

  /* Mirrors entry_status() in smash.py: an entry can override the account's
     expiry (absent -> follow account, "lifetime" -> never, date -> then). */
  function entryStatus(entry, account) {
    entry = entry || {};
    var raw = entry.expires_at;
    var text = raw == null ? "" : String(raw).trim();
    if (!text) {
      return accountStatus(account);
    }
    if (text.toLowerCase() === "lifetime") {
      return accountStatus({});
    }
    var merged = Object.assign({}, account, { expires_at: text });
    if (entry.remind_days != null) {
      merged.remind_days = entry.remind_days;
    }
    if (entry.renew_url) {
      merged.renew_url = entry.renew_url;
    }
    return accountStatus(merged);
  }

  function daysWord(count) {
    return count + (count === 1 ? " day" : " days");
  }

  function statusLabel(status) {
    if (!status || status.status === "lifetime") {
      return "Lifetime";
    }
    if (status.status === "expired") {
      return "Expired " + status.expires_at + " \u00b7 " + daysWord(-status.days_left) + " ago";
    }
    if (status.status === "expiring") {
      return status.days_left === 0
        ? "Expires today \u00b7 " + status.expires_at
        : "Expires " + status.expires_at + " \u00b7 in " + daysWord(status.days_left);
    }
    return "Active \u00b7 ends " + status.expires_at + " (" + daysWord(status.days_left) + ")";
  }

  function statusRank(status) {
    return status === "expired" ? 0 : status === "expiring" ? 1 : status === "active" ? 2 : 3;
  }

  function statusChipClass(status) {
    return (
      "sm-chip sm-chip-" +
      (status === "expired" ? "expired" : status === "expiring" ? "expiring" : status === "active" ? "active" : "lifetime")
    );
  }

  /* YYYY-MM-DD `months` from today, clamping month-end overflow. */
  function expiryFromNow(months) {
    var now = new Date();
    var target = new Date(now.getFullYear(), now.getMonth() + months, now.getDate());
    if (target.getDate() !== now.getDate()) {
      target = new Date(now.getFullYear(), now.getMonth() + months + 1, 0);
    }
    var m = target.getMonth() + 1;
    var d = target.getDate();
    return target.getFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (d < 10 ? "0" : "") + d;
  }

  /* Which subscription covers a scene's studio (and its effective status).
     Studio map values are {account, box} refs to the covering entry; older
     maps may hold plain account ids. Derived live from state so expiry
     edits update without a task run. */
  function sceneAccessInfo(scene, shared) {
    if (!scene || !shared || !shared.studioMap) {
      return null;
    }
    var studio = scene.studio || {};
    if (studio.id == null) {
      return null;
    }
    var refs = shared.studioMap[String(studio.id)];
    if (!refs || !refs.length) {
      return null;
    }
    var best = null;
    refs.forEach(function (ref) {
      var account = null;
      var entry = null;
      if (ref && typeof ref === "object") {
        account = (shared.state.accounts || []).find(function (candidate) {
          return candidate.id === ref.account;
        });
        if (account && ref.box) {
          entry = (account.studios || []).find(function (candidate) {
            return String(candidate.box_id) === String(ref.box);
          });
        }
      } else {
        account = (shared.state.accounts || []).find(function (candidate) {
          return candidate.id === ref;
        });
      }
      if (!account || account.enabled === false) {
        return;
      }
      if (entry && entry.enabled === false) {
        return;
      }
      var status = entry ? entryStatus(entry, account) : accountStatus(account);
      if (!best || statusRank(status.status) > statusRank(best.status.status)) {
        best = { account: account, entry: entry, status: status };
      }
    });
    return best;
  }

  /* --------------------------------------------------------- shared data -- */

  var sharedDataCache = { promise: null, value: null };

  function parseStudioMap(raw) {
    if (raw && typeof raw === "object") {
      return raw;
    }
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch (e) {
        /* ignore - treated as empty */
      }
    }
    return {};
  }

  /* Blocked-tags list from the plugin setting: [{id, name}] entries (plain
     strings are accepted too). Deduplicated case-insensitively, mirroring
     parse_blocked_tags() in smash.py. */
  function parseBlockedTags(raw) {
    var list = raw;
    if (typeof raw === "string" && raw.trim()) {
      try {
        list = JSON.parse(raw);
      } catch (e) {
        return [];
      }
    }
    if (!Array.isArray(list)) {
      return [];
    }
    var seen = {};
    var out = [];
    list.forEach(function (entry) {
      var name = "";
      var id = "";
      if (typeof entry === "string") {
        name = entry.trim();
      } else if (entry && typeof entry === "object") {
        name = String(entry.name || "").trim();
        id = entry.id != null ? String(entry.id) : "";
      }
      var key = name.toLowerCase();
      if (!name || seen[key]) {
        return;
      }
      seen[key] = true;
      out.push({ id: id, name: name });
    });
    return out;
  }

  function loadSharedData() {
    if (!sharedDataCache.promise) {
      sharedDataCache.promise = readConfiguration()
        .then(function (configuration) {
          var loadedSettings = extractSettings(configuration);
          var parsed = parseState(loadedSettings.state);
          var value = {
            settings: loadedSettings,
            state: parsed || emptyState(),
            studioMap: parseStudioMap(loadedSettings.studio_map),
          };
          sharedDataCache.value = value;
          return value;
        })
        .catch(function () {
          sharedDataCache.promise = null;
          return null;
        });
    }
    return sharedDataCache.promise;
  }

  function refreshSharedData() {
    sharedDataCache.promise = null;
    sharedDataCache.value = null;
  }

  function useSharedData() {
    var stateTuple = useState(sharedDataCache.value);
    var value = stateTuple[0];
    var setValue = stateTuple[1];
    useEffect(function () {
      var cancelled = false;
      if (sharedDataCache.value) {
        setValue(sharedDataCache.value);
        return;
      }
      loadSharedData().then(function (data) {
        if (!cancelled && data) {
          setValue(data);
        }
      });
      return function () {
        cancelled = true;
      };
    }, []);
    return value;
  }

  /* Resolve endpoint/API key the same way the backend task does. */
  function resolveBoxInfo(configuration, settings) {
    var boxes = (((configuration || {}).general || {}).stashBoxes || []).filter(function (box) {
      return box && box.endpoint;
    });
    var defaultBox = null;
    for (var i = 0; i < boxes.length; i++) {
      var name = String(boxes[i].name || "").toLowerCase();
      var endpoint = String(boxes[i].endpoint || "").toLowerCase();
      if (name.indexOf("stashdb") !== -1 || endpoint.indexOf("stashdb") !== -1) {
        defaultBox = boxes[i];
        break;
      }
      if (!defaultBox) {
        defaultBox = boxes[i];
      }
    }
    var overrideEndpoint = settings && typeof settings.stash_box_endpoint === "string" ? settings.stash_box_endpoint.trim() : "";
    var overrideKey = settings && typeof settings.stash_box_api_key === "string" ? settings.stash_box_api_key.trim() : "";
    var endpoint = overrideEndpoint || (defaultBox ? defaultBox.endpoint : "") || DEFAULT_ENDPOINT;
    var apiKey = overrideKey || (defaultBox ? defaultBox.api_key : "") || "";
    var keySource = overrideKey ? "plugin override" : defaultBox && defaultBox.api_key ? "Stash settings" : "not configured";
    return {
      endpoint: endpoint,
      apiKey: apiKey,
      keySource: keySource,
      boxName: defaultBox ? defaultBox.name : null,
      boxes: boxes,
    };
  }

  /* Local studio id per stash-box studio id - used for the in-app studio
     links and for the disabled-studios scene cleanup. */
  function fetchLocalStudioIds(endpoint, boxIds) {
    var ids = (boxIds || [])
      .map(String)
      .filter(function (id) {
        return !!id;
      });
    if (!endpoint || !ids.length) {
      return Promise.resolve({});
    }
    return getClient()
      .query({
        query: LOCAL_STUDIOS_BY_BOX_IDS_DOC,
        variables: { endpoint: endpoint, ids: ids },
        fetchPolicy: "network-only",
      })
      .then(function (result) {
        var map = {};
        var studios = result && result.data && result.data.findStudios ? result.data.findStudios.studios : [];
        (studios || []).forEach(function (studio) {
          (studio.stash_ids || []).forEach(function (ref) {
            if (ref && String(ref.endpoint) === String(endpoint) && ref.stash_id != null) {
              map[String(ref.stash_id)] = String(studio.id);
            }
          });
        });
        return map;
      })
      .catch(function () {
        return {};
      });
  }

  /* ---------------------------------------------------------- stashdb api -- */

  function stashBoxRequest(endpoint, apiKey, query, variables) {
    var headers = { "Content-Type": "application/json" };
    if (apiKey) {
      headers["ApiKey"] = apiKey;
    }
    return fetch(endpoint, {
      method: "POST",
      headers: headers,
      body: JSON.stringify({ query: query, variables: variables || {} }),
    })
      .then(function (response) {
        if (!response.ok) {
          throw new Error("StashDB HTTP " + response.status + " " + (response.statusText || ""));
        }
        return response.json();
      })
      .then(function (payload) {
        if (payload.errors && payload.errors.length) {
          throw new Error(
            payload.errors
              .map(function (e) {
                return e.message;
              })
              .join("; ")
          );
        }
        return payload.data || {};
      });
  }

  function normalizeBoxStudio(studio) {
    return {
      boxId: String(studio.id),
      name: studio.name || String(studio.id),
      parentId: studio.parent ? String(studio.parent.id) : null,
      parentName: studio.parent ? studio.parent.name : null,
      subStudioCount: studio.sub_studios ? studio.sub_studios.count || 0 : null,
    };
  }

  function searchBoxStudiosPage(endpoint, apiKey, term, page, perPage) {
    var variants = [
      { query: BOX_STUDIO_SEARCH_V1, variables: { term: term, page: page, per_page: perPage } },
      { query: BOX_STUDIO_SEARCH_V2, variables: { term: term, page: page, per_page: perPage } },
      { query: BOX_STUDIO_SEARCH_V3, variables: { term: term, limit: perPage } },
    ];
    function attempt(index) {
      return stashBoxRequest(endpoint, apiKey, variants[index].query, variants[index].variables)
        .then(function (data) {
          var block = data.queryStudios;
          var studios = block ? block.studios || [] : data.searchStudio || [];
          return {
            count: block ? block.count || studios.length : studios.length,
            studios: studios.map(normalizeBoxStudio),
          };
        })
        .catch(function (error) {
          if (index + 1 < variants.length) {
            return attempt(index + 1);
          }
          throw error;
        });
    }
    return attempt(0);
  }

  function searchBoxStudios(endpoint, apiKey, term) {
    return searchBoxStudiosPage(endpoint, apiKey, term, 1, 25).then(function (block) {
      return block.studios;
    });
  }

  /*
   * Studio search through Stash's own backend (scrapeSingleStudio), which
   * talks to the stash-box from the server. This works even when the
   * browser cannot reach the stash-box endpoint directly (filters,
   * extensions, split DNS/network). Falls back to a direct browser fetch
   * for older Stash versions.
   */
  function searchBoxStudiosProxied(boxInfo, term) {
    return getClient()
      .query({
        query: SCRAPE_STUDIO_DOC,
        variables: { source: { stash_box_endpoint: boxInfo.endpoint }, input: { query: term } },
        fetchPolicy: "network-only",
      })
      .then(function (result) {
        var studios = (result.data && result.data.scrapeSingleStudio) || [];
        return studios
          .map(function (studio) {
            return {
              boxId: studio.remote_site_id ? String(studio.remote_site_id) : null,
              name: studio.name || "",
              parentId: studio.parent && studio.parent.remote_site_id ? String(studio.parent.remote_site_id) : null,
              parentName: studio.parent ? studio.parent.name : null,
              subStudioCount: null,
            };
          })
          .filter(function (studio) {
            return studio.boxId && studio.name;
          });
      })
      .catch(function () {
        return searchBoxStudios(boxInfo.endpoint, boxInfo.apiKey, term);
      });
  }

  function fetchBoxSubStudios(endpoint, apiKey, studioBoxId) {
    function fetchPage(acc, page) {
      if (page > 4) {
        return acc;
      }
      return stashBoxRequest(endpoint, apiKey, BOX_SUB_STUDIOS, { id: studioBoxId, page: page, per_page: 100 })
        .then(function (data) {
          var studio = data.findStudio || {};
          var block = studio.sub_studios || {};
          var children = block.studios || [];
          var merged = acc.concat(
            children.map(function (child) {
              return { box_id: String(child.id), name: child.name || String(child.id) };
            })
          );
          if (merged.length < (block.count || 0) && children.length === 100) {
            return fetchPage(merged, page + 1);
          }
          return merged;
        });
    }
    return fetchPage([], 1).catch(function () {
      return stashBoxRequest(endpoint, apiKey, BOX_SUB_STUDIOS_LEGACY, { id: studioBoxId })
        .then(function (data) {
          var studio = data.findStudio || {};
          return (studio.child_studios || []).map(function (child) {
            return { box_id: String(child.id), name: child.name || String(child.id) };
          });
        })
        .catch(function () {
          return [];
        });
    });
  }

  /*
   * Paged search straight from the browser. The server-side scrape
   * (scrapeSingleStudio) returns the single best match per box, so a network
   * whose name is also used by one of its sub-studios - "Naughty America"
   * vs "Naughty America (Network)" - resolves to the sub-studio and the
   * network stays hidden. Walking a few pages of the direct search surfaces
   * it again, however deep below its own sub-studios it sits.
   */
  function searchBoxStudiosDirect(boxInfo, term, maxPages) {
    var perPage = 25;
    var collected = [];
    var seen = {};
    function fetchPage(page) {
      return searchBoxStudiosPage(boxInfo.endpoint, boxInfo.apiKey, term, page, perPage).then(function (block) {
        block.studios.forEach(function (studio) {
          if (!studio.boxId || seen[studio.boxId]) {
            return;
          }
          seen[studio.boxId] = true;
          collected.push(studio);
        });
        if (page < maxPages && block.studios.length === perPage && collected.length < block.count) {
          return fetchPage(page + 1);
        }
        return collected;
      });
    }
    return fetchPage(1);
  }

  /* Merge the proxy results into the direct ones, keeping the proxy's order
     and filling in sub-studio counts where only the direct search knows them. */
  function mergeStudioResults(primary, extra) {
    var extraById = {};
    extra.forEach(function (studio) {
      extraById[studio.boxId] = studio;
    });
    var merged = [];
    var seen = {};
    primary.forEach(function (studio) {
      var known = extraById[studio.boxId];
      if (known) {
        studio = Object.assign({}, studio, {
          parentId: studio.parentId || known.parentId,
          parentName: studio.parentName || known.parentName,
          subStudioCount: studio.subStudioCount != null ? studio.subStudioCount : known.subStudioCount,
        });
      }
      seen[studio.boxId] = true;
      merged.push(studio);
    });
    extra.forEach(function (studio) {
      if (!seen[studio.boxId]) {
        seen[studio.boxId] = true;
        merged.push(studio);
      }
    });
    return merged;
  }

  /*
   * The search every add panel uses: the server-side proxy match plus the
   * paged direct search, with networks (studios that have sub-studios)
   * floated to the top - the parent of a shared-name result becomes the
   * obvious pick. Stash's CSP usually blocks the direct side (the plugin
   * page may only talk to Stash itself), so it quietly degrades to the
   * proxy results.
   */
  function searchBoxStudiosMerged(boxInfo, term) {
    function settle(promise) {
      return promise.then(
        function (studios) {
          return { ok: true, studios: studios };
        },
        function () {
          return { ok: false, studios: [] };
        }
      );
    }
    return Promise.all([
      settle(searchBoxStudiosProxied(boxInfo, term)),
      settle(searchBoxStudiosDirect(boxInfo, term, 4)),
    ]).then(function (results) {
      var proxied = results[0];
      var direct = results[1];
      if (!proxied.ok && !direct.ok) {
        throw new Error("Could not search StashDB - neither the Stash backend nor the browser could reach it.");
      }
      var merged = mergeStudioResults(proxied.studios, direct.studios);
      return merged.sort(function (a, b) {
        return (b.subStudioCount > 0 ? 1 : 0) - (a.subStudioCount > 0 ? 1 : 0);
      });
    });
  }

  /* The studio a "Network" add targets: the result itself when it is
     top-level, or its StashDB parent when the result is a sub-studio -
     searching "Naughty America" lands on the sub-studio, while the network
     is "Naughty America (Network)". The parent add works off the fields the
     search already carries, so no extra stash-box call is needed (the
     sub-studio list fills in on the next sync). */
  function networkTargetFor(studio) {
    if (studio.parentId) {
      return { boxId: String(studio.parentId), name: studio.parentName || String(studio.parentId) };
    }
    return { boxId: String(studio.boxId), name: studio.name };
  }

  /* ------------------------------------------------------------ ui utils -- */

  function usePortalTarget(selector, deps) {
    var targetState = useState(null);
    var target = targetState[0];
    var setTarget = targetState[1];
    useEffect(function () {
      var cancelled = false;
      var attempts = 0;
      function find() {
        if (cancelled) {
          return;
        }
        var element = document.querySelector(selector);
        if (element) {
          setTarget(element);
          return;
        }
        attempts += 1;
        if (attempts < 25) {
          window.setTimeout(find, 200);
        }
      }
      find();
      return function () {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, deps || []);
    return target;
  }

  function openExternalUrl(url) {
    if (!url) {
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  /*
   * Best-effort play recording for external links: updates the scene's play
   * count, last played and history (same mutation the stock player uses).
   * Never blocks opening the link.
   */
  function trackExternalPlay(scene) {
    var id = scene && scene.id;
    if (!id) {
      return;
    }
    try {
      getClient()
        .mutate({ mutation: ADD_PLAY_DOC, variables: { id: String(id) } })
        .catch(function () {});
    } catch (e) {
      /* ignore - opening the link wins */
    }
  }

  function openWatchLink(scene, url) {
    trackExternalPlay(scene);
    openExternalUrl(url);
  }

  function studioLabel(scene) {
    if (scene && scene.studio && scene.studio.name) {
      return scene.studio.name;
    }
    return "the site";
  }

  function sceneHasFiles(scene) {
    return !!(scene && scene.files && scene.files.length > 0);
  }

  function sceneUrls(scene) {
    return scene && Array.isArray(scene.urls) ? scene.urls.filter(Boolean) : [];
  }

  /* The release year from Stash's date field ("2013-05-14" or "2013" ->
     "2013"). Shown on the repair box's lines so the site's search results
     are easy to filter by year. Empty when no date is set. */
  function sceneYear(scene) {
    var match = /^(\d{4})/.exec(String((scene && scene.date) || "").trim());
    return match ? match[1] : "";
  }

  /* Metadata aggregator hosts (mirrors METADATA_URL_HOSTS in smash.py). */
  var METADATA_URL_HOSTS = ["theporndb.net", "data18.com", "iafd.com"];

  function hostMatches(url, hosts) {
    var host = "";
    try {
      host = new URL(String(url)).hostname.toLowerCase();
    } catch (e) {
      return false;
    }
    if (host.indexOf("www.") === 0) {
      host = host.slice(4);
    }
    return hosts.some(function (candidate) {
      var bare = candidate.indexOf("www.") === 0 ? candidate.slice(4) : candidate;
      return host === bare || host.slice(-(bare.length + 1)) === "." + bare;
    });
  }

  /* Site/member URLs only - metadata aggregator links are useless for
     downloads and are left out of exports. */
  function siteUrls(urls) {
    return (Array.isArray(urls) ? urls : []).filter(function (url) {
      return url && !hostMatches(url, METADATA_URL_HOSTS);
    });
  }

  /* ------------------------------------------------ scene link states -- */

  /* Mirrors smash.py's scene_link_state / unwrap_archive_url helpers. */
  var ARCHIVE_URL_HOSTS = ["web.archive.org"];

  function hostOfUrl(url) {
    try {
      var host = new URL(String(url)).hostname.toLowerCase();
      /* www and bare domains are the same site - one label everywhere. */
      return host.indexOf("www.") === 0 ? host.slice(4) : host;
    } catch (e) {
      return "";
    }
  }

  function parseRewriteRules(settings) {
    var raw = settings ? settings.stream_url_rewrites : null;
    if (typeof raw === "string" && raw.trim()) {
      try {
        raw = JSON.parse(raw);
      } catch (e) {
        return [];
      }
    }
    return Array.isArray(raw) ? raw : [];
  }

  /* Live check for the "Stream URL rewrites (JSON)" box, mirroring what the
     backend accepts: a JSON list of rule objects, of which only the entries
     with a "match" host apply. Returns one of:
       {empty: true}          - nothing typed
       {error: "..."}         - not valid JSON, or not a list
       {count, total, issues} - parsed; issues names the unusable rules.
     A bad value is reported, never blocked - the text is saved either way,
     and tasks simply ignore the rewrites until it parses again. */
  var REWRITE_RULE_FIELDS = ["match", "set_host", "add_query", "path_replace", "target"];

  function checkRewriteRules(raw) {
    var text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      return { empty: true };
    }
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return { error: e && e.message ? e.message : "not valid JSON" };
    }
    if (!Array.isArray(parsed)) {
      return { error: 'not a list of rules - expected [{"match": ...}, ...]' };
    }
    var issues = [];
    var count = 0;
    parsed.forEach(function (rule, index) {
      var where = "rule " + (index + 1);
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        issues.push(where + " is not an object");
        return;
      }
      if (!String(rule.match || "").trim()) {
        issues.push(where + ' has no "match" host - ignored');
        return;
      }
      count += 1;
      Object.keys(rule).forEach(function (key) {
        if (REWRITE_RULE_FIELDS.indexOf(key) === -1) {
          issues.push(where + ' has an unknown field "' + key + '"');
        }
      });
    });
    return { count: count, total: parsed.length, issues: issues };
  }

  function parseJsonMap(raw) {
    if (raw && typeof raw === "object") {
      return raw;
    }
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : {};
      } catch (e) {
        return {};
      }
    }
    return {};
  }

  function parseJsonList(raw) {
    if (Array.isArray(raw)) {
      return raw;
    }
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
        return [];
      }
    }
    return [];
  }

  /* Manually flagged scenes: the scene page's "Report broken link" button
     stores one record per scene here ({scene_id, title, studio_id, studio,
     state, url, flagged_at}). The matching link-state tag is applied at
     flag time, so the scene sits in the Broken or missing links panel's
     repair list; this list only carries the "Flagged manually" marker. */
  function parseFlaggedLinks(raw) {
    return parseJsonList(raw).filter(function (entry) {
      return entry && typeof entry === "object" && entry.scene_id != null;
    });
  }

  function flaggedEntryFor(list, sceneId) {
    var wanted = String(sceneId);
    for (var i = 0; i < list.length; i++) {
      if (list[i] && String(list[i].scene_id) === wanted) {
        return list[i];
      }
    }
    return null;
  }

  /* Resolve one of the link-state tags by name - find-or-create, so the
     scene page can flag on the spot even before the first tag run. */
  function ensureTagIdByName(name) {
    var clean = String(name || "").trim();
    if (!clean) {
      return Promise.resolve(null);
    }
    return getClient()
      .query({ query: FIND_TAG_DOC, variables: { name: clean }, fetchPolicy: "network-only" })
      .then(function (result) {
        var tags = result && result.data && result.data.findTags ? result.data.findTags.tags : [];
        if (tags && tags.length && tags[0].id != null) {
          return String(tags[0].id);
        }
        return getClient()
          .mutate({ mutation: CREATE_TAG_DOC, variables: { input: { name: clean } } })
          .then(function (created) {
            var tag = created && created.data ? created.data.tagCreate : null;
            return tag && tag.id != null ? String(tag.id) : null;
          });
      });
  }

  /* Find-only variant for the unflag path - never creates a tag just to
     remove it. */
  function findTagIdByName(name) {
    var clean = String(name || "").trim();
    if (!clean) {
      return Promise.resolve(null);
    }
    return getClient()
      .query({ query: FIND_TAG_DOC, variables: { name: clean }, fetchPolicy: "network-only" })
      .then(function (result) {
        var tags = result && result.data && result.data.findTags ? result.data.findTags.tags : [];
        return tags && tags.length && tags[0].id != null ? String(tags[0].id) : null;
      })
      .catch(function () {
        return null;
      });
  }

  function setSceneTag(sceneId, tagId, mode) {
    return getClient().mutate({
      mutation: BULK_SCENE_TAGS_DOC,
      variables: {
        input: { ids: [String(sceneId)], tag_ids: { ids: [String(tagId)], mode: mode } },
      },
    });
  }

  /* Drop the link-state tags that no longer fit the scene's link - the
     unflag path shared by the scene page button and the panel's Unflag
     action. A tag removal that fails is left to the next tag run; the flag
     record is the thing that must go. */
  function removeUnfittingLinkTags(scene, shared) {
    if (!scene || scene.id == null) {
      return Promise.resolve();
    }
    var state = sceneLinkState(scene, shared).state;
    var settings = shared ? shared.settings : null;
    var names = [];
    if (state !== "archived" && state !== "external") {
      names.push(settingsOffsiteTagName(settings));
    }
    if (state !== "no_link") {
      names.push(settingsNoLinkTagName(settings));
    }
    return Promise.all(
      names.map(function (name) {
        return findTagIdByName(name).then(function (tagId) {
          return tagId ? setSceneTag(scene.id, tagId, "REMOVE") : null;
        });
      })
    ).catch(function () {
      return null;
    });
  }

  /* Hosts the user's rewrites / member areas route through - links already
     on those are treated as official, same as in the backend. */
  function officialExtraHosts(shared) {
    var hosts = [];
    var settings = shared ? shared.settings : null;
    parseRewriteRules(settings).forEach(function (rule) {
      if (!rule || typeof rule !== "object") {
        return;
      }
      var setHost = String(rule.set_host || "").trim().toLowerCase();
      if (setHost && hosts.indexOf(setHost) === -1) {
        hosts.push(setHost);
      }
      var targetHost = hostOfUrl(rule.target || "");
      if (targetHost && hosts.indexOf(targetHost) === -1) {
        hosts.push(targetHost);
      }
    });
    var accounts = shared && shared.state && Array.isArray(shared.state.accounts) ? shared.state.accounts : [];
    accounts.forEach(function (account) {
      var host = account && account.member_host ? String(account.member_host).trim().toLowerCase() : "";
      if (host && hosts.indexOf(host) === -1) {
        hosts.push(host);
      }
    });
    return hosts;
  }

  /* The member-site search URL for a scene, from the account that owns its
     studio: the account's "Member search URL" template with {query} replaced
     by the URL-encoded search term - the scene title by default, or one
     passed in (e.g. a performer's name). Null when no template is set - and
     for an explicit term, when the template has no {query} slot to search
     with. */
  function memberSearchUrlFor(scene, shared, query) {
    if (!scene || !shared) {
      return null;
    }
    var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
    var accountIds = (studioId && shared.studioMap && shared.studioMap[studioId]) || [];
    var accounts = (shared.state && shared.state.accounts) || [];
    for (var i = 0; i < accountIds.length; i++) {
      /* Studio map values are {account, box} refs; older maps hold plain ids. */
      var mapped = accountIds[i];
      var accountId = mapped && typeof mapped === "object" ? mapped.account : mapped;
      var account = null;
      for (var j = 0; j < accounts.length; j++) {
        if (accounts[j] && accounts[j].id === accountId) {
          account = accounts[j];
          break;
        }
      }
      if (!account) {
        continue;
      }
      var template = String(account.search_url || "").trim();
      if (!template) {
        /* No explicit template: default to the member site's search path.
           Prefer the account's member host; fall back to the studio's member
           route from the rewrite rules (e.g. the "www.brazzers.com" rule's
           site-ma.brazzers.com). */
        var host = String(account.member_host || "").trim();
        if (!host) {
          var route = studioMemberRoute(scene, shared);
          host = route && route.set_host ? String(route.set_host).trim() : "";
        }
        if (!host) {
          continue;
        }
        if (host.indexOf("://") === -1) {
          host = "https://" + host;
        }
        template = host.replace(/\/+$/, "") + "/searchvideos?q={query}";
      }
      if (template.indexOf("{query}") === -1) {
        /* No {query} slot: the template can only open itself, which is fine
           for the scene's own link but cannot search for a specific term. */
        return query == null ? template : null;
      }
      var term = query == null ? String(scene.title || "").trim() : String(query).trim();
      return template.split("{query}").join(encodeURIComponent(term));
    }
    return null;
  }

  /* The search term with its special characters dropped, for member sites
     whose search misses a title because of them - a title like "Frenzy!"
     can find nothing until the "!" goes. Letters and digits stay (accents
     included - hence the \p property escapes), apostrophes vanish so the
     word stays whole ("It's" -> "Its"), and every other run of punctuation
     becomes one space. Empty when there is nothing to drop. */
  function searchTermWithoutSpecialChars(term) {
    var original = String(term || "").trim();
    if (!original) {
      return "";
    }
    var clean = original
      .replace(/['\u2018\u2019\u201B\u02BC]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .replace(/\s+/g, " ");
    return clean && clean !== original ? clean : "";
  }

  /* One member-site search link per performer, on the same site the scene's
     own search link uses ("individual links per performer") - a title search
     often misses, a performer search usually finds the page. Empty when no
     performer resolves, or when the site's search URL cannot take a term. */
  function performerSearchLinksFor(scene, shared) {
    var links = [];
    ((scene && scene.performers) || []).forEach(function (performer, index) {
      var name = String((performer && performer.name) || "").trim();
      if (!name) {
        return;
      }
      var url = memberSearchUrlFor(scene, shared, name);
      if (!url) {
        return;
      }
      links.push({
        key: "perf-search-" + (performer.id != null ? performer.id : index),
        name: name,
        url: url,
      });
    });
    return links;
  }

  /* URL-encode like Python's urllib.parse.quote(value, safe="") - used for
     the template placeholders so the page shows exactly what the sync adds
     (encodeURIComponent leaves !'()* alone, quote does not). */
  function quoteLikePython(value) {
    return encodeURIComponent(value).replace(/[!'()*]/g, function (ch) {
      return "%" + ch.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  /* The studio-page link for a studio from an account's URL template:
     {name} is the studio name, {slug} the name with the spaces and
     punctuation dropped (the sub-site slug form). Empty when no template
     or name is set. Mirrors render_studio_url_template in smash.py. */
  function studioPageUrlFor(template, name) {
    var cleanTemplate = String(template || "").trim();
    var cleanName = String(name || "").trim();
    if (!cleanTemplate || !cleanName) {
      return "";
    }
    var slug = cleanName.replace(/[^0-9A-Za-z]/g, "");
    return cleanTemplate
      .split("{name}")
      .join(quoteLikePython(cleanName))
      .split("{slug}")
      .join(quoteLikePython(slug));
  }

  function studioHostsFor(shared, studioId) {
    if (!shared || !studioId) {
      return null;
    }
    var map = parseJsonMap(shared.settings ? shared.settings.studio_hosts : null);
    var hosts = map[String(studioId)];
    return Array.isArray(hosts) && hosts.length ? hosts : null;
  }

  /* "ok" | "archived" | "external" | "no_link" | "unknown" (+ host). */
  function sceneLinkState(scene, shared) {
    var site = siteUrls(sceneUrls(scene));
    if (!site.length) {
      return { state: "no_link" };
    }
    var studioId = scene && scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
    var hosts = studioHostsFor(shared, studioId);
    if (!hosts) {
      return { state: "unknown" };
    }
    var ok = hosts.concat(officialExtraHosts(shared));
    if (
      site.some(function (url) {
        return hostMatches(url, ok);
      })
    ) {
      return { state: "ok" };
    }
    var host = hostOfUrl(site[0]);
    return { state: host === "web.archive.org" ? "archived" : "external", host: host };
  }

  /* Extract the original URL from a web.archive.org snapshot URL. */
  function unwrapArchiveUrl(url) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (e) {
      return null;
    }
    if (ARCHIVE_URL_HOSTS.indexOf(parsed.hostname.toLowerCase()) === -1) {
      return null;
    }
    var match = parsed.pathname.match(/^\/web\/[0-9]+[a-z_]*\/(.+)$/i);
    if (!match) {
      return null;
    }
    var original = match[1];
    if (!/^https?:\/\//i.test(original)) {
      original = "http://" + original;
    }
    try {
      var u = new URL(original);
      return u.origin + u.pathname + u.search + u.hash;
    } catch (e) {
      return original;
    }
  }

  /* First matching stream_url_rewrites rule (same semantics as the backend).
     The leading "www." in a rule's match is optional on both sides. */
  function rewriteRuleMatches(host, match) {
    if (!match) {
      return false;
    }
    if (host.indexOf(match) !== -1) {
      return true;
    }
    if (match.indexOf("www.") === 0) {
      return host.indexOf(match.slice(4)) !== -1;
    }
    if (host.indexOf("www.") === 0) {
      return host.slice(4).indexOf(match) !== -1;
    }
    return false;
  }

  /* Apply one rule's host/path/query transformation to a URL (no match
     check). Returns null when nothing changes. */
  function applyRuleTransformation(url, rule) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (e) {
      return null;
    }
    var out = new URL(parsed.href);
    var setHost = String(rule.set_host || "").trim();
    if (setHost) {
      out.hostname = setHost;
    }
    (rule.path_replace || []).forEach(function (replacement) {
      if (Array.isArray(replacement) && replacement.length === 2) {
        out.pathname = out.pathname.split(String(replacement[0])).join(String(replacement[1]));
      }
    });
    var addQuery = rule.add_query || {};
    Object.keys(addQuery).forEach(function (key) {
      out.searchParams.set(key, String(addQuery[key]));
    });
    var rewritten = out.href;
    return rewritten !== parsed.href ? rewritten : null;
  }

  function applyUrlRewrite(url, rules) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (e) {
      return null;
    }
    var host = parsed.hostname.toLowerCase();
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (!rule || typeof rule !== "object") {
        continue;
      }
      var match = String(rule.match || "").trim().toLowerCase();
      if (!rewriteRuleMatches(host, match)) {
        continue;
      }
      var target = String(rule.target || "").trim();
      if (target) {
        return target;
      }
      return applyRuleTransformation(url, rule);
    }
    return null;
  }

  /* The member route a studio's own domains are rewritten through: the first
     rule that matches one of the studio's hosts and changes the host. Used to
     suggest the member URL for other hosts of the same studio (legacy/network
     domains) even though no rule names that host. */
  function studioMemberRoute(scene, shared) {
    var studioId = scene && scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
    var hosts = studioHostsFor(shared, studioId);
    if (!hosts) {
      return null;
    }
    var rules = parseRewriteRules(shared ? shared.settings : null);
    for (var i = 0; i < rules.length; i++) {
      var rule = rules[i];
      if (!rule || typeof rule !== "object") {
        continue;
      }
      var match = String(rule.match || "").trim().toLowerCase();
      if (!match || !String(rule.set_host || "").trim()) {
        continue;
      }
      var hits = hosts.some(function (host) {
        return rewriteRuleMatches(host, match);
      });
      if (hits) {
        return rule;
      }
    }
    return null;
  }

  /* Only suggest the studio route when the URL has the path shape the rule
     was written for (one of its path_replace "from" patterns). */
  function routePathMatches(url, rule) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (e) {
      return false;
    }
    var patterns = rule.path_replace || [];
    if (!patterns.length) {
      return false;
    }
    return patterns.some(function (replacement) {
      return (
        Array.isArray(replacement) &&
        replacement.length === 2 &&
        parsed.pathname.indexOf(String(replacement[0])) !== -1
      );
    });
  }

  /* The public (non-member) form of a URL: invert the rewrite rule whose
     set_host the URL sits on. Used for StashDB submissions - the member link
     itself must never go there. The scene's own member route is preferred
     (several rules can share a member host). Returns the URL unchanged when
     no rule applies. */
  function publicFormOf(url, shared, scene) {
    var parsed;
    try {
      parsed = new URL(String(url));
    } catch (e) {
      return url;
    }
    var rules = parseRewriteRules(shared ? shared.settings : null);
    var route = scene ? studioMemberRoute(scene, shared) : null;
    var candidates = route ? [route].concat(rules) : rules;
    for (var i = 0; i < candidates.length; i++) {
      var rule = candidates[i];
      if (!rule || typeof rule !== "object") {
        continue;
      }
      var setHost = String(rule.set_host || "").trim();
      var match = String(rule.match || "").trim().toLowerCase();
      /* The match must look like a host for the inverse to make sense. */
      if (!setHost || !match || match.indexOf(".") === -1) {
        continue;
      }
      if (!hostMatches(url, [setHost])) {
        continue;
      }
      var out = new URL(parsed.href);
      out.hostname = match;
      (rule.path_replace || []).forEach(function (replacement) {
        if (Array.isArray(replacement) && replacement.length === 2) {
          out.pathname = out.pathname.split(String(replacement[1])).join(String(replacement[0]));
        }
      });
      var addQuery = rule.add_query || {};
      Object.keys(addQuery).forEach(function (key) {
        out.searchParams.delete(key);
      });
      return out.href !== parsed.href ? out.href : url;
    }
    return url;
  }

  /* The scene's stash-box id for the configured endpoint. */
  function stashDbRefFor(scene, endpoint) {
    if (!scene || !Array.isArray(scene.stash_ids) || !endpoint) {
      return null;
    }
    var wanted = String(endpoint).trim().toLowerCase();
    for (var i = 0; i < scene.stash_ids.length; i++) {
      var ref = scene.stash_ids[i];
      if (!ref || !ref.stash_id) {
        continue;
      }
      if (String(ref.endpoint || "").trim().toLowerCase() === wanted) {
        return String(ref.stash_id);
      }
    }
    return null;
  }

  /* Site base URL for a stash-box GraphQL endpoint (".../graphql" dropped). */
  function stashBoxBaseUrl(endpoint) {
    if (!endpoint) {
      return null;
    }
    var base = String(endpoint).trim().replace(/\/+$/, "").replace(/\/graphql$/i, "");
    return base || null;
  }

  /* The outreach outputs never point at StashDB - only at other known sites
     (ThePornDB and any other stash-box the ids came from). */
  function isStashDbHost(host) {
    return host === "stashdb.org" || /\.stashdb\.org$/i.test(host);
  }

  /* Site links for a scene/performer from stash-box ids on endpoints other
     than StashDB. kind is "scenes" or "performers". */
  function otherSiteLinks(stashIds, kind) {
    var links = [];
    (Array.isArray(stashIds) ? stashIds : []).forEach(function (ref) {
      if (!ref || !ref.stash_id) {
        return;
      }
      var host = hostOfUrl(ref.endpoint || "");
      if (!host || isStashDbHost(host)) {
        return;
      }
      var base = stashBoxBaseUrl(ref.endpoint);
      if (!base) {
        return;
      }
      var link = base + "/" + kind + "/" + encodeURIComponent(String(ref.stash_id));
      if (links.indexOf(link) === -1) {
        links.push(link);
      }
    });
    return links;
  }

  /* Best repair candidates for a scene: unwrap archive snapshots, then run
     them through the rewrite rules (the member route); if nothing matches,
     route the URL through the studio's own member route (learned from the
     rule that covers the studio's domains) when the path shape fits.
     First = suggested. */
  function repairCandidates(scene, shared) {
    var rules = parseRewriteRules(shared ? shared.settings : null);
    var candidates = [];
    siteUrls(sceneUrls(scene)).forEach(function (url) {
      var original = unwrapArchiveUrl(url);
      if (!original) {
        return;
      }
      var rewritten = applyUrlRewrite(original, rules);
      var candidate = rewritten || original;
      if (
        !candidates.some(function (existing) {
          return existing.url === candidate;
        })
      ) {
        candidates.push({ url: candidate, original: original, member: !!rewritten });
      }
    });
    if (!candidates.length) {
      siteUrls(sceneUrls(scene)).forEach(function (url) {
        var rewritten = applyUrlRewrite(url, rules);
        if (
          rewritten &&
          !candidates.some(function (existing) {
            return existing.url === rewritten;
          })
        ) {
          candidates.push({ url: rewritten, original: url, member: true });
        }
      });
    }
    if (!candidates.length) {
      var route = studioMemberRoute(scene, shared);
      if (route) {
        siteUrls(sceneUrls(scene)).forEach(function (url) {
          if (!routePathMatches(url, route)) {
            return;
          }
          var routed = applyRuleTransformation(url, route);
          if (
            routed &&
            !candidates.some(function (existing) {
              return existing.url === routed;
            })
          ) {
            candidates.push({
              url: routed,
              original: url,
              member: true,
              inferred: true,
              routeMatch: String(route.match || ""),
            });
          }
        });
      }
    }
    return candidates;
  }

  /* ------------------------------------------------ subscribed tag lookup -- */

  function useTagByName(name, refreshKey) {
    var tagState = useState(null);
    var tag = tagState[0];
    var setTag = tagState[1];
    useEffect(function () {
      var cancelled = false;
      if (!name) {
        setTag(null);
        return;
      }
      getClient()
        .query({ query: FIND_TAG_DOC, variables: { name: name }, fetchPolicy: "network-only" })
        .then(function (result) {
          if (cancelled) {
            return;
          }
          var tags = result && result.data && result.data.findTags ? result.data.findTags.tags : [];
          setTag(tags && tags.length ? { id: tags[0].id, name: tags[0].name } : null);
        })
        .catch(function () {
          if (!cancelled) {
            setTag(null);
          }
        });
      return function () {
        cancelled = true;
      };
    }, [name, refreshKey]);
    return tag;
  }

  function useSubscribedTag() {
    var shared = useSharedData();
    var name = shared ? settingsTagName(shared.settings) : null;
    return useTagByName(name);
  }

  /* ------------------------------------------------------- scene patches -- */

  /* Badge on scene cards: "Stream on <Studio>" for fileless scenes with URLs.
     Stream-only scenes of expired accounts switch to a locked "renew" badge. */
  function SceneStreamBadge(props) {
    var scene = props.scene;
    var shared = useSharedData();
    if (!scene || sceneHasFiles(scene)) {
      return null;
    }
    var urls = sceneUrls(scene);
    if (!urls.length) {
      return null;
    }
    var access = sceneAccessInfo(scene, shared);
    if (access && access.status.status === "expired") {
      var renewUrl = access.status.renew_url || urls[0];
      var accountName = access.account.name || studioLabel(scene);
      var expiredLabel = "Subscription expired";
      if (access.status.expires_at) {
        expiredLabel += " on " + access.status.expires_at;
      }
      return h(
        "button",
        {
          type: "button",
          className: "sm-stream-badge sm-badge-expired",
          title: expiredLabel + " - click to renew " + accountName + " (" + renewUrl + ")",
          onClick: function (event) {
            event.preventDefault();
            event.stopPropagation();
            openExternalUrl(renewUrl);
          },
        },
        "\ud83d\udd12 Expired \u00b7 " + accountName,
        h("span", { className: "sm-arrow" }, "\u2197")
      );
    }
    var label = "Stream on " + studioLabel(scene);
    var link = sceneLinkState(scene, shared);
    if (link.state === "archived" || link.state === "external") {
      /* Open the first usable (non-metadata) URL - the one the state names. */
      var target = siteUrls(urls)[0] || urls[0];
      var offsiteLabel = link.state === "archived" ? "Archived link" : "External link";
      var targetHost = link.host || "an external site";
      return h(
        "button",
        {
          type: "button",
          className: "sm-stream-badge sm-badge-offsite",
          title: "Opens " + targetHost + " - not " + studioLabel(scene) + "'s site (" + target + ")",
          onClick: function (event) {
            event.preventDefault();
            event.stopPropagation();
            openWatchLink(scene, target);
          },
        },
        "\u26a0 " + offsiteLabel,
        h("span", { className: "sm-arrow" }, "\u2197")
      );
    }
    return h(
      "button",
      {
        type: "button",
        className: "sm-stream-badge",
        title: urls[0],
        onClick: function (event) {
          event.preventDefault();
          event.stopPropagation();
          openWatchLink(scene, urls[0]);
        },
      },
      label,
      h("span", { className: "sm-arrow" }, "\u2197")
    );
  }

  /* Overlay shown in place of the missing player on the scene page. */
  function WatchPanel(props) {
    var scene = props.scene;
    var shared = useSharedData();
    var urls = sceneUrls(scene);
    var primary = urls[0];
    var background = scene.paths && scene.paths.screenshot ? scene.paths.screenshot : null;
    var style = { backgroundImage: "linear-gradient(rgba(10,10,12,0.22), rgba(10,10,12,0.55))" + (background ? ", url(\"" + background + "\")" : "") };
    var access = sceneAccessInfo(scene, shared);
    var expired = access && access.status.status === "expired";
    var accountName = expired ? access.account.name || studioLabel(scene) : null;
    var renewUrl = expired ? access.status.renew_url || primary : primary;
    var link = sceneLinkState(scene, shared);
    var offsite = !expired && (link.state === "archived" || link.state === "external");
    var offsiteArchived = link.state === "archived";
    /* The top level the scene streams from: the network/subscription entry
       that covers the studio (a Perfect 18 scene streams from Adult Prime),
       falling back to the account name. */
    var studioName = studioLabel(scene);
    var topLevel =
      access && !expired
        ? (access.entry && access.entry.name) || (access.account && access.account.name) || ""
        : "";
    /* The studio's page on the member site, from the account's studio URL
       template - only accounts that set one offer it. */
    var studioPageUrl =
      access && !expired && access.account && scene.studio && scene.studio.name
        ? studioPageUrlFor(access.account.studio_url_template, scene.studio.name)
        : "";
    /* Off-site: open the first usable (non-metadata) URL - the one named. */
    var watchTarget = offsite ? siteUrls(urls)[0] || primary : primary;
    return h(
      "div",
      { className: "sm-watch-panel" + (props.inline ? " inline" : "") + (expired ? " sm-watch-panel-expired" : ""), style: style },
      h(
        "div",
        { className: "sm-watch-panel-inner" },
        expired
          ? h("div", { className: "sm-watch-kicker" }, "Subscription expired - payment required to stream")
          : h(
              "div",
              { className: "sm-watch-kicker" },
              topLevel
                ? "No local file attached - streaming from " + topLevel
                : "No local file attached - streaming from your subscription"
            ),
        h("h4", { className: "sm-watch-title" }, scene.title || "Untitled scene"),
        expired
          ? h(
              "div",
              { className: "sm-expired-note" },
              "\ud83d\udd12 " + accountName + " expired" + (access.status.expires_at ? " on " + access.status.expires_at : "") + ". Downloaded scenes stay playable - this one has no local file."
            )
          : null,
        offsite
          ? h(
              "div",
              { className: "sm-offsite-note" },
              "\u26a0 " +
                (offsiteArchived
                  ? "Only link is an archived copy on " + (link.host || "web.archive.org") + " - " + studioLabel(scene) + "'s own site has no live page for this scene."
                  : "This link points to " + (link.host || "an external site") + ", not " + studioLabel(scene) + "'s site.")
            )
          : null,
        h(
          "button",
          {
            type: "button",
            className: "btn sm-watch-button" + (offsite ? " sm-offsite-button" : ""),
            title: watchTarget || "",
            onClick: function () {
              if (expired) {
                openExternalUrl(renewUrl);
              } else {
                openWatchLink(scene, watchTarget);
              }
            },
          },
          expired
            ? "Renew on " + accountName
            : offsite
            ? offsiteArchived
              ? "Open archived copy"
              : "Open external link"
            : topLevel && studioName.toLowerCase() !== topLevel.toLowerCase()
            ? "Watch " + studioName + " on " + topLevel
            : "Watch on " + studioName,
          h("span", { className: "sm-arrow" }, " \u2197")
        ),
        urls.length > 1 || studioPageUrl
          ? h(
              "div",
              { className: "sm-watch-alt-links" },
              urls.slice(1, 4).map(function (url, index) {
                return h(
                  "a",
                  {
                    key: url,
                    href: url,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    onClick: function () {
                      trackExternalPlay(scene);
                    },
                  },
                  "Alternate link " + (index + 2) + " \u2197"
                );
              }),
              studioPageUrl
                ? h(
                    "a",
                    {
                      key: "studio-page",
                      href: studioPageUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      title:
                        "Open the " +
                        studioName +
                        " studio page on " +
                        (topLevel || "the site") +
                        " - the site this scene streams from",
                    },
                    studioName +
                      " studio" +
                      (topLevel && studioName.toLowerCase() !== topLevel.toLowerCase()
                        ? " on " + topLevel
                        : "") +
                      " \u2197"
                  )
                : null
            )
          : null
      )
    );
  }

  /* Small button rendered next to the scene actions for scenes with a file. */
  function OpenOnSiteButton(props) {
    var scene = props.scene;
    var shared = useSharedData();
    var urls = sceneUrls(scene);
    if (!sceneHasFiles(scene) || !urls.length) {
      return null;
    }
    var link = sceneLinkState(scene, shared);
    var label = "Open on " + studioLabel(scene);
    var target = urls[0];
    if (link.state === "archived" || link.state === "external") {
      target = siteUrls(urls)[0] || urls[0];
    }
    var title = target;
    if (link.state === "archived") {
      label = "Open archived copy";
      title = "Opens " + (link.host || "web.archive.org") + " - not " + studioLabel(scene) + "'s site (" + target + ")";
    } else if (link.state === "external") {
      label = "Open external link";
      title = "Opens " + (link.host || "an external site") + " - not " + studioLabel(scene) + "'s site (" + target + ")";
    }
    return h(
      Button,
      {
        variant: "secondary",
        className: "minimal sm-toolbar-chip",
        title: title,
        onClick: function () {
          openWatchLink(scene, target);
        },
      },
      label,
      h("span", { className: "sm-arrow" }, " \u2197")
    );
  }

  /*
   * The scene page's "Report broken link" action, in two skins: a pill
   * floating over a stream-only scene's watch overlay, or a chip in the
   * scene actions row for a scene with a local file (so nothing floats over
   * the video you are watching). One click flags the scene's link for
   * repair - the matching link-state tag (Off-site link / No link) goes on
   * the scene so it lands in the "Broken or missing links" repair list
   * right away, and the flagged_links record marks the row "Flagged
   * manually" there. Clicking again clears the flag and drops the link-state
   * tags that no longer fit the scene's link.
   */
  function FlagBrokenButton(props) {
    var scene = props.scene;
    var shared = useSharedData();
    var Toast = api.hooks.useToast();
    var listState = useState(null);
    var listOverride = listState[0];
    var setListOverride = listState[1];
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];

    var sceneId = scene && scene.id != null ? String(scene.id) : "";
    var settings = shared ? shared.settings : null;
    var storedList =
      listOverride !== null ? listOverride : parseFlaggedLinks(settings ? settings.flagged_links : null);
    var entry = flaggedEntryFor(storedList, sceneId);

    function persist(next, message) {
      saveSettingsPatch({ flagged_links: JSON.stringify(next) })
        .then(function () {
          /* The shared-config cache would otherwise hand the stored (old)
             list to the next scene page; drop it. */
          refreshSharedData();
          setListOverride(next);
          if (message) {
            Toast.success(message);
          }
        })
        .catch(function (err) {
          Toast.error("Could not save the broken-link flag: " + (err && err.message ? err.message : err));
        })
        .then(function () {
          setBusy(false);
        });
    }

    function toggle() {
      if (busy || !scene || !sceneId) {
        return;
      }
      setBusy(true);
      var state = sceneLinkState(scene, shared).state;
      if (entry) {
        /* Unflag: the scene goes back to its automatic state, so the
           link-state tags that no longer fit its current link go too. */
        removeUnfittingLinkTags(scene, shared).then(function () {
          persist(
            storedList.filter(function (candidate) {
              return !candidate || String(candidate.scene_id) !== sceneId;
            }),
            "Broken-link flag removed."
          );
        });
        return;
      }
      /* Flag: add the tag that puts the scene in the panel's list (off-site
         when there is a link to fix, no link when there is nothing to
         open), then record the manual flag. */
      var wantedName = state === "no_link" ? settingsNoLinkTagName(settings) : settingsOffsiteTagName(settings);
      var site = siteUrls(sceneUrls(scene));
      ensureTagIdByName(wantedName)
        .then(function (tagId) {
          if (!tagId) {
            return null;
          }
          return setSceneTag(sceneId, tagId, "ADD").catch(function () {
            /* The flag record still lands; the next tag run re-adds it. */
            return null;
          });
        })
        .catch(function () {
          return null;
        })
        .then(function () {
          var nextEntry = {
            scene_id: sceneId,
            studio_id: scene.studio && scene.studio.id != null ? String(scene.studio.id) : "",
            studio: (scene.studio && scene.studio.name) || "",
            title: scene.title || "",
            state: state,
            url: site.length ? site[0] : sceneUrls(scene)[0] || "",
            flagged_at: new Date().toISOString(),
          };
          var next = storedList.filter(function (candidate) {
            return !candidate || String(candidate.scene_id) !== sceneId;
          });
          next.push(nextEntry);
          persist(
            next,
            'Flagged as broken - the scene is in the repair list now ("Broken or missing links", marked "Flagged manually").'
          );
        });
    }

    if (!sceneId) {
      return null;
    }
    var label = entry ? "Flagged as broken" : "Report broken link";
    var title = entry
      ? "Flagged as broken for the repair list - click to remove the flag"
      : 'Report this scene\'s link as broken: it lands in the "Broken or missing links" repair list on the SMASH page, marked "Flagged manually"';
    /* Toolbar variant: a chip in the scene actions row (for a scene with a
       local file, so nothing floats over the video being watched). */
    if (props.variant === "toolbar") {
      return h(
        Button,
        {
          variant: "link",
          className: "sm-flag-link" + (entry ? " flagged" : ""),
          disabled: busy,
          title: title,
          onClick: toggle,
        },
        busy ? "\u2026" : "\u2691 " + label
      );
    }
    /* Pill variant: floats over the player area of a stream-only scene. */
    return ReactDOM.createPortal(
      h(
        "button",
        {
          type: "button",
          className: "sm-flag-broken" + (entry ? " flagged" : ""),
          disabled: busy,
          title: title,
          onClick: toggle,
        },
        busy ? "\u2026" : "\u2691 " + label
      ),
      document.body
    );
  }

  /*
   * Quick scene tags: a clock for "watch later" and a bolt / fire pair for
   * a quick good / best rating. One click toggles the tag on the scene; the
   * icon colors up while the tag is on. The tags are personal: the sync,
   * the tag reconcile and StashDB never touch them.
   */
  function sceneHasTagName(scene, name) {
    var wanted = String(name || "").trim().toLowerCase();
    if (!wanted || !scene || !scene.tags) {
      return false;
    }
    for (var i = 0; i < scene.tags.length; i++) {
      var tag = scene.tags[i];
      if (tag && String(tag.name || "").trim().toLowerCase() === wanted) {
        return true;
      }
    }
    return false;
  }

  /* Font Awesome Free 6 icons (CC BY 4.0), inlined so the plugin needs no
     webfont of its own. */
  var QUICK_ICONS = {
    clock: {
      viewBox: "0 0 512 512",
      d: "M464 256A208 208 0 1 1 48 256a208 208 0 1 1 416 0zM0 256a256 256 0 1 0 512 0A256 256 0 1 0 0 256zM232 120l0 136c0 8 4 15.5 10.7 20l96 64c11 7.4 25.9 4.4 33.3-6.7s4.4-25.9-6.7-33.3L280 243.2 280 120c0-13.3-10.7-24-24-24s-24 10.7-24 24z",
    },
    bolt: {
      viewBox: "0 0 448 512",
      d: "M349.4 44.6c5.9-13.7 1.5-29.7-10.6-38.5s-28.6-8-39.9 1.8l-256 224c-10 8.8-13.6 22.9-8.9 35.3S50.7 288 64 288l111.5 0L98.6 467.4c-5.9 13.7-1.5 29.7 10.6 38.5s28.6 8 39.9-1.8l256-224c10-8.8 13.6-22.9 8.9-35.3s-16.6-20.7-30-20.7l-111.5 0L349.4 44.6z",
    },
    fire: {
      viewBox: "0 0 448 512",
      d: "M159.3 5.4c7.8-7.3 19.9-7.2 27.7 .1c27.6 25.9 53.5 53.8 77.7 84c11-14.4 23.5-30.1 37-42.9c7.9-7.4 20.1-7.4 28 .1c34.6 33 63.9 76.6 84.5 118c20.3 40.8 33.8 82.5 33.8 111.9C448 404.2 348.2 512 224 512C98.4 512 0 404.1 0 276.5c0-38.4 17.8-85.3 45.4-131.7C73.3 97.7 112.7 48.6 159.3 5.4zM225.7 416c25.3 0 47.7-7 68.8-21c42.1-29.4 53.4-88.2 28.1-134.4c-4.5-9-16-9.6-22.5-2l-25.2 29.3c-6.6 7.6-18.5 7.4-24.7-.5c-16.5-21-46-58.5-62.8-79.8c-6.3-8-18.3-8.1-24.7-.1c-33.8 42.5-50.8 69.3-50.8 99.4C112 375.4 162.6 416 225.7 416z",
    },
  };

  function QuickIcon(props) {
    return h(
      "svg",
      {
        className: "sm-quick-icon",
        viewBox: props.viewBox,
        "aria-hidden": "true",
        focusable: "false",
      },
      h("path", { fill: "currentColor", d: props.d })
    );
  }

  function QuickTagButtons(props) {
    var scene = props.scene;
    var shared = useSharedData();
    var Toast = api.hooks.useToast();
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var overridesState = useState({});
    var overrides = overridesState[0];
    var setOverrides = overridesState[1];

    var settings = shared ? shared.settings : null;
    var sceneId = scene && scene.id != null ? String(scene.id) : "";

    var buttons = [
      {
        key: "watch",
        icon: "clock",
        label: "Watch later",
        name: settingsWatchLaterTagName(settings),
        clears: [],
      },
      {
        key: "good",
        icon: "bolt",
        label: "Good",
        name: settingsGoodTagName(settings),
        clears: ["best"],
      },
      {
        key: "best",
        icon: "fire",
        label: "Best",
        name: settingsBestTagName(settings),
        clears: ["good"],
      },
    ];
    var namesByKey = {};
    buttons.forEach(function (button) {
      namesByKey[button.key] = button.name;
    });

    function isActive(key) {
      if (!namesByKey[key]) {
        return false;
      }
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        return overrides[key];
      }
      return sceneHasTagName(scene, namesByKey[key]);
    }

    function click(button) {
      if (busy || !sceneId || !button.name) {
        return;
      }
      var on = isActive(button.key);
      setBusy(true);
      ensureTagIdByName(button.name)
        .then(function (tagId) {
          if (!tagId) {
            throw new Error('The "' + button.name + '" tag is unavailable');
          }
          if (on) {
            return setSceneTag(sceneId, tagId, "REMOVE");
          }
          var ops = [setSceneTag(sceneId, tagId, "ADD")];
          button.clears.forEach(function (otherKey) {
            if (!isActive(otherKey)) {
              return;
            }
            ops.push(
              findTagIdByName(namesByKey[otherKey]).then(function (otherId) {
                return otherId ? setSceneTag(sceneId, otherId, "REMOVE") : null;
              })
            );
          });
          return Promise.all(ops);
        })
        .then(function () {
          var next = {};
          Object.keys(overrides).forEach(function (key) {
            next[key] = overrides[key];
          });
          next[button.key] = !on;
          button.clears.forEach(function (otherKey) {
            next[otherKey] = false;
          });
          setOverrides(next);
          setBusy(false);
        })
        .catch(function (err) {
          setBusy(false);
          Toast.error(
            "Could not update the tag: " + (err && err.message ? err.message : err)
          );
        });
    }

    function buttonTitle(button, on) {
      if (on) {
        return '"' + button.name + '" is on - click to remove the tag';
      }
      return 'Tag this scene "' + button.name + '"';
    }

    var visible = buttons.filter(function (button) {
      return !!button.name;
    });
    if (!visible.length) {
      return null;
    }

    return h(
      Fragment,
      null,
      visible.map(function (button) {
        var on = isActive(button.key);
        return h(
          Button,
          {
            key: button.key,
            variant: "minimal",
            className:
              "sm-quick-inline sm-quick-inline-" + button.key + (on ? " active" : ""),
            disabled: busy,
            title: buttonTitle(button, on),
            "aria-label": button.label,
            onClick: function () {
              click(button);
            },
          },
          h(QuickIcon, QUICK_ICONS[button.icon])
        );
      })
    );
  }

  /*
   * Appended after <ScenePage>. Uses portals so the watch overlay sits over
   * the missing-video player area and the "Open on <Studio>" chip sits next
   * to the scene action buttons (both are DOM regions we cannot wrap from
   * a plugin since they live in unpatched components).
   */
  function SceneExternalActions(props) {
    var scene = props.scene;
    var sceneId = scene ? scene.id : null;

    var playerTarget = usePortalTarget(".scene-player-container", [sceneId]);
    /* The plugin's scene actions get their own line under the stock scene
       toolbar: portal into the header wrapper, so React appends the row
       after .scene-toolbar and before the tabs. */
    var actionsTarget = usePortalTarget(".scene-tabs > div:first-child", [sceneId]);
    /* The counters group (play count, O counter, organized) is the second
       group in the scene details toolbar - the quick tags slot in next to
       those icons (their CSS order pulls them to the start of the group). */
    var quickTarget = usePortalTarget(
      ".scene-toolbar > .scene-toolbar-group:nth-of-type(2)",
      [sceneId]
    );

    if (!scene) {
      return null;
    }

    var urls = sceneUrls(scene);
    var nodes = [];

    /* Quick tags (watch later / good / best) are pure tags, so they render
       on every scene - in the details toolbar, next to the play / O /
       organized icons. */
    if (quickTarget) {
      nodes.push(
        ReactDOM.createPortal(
          h(QuickTagButtons, { key: "quick-" + sceneId, scene: scene }),
          quickTarget
        )
      );
    }

    /* The watch overlay and the flag action need a link to work on. The
       flag action feeds the repair list for links the automatic check
       cannot judge (dead pages that still look fine, wrong targets):
       stream-only scenes get the pill over the watch overlay, while a scene
       you have locally gets it in the actions row so nothing ever floats
       over the video you are watching. */
    if (!sceneHasFiles(scene)) {
      if (urls.length) {
        if (playerTarget) {
          nodes.push(ReactDOM.createPortal(h(WatchPanel, { scene: scene }), playerTarget));
        } else {
          nodes.push(h(WatchPanel, { scene: scene, inline: true }));
        }
        nodes.push(h(FlagBrokenButton, { key: "flag-" + sceneId, scene: scene }));
      }
    } else if (actionsTarget && urls.length) {
      nodes.push(
        ReactDOM.createPortal(
          h(
            "div",
            { className: "sm-scene-actions" },
            h(OpenOnSiteButton, { key: "open-" + sceneId, scene: scene }),
            h(FlagBrokenButton, { key: "flag-" + sceneId, scene: scene, variant: "toolbar" })
          ),
          actionsTarget
        )
      );
    }

    if (!nodes.length) {
      return null;
    }
    return h(Fragment, null, nodes);
  }

  /* ------------------------------------------- scenes toolbar quick filter -- */

  function SubscribedOnlyToggle() {
    var tag = useSubscribedTag();
    var target = usePortalTarget(".filtered-list-toolbar", []);
    var history = Router.useHistory();
    var location = Router.useLocation();

    if (!target) {
      return null;
    }

    /* Add/remove just the tag criterion - the current search and filters
       stay, so this refines the view instead of replacing it. */
    var criterion = tag && tag.id != null ? tagIncludesCriterion([tag]) : null;
    var isActive = searchHasCriterion(location.search, criterion);
    var targetUrl = criterion ? sceneUrlWithCriterion(location.search, criterion, isActive, location.pathname) : null;

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        disabled: !criterion,
        title: tag
          ? (isActive
              ? 'Showing only scenes with the "' + tag.name + '" tag next to your filters - click to take it off'
              : 'Also show only scenes with the "' + tag.name + '" tag (everything covered by enabled subscriptions) - your current filters stay')
          : 'The "' + DEFAULT_TAG_NAME + '" tag does not exist yet - run the sync task or create it on the SMASH page',
        onClick: function () {
          if (targetUrl) {
            history.push(targetUrl);
          }
        },
      },
      "Subscribed Only"
    );

    return ReactDOM.createPortal(button, target);
  }

  /* Same pattern for the "Missing" tag: subscribed scenes without a local
     file (reconciled by the tag task). */
  /* "Local only": keep just the scenes that have a local file. A plain
     Stash file-count criterion (above zero), refining the current filter
     like the other toolbar toggles - clicks off the same way. */
  function LocalOnlyToggle() {
    var target = usePortalTarget(".filtered-list-toolbar", []);
    var history = Router.useHistory();
    var location = Router.useLocation();

    if (!target) {
      return null;
    }

    var criterion = encodeFilterCriterion({
      type: "file_count",
      modifier: "GREATER_THAN",
      value: { value: 0 },
    });
    var isActive = searchHasCriterion(location.search, criterion);
    var targetUrl = sceneUrlWithCriterion(location.search, criterion, isActive, location.pathname);

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        title: isActive
          ? "Showing only scenes with a local file - click to take it off (your other filters stay)"
          : "Also show only scenes with a local file (a file-count filter) - your current filters and tags stay",
        onClick: function () {
          if (targetUrl) {
            history.push(targetUrl);
          }
        },
      },
      "Local only"
    );

    return ReactDOM.createPortal(button, target);
  }

  function MissingDownloadsToggle() {
    var shared = useSharedData();
    var missingName = shared ? settingsMissingTagName(shared.settings) : null;
    var tag = useTagByName(missingName);
    var target = usePortalTarget(".filtered-list-toolbar", []);
    var history = Router.useHistory();
    var location = Router.useLocation();

    if (!target) {
      return null;
    }

    var criterion = tag && tag.id != null ? tagIncludesCriterion([tag]) : null;
    var isActive = searchHasCriterion(location.search, criterion);
    var targetUrl = criterion ? sceneUrlWithCriterion(location.search, criterion, isActive, location.pathname) : null;

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        disabled: !criterion,
        title: tag
          ? (isActive
              ? 'Showing only subscribed scenes without a local file ("' + tag.name + '" tag) next to your filters - click to take it off'
              : 'Also show only subscribed scenes without a local file ("' + tag.name + '" tag) - run the tag task on the SMASH page to refresh it; your current filters stay')
          : 'The "' + DEFAULT_MISSING_TAG + '" tag does not exist yet - run the tag task on the SMASH page',
        onClick: function () {
          if (targetUrl) {
            history.push(targetUrl);
          }
        },
      },
      "Missing downloads"
    );

    return ReactDOM.createPortal(button, target);
  }

  /* Encode one scenes-filter criterion the way Stash itself does when it
     writes the filter into the URL (ListFilterModel in
     ui/v2.5/src/models/list-filter/filter.ts): JSON -> braces become parens
     outside strings -> encodeURI -> escape the query separators. This is
     the same form NavUtils' filter URLs carry, so the scenes page decodes
     it from its c= query params like any other filter link. */
  function encodeFilterCriterion(criterion) {
    var json = JSON.stringify(criterion);
    var translated = "";
    var inString = false;
    var escaped = false;
    for (var i = 0; i < json.length; i++) {
      var ch = json.charAt(i);
      if (escaped) {
        escaped = false;
        translated += ch;
        continue;
      }
      if (ch === "\\" && inString) {
        /* The next character is escaped; copy both untouched. */
        escaped = true;
        translated += ch;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        translated += ch;
        continue;
      }
      if (!inString && ch === "{") {
        translated += "(";
      } else if (!inString && ch === "}") {
        translated += ")";
      } else {
        translated += ch;
      }
    }
    return encodeURI(translated)
      .replace(/\?/g, "%3F")
      .replace(/#/g, "%23")
      .replace(/&/g, "%26")
      .replace(/;/g, "%3B")
      .replace(/=/g, "%3D")
      .replace(/\+/g, "%2B");
  }

  /* The c= value for a scenes filter that excludes the given tags (Stash's
     tag criterion holds excludes next to includes, so an empty include list
     and a filled exclude list means "everything except these"). */
  function tagExcludesCriterion(tags) {
    return encodeFilterCriterion({
      type: "tags",
      modifier: "INCLUDES",
      value: {
        items: [],
        excluded: tags.map(function (tag) {
          return { id: String(tag.id), label: tag.name || String(tag.id) };
        }),
        depth: 0,
      },
    });
  }

  /* The c= value for a scenes filter that keeps only the scenes carrying
     any of the given tags (Stash's tag criterion: INCLUDES with a value
     list matches any of them, INCLUDES_ALL would need all). */
  function tagIncludesCriterion(tags) {
    return encodeFilterCriterion({
      type: "tags",
      modifier: "INCLUDES",
      value: {
        items: tags.map(function (tag) {
          return { id: String(tag.id), label: tag.name || String(tag.id) };
        }),
        excluded: [],
        depth: 0,
      },
    });
  }

  /* Is one of the page's decoded c= params exactly this criterion? Compared
     decoded, so a URL Stash has re-encoded counts the same. */
  function searchHasCriterion(search, criterion) {
    if (!criterion) {
      return false;
    }
    var wanted = criterion;
    try {
      wanted = decodeURIComponent(criterion);
    } catch (e) {
      return false;
    }
    try {
      return new URLSearchParams(search || "")
        .getAll("c")
        .some(function (value) {
          return value === wanted;
        });
    } catch (e) {
      return false;
    }
  }

  /* The scenes list lives at /scenes, but also under a studio, tag,
     performer or group route (/studios/459/scenes). Keep that route so a
     toolbar toggle refines the page the user is already on instead of
     jumping to the main scenes search. */
  function scenesListBase(pathname) {
    var path = String(pathname || "");
    if (/\/scenes\/?$/.test(path)) {
      return path.replace(/\/+$/, "");
    }
    return "/scenes";
  }

  /* The scenes list URL with the given criteria dropped (decoded forms, so
     a URL Stash has re-encoded matches) and one optional criterion added.
     Every other criterion (a search term, a saved filter's tags, a studio
     filter) and list option stays, so a toggle refines the view instead of
     replacing it; the page number is dropped so the result starts on page
     one. */
  function sceneUrlWithCriteria(search, removeCriteria, addCriterion, pathname) {
    function decoded(value) {
      if (!value) {
        return "";
      }
      try {
        return decodeURIComponent(value);
      } catch (e) {
        return value;
      }
    }
    var remove = {};
    (removeCriteria || []).forEach(function (value) {
      var clean = decoded(value);
      if (clean) {
        remove[clean] = true;
      }
    });
    var params = new URLSearchParams(search || "");
    var kept = params.getAll("c").filter(function (value) {
      return !remove[value];
    });
    params.delete("c");
    kept.forEach(function (value) {
      params.append("c", value);
    });
    var wanted = decoded(addCriterion);
    if (
      wanted &&
      !kept.some(function (value) {
        return value === wanted;
      })
    ) {
      params.append("c", wanted);
    }
    params.delete("p");
    var query = params.toString();
    var base = scenesListBase(pathname);
    return query ? base + "?" + query : base;
  }

  /* One criterion in or out - the subscription toggles' shorthand. */
  function sceneUrlWithCriterion(search, criterion, remove, pathname) {
    return remove
      ? sceneUrlWithCriteria(search, [criterion], null, pathname)
      : sceneUrlWithCriteria(search, [], criterion, pathname);
  }

  /* The scenes toolbar's link-state toggles: "Hide broken" goes to the
     scenes list with the link-state tags excluded (nothing known-broken
     shows), "Show broken" to only the scenes carrying them (the repair
     list's working set). Both are plain Stash filters - one click from any
     scenes view, and an active toggle goes back to the plain list. */
  function BrokenScenesToggle(props) {
    var mode = props && props.mode === "show" ? "show" : "hide";
    var shared = useSharedData();
    var settings = shared ? shared.settings : null;
    var offsiteTag = useTagByName(settingsOffsiteTagName(settings));
    var nolinkTag = useTagByName(settingsNoLinkTagName(settings));
    var target = usePortalTarget(".filtered-list-toolbar", []);
    var history = Router.useHistory();
    var location = Router.useLocation();

    if (!target) {
      return null;
    }

    var tags = [offsiteTag, nolinkTag].filter(function (tag) {
      return tag && tag.id != null;
    });
    var hideCriterion = tags.length ? tagExcludesCriterion(tags) : null;
    var showCriterion = tags.length ? tagIncludesCriterion(tags) : null;
    var criterion = mode === "show" ? showCriterion : hideCriterion;
    var isActive = searchHasCriterion(location.search, criterion);
    /* The two are opposites: switching one on takes the other off, so the
       filter never carries an include and an exclude of the same tags
       (which would match nothing). */
    var targetUrl = criterion
      ? sceneUrlWithCriteria(
          location.search,
          [hideCriterion, showCriterion],
          isActive ? null : criterion,
          location.pathname
        )
      : null;
    var names = tags
      .map(function (tag) {
        return '"' + tag.name + '"';
      })
      .join(" / ");
    var title;
    if (!criterion) {
      title = 'The "Off-site link" / "No link" tags do not exist yet - run the sync or tag task first';
    } else if (mode === "show") {
      title = isActive
        ? "Showing only the scenes whose streaming link is broken - click to take it off (your other filters stay)"
        : "Also show only the scenes whose streaming link is broken (" + names + ") - the repair list's working set; your current filters stay";
    } else {
      title = isActive
        ? "The scenes list is hiding " + names + " next to your filters - click to show them again"
        : "Also hide the scenes carrying " + names + " - every known-broken streaming link out of the way until it is repaired; your current filters stay";
    }

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        disabled: !criterion,
        title: title,
        onClick: function () {
          if (targetUrl) {
            history.push(targetUrl);
          }
        },
      },
      mode === "show" ? "Show broken" : "Hide broken"
    );

    return ReactDOM.createPortal(button, target);
  }

  /* ------------------------------------------------------------ nav link -- */

  /* The nav icon: the magician mark (hat, winking play-button eye), inlined
     so it needs no asset URL and scales with the theme. The gradient id is
     namespaced so it can't collide with another SVG on the page. */
  function SmashIcon() {
    return h(
      "svg",
      {
        className: "sm-nav-icon",
        viewBox: "0 0 64 64",
        "aria-hidden": "true",
        focusable: "false",
      },
      h(
        "defs",
        null,
        h(
          "linearGradient",
          {
            id: "smash-icon-g",
            gradientUnits: "userSpaceOnUse",
            x1: "10",
            y1: "20",
            x2: "54",
            y2: "62",
          },
          h("stop", { offset: "0", stopColor: "#A78BFA" }),
          h("stop", { offset: "1", stopColor: "#EC4899" })
        )
      ),
      h(
        "g",
        { transform: "rotate(-7 32 40)" },
        h("path", {
          fill: "#5B21B6",
          d: "M22 5h20a3 3 0 0 1 3 3v12.5h7.5a2.5 2.5 0 0 1 0 5h-41a2.5 2.5 0 0 1 0-5H19V8a3 3 0 0 1 3-3Z",
        }),
        h("path", { fill: "#FBBF24", d: "M19 13h26v4H19Z" }),
        h("path", {
          fill: "url(#smash-icon-g)",
          fillRule: "evenodd",
          d: "M15.51 27A21 21 0 1 0 48.49 27Z M18 39.5Q24 29 30 39.5Q24 35.5 18 39.5Z M35 34Q35 30.5 38 32.2L46.5 37.2Q49.5 39 46.5 40.8L38 45.8Q35 47.5 35 44Z M22 49Q32 61 43 48.5Q32 54 22 49Z",
        })
      )
    );
  }

  /* Nav link with a dot when a subscription is expired (red) or expiring
     soon (amber). Derived live from the account state. */
  function NavSubscriptionsLink() {
    var shared = useSharedData();
    var expired = 0;
    var expiring = 0;
    if (shared) {
      (shared.state.accounts || []).forEach(function (account) {
        if (account.enabled === false) {
          return;
        }
        var entries = (account.studios || []).filter(function (entry) {
          return entry.enabled !== false;
        });
        if (!entries.length) {
          var status = accountStatus(account);
          if (status.status === "expired") {
            expired += 1;
          } else if (status.status === "expiring") {
            expiring += 1;
          }
          return;
        }
        entries.forEach(function (entry) {
          var entryStat = entryStatus(entry, account);
          if (entryStat.status === "expired") {
            expired += 1;
          } else if (entryStat.status === "expiring") {
            expiring += 1;
          }
        });
      });
    }
    var dot = expired
      ? h("span", { className: "sm-nav-dot danger", title: expired + " expired subscription(s)" }, String(expired))
      : expiring
      ? h("span", { className: "sm-nav-dot warn", title: expiring + " subscription(s) expiring soon" }, String(expiring))
      : null;
    var NavLink = Router.NavLink;
    return h(
      NavLink,
      { to: PLUGIN_ROUTE, className: "nav-link sm-nav-link", title: "StashDB subscription manager" },
      h(SmashIcon, null),
      "Subscriptions",
      dot
    );
  }

  function patchMainNav() {
    /* Append the link to the menu's own children rather than wrapping the
       whole result in a Fragment. Themes that walk the menu (Sticky's
       Plugins folder, page order, phone bar) read the patch result's
       children as the menu items; a wrapper hides every item from them. */
    api.patch.after("MainNavBar.MenuItems", function () {
      var result = patchResult(arguments);
      var kids = React.Children.toArray(result.props.children);
      kids.push(h(NavSubscriptionsLink, null));
      return React.cloneElement(result, undefined, kids);
    });
  }

  /* --------------------------------------------------------------- page -- */

  function Panel(props) {
    return h(
      "div",
      { className: "sm-section", id: props.id || undefined },
      h(
        "h2",
        null,
        props.title,
        props.badge ? h(Badge, { variant: "secondary", className: "ml-2" }, props.badge) : null,
        props.actions ? h("span", { className: "sm-grow" }) : null,
        props.actions || null
      ),
      props.children
    );
  }

  /* The enabled sync targets for the "Sync:" dropdown, in the same shape the
     server collects them: the full studios and networks first, then the
     sub-studios of the enabled networks below them, grouped under their
     network and labelled with it ("Ass Parade (sub-studio) — BangBros") -
     picking one runs just that sub-studio (the network's own sync still
     covers them all). */
  function syncTargetOptions(state) {
    var options = [];
    var seen = {};
    var accounts = ((state && state.accounts) || []).filter(function (account) {
      return account && account.enabled !== false;
    });
    var multiAccount = accounts.length > 1;
    accounts.forEach(function (account) {
      var accountName = (account.name || "").trim() || "Subscription";
      var entries = (account.studios || []).filter(function (entry) {
        return entry && entry.box_id && entry.enabled !== false;
      });
      var entriesByBoxId = {};
      entries.forEach(function (entry) {
        entriesByBoxId[String(entry.box_id)] = entry;
      });
      var enabledParents = {};
      entries.forEach(function (entry) {
        if (entry.kind === "parent") {
          enabledParents[String(entry.box_id)] = true;
        }
      });
      /* Sub-studios switched off while their network is on - kept out of
         the list, like the account panel's checkboxes keep them out of the
         sync. */
      var disabledChildren = {};
      (account.studios || []).forEach(function (entry) {
        if (entry && entry.kind === "child" && entry.enabled === false && entry.box_id) {
          disabledChildren[String(entry.box_id)] = true;
        }
      });

      function addOption(boxId, name, note, underName) {
        var id = String(boxId);
        if (seen[id]) {
          return;
        }
        seen[id] = true;
        options.push({
          id: id,
          label: (name || id) + note + (underName ? " \u2014 " + underName : ""),
          account: accountName,
          /* Full studios and networks sort first; a sub-studio sorts below
             them, grouped under the network it belongs to. */
          sub: underName != null,
          group: underName != null ? String(underName) : (name || id) + note,
        });
      }

      entries.forEach(function (entry) {
        var network = entry.kind === "parent";
        var parentId = String(entry.parent_box_id || "");
        if (!network && parentId && enabledParents[parentId]) {
          return; // listed through the enabled network's sub-studio list below
        }
        if (network) {
          addOption(entry.box_id, entry.name, " (network)");
        } else {
          var parent = entriesByBoxId[parentId] || {};
          addOption(entry.box_id, entry.name, " (sub-studio)", entry.parent_name || parent.name || "");
        }
      });

      /* A network's sub-studios: covered by the network's own sync, but
         pickable one by one. */
      entries.forEach(function (entry) {
        if (entry.kind !== "parent" || !Array.isArray(entry.children)) {
          return;
        }
        entry.children.forEach(function (child) {
          if (!child || !child.box_id || disabledChildren[String(child.box_id)]) {
            return;
          }
          addOption(child.box_id, child.name, " (sub-studio)", entry.name || "");
        });
      });
    });

    /* The account name is appended only when two options would otherwise
       share one label. A suffix on every option read like a hierarchy that
       is not there: with an account named after one of the networks it
       covers, every sub-studio of every other network appeared "under" it. */
    if (multiAccount) {
      var howMany = {};
      options.forEach(function (option) {
        howMany[option.label] = (howMany[option.label] || 0) + 1;
      });
      options.forEach(function (option) {
        if (howMany[option.label] > 1) {
          option.label += " \u2014 " + option.account;
        }
      });
    }

    options.sort(function (a, b) {
      if (a.sub !== b.sub) {
        return a.sub ? 1 : -1;
      }
      if (a.sub) {
        var groupOrder = a.group.localeCompare(b.group);
        if (groupOrder !== 0) {
          return groupOrder;
        }
      }
      return a.label.localeCompare(b.label);
    });
    return options;
  }

  function OptionsPanel(props) {
    var settings = props.settings;
    var boxInfo = props.boxInfo;
    var saving = props.saving;
    var onOptionChange = props.onOptionChange;
    var onRun = props.onRun;
    var onFullSync = props.onFullSync;
    var onFetchCovers = props.onFetchCovers;
    var onFetchPerformers = props.onFetchPerformers;
    var onFetchStudios = props.onFetchStudios;
    var onReconcile = props.onReconcile;
    var onRepair = props.onRepair;
    var onDryRun = props.onDryRun;
    var onReload = props.onReload;
    var onCreateTag = props.onCreateTag;
    var report = props.report;
    var coversReport = props.coversReport;
    var performerReport = props.performerReport;
    var syncTarget = props.syncTarget || "";
    var syncTargets = props.syncTargets || [];
    var onSyncTargetChange = props.onSyncTargetChange;

    /* The settings below the sync controls fold into one Advanced section. */
    var advancedOpenState = useState(false);
    var advancedOpen = advancedOpenState[0];
    var setAdvancedOpen = advancedOpenState[1];

    /* Collapsed Advanced hint: what inside is customized / switched off. */
    var advancedHintParts = [];
    var advancedHintDetails = [];
    var customTagLabels = [];
    [
      { key: "subscribed_tag_name", label: "Subscribed tag" },
      { key: "missing_tag_name", label: "Missing download tag" },
      { key: "locked_tag_name", label: "Locked tag" },
      { key: "offsite_tag_name", label: "Off-site link tag" },
      { key: "nolink_tag_name", label: "No link tag" },
      { key: "dead_link_tag_name", label: "Dead link tag" },
      { key: "blocked_tag_name", label: "Blocked tag" },
    ].forEach(function (field) {
      if (String(settings[field.key] || "").trim()) {
        customTagLabels.push(field.label);
      }
    });
    if (customTagLabels.length) {
      advancedHintParts.push(customTagLabels.length + " custom");
      advancedHintDetails.push("custom tag names (" + customTagLabels.join(", ") + ")");
    }
    var maxScenes =
      settings.max_scenes_per_studio != null ? settings.max_scenes_per_studio : DEFAULT_MAX_SCENES;
    if (maxScenes > 0) {
      advancedHintParts.push(maxScenes + "/studio");
      advancedHintDetails.push("import limit of " + maxScenes + " scenes per studio");
    }
    var onlyAfter = String(settings.only_after || "").trim();
    if (onlyAfter) {
      advancedHintParts.push("after " + onlyAfter);
      advancedHintDetails.push("only scenes released after " + onlyAfter);
    }
    if (String(settings.stash_box_endpoint || "").trim()) {
      advancedHintParts.push("endpoint override");
      advancedHintDetails.push("StashDB endpoint override");
    }
    if (String(settings.stash_box_api_key || "").trim()) {
      advancedHintParts.push("API key override");
      advancedHintDetails.push("StashDB API key override");
    }
    /* Live check for the rewrites box: rendered under the textarea and
       folded into the collapsed Advanced hint below. */
    var rewriteCheck = checkRewriteRules(settings.stream_url_rewrites);
    if (String(settings.stream_url_rewrites || "").trim()) {
      if (rewriteCheck.error) {
        advancedHintParts.push("rewrites invalid");
        advancedHintDetails.push("stream URL rewrites are set but not valid JSON (ignored until fixed)");
      } else {
        var rewriteCount = rewriteCheck.count || 0;
        advancedHintParts.push(rewriteCount ? rewriteCount + " rule" + (rewriteCount === 1 ? "" : "s") : "rewrites");
        advancedHintDetails.push(
          rewriteCount ? rewriteCount + " stream URL rewrite rule(s)" : "stream URL rewrites set"
        );
        if (rewriteCheck.issues && rewriteCheck.issues.length) {
          advancedHintDetails.push(rewriteCheck.issues.join("; "));
        }
      }
    }
    var exportPath = String(settings.export_path || "").trim();
    if (exportPath) {
      advancedHintParts.push("exports");
      advancedHintDetails.push("export directory " + exportPath);
    }
    if (settings.tag_scenes === false || String(settings.tag_scenes) === "false") {
      advancedHintParts.push("tagging off");
      advancedHintDetails.push("tagging scenes & studios is off");
    }
    if (settings.auto_covers === false || String(settings.auto_covers) === "false") {
      advancedHintParts.push("covers off");
      advancedHintDetails.push("fetch covers after each sync is off");
    }

    return h(
      Panel,
      { title: "Setup & sync", id: "sm-setup", badge: saving ? "Saving\u2026" : null },
      h(
        "div",
        { className: "sm-row" },
        h("span", { className: "sm-muted sm-small" }, "StashDB endpoint:"),
        h("span", { className: "sm-code" }, boxInfo.endpoint),
        h(
          "span",
          { className: boxInfo.apiKey ? "sm-status-ok sm-small" : "sm-status-bad sm-small" },
          boxInfo.apiKey ? "API key configured (" + boxInfo.keySource + ")" : "No API key configured"
        )
      ),
      boxInfo.apiKey
        ? null
        : h(
            Alert,
            { variant: "warning", className: "sm-small mt-2 mb-2" },
            "Add your StashDB API key under ",
            h(
              "a",
              {
                href: "/settings?tab=metadata-providers",
                title: "Open Stash's Metadata Providers settings (Stash-boxes)",
              },
              "Settings \u2192 Metadata Providers (Stash-boxes)"
            ),
            " - the sync reads it from Stash's stash-box configuration. Or, to keep SMASH on its own key, paste one under ",
            h(
              "a",
              {
                href: "#sm-setup-advanced",
                title: "Open the Advanced settings section below",
                onClick: function (event) {
                  event.preventDefault();
                  setAdvancedOpen(true);
                  window.setTimeout(function () {
                    var element = document.getElementById("sm-setup-advanced");
                    if (element && element.scrollIntoView) {
                      element.scrollIntoView({ behavior: "smooth", block: "center" });
                    }
                  }, 150);
                },
              },
              "Advanced settings"
            ),
            " below."
          ),
      h(
        "div",
        { className: "sm-row sm-select-row mt-2" },
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Sync: ",
          h(
            Form.Control,
            {
              as: "select",
              className: "sm-small sm-select",
              style: { maxWidth: "17rem" },
              value: syncTarget,
              title:
                "Limit Sync now, Full sync, Dry run and Repair URLs to one studio, network or sub-studio - the full studios and networks are listed first, their sub-studios below, each labelled with its network",
              onChange: function (event) {
                onSyncTargetChange(event.target.value);
              },
            },
            h("option", { value: "" }, "All studios"),
            syncTargets.map(function (target) {
              return h("option", { key: target.id, value: target.id }, target.label);
            })
          )
        ),
        h(Button, { variant: "primary", className: "sm-small", onClick: onRun }, "Sync now"),
        h(
          Button,
          {
            variant: "secondary",
            className: "sm-small",
            title:
              "Re-walks the whole StashDB catalog for every target - needed after changing the import limit or the release-date filter",
            onClick: onFullSync,
          },
          "Full sync"
        ),
        h(Button, { variant: "secondary", className: "sm-small", onClick: onReconcile }, "Apply subscription tags"),
        h(Button, { variant: "secondary", className: "sm-small", onClick: onDryRun }, "Dry run"),
        h(
          Button,
          {
            variant: "secondary",
            className: "sm-small",
            title:
              "Fetch covers for imported scenes missing one - rate-limited and resumable (continues where it left off). Runs automatically after each sync.",
            onClick: onFetchCovers,
          },
          "Fetch covers"
        ),
        h(
          Button,
          {
            variant: "secondary",
            className: "sm-small",
            title:
              "Fetch photos for StashDB-linked performers missing one - one paced lookup per performer, resumable. Runs automatically after each sync.",
            onClick: onFetchPerformers,
          },
          "Fetch performers"
        ),
        h(
          Button,
          {
            variant: "secondary",
            className: "sm-small",
            title:
              "Fill the missing StashDB logos for the studios your subscriptions cover - quick, and also runs after every sync.",
            onClick: onFetchStudios,
          },
          "Fetch studios"
        ),
        h(
          Button,
          {
            variant: "secondary",
            className: "sm-small",
            title:
              "Re-applies the Stream URL rewrites (JSON) rules to already-imported scenes, so they open the new link - run after editing the rules in Advanced settings. The Sync dropdown limits it to one studio; scenes of switched-off studios are left alone.",
            onClick: onRepair,
          },
          "Repair URLs"
        ),
        h(Button, { variant: "secondary", className: "sm-small", onClick: onCreateTag }, "Create tag now"),
        h(
          Button,
          {
            variant: "link",
            className: "sm-small",
            title:
              "Re-reads the plugin settings, accounts and reports from Stash - click after a background task finishes to pull in its results",
            onClick: onReload,
          },
          "Reload data"
        )
      ),
      h("hr", { className: "sm-divider" }),
      h(BlockedTagsSelector, {
        settings: settings,
        onOptionChange: onOptionChange,
      }),
      h(
        "div",
        { className: "sm-row", id: "sm-setup-advanced" },
        h(
          Button,
          {
            variant: advancedOpen ? "primary" : "secondary",
            size: "sm",
            className: "sm-small",
            title:
              "Tag names, import limits, StashDB overrides, stream URL rewrites and the export directory",
            onClick: function () {
              setAdvancedOpen(!advancedOpen);
            },
          },
          advancedOpen ? "\u25be Hide advanced settings" : "\u25b8 Show advanced settings"
        ),
        advancedOpen
          ? null
          : advancedHintParts.length
          ? h(
              "span",
              {
                className: "sm-small sm-collapse-hint",
                title: "Customized: " + advancedHintDetails.join("; "),
              },
              advancedHintParts.join(" \u00b7 ")
            )
          : h("span", { className: "sm-small sm-muted" }, "defaults")
      ),
      advancedOpen
        ? h(
            Fragment,
            null,
            h(
              "div",
              { className: "sm-row" },
              h(
                "label",
                { className: "sm-small sm-muted" },
                "Subscribed tag name",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "16rem" },
            value: settings.subscribed_tag_name || "",
            placeholder: DEFAULT_TAG_NAME,
            onChange: function (event) {
              onOptionChange({ subscribed_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Missing download tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.missing_tag_name || "",
            placeholder: DEFAULT_MISSING_TAG,
            onChange: function (event) {
              onOptionChange({ missing_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Locked tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.locked_tag_name || "",
            placeholder: DEFAULT_LOCKED_TAG,
            onChange: function (event) {
              onOptionChange({ locked_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Off-site link tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.offsite_tag_name || "",
            placeholder: DEFAULT_OFFSITE_TAG,
            onChange: function (event) {
              onOptionChange({ offsite_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "No link tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.nolink_tag_name || "",
            placeholder: DEFAULT_NOLINK_TAG,
            onChange: function (event) {
              onOptionChange({ nolink_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Dead link tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value:
              settings.dead_link_tag_name != null
                ? settings.dead_link_tag_name
                : DEFAULT_DEAD_TAG,
            placeholder: DEFAULT_DEAD_TAG,
            onChange: function (event) {
              onOptionChange({ dead_link_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Blocked tag",
          h(Form.Control, {
            type: "text",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.blocked_tag_name || "",
            placeholder: DEFAULT_BLOCKED_TAG,
            onChange: function (event) {
              onOptionChange({ blocked_tag_name: event.target.value });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Max scenes per studio per sync",
          h(Form.Control, {
            type: "number",
            min: 0,
            className: "sm-small",
            style: { maxWidth: "8rem" },
            value: settings.max_scenes_per_studio != null ? settings.max_scenes_per_studio : DEFAULT_MAX_SCENES,
            onChange: function (event) {
              onOptionChange({ max_scenes_per_studio: toInt(event.target.value, DEFAULT_MAX_SCENES) });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Links per manual check",
          h(Form.Control, {
            type: "number",
            min: 1,
            max: 100,
            className: "sm-small",
            style: { maxWidth: "8rem" },
            value: settings.link_check_batch != null ? settings.link_check_batch : DEFAULT_LINK_BATCH,
            onChange: function (event) {
              onOptionChange({ link_check_batch: toInt(event.target.value, DEFAULT_LINK_BATCH) });
            },
          })
        ),
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Only scenes released after",
          h(Form.Control, {
            type: "date",
            className: "sm-small",
            style: { maxWidth: "11rem" },
            value: settings.only_after || "",
            onChange: function (event) {
              onOptionChange({ only_after: event.target.value });
            },
          })
        ),
        h(
          "div",
          { className: "form-check" },
          h(Form.Check, {
            type: "switch",
            id: "sm-tag-scenes",
            label: "Tag scenes & studios",
            checked: settings.tag_scenes !== false && String(settings.tag_scenes) !== "false",
            onChange: function (event) {
              onOptionChange({ tag_scenes: event.target.checked });
            },
          })
        ),
        h(
          "div",
          { className: "form-check" },
          h(Form.Check, {
            type: "switch",
            id: "sm-auto-covers",
            label: "Fetch covers after each sync",
            checked: settings.auto_covers !== false && String(settings.auto_covers) !== "false",
            onChange: function (event) {
              onOptionChange({ auto_covers: event.target.checked });
            },
          })
        ),
        h(
          "div",
          { className: "form-check" },
          h(Form.Check, {
            type: "switch",
            id: "sm-auto-performers",
            label: "Fetch performer images after each sync",
            checked:
              settings.auto_performer_images !== false &&
              String(settings.auto_performer_images) !== "false",
            onChange: function (event) {
              onOptionChange({ auto_performer_images: event.target.checked });
            },
          })
        )
      ),
      h(
        "div",
        { className: "sm-small sm-muted mt-2" },
        "Incremental syncs only pick up new/updated scenes. After raising the import limit or clearing the date filter, run ",
        h("strong", null, "Full sync"),
        " to backfill the rest of the catalog."
      ),
      h("hr", { className: "sm-divider" }),
      h(
        "div",
        { className: "sm-row sm-small sm-muted" },
        h(
          "span",
          { title: "Leave empty to use Stash's stash-box configuration (Settings \u2192 Metadata Providers)" },
          "StashDB overrides:"
        )
      ),
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "22rem" },
          placeholder: "Endpoint override (default: " + DEFAULT_ENDPOINT + ")",
          value: settings.stash_box_endpoint || "",
          onChange: function (event) {
            onOptionChange({ stash_box_endpoint: event.target.value });
          },
        }),
        h(Form.Control, {
          type: "password",
          className: "sm-small",
          style: { maxWidth: "18rem" },
          placeholder: "API key override",
          value: settings.stash_box_api_key || "",
          onChange: function (event) {
            onOptionChange({ stash_box_api_key: event.target.value });
          },
        })
      ),
      h(
        "div",
        { className: "sm-row sm-small sm-muted" },
        h(
          "span",
          {
            title:
              'Route addon networks through your bundle, e.g. [{"match": "addon.example.com", "set_host": "members.example.com"}]',
          },
          "Stream URL rewrites (JSON):"
        )
      ),
      h(Form.Control, {
        as: "textarea",
        rows: 3,
        className: "sm-small",
        style: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" },
        placeholder:
          '[{"match": "addon.example.com", "set_host": "members.example.com"}]',
        value: settings.stream_url_rewrites || "",
        onChange: function (event) {
          onOptionChange({ stream_url_rewrites: event.target.value });
        },
      }),
      h(
        "div",
        { className: "sm-small", style: { marginTop: "0.25rem" } },
        rewriteCheck.empty
          ? h("span", { className: "sm-muted" }, "No rules - scenes open the studio's own link.")
          : rewriteCheck.error
          ? h(
              "span",
              {
                className: "sm-status-bad",
                title: "The text is still saved; tasks ignore the rewrites until it parses again",
              },
              "Invalid JSON: " + rewriteCheck.error + " - saved anyway, rewrites ignored until fixed"
            )
          : h(
              "span",
              { className: rewriteCheck.count ? "sm-status-ok" : "sm-status-warn" },
              rewriteCheck.count
                ? rewriteCheck.count + " rule" + (rewriteCheck.count === 1 ? "" : "s") + " to apply - " +
                  "they rank first in the URL list, the original stays as an alternate"
                : 'No rule has a "match" host - nothing will be rewritten'
            )
      ),
      !rewriteCheck.empty && !rewriteCheck.error && rewriteCheck.issues.length
        ? h("div", { className: "sm-small sm-status-warn" }, rewriteCheck.issues.join("; "))
        : null,
      h(
        "div",
        { className: "sm-small sm-muted", style: { marginTop: "0.25rem" } },
        "Changed the rules? ",
        h(
          Button,
          {
            variant: "link",
            size: "sm",
            className: "sm-small",
            style: { padding: "0" },
            title:
              "Queue the 'Repair Stream URLs' task: re-apply the current rules to already-imported scenes (the Sync dropdown limits it to one studio)",
            onClick: onRepair,
          },
          "Repair URLs"
        ),
        " re-applies them to already-imported scenes; the next sync only revisits scenes StashDB has updated."
      ),
      h(
        "div",
        { className: "sm-row sm-small sm-muted" },
        h(
          "span",
          {
            title:
              "The export task writes smash_missing.json/.csv/.txt and the known-missing-links outreach files there for external downloaders. Leave empty to disable",
          },
          "Export directory (server-side):"
        )
      ),
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "26rem" },
          placeholder: "e.g. /root/.stash/smash-exports",
          value: settings.export_path || "",
          onChange: function (event) {
            onOptionChange({ export_path: event.target.value });
          },
        })
      )
          )
        : null,
      report
        ? h(
            "div",
            { className: "mt-3 sm-small sm-muted" },
            h("div", null, "Last run: " + report.finished_at + (report.dry_run ? " (dry run)" : "")),
            report.mode === "rewrite" && report.stats
              ? h(
                  "div",
                  null,
                  "Stream URL repair: " +
                    report.stats.updated +
                    " scene(s) updated, " +
                    report.stats.unchanged +
                    " unchanged, " +
                    report.stats.errors +
                    " error(s)."
                )
              : h(
                  "div",
                  null,
                  (report.stats
                    ? "Created " +
                      report.stats.created +
                      ", updated " +
                      report.stats.updated +
                      ", unchanged " +
                      report.stats.unchanged +
                      ", errors " +
                      report.stats.errors +
                      ". "
                    : "") +
                    (report.stats && report.stats.scenes_tagged
                      ? "Tagged " + report.stats.scenes_tagged + " scene(s), untagged " + report.stats.scenes_untagged + ". "
                      : "") +
                    (report.stats && report.stats.missing_removed_skipped
                      ? "Skipped " + report.stats.missing_removed_skipped + " Missing or Removed scene(s)."
                      : "")
                )
          )
        : null,
      coversReport
        ? h(
            "div",
            { className: "mt-2 sm-small sm-muted" },
            "Covers: +" +
              (coversReport.fetched || 0) +
              " fetched, " +
              (coversReport.no_image || 0) +
              " without a StashDB image, " +
              (coversReport.failed || 0) +
              " failed - " +
              (coversReport.remaining || 0) +
              " still missing (last run " +
              (coversReport.finished_at || "?") +
              ")"
          )
        : null,
      performerReport
        ? h(
            "div",
            { className: "mt-2 sm-small sm-muted" },
            "Performers: +" +
              (performerReport.fetched || 0) +
              " fetched, " +
              (performerReport.no_image || 0) +
              " without a StashDB image, " +
              (performerReport.failed || 0) +
              " failed - " +
              (performerReport.remaining || 0) +
              " still missing (last run " +
              (performerReport.finished_at || "?") +
              ")"
          )
        : null
    );
  }

  function AddStudioSection(props) {
    var account = props.account;
    var boxInfo = props.boxInfo;
    var onAdd = props.onAdd;
    var Toast = api.hooks.useToast();

    var tabState = useState("stashdb");
    var tab = tabState[0];
    var setTab = tabState[1];
    var termState = useState("");
    var term = termState[0];
    var setTerm = termState[1];
    var resultsState = useState(null);
    var results = resultsState[0];
    var setResults = resultsState[1];
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var errorState = useState(null);
    var error = errorState[0];
    var setError = errorState[1];

    function existingBoxIds() {
      var ids = {};
      (account.studios || []).forEach(function (entry) {
        ids[String(entry.box_id)] = true;
      });
      return ids;
    }

    function search() {
      var query = term.trim();
      if (!query) {
        return;
      }
      setBusy(true);
      setError(null);
      setResults(null);
      if (tab === "stashdb") {
        searchBoxStudiosMerged(boxInfo, query)
          .then(function (studios) {
            setResults(studios);
          })
          .catch(function (err) {
            setError(String(err && err.message ? err.message : err));
          })
          .then(function () {
            setBusy(false);
          });
      } else {
        getClient()
          .query({ query: FIND_LOCAL_STUDIOS_DOC, variables: { term: query }, fetchPolicy: "network-only" })
          .then(function (result) {
            var studios = result.data && result.data.findStudios ? result.data.findStudios.studios : [];
            setResults(
              studios.map(function (studio) {
                var match = (studio.stash_ids || []).find(function (stashId) {
                  return stashId.endpoint === boxInfo.endpoint;
                });
                return {
                  local: true,
                  localId: studio.id,
                  name: studio.name,
                  parentName: studio.parent_studio ? studio.parent_studio.name : null,
                  parentLocalId: studio.parent_studio ? studio.parent_studio.id : null,
                  stashId: match ? String(match.stash_id) : null,
                };
              })
            );
          })
          .catch(function (err) {
            setError(String(err && err.message ? err.message : err));
          })
          .then(function () {
            setBusy(false);
          });
      }
    }

    function addBoxStudio(studio, asNetwork) {
      var existing = existingBoxIds();
      if (!asNetwork) {
        if (existing[studio.boxId]) {
          Toast.error("'" + studio.name + "' is already part of this account");
          return;
        }
        onAdd({
          box_id: studio.boxId,
          name: studio.name,
          kind: studio.parentId ? "child" : "parent",
          parent_box_id: studio.parentId,
          parent_name: studio.parentName,
          enabled: true,
        });
        Toast.success("Added " + studio.name);
        return;
      }
      /* "Network" adds the network behind the result: the studio itself
         when it is top-level, or its StashDB parent when the result is a
         sub-studio. A sub-studio added as a network would never load any
         children - its row would sit on "sub-studios load on the next
         sync" forever. */
      var target = networkTargetFor(studio);
      if (existing[target.boxId]) {
        Toast.error("'" + target.name + "' is already part of this account");
        return;
      }
      setBusy(true);
      fetchBoxSubStudios(boxInfo.endpoint, boxInfo.apiKey, target.boxId)
        .then(function (children) {
          onAdd({
            box_id: target.boxId,
            name: target.name,
            kind: "parent",
            enabled: true,
            children: children,
          });
          Toast.success(
            children.length
              ? "Added network " + target.name + " with " + children.length + " sub-studio(s)"
              : "Added network " + target.name + " - sub-studios load on the next sync"
          );
        })
        .finally(function () {
          setBusy(false);
        });
    }

    function addLocalStudio(studio) {
      if (!studio.stashId) {
        Toast.error(
          "'" + studio.name + "' has no StashDB id for " + boxInfo.endpoint + ". Link it under Settings \u2192 Metadata Providers first."
        );
        return;
      }
      var existing = existingBoxIds();
      if (existing[studio.stashId]) {
        Toast.error("'" + studio.name + "' is already part of this account");
        return;
      }
      onAdd({
        box_id: studio.stashId,
        name: studio.name,
        kind: "child",
        parent_box_id: null,
        parent_name: studio.parentName,
        enabled: true,
      });
      Toast.success("Added " + studio.name);
    }

    var rows = [];
    if (results) {
      if (!results.length) {
        rows.push(h("div", { key: "empty", className: "sm-muted sm-small" }, "No results"));
      }
      results.forEach(function (result, index) {
        var meta = [];
        if (result.parentName) {
          meta.push("part of " + result.parentName);
        }
        if (result.subStudioCount != null) {
          meta.push(result.subStudioCount + " sub-studio(s)");
        }
        if (result.local && !result.stashId) {
          meta.push("no StashDB link");
        }
        var networkTarget = networkTargetFor(result);
        var networkIsParent = networkTarget.boxId !== String(result.boxId);
        rows.push(
          h(
            "div",
            { className: "sm-search-result", key: (result.boxId || result.localId || index) + "-" + index },
            h(
              "div",
              { className: "sm-search-result-meta" },
              h("div", { className: "sm-result-name" }, result.name),
              meta.length ? h("div", null, meta.join(" \u00b7 ")) : null
            ),
            result.local
              ? h(
                  Button,
                  {
                    size: "sm",
                    variant: "secondary",
                    disabled: !result.stashId,
                    onClick: function () {
                      addLocalStudio(result);
                    },
                  },
                  "Add"
                )
              : h(
                  ButtonGroup,
                  null,
                  h(
                    Button,
                    {
                      size: "sm",
                      variant: result.subStudioCount > 0 ? "primary" : "secondary",
                      title: "Add just this site",
                      onClick: function () {
                        addBoxStudio(result, false);
                      },
                    },
                    "Studio"
                  ),
                  networkIsParent || result.subStudioCount !== 0
                    ? h(
                        Button,
                        {
                          size: "sm",
                          variant: "secondary",
                          title: networkIsParent
                            ? "Add the network '" +
                              networkTarget.name +
                              "' - this studio is one of its sub-studios"
                            : result.subStudioCount > 0
                            ? "Add this network with its " + result.subStudioCount + " sub-studios"
                            : "Add as a network with its sub-studios",
                          onClick: function () {
                            addBoxStudio(result, true);
                          },
                        },
                        networkIsParent ? "Network: " + networkTarget.name : "Network"
                      )
                    : null
                )
          )
        );
      });
    }

    return h(
      "div",
      { className: "mt-2" },
      h(
        "div",
        { className: "sm-tabs" },
        h(
          "button",
          {
            type: "button",
            className: "sm-tab" + (tab === "stashdb" ? " active" : ""),
            onClick: function () {
              setTab("stashdb");
              setResults(null);
              setError(null);
            },
          },
          "Search StashDB"
        ),
        h(
          "button",
          {
            type: "button",
            className: "sm-tab" + (tab === "local" ? " active" : ""),
            onClick: function () {
              setTab("local");
              setResults(null);
              setError(null);
            },
          },
          "Local Stash studios"
        )
      ),
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small sm-grow",
          placeholder: tab === "stashdb" ? "Search StashDB studios (e.g. a network or studio)" : "Search local studios",
          value: term,
          onChange: function (event) {
            setTerm(event.target.value);
          },
          onKeyDown: function (event) {
            if (event.key === "Enter") {
              event.preventDefault();
              search();
            }
          },
        }),
        h(Button, { variant: "secondary", size: "sm", disabled: busy || !term.trim(), onClick: search }, busy ? h(Spinner, { animation: "border", size: "sm" }) : "Search")
      ),
      error ? h(Alert, { variant: "danger", className: "sm-small mt-2 mb-0" }, error) : null,
      h("div", { className: "sm-search-results" }, rows)
    );
  }

  /* ---------------------------------------------------- worth-it stats -- */

  /*
   * The "Worth it?" stats run through the "Check Worth-It Stats" plugin
   * task: the browser cannot call StashDB directly (Stash's CSP only allows
   * connections back to Stash itself), so the page queues the task with
   * { box_id, kind, since, request_id } and polls the configuration for the
   * matching stashdb_stats entry - the same server-side "mailbox" pattern
   * the StashDB submissions use. Fresh cached entries (under 10 minutes)
   * render without re-querying, so flipping the stats open and closed stays
   * free on the stash-box rate limit.
   */
  var STATS_SETTING_KEY = "stashdb_stats";
  var STATS_ENTRY_VERSION = 2;
  var STATS_FRESH_SECONDS = 600;
  var STATS_POLL_MS = 1500;
  var STATS_POLL_TRIES = 80; /* ~2 minutes of polling per lookup */
  var STATS_CLOCK_SLACK_SECONDS = 300; /* browser/server clock drift guard */

  /* Inclusive start of each era bucket; anything older than the first
     boundary lands in "pre-2000". Mirrors ERA_TIERS in smash.py. */
  var STATS_ERA_BOUNDARIES = [
    { key: "s2000", label: "2000s", since: "2000-01-01" },
    { key: "s2010", label: "2010s", since: "2010-01-01" },
    { key: "s2020", label: "2020s", since: "2020-01-01" },
  ];

  function statsKeyFor(boxId, kind, sinceDate) {
    return String(boxId) + "|" + kind + "|" + (sinceDate || "");
  }

  function parseStatsCache(settings) {
    var raw = settings ? settings[STATS_SETTING_KEY] : null;
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch (e) {
        /* malformed cache - treat as empty */
      }
    }
    return {};
  }

  function statsEntryAgeSeconds(at) {
    var seconds = Math.floor(Date.now() / 1000 - Number(at));
    if (!isFinite(seconds) || seconds < 0) {
      return 0;
    }
    return seconds;
  }

  function formatStatsAge(seconds) {
    if (seconds < 60) {
      return "just now";
    }
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) {
      return minutes + " min ago";
    }
    var hours = Math.floor(minutes / 60);
    if (hours < 48) {
      return hours + " h ago";
    }
    return Math.floor(hours / 24) + " d ago";
  }

  function formatCount(value) {
    if (value == null) {
      return "?";
    }
    return Number(value).toLocaleString();
  }

  /*
   * "Worth it?" stats for a studio/network: StashDB catalog size, release
   * pace, local coverage and an approximate missing count. The StashDB
   * numbers come from the plugin's own backend task - the browser cannot
   * reach StashDB under Stash's CSP - while the local count comes straight
   * from Stash. A few count queries per lookup, cached, so the stash-box
   * rate limit stays happy.
   */
  function WorthItStats(props) {
    var boxInfo = props.boxInfo;
    var boxId = props.boxId;
    var kind = props.kind === "network" ? "network" : "studio";
    var sinceDate = props.sinceDate || null;

    var localState = useState(null);
    var local = localState[0];
    var setLocal = localState[1];
    var boxState = useState({ loading: true, entry: null, error: null, stale: false, queued: false, job: null, queueFailed: false });
    var box = boxState[0];
    var setBox = boxState[1];
    var refreshState = useState(0);
    var refreshKey = refreshState[0];
    var setRefreshKey = refreshState[1];
    /* Set by the Refresh link - the next run bypasses the fresh-cache shortcut. */
    var forceRef = useRef(false);

    useEffect(function () {
      var cancelled = false;
      if (!boxId || !boxInfo || !boxInfo.endpoint) {
        return;
      }
      setLocal(null);
      var forced = forceRef.current;
      forceRef.current = false;

      function localFilterFor(studioId, extra) {
        var scene_filter = { studios: { value: [studioId], modifier: "INCLUDES", depth: -1 } };
        if (extra) {
          Object.assign(scene_filter, extra);
        }
        return scene_filter;
      }

      function localCountOf(result) {
        var block = result && result.data ? result.data.findScenes : null;
        return block && block.count != null ? block.count : null;
      }

      function safeLocalQuery(doc, scene_filter) {
        return getClient()
          .query({ query: doc, variables: { scene_filter: scene_filter }, fetchPolicy: "network-only" })
          .then(
            function (result) {
              return result;
            },
            function () {
              return null;
            }
          );
      }

      function resolveLocalStats() {
        return getClient()
          .query({
            query: FIND_STUDIO_BY_STASH_ID_DOC,
            variables: { endpoint: boxInfo.endpoint, stash_id: String(boxId) },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var studios = (result.data && result.data.findStudios && result.data.findStudios.studios) || [];
            if (!studios.length) {
              return { studioId: null, sceneCount: 0, latestDate: null, sinceHave: null, eras: null };
            }
            var studioId = studios[0].id;
            var requests = [safeLocalQuery(LOCAL_SCENE_STATS_DOC, localFilterFor(studioId))];
            if (sinceDate) {
              /* Scenes released since the expiry that have a local file -
                 everything else (locked ghosts included) is still missing. */
              requests.push(
                safeLocalQuery(LOCAL_SCENE_COUNT_DOC, localFilterFor(studioId, {
                  date: { value: sinceDate, modifier: "GREATER_THAN" },
                  file_count: { value: 0, modifier: "GREATER_THAN" },
                }))
              );
            }
            STATS_ERA_BOUNDARIES.forEach(function (era) {
              requests.push(
                safeLocalQuery(LOCAL_SCENE_COUNT_DOC, localFilterFor(studioId, {
                  date: { value: era.since, modifier: "GREATER_THAN" },
                }))
              );
            });
            return Promise.all(requests).then(function (results) {
              var statsBlock = results[0] && results[0].data ? results[0].data.findScenes : null;
              if (!statsBlock) {
                return { studioId: studioId, sceneCount: null, latestDate: null, sinceHave: null, eras: null };
              }
              var out = {
                studioId: studioId,
                sceneCount: statsBlock.count || 0,
                latestDate: statsBlock.scenes && statsBlock.scenes.length ? statsBlock.scenes[0].date || null : null,
                sinceHave: null,
                eras: [],
              };
              var index = 1;
              if (sinceDate) {
                out.sinceHave = localCountOf(results[index]);
                index += 1;
              }
              STATS_ERA_BOUNDARIES.forEach(function () {
                out.eras.push(localCountOf(results[index]));
                index += 1;
              });
              return out;
            });
          })
          .catch(function () {
            return { studioId: null, sceneCount: null, latestDate: null, sinceHave: null, eras: null };
          });
      }

      /* The local count is a same-origin Stash query - CSP does not block
         that part; only the StashDB numbers need the backend task. */
      resolveLocalStats().then(function (value) {
        if (!cancelled) {
          setLocal(value);
        }
      });

      var key = statsKeyFor(boxId, kind, sinceDate);
      var requestId = "probe-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
      var queuedAt = Math.floor(Date.now() / 1000);
      var before = null; /* the cached entry seen before queueing, if any */
      var tries = 0;
      var timer = null;
      var out = { loading: true, entry: null, error: null, stale: false, queued: false, job: null, queueFailed: false };

      function push(patch) {
        Object.assign(out, patch);
        if (!cancelled) {
          setBox(Object.assign({}, out));
        }
      }

      function readEntry(configuration) {
        var entry = parseStatsCache(extractSettings(configuration))[key];
        return entry && typeof entry === "object" ? entry : null;
      }

      function isFresh(entry) {
        /* Errors are not served as fresh - a reopen retries the check.
           Older cache entries that did not exclude Missing or Removed are
           also refreshed once. */
        return (
          !!entry &&
          !entry.error &&
          Number(entry.version) === STATS_ENTRY_VERSION &&
          entry.at != null &&
          statsEntryAgeSeconds(entry.at) < STATS_FRESH_SECONDS
        );
      }

      function isOurs(entry) {
        if (!entry) {
          return false;
        }
        if (entry.request_id != null && entry.request_id === requestId) {
          return true;
        }
        if (before) {
          return entry.at != null && Number(entry.at) > Number(before.at || 0);
        }
        return entry.at != null && Number(entry.at) >= queuedAt - STATS_CLOCK_SLACK_SECONDS;
      }

      function deliver(entry, stale) {
        push({
          loading: false,
          entry: entry,
          error: entry.error || null,
          stale: !!stale,
          queued: false,
          queueFailed: false,
        });
      }

      function poll() {
        tries += 1;
        readConfiguration()
          .then(function (configuration) {
            if (cancelled) {
              return;
            }
            var entry = readEntry(configuration);
            if (isOurs(entry)) {
              deliver(entry, false);
              return;
            }
            if (tries < STATS_POLL_TRIES) {
              timer = window.setTimeout(poll, STATS_POLL_MS);
            } else {
              push({ loading: false, queued: true });
            }
          })
          .catch(function () {
            if (cancelled) {
              return;
            }
            if (tries < STATS_POLL_TRIES) {
              timer = window.setTimeout(poll, STATS_POLL_MS);
            } else {
              push({ loading: false, queued: true });
            }
          });
      }

      readConfiguration()
        .then(function (configuration) {
          if (cancelled) {
            return null;
          }
          var entry = readEntry(configuration);
          if (entry && !forced && isFresh(entry)) {
            deliver(entry, false);
            return null;
          }
          if (entry) {
            /* Show what we have while the lookup runs - a forced Refresh
               re-reads even a fresh entry. */
            before = entry;
            deliver(entry, true);
          }
          return runPluginTask(TASK_PROBE, {
            box_id: String(boxId),
            kind: kind,
            since: sinceDate || "",
            request_id: requestId,
          }).then(function (result) {
            if (cancelled) {
              return;
            }
            push({ job: result && result.data ? result.data.runPluginTask : null });
            poll();
          });
        })
        .catch(function (err) {
          if (cancelled) {
            return;
          }
          push({
            loading: false,
            error: "Could not queue the stats check (" + String(err && err.message ? err.message : err) + ").",
            stale: false,
            queueFailed: true,
          });
        });

      return function () {
        cancelled = true;
        if (timer) {
          window.clearTimeout(timer);
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [boxId, kind, sinceDate, refreshKey]);

    var entry = box.entry;
    var localCount = local ? local.sceneCount : null;
    var missing = localCount != null && entry && entry.total != null ? Math.max(0, entry.total - localCount) : null;
    var lines = [];

    if (box.loading && !entry && !box.error) {
      return h(
        "div",
        { className: "sm-worthit sm-small sm-muted" },
        h(Spinner, { animation: "border", size: "sm" }),
        " Checking StashDB\u2026"
      );
    }

    if (entry && entry.total != null) {
      lines.push(
        h(
          "div",
          { key: "box", className: "sm-worthit-line" },
          h("span", { className: "sm-worthit-label" }, "StashDB catalog:"),
          " " + formatCount(entry.total) + " available scene(s) \u00b7 " + formatCount(entry.recent30) + " released in the last 30 days" +
            (entry.latest ? " \u00b7 latest " + entry.latest : "")
        )
      );
    } else if (box.error) {
      lines.push(
        h(
          "div",
          { key: "box", className: "sm-worthit-line sm-status-bad" },
          h("span", { className: "sm-worthit-label" }, "StashDB catalog:"),
          " could not check (" + box.error + ") - the sync task can still import this studio"
        )
      );
    } else {
      lines.push(
        h(
          "div",
          { key: "box", className: "sm-worthit-line sm-muted" },
          h("span", { className: "sm-worthit-label" }, "StashDB catalog:"),
          " check queued" + (box.job ? " (job " + box.job + ")" : "") +
            " - it runs after the current Stash tasks; reopen the stats in a moment"
        )
      );
    }

    if (entry && entry.missing_removed != null) {
      lines.push(
        h(
          "div",
          { key: "missing-removed-excluded", className: "sm-worthit-line sm-muted" },
          h("span", { className: "sm-worthit-label" }, "Missing or Removed:"),
          " " +
            formatCount(entry.missing_removed) +
            (entry.missing_removed === 1 ? " scene" : " scenes") +
            " excluded from the catalog counts"
        )
      );
    }

    lines.push(
      h(
        "div",
        { key: "local", className: "sm-worthit-line" },
        h("span", { className: "sm-worthit-label" }, "Your library:"),
        localCount == null
          ? local
            ? " could not check the local library"
            : " checking\u2026"
          : localCount === 0 && (!local || !local.studioId)
          ? " no linked local studio yet"
          : " " + formatCount(localCount) +
            (entry && entry.total
              ? " of " + formatCount(entry.total) + " (" + Math.min(100, Math.round((100 * localCount) / entry.total)) + "%)"
              : "") +
            (local && local.latestDate ? " \u00b7 latest " + local.latestDate : "")
      )
    );

    if (missing != null) {
      lines.push(
        h(
          "div",
          { key: "missing", className: "sm-worthit-line" },
          h("span", { className: "sm-worthit-label" }, "Missing estimate:"),
          " ~" + formatCount(missing) + " scene(s) (approximate)"
        )
      );
    }
    if (entry && entry.eras && entry.eras.length) {
      /* Coverage per decade: local count over the box count for the same
         window. Falls back to the raw StashDB counts while the local side
         is still loading (or when its era queries are unavailable). */
      var localEraCounts = null;
      if (
        local &&
        local.eras &&
        local.sceneCount != null &&
        local.eras[0] != null &&
        local.eras[1] != null &&
        local.eras[2] != null
      ) {
        localEraCounts = [
          local.sceneCount - local.eras[0],
          local.eras[0] - local.eras[1],
          local.eras[1] - local.eras[2],
          local.eras[2],
        ];
      }
      var eraSegments = [];
      entry.eras.forEach(function (era, index) {
        if (!era || !era.count) {
          return;
        }
        eraSegments.push(
          era.label +
            " " +
            (localEraCounts
              ? Math.min(100, Math.round((100 * Math.max(0, localEraCounts[index])) / era.count)) + "%"
              : formatCount(era.count))
        );
      });
      if (eraSegments.length) {
        lines.push(
          h(
            "div",
            { key: "eras", className: "sm-worthit-line" },
            h("span", { className: "sm-worthit-label" }, "Coverage by decade:"),
            " " + eraSegments.join(" \u00b7 ")
          )
        );
      }
    }
    if (sinceDate && entry && entry.since != null) {
      lines.push(
        h(
          "div",
          { key: "since", className: "sm-worthit-line sm-worthit-since" },
          h("span", { className: "sm-worthit-label" }, "Since it ended:"),
          " " + formatCount(entry.since) + " scene(s) released after " + sinceDate
        )
      );
      if (local && local.sinceHave != null) {
        var stillMissing = Math.max(0, entry.since - local.sinceHave);
        if (stillMissing > 0) {
          lines.push(
            h(
              "div",
              { key: "since-missing", className: "sm-worthit-line sm-worthit-since" },
              h("span", { className: "sm-worthit-label" }, "Available since your last sub:"),
              " " + formatCount(stillMissing) + " scene(s) (not in your library yet)"
            )
          );
        }
      }
    }
    var note = null;
    if (entry && entry.at) {
      var jobNote = box.job ? " (job " + box.job + ")" : "";
      if (box.error) {
        if (box.queued) {
          note = "Retry still queued" + jobNote + ".";
        } else if (box.stale) {
          note = "Retrying the check\u2026";
        } else if (box.queueFailed) {
          note = "Retry could not be queued.";
        }
      } else if (box.queued) {
        note = "Refresh still queued" + jobNote + ".";
      } else if (box.stale) {
        note = "StashDB numbers from " + formatStatsAge(statsEntryAgeSeconds(entry.at)) + ", refreshing\u2026";
      } else if (box.queueFailed) {
        note = "These numbers could not be refreshed.";
      } else {
        note = "StashDB numbers checked " + formatStatsAge(statsEntryAgeSeconds(entry.at)) + ".";
      }
    }
    if (note) {
      var canRefresh = !box.loading && !box.stale && !box.queued;
      lines.push(
        h(
          "div",
          { key: "note", className: "sm-worthit-line sm-small sm-muted" },
          note,
          canRefresh
            ? h(
                Button,
                {
                  variant: "link",
                  size: "sm",
                  className: "sm-worthit-refresh",
                  onClick: function () {
                    forceRef.current = true;
                    setRefreshKey(function (value) {
                      return value + 1;
                    });
                  },
                },
                "Refresh"
              )
            : null
        )
      );
    }
    return h("div", { className: "sm-worthit sm-small" }, lines);
  }

  /* Renewal stats for an expired account: per-entry worth-it numbers. */
  function RenewPanel(props) {
    var account = props.account;
    var boxInfo = props.boxInfo;
    var status = props.status;
    var openState = useState(false);
    var open = openState[0];
    var setOpen = openState[1];
    var entries = (account.studios || []).filter(function (entry) {
      return entry.enabled !== false && entry.box_id;
    });
    return h(
      "div",
      { className: "sm-renew" },
      h(
        Button,
        {
          variant: "secondary",
          size: "sm",
          className: "sm-small",
          onClick: function () {
            setOpen(!open);
          },
        },
        open ? "Hide renewal stats" : "Renew? See what you'd get"
      ),
      open
        ? h(
            "div",
            { className: "sm-renew-body" },
            entries.slice(0, 10).map(function (entry) {
              return h(
                "div",
                { key: entry.box_id, className: "sm-renew-entry" },
                h("div", { className: "sm-renew-entry-name" }, entry.name || entry.box_id),
                h(WorthItStats, {
                  boxInfo: boxInfo,
                  boxId: String(entry.box_id),
                  kind: entry.kind === "parent" ? "network" : "studio",
                  sinceDate: status.expires_at,
                })
              );
            }),
            entries.length > 10
              ? h("div", { className: "sm-small sm-muted" }, "+" + (entries.length - 10) + " more entries not shown")
              : null
          )
        : null
    );
  }

  /* -------------------------------------------------------- account card -- */

  /* Networks whose sub-studio list the user hid (UI preference, per browser). */
  var HIDDEN_NETWORKS_KEY = "smash.hiddenNetworks";

  function readHiddenNetworks() {
    try {
      var raw = window.localStorage.getItem(HIDDEN_NETWORKS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (e) {
      return [];
    }
  }

  function writeHiddenNetworks(list) {
    try {
      window.localStorage.setItem(HIDDEN_NETWORKS_KEY, JSON.stringify(list));
    } catch (e) {
      /* ignore - UI preference only */
    }
  }

  /* Accounts folded down to their header row (UI preference, per browser).
     The panel's "Collapse all / Expand all" and each card's Collapse button
     write here. A collapsed account keeps its settings and sub-studio lists
     exactly as they were, so expanding never forces a network's sub-studios
     open. */
  var COLLAPSED_ACCOUNTS_KEY = "smash.collapsedAccounts";

  function readCollapsedAccounts() {
    try {
      var raw = window.localStorage.getItem(COLLAPSED_ACCOUNTS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (e) {
      return [];
    }
  }

  function writeCollapsedAccounts(list) {
    try {
      window.localStorage.setItem(COLLAPSED_ACCOUNTS_KEY, JSON.stringify(list));
    } catch (e) {
      /* ignore - UI preference only */
    }
  }

  /* Small UI preferences that survive a refresh (localStorage, per browser):
     which network sub-studio lists are collapsed, which panels' groups are
     open, and such. */
  var UI_PREFS_KEY = "smash.uiPrefs";

  function readUiPref(key, fallback) {
    try {
      var raw = window.localStorage.getItem(UI_PREFS_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object" && parsed[key] && typeof parsed[key] === "object") {
        return parsed[key];
      }
    } catch (e) {
      /* fall through to the fallback */
    }
    return fallback;
  }

  function writeUiPref(key, value) {
    try {
      var raw = window.localStorage.getItem(UI_PREFS_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parsed = {};
      }
      parsed[key] = value;
      window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(parsed));
    } catch (e) {
      /* ignore - UI preference only */
    }
  }

  /* Inline "add site" search for a network entry: matching sub-studios join
     the grid; other studios/networks are added as their own entry in the
     account (an addon of the subscription). */
  function AddSubSitePanel(props) {
    var entry = props.entry;
    var boxInfo = props.boxInfo;
    var existingChildIds = props.existingChildIds || {};
    var onAdd = props.onAdd;
    var onAddSite = props.onAddSite;

    var termState = useState("");
    var term = termState[0];
    var setTerm = termState[1];
    var resultsState = useState(null);
    var results = resultsState[0];
    var setResults = resultsState[1];
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var errorState = useState(null);
    var error = errorState[0];
    var setError = errorState[1];
    var addedState = useState(null);
    var added = addedState[0];
    var setAdded = addedState[1];

    function search() {
      var query = term.trim();
      if (!query) {
        return;
      }
      setBusy(true);
      setError(null);
      setResults(null);
      setAdded(null);
      searchBoxStudiosMerged(boxInfo, query)
        .then(function (studios) {
          var matches = [];
          var others = [];
          studios.forEach(function (studio) {
            if (String(studio.parentId || "") === String(entry.box_id)) {
              matches.push(studio);
            } else {
              others.push(studio);
            }
          });
          setResults({ matches: matches, others: others, term: query });
        })
        .catch(function (err) {
          setError(String(err && err.message ? err.message : err));
        })
        .then(function () {
          setBusy(false);
        });
    }

    var rows = [];
    if (results) {
      if (!results.matches.length && !results.others.length) {
        rows.push(
          h(
            "div",
            { key: "empty", className: "sm-small sm-muted" },
            "Nothing on StashDB matches \"" + results.term + "\"."
          )
        );
      }
      results.matches.forEach(function (studio, index) {
        var inGrid = !!existingChildIds[String(studio.boxId)];
        rows.push(
          h(
            "div",
            { className: "sm-addsite-result", key: (studio.boxId || index) + "-" + index },
            h(
              "div",
              { className: "sm-search-result-meta" },
              h("div", { className: "sm-result-name" }, studio.name),
              h("div", { className: "sm-small sm-muted" }, "sub-site of " + entry.name)
            ),
            inGrid
              ? h("span", { className: "sm-small sm-muted" }, "In grid")
              : h(
                  Button,
                  {
                    size: "sm",
                    variant: "primary",
                    className: "sm-small",
                    onClick: function () {
                      if (onAdd) {
                        onAdd(studio);
                      }
                      setAdded(studio.name + " to the grid");
                    },
                  },
                  "Add"
                )
          )
        );
      });
      if (results.others.length) {
        rows.push(
          h(
            "div",
            { key: "others-label", className: "sm-small sm-muted sm-addsite-others-label" },
            "Other studios & networks (added to this account):"
          )
        );
        results.others.forEach(function (studio, index) {
          var meta = studio.parentName
            ? "part of " + studio.parentName + " \u00b7 separate from " + entry.name
            : studio.subStudioCount > 0
            ? "network \u00b7 separate from " + entry.name
            : "separate from " + entry.name;
          var networkTarget = networkTargetFor(studio);
          var networkIsParent = networkTarget.boxId !== String(studio.boxId);
          rows.push(
            h(
              "div",
              { className: "sm-addsite-result sm-addsite-other", key: "other-" + index },
              h(
                "div",
                { className: "sm-search-result-meta" },
                h("div", { className: "sm-result-name" }, studio.name),
                h("div", { className: "sm-small sm-muted" }, meta)
              ),
              h(
                "span",
                { className: "sm-addsite-actions" },
                h(
                  Button,
                  {
                    size: "sm",
                    variant: "primary",
                    className: "sm-small",
                    onClick: function () {
                      if (onAddSite) {
                        onAddSite(studio, false);
                      }
                      setAdded(studio.name + " to this account");
                    },
                  },
                  "Add as studio"
                ),
                h(
                  Button,
                  {
                    size: "sm",
                    variant: "secondary",
                    className: "sm-small",
                    title: networkIsParent
                      ? "Add the network '" + networkTarget.name + "' - this studio is one of its sub-studios"
                      : "Add this network with its sub-studios",
                    onClick: function () {
                      if (onAddSite) {
                        onAddSite(studio, true);
                      }
                      setAdded((networkIsParent ? networkTarget.name : studio.name) + " to this account");
                    },
                  },
                  networkIsParent ? "Add network: " + networkTarget.name : "Add as network"
                )
              )
            )
          );
        });
      }
    }

    return h(
      "div",
      { className: "sm-addsite-panel" },
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small sm-grow",
          placeholder: "Search StashDB to add\u2026",
          value: term,
          onChange: function (event) {
            setTerm(event.target.value);
          },
          onKeyDown: function (event) {
            if (event.key === "Enter") {
              search();
            }
          },
        }),
        h(
          Button,
          { variant: "secondary", size: "sm", className: "sm-small", disabled: busy, onClick: search },
          busy ? "Searching\u2026" : "Search"
        )
      ),
      error ? h(Alert, { variant: "danger", className: "sm-small mt-2 mb-2" }, error) : null,
      added ? h("div", { className: "sm-small sm-status-ok" }, "Added " + added) : null,
      rows.length ? h("div", { className: "sm-addsite-results" }, rows) : null,
      h(
        "div",
        { className: "sm-small sm-muted" },
        "Sub-studios of " +
          entry.name +
          " join the grid below. Other studios and networks are added as their own entry in this account - routed via your member area when one is set."
      )
    );
  }

  /* Notes for a top-level entry: free text (logins, renewal notes ...).
     Typing is kept local and saved shortly after the last keystroke (and on
     blur), so a long note isn't one save per character. */
  function EntryNotes(props) {
    var entry = props.entry;
    var onSave = props.onSave;
    var Toast = api.hooks.useToast();
    var pair = useState(entry.notes || "");
    var text = pair[0];
    var setText = pair[1];
    var timer = useRef(null);
    var saveRef = useRef(onSave);
    saveRef.current = onSave;
    var textRef = useRef(text);
    textRef.current = text;
    var confirmState = useState(false);
    var confirmClear = confirmState[0];
    var setConfirmClear = confirmState[1];

    useEffect(function () {
      return function () {
        if (timer.current) {
          window.clearTimeout(timer.current);
        }
      };
    }, []);

    function schedule(value) {
      setText(value);
      if (timer.current) {
        window.clearTimeout(timer.current);
      }
      timer.current = window.setTimeout(function () {
        timer.current = null;
        saveRef.current(value);
      }, 600);
    }

    function flush() {
      if (timer.current) {
        window.clearTimeout(timer.current);
        timer.current = null;
        saveRef.current(textRef.current);
      }
    }

    function copy() {
      copyTextToClipboard(text)
        .then(function () {
          Toast.success("Notes copied");
        })
        .catch(function () {
          Toast.error("Could not copy - select the text and copy it manually");
        });
    }

    function clear() {
      if (!confirmClear) {
        setConfirmClear(true);
        return;
      }
      setConfirmClear(false);
      setText("");
      if (timer.current) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      saveRef.current("");
    }

    return h(
      "div",
      { className: "sm-entry-notes" },
      h(Form.Control, {
        as: "textarea",
        rows: 3,
        className: "sm-small sm-notes-input",
        placeholder: "Logins, renewal notes\u2026",
        value: text,
        onChange: function (event) {
          schedule(event.target.value);
        },
        onBlur: flush,
      }),
      h(
        "div",
        { className: "sm-row mt-1" },
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !String(text).trim(),
            onClick: copy,
          },
          "Copy"
        ),
        h(
          Button,
          {
            variant: "link",
            size: "sm",
            className: "sm-small text-danger p-0",
            onClick: clear,
          },
          confirmClear ? "Confirm clear" : "Clear"
        ),
        h("span", { className: "sm-small sm-muted" }, "Saved in the plugin settings (plain text)")
      )
    );
  }

  /* Member-area credentials panel (one login per subscription). Expands from
     the account card or an entry row - same idea as the notes panel. Edits
     save straight to the account; copy buttons work on plain-HTTP Stash
     through the shared clipboard fallback. */
  function CredsPanel(props) {
    var account = props.account;
    var onPatch = props.onPatch;
    var Toast = api.hooks.useToast();
    var pair = useState(false);
    var showPass = pair[0];
    var setShowPass = pair[1];
    var loginUser = String(account.login_user || "").trim();
    var loginPass = String(account.login_pass || "").trim();

    function copy(kind) {
      var value = kind === "pass" ? String(account.login_pass || "") : String(account.login_user || "");
      copyTextToClipboard(value)
        .then(function () {
          Toast.success(kind === "pass" ? "Password copied" : "User ID copied");
        })
        .catch(function () {
          Toast.error("Could not copy - select the text and copy it manually");
        });
    }

    return h(
      "div",
      { className: "sm-account-creds" },
      h(
        "div",
        { className: "sm-row" },
        h("span", { className: "sm-small sm-muted", style: { minWidth: "4.6rem" } }, "User ID"),
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "14rem" },
          placeholder: "user id / e-mail",
          value: account.login_user || "",
          onChange: function (event) {
            onPatch(account.id, { login_user: event.target.value });
          },
        }),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !loginUser,
            title: "Copy the user id to the clipboard",
            onClick: function () {
              copy("user");
            },
          },
          "Copy user ID"
        )
      ),
      h(
        "div",
        { className: "sm-row" },
        h("span", { className: "sm-small sm-muted", style: { minWidth: "4.6rem" } }, "Password"),
        h(Form.Control, {
          type: showPass ? "text" : "password",
          className: "sm-small",
          style: { maxWidth: "12rem" },
          placeholder: "password",
          value: account.login_pass || "",
          onChange: function (event) {
            onPatch(account.id, { login_pass: event.target.value });
          },
        }),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            title: showPass ? "Hide the password" : "Show the password - the mask is display only",
            onClick: function () {
              setShowPass(!showPass);
            },
          },
          showPass ? "Hide" : "Show"
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !loginPass,
            title: "Copy the password to the clipboard - it stays hidden on screen",
            onClick: function () {
              copy("pass");
            },
          },
          "Copy password"
        )
      ),
      h(
        "div",
        { className: "sm-small sm-muted sm-hint" },
        h("div", null, "Purely for copy & paste - nothing in SMASH requires it. Fill it in only so you can copy the user id and password when the site asks for them."),
        h("div", null, "One login per subscription, stored in the plugin settings (plain text).")
      )
    );
  }

  function AccountCard(props) {
    var account = props.account;
    var boxInfo = props.boxInfo;
    var onPatch = props.onPatch;
    var onRemove = props.onRemove;
    var onRemoveEntry = props.onRemoveEntry;
    var onToggleEntry = props.onToggleEntry;
    var onAddEntry = props.onAddEntry;
    var onSetChildren = props.onSetChildren;
    var onAddSubSite = props.onAddSubSite;
    var onPatchEntry = props.onPatchEntry;
    var collapsed = !!props.collapsed;
    var onToggleCollapse = props.onToggleCollapse;
    var Toast = api.hooks.useToast();

    var entries = account.studios || [];
    var status = accountStatus(account);
    var hasDate = !!status.expires_at;

    /* Local studio ids for the stash-box ids in this account: the studio
       names link to their Stash pages, and the disabled-studios cleanup
       needs the ids to find those studios' scenes. */
    var localStudioState = useState({});
    var localStudioIds = localStudioState[0];
    var setLocalStudioIds = localStudioState[1];
    var accountBoxKey = [];
    entries.forEach(function (entry) {
      accountBoxKey.push(String(entry.box_id || ""));
      (entry.children || []).forEach(function (child) {
        accountBoxKey.push(String(child.box_id || ""));
      });
    });
    accountBoxKey = accountBoxKey
      .filter(function (id) {
        return !!id;
      })
      .join(",");
    useEffect(function () {
      var boxIds = accountBoxKey ? accountBoxKey.split(",") : [];
      if (!boxIds.length || !boxInfo || !boxInfo.endpoint) {
        return;
      }
      fetchLocalStudioIds(boxInfo.endpoint, boxIds).then(function (map) {
        setLocalStudioIds(map);
      });
    }, [accountBoxKey, boxInfo && boxInfo.endpoint]);

    var removeDisabledState = useState({
      open: false,
      busy: false,
      counting: false,
      scenes: 0,
      localIds: [],
    });
    var removeDisabled = removeDisabledState[0];
    var setRemoveDisabled = removeDisabledState[1];

    function resetRemoveDisabled() {
      setRemoveDisabled({ open: false, busy: false, counting: false, scenes: 0, localIds: [] });
    }

    function studioNameNode(name, boxId, className) {
      var localId = localStudioIds[String(boxId)];
      if (!localId) {
        return h("span", { className: className }, name);
      }
      return h(
        Router.Link,
        {
          to: studioScenesUrl({ id: localId, name: name }),
          className: className + " sm-studio-link",
          title: "Open this studio in Stash",
        },
        name
      );
    }

    /* The stash-box ids of this account's studios that are currently off:
       unchecked sub-studios, disabled entries, or everything under a
       disabled account. Their fileless scenes are the cleanup's set. */
    function disabledBoxIdsForAccount() {
      var disabled = {};
      var enabled = {};
      function add(set, id) {
        if (id) {
          set[String(id)] = true;
        }
      }
      var accountOff = account.enabled === false;
      entries.forEach(function (entry) {
        var entryOff = accountOff || entry.enabled === false;
        var children = entry.kind === "parent" && Array.isArray(entry.children) ? entry.children : [];
        if (children.length) {
          if (entryOff) {
            add(disabled, entry.box_id);
          }
          children.forEach(function (child) {
            var childEntry = entries.find(function (candidate) {
              return (
                candidate.kind === "child" &&
                String(candidate.parent_box_id) === String(entry.box_id) &&
                String(candidate.box_id) === String(child.box_id)
              );
            });
            var checked = childEntry ? childEntry.enabled !== false : !entryOff;
            if (!checked || entryOff) {
              add(disabled, child.box_id);
            } else {
              add(enabled, child.box_id);
            }
          });
          return;
        }
        if (entryOff) {
          add(disabled, entry.box_id);
        } else {
          add(enabled, entry.box_id);
        }
      });
      return Object.keys(disabled).filter(function (id) {
        return !enabled[id];
      });
    }

    function openRemoveDisabled() {
      var boxIds = disabledBoxIdsForAccount();
      if (!boxIds.length) {
        Toast.success("No disabled studios in this account - nothing to remove");
        return;
      }
      if (!boxInfo || !boxInfo.endpoint) {
        Toast.error("No StashDB endpoint available; cannot find the local studios");
        return;
      }
      setRemoveDisabled({ open: true, busy: true, counting: true, scenes: 0, localIds: [] });
      fetchLocalStudioIds(boxInfo.endpoint, boxIds)
        .then(function (map) {
          var ids = [];
          Object.keys(map).forEach(function (key) {
            var id = map[key];
            if (id && ids.indexOf(id) === -1) {
              ids.push(id);
            }
          });
          if (!ids.length) {
            setRemoveDisabled({ open: true, busy: false, counting: false, scenes: 0, localIds: [] });
            return null;
          }
          return getClient()
            .query({
              query: COUNT_FILELESS_BY_STUDIOS_DOC,
              variables: { ids: ids },
              fetchPolicy: "network-only",
            })
            .then(function (result) {
              var count = result && result.data && result.data.findScenes ? result.data.findScenes.count : 0;
              setRemoveDisabled({
                open: true,
                busy: false,
                counting: false,
                scenes: count || 0,
                localIds: ids,
              });
            });
        })
        .catch(function (err) {
          resetRemoveDisabled();
          Toast.error("Could not look up the disabled studios: " + (err && err.message ? err.message : err));
        });
    }

    function confirmRemoveDisabled() {
      var ids = removeDisabled.localIds || [];
      if (!ids.length || !removeDisabled.scenes) {
        resetRemoveDisabled();
        return;
      }
      setRemoveDisabled({
        open: true,
        busy: true,
        counting: false,
        scenes: removeDisabled.scenes,
        localIds: ids,
      });
      var deleted = 0;
      var failed = 0;
      function deleteBatch() {
        return getClient()
          .query({
            query: FILELESS_SCENES_BY_STUDIOS_DOC,
            variables: { ids: ids, page: 1 },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var scenes = result && result.data && result.data.findScenes ? result.data.findScenes.scenes : [];
            if (!scenes || !scenes.length) {
              return null;
            }
            var sceneIds = scenes.map(function (scene) {
              return String(scene.id);
            });
            /* Stash's bulk delete, with no file-deletion flags - these are
               fileless scenes by construction. */
            return getClient()
              .mutate({
                mutation: SCENES_DESTROY_DOC,
                variables: {
                  input: { ids: sceneIds, delete_file: false, delete_generated: false },
                },
              })
              .then(function () {
                deleted += sceneIds.length;
                return deleteBatch();
              })
              .catch(function () {
                failed += sceneIds.length;
                return null;
              });
          });
      }
      deleteBatch()
        .then(function () {
          resetRemoveDisabled();
          if (deleted) {
            Toast.success(
              "Removed " + deleted + " fileless scene(s)" + (failed ? ", " + failed + " failed" : "")
            );
          } else {
            Toast.error("Nothing was removed" + (failed ? " (" + failed + " failed)" : ""));
          }
        })
        .catch(function (err) {
          resetRemoveDisabled();
          Toast.error("Could not remove the scenes: " + (err && err.message ? err.message : err));
        });
    }

    /* Purge studio: remove a linked studio's local content and detach it
       from this SMASH account so the next sync cannot bring it back.
       Fileless/stream-only scenes go first; scenes with local files are kept
       unless the confirmation's explicit "delete local files" box is ticked. */
    var purgeState = useState(null);
    var purgeDraft = purgeState[0];
    var setPurgeDraft = purgeState[1];

    function purgeBoxIdsForEntry(entry) {
      var ids = [];
      if (entry && entry.box_id) {
        ids.push(String(entry.box_id));
      }
      if (entry && entry.kind === "parent" && Array.isArray(entry.children)) {
        entry.children.forEach(function (child) {
          if (child && child.box_id && ids.indexOf(String(child.box_id)) === -1) {
            ids.push(String(child.box_id));
          }
        });
      }
      return ids;
    }

    function openPurge(target) {
      if (!target) {
        return;
      }
      var boxIds =
        target.kind === "child" && target.child ? [String(target.child.box_id)] : purgeBoxIdsForEntry(target.entry);
      setPurgeDraft({
        target: target,
        name: target.name || "this studio",
        boxIds: boxIds,
        busy: true,
        counting: true,
        localIds: [],
        fileless: 0,
        local: 0,
        includeLocal: false,
      });
      if (!boxInfo || !boxInfo.endpoint || !boxIds.length) {
        setPurgeDraft(function (prev) {
          return prev ? Object.assign({}, prev, { busy: false, counting: false }) : prev;
        });
        return;
      }
      fetchLocalStudioIds(boxInfo.endpoint, boxIds)
        .then(function (map) {
          var ids = [];
          Object.keys(map).forEach(function (key) {
            var id = map[key];
            if (id && ids.indexOf(id) === -1) {
              ids.push(id);
            }
          });
          if (!ids.length) {
            setPurgeDraft(function (prev) {
              return prev ? Object.assign({}, prev, { busy: false, counting: false, localIds: [] }) : prev;
            });
            return null;
          }
          function countOf(result) {
            return result && result.data && result.data.findScenes ? result.data.findScenes.count || 0 : 0;
          }
          return Promise.all([
            getClient().query({
              query: COUNT_FILELESS_BY_STUDIOS_DOC,
              variables: { ids: ids },
              fetchPolicy: "network-only",
            }),
            getClient().query({
              query: COUNT_LOCAL_SCENES_BY_STUDIOS_DOC,
              variables: { ids: ids },
              fetchPolicy: "network-only",
            }),
          ]).then(function (results) {
            setPurgeDraft(function (prev) {
              return prev
                ? Object.assign({}, prev, {
                    busy: false,
                    counting: false,
                    localIds: ids,
                    fileless: countOf(results[0]),
                    local: countOf(results[1]),
                  })
                : prev;
            });
          });
        })
        .catch(function (err) {
          setPurgeDraft(null);
          Toast.error("Could not look up the studio's local scenes: " + (err && err.message ? err.message : err));
        });
    }

    function deleteStudioScenesByQuery(query, ids, includeFiles) {
      var deleted = 0;
      function nextBatch() {
        return getClient()
          .query({
            query: query,
            variables: { ids: ids, page: 1 },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var scenes = result && result.data && result.data.findScenes ? result.data.findScenes.scenes : [];
            if (!scenes || !scenes.length) {
              return null;
            }
            var sceneIds = scenes.map(function (scene) {
              return String(scene.id);
            });
            return getClient()
              .mutate({
                mutation: SCENES_DESTROY_DOC,
                variables: {
                  input: {
                    ids: sceneIds,
                    delete_file: !!includeFiles,
                    delete_generated: !!includeFiles,
                  },
                },
              })
              .then(function () {
                deleted += sceneIds.length;
                return nextBatch();
              });
          });
      }
      return nextBatch().then(function () {
        return deleted;
      });
    }

    function confirmPurge() {
      var draft = purgeDraft;
      if (!draft || draft.busy) {
        return;
      }
      var target = draft.target;
      var ids = draft.localIds || [];
      var includeLocal = !!draft.includeLocal;
      var deletedFileless = 0;
      var deletedLocal = 0;
      var keptLocal = 0;
      setPurgeDraft(Object.assign({}, draft, { busy: true }));
      var chain = Promise.resolve();
      if (draft.fileless) {
        chain = chain.then(function () {
          return deleteStudioScenesByQuery(FILELESS_SCENES_BY_STUDIOS_DOC, ids, false).then(function (count) {
            deletedFileless = count;
          });
        });
      }
      if (includeLocal && draft.local) {
        chain = chain.then(function () {
          return deleteStudioScenesByQuery(LOCAL_SCENES_BY_STUDIOS_DOC, ids, true).then(function (count) {
            deletedLocal = count;
          });
        });
      } else {
        keptLocal = draft.local || 0;
      }
      chain = chain
        .then(function () {
          var removeStudios = includeLocal || !draft.local || deletedLocal >= draft.local;
          if (!ids.length || !removeStudios) {
            return null;
          }
          return Promise.all(
            ids.map(function (id) {
              return getClient()
                .mutate({ mutation: STUDIO_DESTROY_DOC, variables: { id: id } })
                .catch(function () {
                  return null;
                });
            })
          );
        })
        .then(function () {
          if (target.kind === "child" && target.child && target.entry) {
            toggleChild(target.entry, target.child, false);
          } else {
            onRemoveEntry(account.id, target.entry.box_id);
          }
          setPurgeDraft(null);
          var bits = [];
          if (deletedFileless) {
            bits.push(deletedFileless + " fileless scene(s)");
          }
          if (deletedLocal) {
            bits.push(deletedLocal + " local scene(s) with files deleted");
          }
          if (keptLocal) {
            bits.push(keptLocal + " local-file scene(s) kept");
          }
          Toast.success(
            '"' +
              (target.name || "Studio") +
              '" purged and removed from SMASH' +
              (bits.length ? " - " + bits.join(", ") : "") +
              "."
          );
        })
        .catch(function (err) {
          setPurgeDraft(function (prev) {
            return prev ? Object.assign({}, prev, { busy: false }) : prev;
          });
          Toast.error("Could not purge the studio: " + (err && err.message ? err.message : err));
        });
    }

    function purgeTargetMatchesEntry(entry) {
      var target = purgeDraft && purgeDraft.target;
      return !!(
        target &&
        target.kind === "entry" &&
        target.entry &&
        String(target.entry.box_id) === String(entry.box_id)
      );
    }

    function purgeTargetMatchesChild(entry, child) {
      var target = purgeDraft && purgeDraft.target;
      return !!(
        target &&
        target.kind === "child" &&
        target.entry &&
        String(target.entry.box_id) === String(entry.box_id) &&
        target.child &&
        String(target.child.box_id) === String(child.box_id)
      );
    }

    function purgeBox() {
      var draft = purgeDraft;
      if (!draft || !draft.target) {
        return null;
      }
      var target = draft.target;
      var busy = draft.busy;
      var actionLabel;
      if (!draft.localIds.length) {
        actionLabel = "Remove from SMASH";
      } else if (draft.includeLocal) {
        actionLabel = "Purge " + (draft.fileless + draft.local) + " scene(s) + files";
      } else if (draft.fileless) {
        actionLabel = "Purge " + draft.fileless + " fileless scene(s)";
      } else if (draft.local) {
        actionLabel = "Purge studio (keep local files)";
      } else {
        actionLabel = "Delete studio & remove from SMASH";
      }
      return h(
        "div",
        { className: "sm-repair-box sm-purge-box" },
        h("div", { className: "sm-repair-title" }, "Purge " + draft.name + "?"),
        draft.counting
          ? h(
              "div",
              { className: "sm-repair-old" },
              h(Spinner, { animation: "border", size: "sm" }),
              " Looking up the local studio and its scenes\u2026"
            )
          : h(
              "div",
              { className: "sm-repair-old" },
              draft.localIds.length
                ? "Found " +
                  draft.fileless +
                  " fileless (stream-only) scene(s) and " +
                  draft.local +
                  " scene(s) with local files. Fileless scenes are deleted and the entry is removed from this SMASH account so the next sync will not re-import it. Local-file scenes (and the studio record, if any remain) are kept unless you tick the box below."
                : "No local Stash studio record was found for this entry - confirming removes it from this SMASH account only."
            ),
        !draft.counting && draft.localIds.length && draft.local > 0
          ? h(
              "label",
              {
                className: "sm-repair-keep",
                title: "Also delete the scenes that have local files, including the files on disk - permanent",
              },
              h("input", {
                type: "checkbox",
                checked: !!draft.includeLocal,
                disabled: busy,
                onChange: function (event) {
                  setPurgeDraft(function (prev) {
                    return prev ? Object.assign({}, prev, { includeLocal: event.target.checked }) : prev;
                  });
                },
              }),
              " Delete local files too (" + draft.local + " scene" + (draft.local === 1 ? "" : "s") + ") - permanent"
            )
          : null,
        h(
          "div",
          { className: "sm-repair-input-row" },
          h(
            Button,
            {
              variant: "danger",
              size: "sm",
              disabled: busy || draft.counting,
              title:
                "Delete the studio's fileless scenes and remove it from this SMASH account. Local files are only deleted when the box is ticked.",
              onClick: function () {
                confirmPurge();
              },
            },
            busy ? "Purging\u2026" : actionLabel
          ),
          h(
            Button,
            {
              variant: "secondary",
              size: "sm",
              disabled: busy,
              onClick: function () {
                setPurgeDraft(null);
              },
            },
            "Cancel"
          )
        )
      );
    }

    /* Sub-studio lists start shown; hiding one is remembered in the browser
       (localStorage) so it stays hidden across visits. The filter is kept
       while the page is open (per network entry). */
    var hiddenState = useState(readHiddenNetworks());
    var hiddenNetworks = hiddenState[0];
    var setHiddenNetworks = hiddenState[1];
    var filterState = useState({});
    var filters = filterState[0];
    var setFilters = filterState[1];
    var addOpenState = useState({});
    var addOpen = addOpenState[0];
    var setAddOpen = addOpenState[1];
    var confirmRemoveState = useState({});
    var confirmRemove = confirmRemoveState[0];
    var setConfirmRemove = confirmRemoveState[1];
    var confirmDeleteState = useState(false);
    var confirmDelete = confirmDeleteState[0];
    var setConfirmDelete = confirmDeleteState[1];
    var expiryOpenState = useState({});
    var expiryOpen = expiryOpenState[0];
    var setExpiryOpen = expiryOpenState[1];
    var notesOpenState = useState({});
    var notesOpen = notesOpenState[0];
    var setNotesOpen = notesOpenState[1];
    var credsOpenState = useState(false);
    var credsOpen = credsOpenState[0];
    var setCredsOpen = credsOpenState[1];
    var memberOpenState = useState(false);
    var memberOpen = memberOpenState[0];
    var setMemberOpen = memberOpenState[1];
    var studioLinkOpenState = useState(false);
    var studioLinkOpen = studioLinkOpenState[0];
    var setStudioLinkOpen = studioLinkOpenState[1];
    var childLinkOpenState = useState({});
    var childLinkOpen = childLinkOpenState[0];
    var setChildLinkOpen = childLinkOpenState[1];
    var accountUserId = String(account.login_user || "").trim();
    var accountPassword = String(account.login_pass || "").trim();
    var accountHasCreds = !!(accountUserId || accountPassword);
    var memberHost = String(account.member_host || "").trim();
    var memberSearchUrl = String(account.search_url || "").trim();
    var memberRoutingOn = !!(memberHost || memberSearchUrl);
    var studioUrlTemplate = String(account.studio_url_template || "").trim();
    var studioLinks =
      account.studio_links && typeof account.studio_links === "object" ? account.studio_links : {};
    var viaMemberCount = entries.filter(function (entry) {
      return entry && entry.via_member;
    }).length;

    /* Per-studio page-link override (account.studio_links[boxId]). An empty
       value clears the override and the template's link is used again. */
    function setStudioLink(boxId, value) {
      var next = Object.assign({}, studioLinks);
      var key = String(boxId);
      var clean = String(value || "").trim();
      if (clean) {
        next[key] = clean;
      } else {
        delete next[key];
      }
      onPatch(account.id, { studio_links: next });
    }

    function toggleChildLinkEditor(boxId) {
      var key = String(boxId);
      var next = Object.assign({}, childLinkOpen);
      next[key] = !next[key];
      setChildLinkOpen(next);
    }

    function toggleExpiryEditor(boxId) {
      var next = Object.assign({}, expiryOpen);
      next[String(boxId)] = !next[String(boxId)];
      setExpiryOpen(next);
    }

    function toggleNotesEditor(boxId) {
      var next = Object.assign({}, notesOpen);
      next[String(boxId)] = !next[String(boxId)];
      setNotesOpen(next);
    }

    /* One-tap copy of the subscription's login - the member-area credentials
       every "via member" entry on this account shares. */
    function copyAccountLogin(kind) {
      var value = kind === "pass" ? String(account.login_pass || "") : String(account.login_user || "");
      copyTextToClipboard(value)
        .then(function () {
          Toast.success(kind === "pass" ? "Password copied" : "User ID copied");
        })
        .catch(function () {
          Toast.error("Could not copy - open the login fields and copy manually");
        });
    }

    /* One-tap copy of an entry's notes (works on plain-HTTP Stash too). */
    function copyEntryNotes(entry) {
      copyTextToClipboard(String(entry.notes || ""))
        .then(function () {
          Toast.success("Notes copied");
        })
        .catch(function () {
          Toast.error("Could not copy - open the notes and copy the text manually");
        });
    }

    function setEntryConfirm(boxId, value) {
      var next = Object.assign({}, confirmRemove);
      next[String(boxId)] = value;
      setConfirmRemove(next);
    }

    function toggleAddOpen(boxId) {
      var key = String(boxId);
      var next = Object.assign({}, addOpen);
      next[key] = !next[key];
      setAddOpen(next);
      if (next[key] && hiddenNetworks.indexOf(key) !== -1) {
        /* Make sure the grid is visible so the added sub-site can be seen. */
        var hidden = hiddenNetworks.filter(function (id) {
          return id !== key;
        });
        setHiddenNetworks(hidden);
        writeHiddenNetworks(hidden);
      }
    }

    function entryExpanded(boxId) {
      return hiddenNetworks.indexOf(String(boxId)) === -1;
    }

    function toggleExpanded(boxId) {
      var key = String(boxId);
      var next = hiddenNetworks.filter(function (id) {
        return id !== key;
      });
      if (next.length === hiddenNetworks.length) {
        next.push(key);
      }
      setHiddenNetworks(next);
      writeHiddenNetworks(next);
    }

    function entryFilter(boxId) {
      return filters[boxId] || "";
    }

    function setEntryFilter(boxId, value) {
      var next = Object.assign({}, filters);
      next[boxId] = value;
      setFilters(next);
    }

    function childEntriesFor(parentEntry) {
      return entries.filter(function (entry) {
        return entry.kind === "child" && String(entry.parent_box_id) === String(parentEntry.box_id);
      });
    }

    function toggleChild(entry, child, enabled) {
      var existing = childEntriesFor(entry).find(function (candidate) {
        return String(candidate.box_id) === String(child.box_id);
      });
      var parentEnabled = entry.enabled !== false;
      if (enabled) {
        if (parentEnabled) {
          /* Covered by the enabled network: drop any stored override. */
          if (existing) {
            onRemoveEntry(account.id, existing.box_id);
          }
        } else if (existing) {
          onToggleEntry(account.id, existing.box_id, true);
        } else {
          /* Disabled network: a checked sub-studio needs its own entry. */
          onAddEntry(account.id, {
            box_id: child.box_id,
            name: child.name,
            kind: "child",
            parent_box_id: entry.box_id,
            parent_name: entry.name,
            enabled: true,
          });
        }
      } else if (existing) {
        if (parentEnabled) {
          /* Exclusion while the network is on. */
          onToggleEntry(account.id, existing.box_id, false);
        } else {
          /* Network off: unchecked simply means "not subscribed". */
          onRemoveEntry(account.id, existing.box_id);
        }
      } else if (parentEnabled) {
        onAddEntry(account.id, {
          box_id: child.box_id,
          name: child.name,
          kind: "child",
          parent_box_id: entry.box_id,
          parent_name: entry.name,
          enabled: false,
        });
      }
    }

    /* Sub-studios managed by a network's grid are shown as checkboxes inside
       it; their stored entries must not render as separate rows too. Only
       standalone sub-studios (no parent entry in this account) get a row. */
    var parentBoxIds = {};
    entries.forEach(function (entry) {
      if (entry.kind === "parent" && entry.box_id) {
        parentBoxIds[String(entry.box_id)] = true;
      }
    });
    var visibleEntries = entries.filter(function (entry) {
      if (entry.kind !== "child") {
        return true;
      }
      var parentId = String(entry.parent_box_id || "");
      return !parentId || !parentBoxIds[parentId];
    });

    /* Add a studio/network from the panel's "other results" as its own entry
       in this account, flagged via-member (an addon of this subscription).
       "As network" targets the network behind the result - its StashDB
       parent when the result is a sub-studio. */
    function addAccountSite(studio, asNetwork) {
      if (!onAddEntry || !studio || !studio.boxId) {
        return;
      }
      var target = asNetwork ? networkTargetFor(studio) : null;
      var base = {
        box_id: String(target ? target.boxId : studio.boxId),
        name: target ? target.name : studio.name,
        kind: asNetwork ? "parent" : studio.parentId ? "child" : "parent",
        parent_box_id: asNetwork ? null : studio.parentId || null,
        parent_name: asNetwork ? null : studio.parentName || null,
        enabled: true,
        via_member: true,
      };
      function revealEntry() {
        window.setTimeout(function () {
          var element = document.getElementById("sm-entry-" + account.id + "-" + String(base.box_id));
          if (element && element.scrollIntoView) {
            element.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 400);
      }
      if (!asNetwork) {
        onAddEntry(account.id, base);
        revealEntry();
        return;
      }
      fetchBoxSubStudios(boxInfo.endpoint, boxInfo.apiKey, base.box_id).then(function (children) {
        onAddEntry(account.id, Object.assign({}, base, { children: children }));
        revealEntry();
      });
    }

    var rows = visibleEntries.map(function (entry) {
      var isNetwork = entry.kind === "parent";
      var children = isNetwork && Array.isArray(entry.children) ? entry.children : [];
      var childIdMap = {};
      children.forEach(function (child) {
        childIdMap[String(child.box_id)] = true;
      });

      function childChecked(child) {
        var childEntry = childEntriesFor(entry).find(function (candidate) {
          return String(candidate.box_id) === String(child.box_id);
        });
        if (childEntry) {
          return childEntry.enabled !== false;
        }
        /* No stored override: checked while the network is on; with the
           network off, only explicitly enabled sub-studios are subscribed. */
        return entry.enabled !== false;
      }

      var enabledCount = children.filter(childChecked).length;
      var offNames = children
        .filter(function (child) {
          return !childChecked(child);
        })
        .map(function (child) {
          return child.name || child.box_id;
        });
      var filter = entryFilter(entry.box_id).trim().toLowerCase();
      var visibleChildren = filter
        ? children.filter(function (child) {
            return String(child.name || "").toLowerCase().indexOf(filter) !== -1;
          })
        : children;
      var isOpen = entryExpanded(entry.box_id);
      var entryStat = entryStatus(entry, account);
      var ownExpiry = entry.expires_at != null && String(entry.expires_at).trim() !== "";
      var ownLifetime = ownExpiry && String(entry.expires_at).trim().toLowerCase() === "lifetime";
      var ownDate = ownExpiry && !ownLifetime;
      var hasNotes = !!(entry.notes && String(entry.notes).trim());

      var childRows = visibleChildren.map(function (child) {
        var checked = childChecked(child);
        var childBoxId = String(child.box_id);
        var overrideUrl = String(studioLinks[childBoxId] || "").trim();
        var defaultUrl = studioPageUrlFor(account.studio_url_template, child.name);
        var effectiveUrl = overrideUrl || defaultUrl;
        var linkOpen = !!childLinkOpen[childBoxId];
        return h(
          Fragment,
          { key: child.box_id },
          h(
            "div",
            { className: "sm-child-row" },
            h(Form.Check, {
              type: "checkbox",
              id: "sm-child-" + account.id + "-" + child.box_id,
              checked: checked,
              onChange: function (event) {
                toggleChild(entry, child, event.target.checked);
              },
            }),
            studioNameNode(child.name, child.box_id, "sm-child-name"),
            h("span", { className: "sm-grow" }),
            h(
              "button",
              {
                type: "button",
                className:
                  "sm-child-link" + (overrideUrl ? " sm-child-link-set" : effectiveUrl ? "" : " sm-muted"),
                title: linkOpen
                  ? "Hide the studio page link editor"
                  : effectiveUrl
                  ? "Studio page link: " + effectiveUrl
                  : "No studio page link yet - set a Studio page URL on the account, or paste one here",
                onClick: function () {
                  toggleChildLinkEditor(child.box_id);
                },
              },
              linkOpen ? "\u25be link" : overrideUrl ? "\u25b8 link \u00b7 custom" : "\u25b8 link"
            ),
            h(
              "button",
              {
                type: "button",
                className: "sm-child-link sm-child-purge",
                title: "Purge this sub-studio's local content and remove it from this account",
                onClick: function () {
                  openPurge({ kind: "child", entry: entry, child: child, boxId: child.box_id, name: child.name });
                },
              },
              "Purge"
            )
          ),
          linkOpen
            ? h(
                "div",
                { className: "sm-child-link-editor" },
                h(Form.Control, {
                  type: "text",
                  className: "sm-small",
                  style: { maxWidth: "34rem" },
                  placeholder: defaultUrl ? "empty uses " + defaultUrl : "https://\u2026",
                  value: overrideUrl,
                  onChange: function (event) {
                    setStudioLink(child.box_id, event.target.value);
                  },
                }),
                h(
                  "span",
                  { className: "sm-small sm-muted" },
                  defaultUrl
                    ? "empty = the account template's link"
                    : "empty = no link from the account (no template set)"
                )
              )
            : null,
          purgeTargetMatchesChild(entry, child) ? purgeBox() : null
        );
      });

      return h(
        "div",
        { key: entry.box_id },
        h(
          "div",
          { className: "sm-entry" + (isNetwork ? " mode-network" : "") },
          h(Form.Check, {
            type: "switch",
            id: "sm-entry-" + account.id + "-" + entry.box_id,
            checked: entry.enabled !== false,
            onChange: function (event) {
              onToggleEntry(account.id, entry.box_id, event.target.checked);
            },
          }),
          studioNameNode(entry.name, entry.box_id, "sm-entry-name"),
          h("span", { className: "sm-entry-kind" }, isNetwork ? "network" : entry.parent_name ? "sub-studio" : "studio"),
          h(
            "button",
            {
              type: "button",
              className: statusChipClass(entryStat.status) + " sm-entry-status",
              title: ownExpiry
                ? "Own expiry - click to change"
                : "Follows the account's expiry - click to give this entry its own",
              onClick: function () {
                toggleExpiryEditor(entry.box_id);
              },
            },
            statusLabel(entryStat)
          ),
          entry.parent_name && !isNetwork ? h("span", { className: "sm-small sm-muted" }, "part of " + entry.parent_name) : null,
          isNetwork && children.length
            ? h(
                "span",
                { className: "sm-small sm-muted" },
                children.length + (children.length === 1 ? " sub-studio" : " sub-studios") + " \u00b7 " + enabledCount + " enabled"
              )
            : isNetwork
            ? h(
                "span",
                {
                  className: "sm-small sm-muted",
                  title: entry.children_checked
                    ? "The last sync found no sub-studios for this studio on StashDB."
                    : "The sync task fills this in - run a sync to load the sub-studios.",
                },
                entry.children_checked ? "no sub-studios on StashDB" : "sub-studios load on the next sync"
              )
            : null,
          isNetwork && !children.length && entry.network_hint && entry.network_hint.name
            ? h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title:
                    "'" + entry.name + "' has no sub-studios on StashDB - '" + entry.network_hint.name +
                    "' is its network. Switch this entry to the network; the next sync loads the sub-studios.",
                  onClick: function () {
                    if (onPatchEntry) {
                      onPatchEntry(account.id, entry.box_id, {
                        box_id: entry.network_hint.box_id,
                        name: entry.network_hint.name,
                        children: [],
                        children_checked: false,
                        network_hint: null,
                      });
                    }
                  },
                },
                "Use '" + entry.network_hint.name + "'"
              )
            : null,
          account.member_host
            ? h(
                Button,
                {
                  variant: entry.via_member ? "primary" : "secondary",
                  size: "sm",
                  className: "sm-small sm-via-member",
                  title: entry.via_member
                    ? "Watch links for this site open " + account.member_host + " - click to turn routing off"
                    : "Click to route this site's Watch links through " + account.member_host,
                  onClick: function () {
                    if (onPatchEntry) {
                      onPatchEntry(account.id, entry.box_id, { via_member: !entry.via_member });
                    }
                  },
                },
                entry.via_member ? "via " + account.member_host : "via member"
              )
            : null,
          h("span", { className: "sm-grow" }),
          isNetwork && !entry.via_member
            ? h(
                Button,
                {
                  variant: "primary",
                  size: "sm",
                  className: "sm-small",
                  title: "Search StashDB and add a sub-studio or another site to this subscription",
                  onClick: function () {
                    toggleAddOpen(entry.box_id);
                  },
                },
                addOpen[String(entry.box_id)] ? "Close" : "+ Add site"
              )
            : null,
          isNetwork && children.length
            ? h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small sm-child-toggle",
                  onClick: function () {
                    toggleExpanded(entry.box_id);
                  },
                },
                isOpen ? "Hide sub-studios" : "Show sub-studios"
              )
            : null,
          accountHasCreds
            ? h(
                Fragment,
                null,
                accountUserId
                  ? h(
                      Button,
                      {
                        variant: "secondary",
                        size: "sm",
                        className: "sm-small",
                        title: "Copy the subscription's user id to the clipboard - edit it on the account card",
                        onClick: function () {
                          copyAccountLogin("user");
                        },
                      },
                      "Copy ID"
                    )
                  : null,
                accountPassword
                  ? h(
                      Button,
                      {
                        variant: "secondary",
                        size: "sm",
                        className: "sm-small",
                        title: "Copy the subscription's password to the clipboard - it stays hidden, edit it on the account card",
                        onClick: function () {
                          copyAccountLogin("pass");
                        },
                      },
                      "Copy PW"
                    )
                  : null
              )
            : null,
          hasNotes && !accountHasCreds
            ? h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title: "Copy this entry's notes to the clipboard",
                  onClick: function () {
                    copyEntryNotes(entry);
                  },
                },
                "Copy"
              )
            : null,
          h(
            Button,
            {
              variant: hasNotes ? "secondary" : "link",
              size: "sm",
              className: "sm-small" + (hasNotes ? "" : " p-0"),
              title: hasNotes
                ? "Show or edit this entry's notes"
                : "Add notes (logins, renewal info\u2026) to this entry",
              onClick: function () {
                toggleNotesEditor(entry.box_id);
              },
            },
            notesOpen[String(entry.box_id)] ? "Close notes" : hasNotes ? "Notes \u2022" : "Notes"
          ),
          h(
            Button,
            {
              variant: "link",
              size: "sm",
              className: "sm-small text-danger p-0",
              title: "Purge this studio's local content and remove it from this account",
              onClick: function () {
                openPurge({ kind: "entry", entry: entry, boxId: entry.box_id, name: entry.name });
              },
            },
            "Purge"
          ),
          h(
            Button,
            confirmRemove[String(entry.box_id)]
              ? {
                  variant: "danger",
                  size: "sm",
                  className: "sm-small",
                  title: "Really remove " + (entry.name || "this entry") + " from this account",
                  onClick: function () {
                    onRemoveEntry(account.id, entry.box_id);
                  },
                }
              : {
                  variant: "link",
                  size: "sm",
                  className: "sm-small text-danger p-0",
                  title: "Remove from this account (asks to confirm)",
                  onClick: function () {
                    setEntryConfirm(entry.box_id, true);
                  },
                },
            confirmRemove[String(entry.box_id)] ? "Confirm remove" : "Remove"
          ),
          confirmRemove[String(entry.box_id)]
            ? h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  onClick: function () {
                    setEntryConfirm(entry.box_id, false);
                  },
                },
                "Cancel"
              )
            : null
        ),
        purgeTargetMatchesEntry(entry) ? purgeBox() : null,
        notesOpen[String(entry.box_id)]
          ? h(EntryNotes, {
              entry: entry,
              onSave: function (value) {
                onPatchEntry(account.id, entry.box_id, { notes: value });
              },
            })
          : null,
        expiryOpen[String(entry.box_id)]
          ? h(
              "div",
              { className: "sm-entry-expiry" },
              h(
                ButtonGroup,
                { size: "sm" },
                h(
                  Button,
                  {
                    variant: ownExpiry ? "secondary" : "primary",
                    size: "sm",
                    className: "sm-small",
                    title: "Use the account's expiry",
                    onClick: function () {
                      onPatchEntry(account.id, entry.box_id, { expires_at: null });
                    },
                  },
                  "Follow account"
                ),
                h(
                  Button,
                  {
                    variant: ownLifetime ? "primary" : "secondary",
                    size: "sm",
                    className: "sm-small",
                    title: "This entry never expires",
                    onClick: function () {
                      onPatchEntry(account.id, entry.box_id, { expires_at: "lifetime" });
                    },
                  },
                  "Lifetime"
                ),
                h(
                  Button,
                  {
                    variant: ownDate ? "primary" : "secondary",
                    size: "sm",
                    className: "sm-small",
                    title: "This entry expires on a date",
                    onClick: function () {
                      if (!ownDate) {
                        onPatchEntry(account.id, entry.box_id, { expires_at: expiryFromNow(1) });
                      }
                    },
                  },
                  "Until date"
                )
              ),
              ownDate
                ? h(Form.Control, {
                    type: "date",
                    className: "sm-small",
                    style: { maxWidth: "10.5rem" },
                    value: String(entry.expires_at),
                    onChange: function (event) {
                      onPatchEntry(account.id, entry.box_id, { expires_at: event.target.value || null });
                    },
                  })
                : null,
              h(
                "span",
                { className: "sm-small sm-muted" },
                ownExpiry ? "Own expiry for this entry" : "Following the account's expiry"
              )
            )
          : null,
        isNetwork && !entry.via_member && addOpen[String(entry.box_id)]
          ? h(AddSubSitePanel, {
              entry: entry,
              boxInfo: boxInfo,
              existingChildIds: childIdMap,
              onAdd: function (studio) {
                if (onAddSubSite) {
                  onAddSubSite(account.id, entry, studio);
                }
              },
              onAddSite: function (studio, asNetwork) {
                addAccountSite(studio, asNetwork);
              },
            })
          : null,
        isNetwork && children.length && (offNames.length || isOpen)
          ? h(
              "div",
              { className: "sm-entry-children" },
              offNames.length
                ? h(
                    "div",
                    { className: "sm-off-line" },
                    h("b", null, "Off: "),
                    offNames.slice(0, 4).join(", ") + (offNames.length > 4 ? " +" + (offNames.length - 4) + " more" : "")
                  )
                : null,
              isOpen
                ? h(
                    Fragment,
                    null,
                    h(
                      "div",
                      { className: "sm-child-toolbar" },
                      h(Form.Control, {
                        type: "text",
                        className: "sm-small",
                        style: { maxWidth: "14rem" },
                        placeholder: "Filter sub-studios\u2026",
                        value: entryFilter(entry.box_id),
                        onChange: function (event) {
                          setEntryFilter(entry.box_id, event.target.value);
                        },
                      }),
                      h(
                        Button,
                        {
                          variant: "secondary",
                          size: "sm",
                          className: "sm-small",
                          disabled: !onSetChildren,
                          onClick: function () {
                            if (onSetChildren) {
                              onSetChildren(account.id, entry, true);
                            }
                          },
                        },
                        "All"
                      ),
                      h(
                        Button,
                        {
                          variant: "secondary",
                          size: "sm",
                          className: "sm-small",
                          disabled: !onSetChildren,
                          onClick: function () {
                            if (onSetChildren) {
                              onSetChildren(account.id, entry, false);
                            }
                          },
                        },
                        "None"
                      )
                    ),
                    h(
                      "div",
                      { className: "sm-child-grid" },
                      childRows.length ? childRows : h("div", { className: "sm-small sm-muted" }, "No matches")
                    )
                  )
                : null
            )
          : null
      );
    });

    return h(
      "div",
      { className: "sm-account" + (collapsed ? " sm-account-collapsed" : "") },
      h(
        "div",
        { className: "sm-account-header" },
        h(Form.Control, {
          type: "text",
          className: "sm-account-name-input",
          value: account.name || "",
          placeholder: "Account name (e.g. the studio or bundle)",
          onChange: function (event) {
            onPatch(account.id, { name: event.target.value });
          },
        }),
        collapsed
          ? h(
              "span",
              {
                className: "sm-small sm-muted sm-account-summary",
                title: "Shown while collapsed - expand the account to edit it",
              },
              statusLabel(status) +
                " \u00b7 " +
                visibleEntries.length +
                (visibleEntries.length === 1 ? " site" : " sites")
            )
          : null,
        h(Form.Check, {
          type: "switch",
          id: "sm-account-" + account.id,
          label: "Enabled",
          checked: account.enabled !== false,
          onChange: function (event) {
            onPatch(account.id, { enabled: event.target.checked });
          },
        }),
        h("span", { className: "sm-grow" }),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small sm-account-collapse-btn",
            title: collapsed
              ? "Expand this account - its settings and studio list are unchanged"
              : "Collapse this account to its header row",
            "aria-expanded": collapsed ? "false" : "true",
            onClick: function () {
              if (onToggleCollapse) {
                onToggleCollapse(!collapsed);
              }
            },
          },
          collapsed ? "Expand" : "Collapse"
        ),
        credsOpen
          ? h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "sm-small",
                title: "Hide the login fields",
                onClick: function () {
                  setCredsOpen(false);
                },
              },
              "Close"
            )
          : accountHasCreds
          ? h(
              Fragment,
              null,
              accountUserId
                ? h(
                    Button,
                    {
                      variant: "secondary",
                      size: "sm",
                      className: "sm-small",
                      title: "Copy the user id to the clipboard",
                      onClick: function () {
                        copyAccountLogin("user");
                      },
                    },
                    "Copy user ID"
                  )
                : null,
              accountPassword
                ? h(
                    Button,
                    {
                      variant: "secondary",
                      size: "sm",
                      className: "sm-small",
                      title: "Copy the password to the clipboard - it stays hidden on screen",
                      onClick: function () {
                        copyAccountLogin("pass");
                      },
                    },
                    "Copy password"
                  )
                : null,
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small sm-creds-btn",
                  title: "Edit the login - change the user id or password",
                  onClick: function () {
                    setCredsOpen(true);
                  },
                },
                "Edit"
              )
            )
          : h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "sm-small sm-creds-btn",
                title: "Add the subscription's login - the member-area user id and password",
                onClick: function () {
                  setCredsOpen(true);
                },
              },
              "Set credentials"
            ),
        removeDisabled.open
          ? h(
              Fragment,
              null,
              h(
                Button,
                {
                  variant: "danger",
                  size: "sm",
                  className: "sm-small",
                  disabled: removeDisabled.busy || !removeDisabled.scenes,
                  title: "Delete the fileless scenes of this account's disabled studios - local files are never touched",
                  onClick: function () {
                    confirmRemoveDisabled();
                  },
                },
                removeDisabled.counting
                  ? "Counting…"
                  : removeDisabled.busy
                  ? "Removing…"
                  : removeDisabled.scenes
                  ? "Remove " + removeDisabled.scenes + " scene(s)"
                  : "Nothing to remove"
              ),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "ml-2",
                  onClick: function () {
                    resetRemoveDisabled();
                  },
                },
                "Cancel"
              )
            )
          : h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "sm-small",
                title: "Delete the fileless scenes of this account's disabled studios (unchecked sub-studios, disabled entries) - local files are never touched. Asks to confirm.",
                onClick: function () {
                  openRemoveDisabled();
                },
              },
              "Remove disabled content"
            ),
        confirmDelete
          ? h(
              Fragment,
              null,
              h(
                Button,
                {
                  variant: "danger",
                  size: "sm",
                  title: "Really delete this account and everything in it",
                  onClick: function () {
                    onRemove(account.id);
                  },
                },
                "Confirm delete"
              ),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "ml-2",
                  onClick: function () {
                    setConfirmDelete(false);
                  },
                },
                "Cancel"
              )
            )
          : h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                title: "Remove this account (asks to confirm)",
                onClick: function () {
                  setConfirmDelete(true);
                },
              },
              "Delete account"
            )
      ),
      credsOpen ? h(CredsPanel, { account: account, onPatch: onPatch }) : null,
      h(
        "div",
        { className: "sm-account-lifecycle" },
        h("span", { className: statusChipClass(status.status), title: "Derived from the expiry date" }, statusLabel(status)),
        h(
          ButtonGroup,
          { size: "sm" },
          h(
            Button,
            {
              variant: hasDate ? "secondary" : "primary",
              size: "sm",
              className: "sm-small",
              title: "This subscription never expires",
              onClick: function () {
                onPatch(account.id, { expires_at: null });
              },
            },
            "Lifetime"
          ),
          h(
            Button,
            {
              variant: hasDate ? "primary" : "secondary",
              size: "sm",
              className: "sm-small",
              title: "Expires on a date",
              onClick: function () {
                if (!hasDate) {
                  onPatch(account.id, { expires_at: expiryFromNow(1) });
                }
              },
            },
            "Until date"
          )
        ),
        hasDate
          ? h(Form.Control, {
              type: "date",
              className: "sm-small",
              style: { maxWidth: "10.5rem" },
              value: status.expires_at,
              onChange: function (event) {
                onPatch(account.id, { expires_at: event.target.value || null });
              },
            })
          : null,
        hasDate
          ? h(
              ButtonGroup,
              { size: "sm" },
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title: "Set the expiry to one month from today",
                  onClick: function () {
                    onPatch(account.id, { expires_at: expiryFromNow(1) });
                  },
                },
                "+1m"
              ),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title: "Set the expiry to three months from today",
                  onClick: function () {
                    onPatch(account.id, { expires_at: expiryFromNow(3) });
                  },
                },
                "+3m"
              ),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title: "Set the expiry to one year from today",
                  onClick: function () {
                    onPatch(account.id, { expires_at: expiryFromNow(12) });
                  },
                },
                "+1y"
              )
            )
          : null,
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "14rem" },
          placeholder: "Renew link (optional)",
          title: "Opened by the locked badge/overlay when this subscription has expired. Defaults to the scene's own URL.",
          value: account.renew_url || "",
          onChange: function (event) {
            onPatch(account.id, { renew_url: event.target.value });
          },
        }),
        hasDate
          ? h(Form.Control, {
              type: "number",
              min: 0,
              className: "sm-small",
              style: { maxWidth: "5.5rem" },
              title: "Warn this many days before the subscription expires (amber chip + nav dot)",
              value: account.remind_days != null ? account.remind_days : DEFAULT_REMIND_DAYS,
              onChange: function (event) {
                onPatch(account.id, { remind_days: toInt(event.target.value, DEFAULT_REMIND_DAYS) });
              },
            })
          : null
      ),
      h(
        "div",
        { className: "sm-account-lifecycle" },
        h(
          Button,
          {
            variant: memberOpen ? "primary" : "secondary",
            size: "sm",
            className: "sm-small",
            title: memberOpen
              ? "Hide the member routing settings"
              : memberRoutingOn
              ? "Member routing is on - click to edit the member-area host and search URL"
              : "Route watch links through the subscription's member area for sites flagged 'via member'",
            onClick: function () {
              setMemberOpen(!memberOpen);
            },
          },
          memberOpen ? "\u25be Hide member routing" : "\u25b8 Edit member routing"
        ),
        memberOpen
          ? null
          : memberRoutingOn
          ? h(
              "span",
              {
                className: "sm-small sm-collapse-hint",
                title:
                  (memberHost
                    ? "Watch links for sites flagged 'via member' open on " + memberHost
                    : "A custom member search URL is set") +
                  (viaMemberCount
                    ? " - " + viaMemberCount + " site(s) flagged 'via member'"
                    : " - no sites flagged 'via member' yet"),
              },
              memberHost ? "via " + memberHost : "custom search URL set"
            )
          : h("span", { className: "sm-small sm-muted" }, "not set - watch links open the public site")
      ),
      memberOpen
        ? h(
            "div",
            { className: "sm-account-lifecycle" },
            h(
              "span",
              {
                className: "sm-small sm-muted",
                title:
                  "Sites flagged 'via member' open their Watch links on this host - the member area of the bundle they are included in",
              },
              "Member area host"
            ),
            h(Form.Control, {
              type: "text",
              className: "sm-small",
              style: { maxWidth: "18rem" },
              placeholder: "e.g. members.example.com",
              value: account.member_host || "",
              onChange: function (event) {
                onPatch(account.id, { member_host: event.target.value });
              },
            }),
            h(
              "span",
              {
                className: "sm-small sm-muted",
                title:
                  "Optional - overrides the default member-site search link (<Member area host>/searchvideos?q={query}) shown in repair boxes for scenes with nothing to suggest. {query} becomes the scene title (URL-encoded).",
              },
              "Member search URL"
            ),
            h(Form.Control, {
              type: "text",
              className: "sm-small",
              style: { maxWidth: "26rem" },
              placeholder: "defaults to <member host>/searchvideos?q={query}",
              value: account.search_url || "",
              onChange: function (event) {
                onPatch(account.id, { search_url: event.target.value });
              },
            })
          )
        : null,
      h(
        "div",
        { className: "sm-account-lifecycle" },
        h(
          Button,
          {
            variant: studioLinkOpen ? "primary" : "secondary",
            size: "sm",
            className: "sm-small",
            title: studioLinkOpen
              ? "Hide the studio page link settings"
              : studioUrlTemplate
              ? "Studio page links are on - click to edit the URL template"
              : "Add a link to each studio's page on this account's site, in its URLs list in Stash",
            onClick: function () {
              setStudioLinkOpen(!studioLinkOpen);
            },
          },
          studioLinkOpen ? "\u25be Hide studio page link" : "\u25b8 Edit studio page link"
        ),
        studioLinkOpen
          ? null
          : studioUrlTemplate
          ? h(
              "span",
              {
                className: "sm-small sm-collapse-hint",
                title:
                  "Added to the URLs of every studio this account covers (a network's sub-studios included) by the next sync. Override a single sub-studio with its 'link' button. " +
                  studioUrlTemplate,
              },
              studioUrlTemplate
            )
          : h("span", { className: "sm-small sm-muted" }, "not set - studio pages keep their StashDB links")
      ),
      studioLinkOpen
        ? h(
            "div",
            { className: "sm-account-lifecycle" },
            h(
              "span",
              {
                className: "sm-small sm-muted",
                title:
                  "Added to the URLs list of every studio this account covers (a network's sub-studios included) by the next sync. {name} becomes the studio name; {slug} the name without spaces or punctuation, the sub-site slug form (e.g. https://adultprime.com/studios/videos?website={slug}).",
              },
              "Studio page URL"
            ),
            h(Form.Control, {
              type: "text",
              className: "sm-small",
              style: { maxWidth: "34rem" },
              placeholder: "e.g. https://example.com/studios/videos?website={slug}",
              value: account.studio_url_template || "",
              onChange: function (event) {
                onPatch(account.id, { studio_url_template: event.target.value });
              },
            })
          )
        : null,
      status.status === "expired" ? h(RenewPanel, { account: account, boxInfo: boxInfo, status: status }) : null,
      h("div", { className: "sm-entries" }, rows.length ? rows : h("div", { className: "sm-muted sm-small" }, "No studios yet - add one below.")),
      h(AddStudioSection, { account: account, boxInfo: boxInfo, onAdd: function (entry) { onAddEntry(account.id, entry); } })
    );
  }

  /* ------------------------------------------------- coverage / reports -- */

  function parseCoverageReport(raw) {
    if (typeof raw === "string" && raw.trim()) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  function formatPercent(local, subscribed) {
    if (!subscribed) {
      return "n/a";
    }
    return Math.round((100 * local) / subscribed) + "%";
  }

  /* One-decimal percentage for small shares (2.5%, 1.2%, 0%). */
  function formatPercentDecimal(value, total) {
    if (!total) {
      return "n/a";
    }
    var pct = Math.round((1000 * value) / total) / 10;
    return pct.toFixed(1).replace(/\.0$/, "") + "%";
  }

  /* Scrolls the manager page to the Setup & sync panel (same page). */
  function scrollToSetup() {
    var element = document.getElementById("sm-setup");
    if (element && element.scrollIntoView) {
      element.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function coverageStudioLabel(studio) {
    var label = studio.name || "Unknown studio";
    if (studio.kind === "network" && studio.child_count) {
      label += " (" + studio.child_count + " sub-studio" + (studio.child_count === 1 ? "" : "s") + ")";
    }
    return label;
  }

  /* Link to the studio's scenes list (falls back to the studio page). */
  function studioScenesUrl(studio) {
    if (NavUtils && typeof NavUtils.makeStudioScenesUrl === "function") {
      return NavUtils.makeStudioScenesUrl({ id: studio.id, name: studio.name });
    }
    return "/studios/" + studio.id;
  }

  /* Explains why imported scenes can be fewer than the StashDB catalog. */
  function importSyncHint(studio, settings) {
    var reasons = [];
    var limit = toInt(settings && settings.max_scenes_per_studio, DEFAULT_MAX_SCENES);
    var imported = studio.imported_total != null ? studio.imported_total : studio.subscribed;
    var behind = (imported || 0) < (studio.box_scene_count || 0);
    if (behind && limit > 0) {
      reasons.push('"Max scenes per studio per sync" is ' + limit + " (0 = no limit)");
    }
    if (behind && settings && settings.only_after) {
      reasons.push('the "Only scenes released after" filter (' + settings.only_after + ")");
    }
    var hint =
      studio.name + ": StashDB lists " + formatCount(studio.box_scene_count) + " scene(s); " +
      formatCount(imported) + " imported.";
    if (behind) {
      hint += reasons.length
        ? " Not all imported yet - likely " + reasons.join(" or ") + ". Adjust it in \"Setup & sync\" and re-run the sync."
        : " Not all imported yet - re-run the sync to catch up.";
    }
    return hint;
  }

  function csvCell(value) {
    var text = value == null ? "" : String(value);
    if (/[",\n]/.test(text)) {
      return '"' + text.replace(/"/g, '""') + '"';
    }
    return text;
  }

  function downloadTextFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime || "text/plain" });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  /* Clipboard copy that also works on plain-HTTP Stash instances, where
     navigator.clipboard is unavailable (it needs a secure context). */
  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.top = "-1000px";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      var copied = false;
      try {
        copied = document.execCommand("copy");
      } catch (e) {
        copied = false;
      }
      document.body.removeChild(textarea);
      if (copied) {
        resolve();
      } else {
        reject(new Error("clipboard unavailable"));
      }
    });
  }

  /* Filename-safe slug: anything non-alphanumeric becomes an underscore. */
  function fileSlug(text) {
    var slug = String(text || "")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (slug.length > 60) {
      slug = slug.slice(0, 60).replace(/_+$/g, "");
    }
    return slug || "export";
  }

  /* Page through the Subscribed tag and keep the scenes without files. */
  function collectMissingScenes(tagId, onProgress) {
    var rows = [];
    var subscribed = 0;
    function fetchPage(page) {
      return getClient()
        .query({ query: SUBSCRIBED_SCENES_DOC, variables: { tagId: tagId, page: page }, fetchPolicy: "network-only" })
        .then(function (result) {
          var block = (result.data && result.data.findScenes) || {};
          var scenes = block.scenes || [];
          subscribed = block.count || subscribed;
          scenes.forEach(function (scene) {
            if (!(scene.files && scene.files.length)) {
              rows.push(scene);
            }
          });
          if (onProgress) {
            onProgress(rows.length, subscribed);
          }
          if (scenes.length && page * 500 < (block.count || 0)) {
            return fetchPage(page + 1);
          }
          return { rows: rows, subscribed: subscribed };
        });
    }
    return fetchPage(1);
  }

  function buildMissingExportRows(scenes, shared) {
    var rows = scenes.map(function (scene) {
      var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : null;
      var accountNames = [];
      if (shared && shared.studioMap && studioId && shared.studioMap[studioId]) {
        shared.studioMap[studioId].forEach(function (mapped) {
          /* Studio map values are {account, box} refs; older maps hold ids. */
          var accountId = mapped && typeof mapped === "object" ? mapped.account : mapped;
          var account = (shared.state.accounts || []).find(function (candidate) {
            return candidate.id === accountId;
          });
          if (account && accountNames.indexOf(account.name) === -1) {
            accountNames.push(account.name);
          }
        });
      }
      var info = sceneAccessInfo(scene, shared);
      var urls = siteUrls(scene.urls);
      var link = sceneLinkState(scene, shared);
      return {
        scene_id: String(scene.id),
        title: scene.title || "",
        studio: (scene.studio && scene.studio.name) || "",
        studio_id: studioId,
        accounts: accountNames,
        access: info && info.status.status === "expired" ? "expired" : "active",
        link_state: link.state,
        expires_at: info ? info.status.expires_at : null,
        days_left: info ? info.status.days_left : null,
        date: scene.date || null,
        play_count: scene.play_count || 0,
        urls: urls,
        stream_url: urls[0] || null,
      };
    });
    rows.sort(function (a, b) {
      var aExpired = a.access === "expired" ? 0 : 1;
      var bExpired = b.access === "expired" ? 0 : 1;
      if (aExpired !== bExpired) {
        return aExpired - bExpired;
      }
      var aDays = a.days_left != null ? a.days_left : aExpired === 0 ? 0 : 1e6;
      var bDays = b.days_left != null ? b.days_left : bExpired === 0 ? 0 : 1e6;
      if (aExpired === 0) {
        if (aDays !== bDays) {
          return bDays - aDays; /* most recently expired first */
        }
      } else if (aDays !== bDays) {
        return aDays - bDays; /* soonest expiry first */
      }
      if ((b.play_count || 0) !== (a.play_count || 0)) {
        return (b.play_count || 0) - (a.play_count || 0);
      }
      return String(a.title).localeCompare(String(b.title));
    });
    return rows;
  }

  function missingRowsToCsv(rows) {
    var header = [
      "scene_id",
      "title",
      "studio",
      "account",
      "access",
      "link_state",
      "expires_at",
      "days_left",
      "release_date",
      "play_count",
      "stream_url",
      "urls",
    ];
    var lines = [header.join(",")];
    rows.forEach(function (row) {
      lines.push(
        [
          csvCell(row.scene_id),
          csvCell(row.title),
          csvCell(row.studio),
          csvCell(row.accounts.join("; ")),
          csvCell(row.access),
          csvCell(row.link_state || ""),
          csvCell(row.expires_at || ""),
          csvCell(row.days_left != null ? row.days_left : ""),
          csvCell(row.date || ""),
          csvCell(row.play_count),
          csvCell(row.stream_url || ""),
          csvCell(row.urls.join(" ")),
        ].join(",")
      );
    });
    return lines.join("\n") + "\n";
  }

  /* Link check: the "Off-site links" and "No link" groups. Counts come from
     the coverage summary; scene lists are fetched live via the tag; repair
     writes the new URL back to the scene. */
  function LinkCheckGroups(props) {
    var settings = props.settings;
    var shared = props.shared;
    var report = props.report;
    var boxInfo = props.boxInfo || null;
    var onSceneDropped = props.onSceneDropped || null;
    var Toast = api.hooks.useToast();
    var history = Router.useHistory();

    /* The manual link check: no automatic crawl. A button queues the task
       for one studio or the next batch; the page polls the plugin settings
       for the result (the task runs server-side because Stash's CSP blocks
       the browser from reaching the studios). */
    var linkReportState = useState(null);
    var linkReportOverride = linkReportState[0];
    var setLinkReportOverride = linkReportState[1];
    var linkReport = linkReportOverride || parseJsonMap(settings.link_check_report);
    var linkBusyState = useState(false);
    var linkBusy = linkBusyState[0];
    var setLinkBusy = linkBusyState[1];
    var linkQueuedState = useState(0);
    var linkQueuedAt = linkQueuedState[0];
    var setLinkQueuedAt = linkQueuedState[1];
    var linkReloadState = useState(0);
    var linkReloadTick = linkReloadState[0];
    var setLinkReloadTick = linkReloadState[1];
    var linkBatch = settingsLinkCheckBatch(settings);
    var linkResultsByScene = {};
    parseJsonList(linkReport.results).forEach(function (row) {
      if (row && row.scene_id != null) {
        linkResultsByScene[String(row.scene_id)] = row;
      }
      ((row && row.scene_ids) || []).forEach(function (sceneId) {
        if (sceneId != null) {
          linkResultsByScene[String(sceneId)] = row;
        }
      });
    });

    useEffect(function () {
      if (!linkQueuedAt) {
        return undefined;
      }
      var cancelled = false;
      var timer = null;
      var attempts = 0;
      function poll() {
        if (cancelled) {
          return;
        }
        if (attempts >= 80) {
          setLinkBusy(false);
          setLinkQueuedAt(0);
          Toast.error("The link check is taking longer than expected - check Settings \u2192 Tasks \u2192 Logs.");
          return;
        }
        attempts += 1;
        readConfiguration()
          .then(function (configuration) {
            if (cancelled) {
              return;
            }
            var report = parseJsonMap(extractSettings(configuration).link_check_report);
            var ranAt = Date.parse(report.ran_at || "");
            if (ranAt && ranAt >= linkQueuedAt - 2000) {
              setLinkReportOverride(report);
              setLinkBusy(false);
              setLinkQueuedAt(0);
              setLinkReloadTick(function (count) {
                return count + 1;
              });
              return;
            }
            timer = window.setTimeout(poll, 3000);
          })
          .catch(function () {
            timer = window.setTimeout(poll, 4000);
          });
      }
      timer = window.setTimeout(poll, 2000);
      return function () {
        cancelled = true;
        if (timer) {
          window.clearTimeout(timer);
        }
      };
    }, [linkQueuedAt]);

    function runLinkCheck(args) {
      if (linkBusy) {
        return;
      }
      setLinkBusy(true);
      setLinkQueuedAt(Date.now());
      runPluginTask(TASK_LINKS, args || {})
        .then(function (result) {
          var jobId = result && result.data ? result.data.runPluginTask : null;
          Toast.success(
            "Link check queued" +
              (jobId ? " (" + jobId + ")" : "") +
              " - results appear here when the task finishes."
          );
        })
        .catch(function (err) {
          setLinkBusy(false);
          setLinkQueuedAt(0);
          Toast.error("Could not queue the link check: " + (err && err.message ? err.message : err));
        });
    }

    function linkCheckSummary() {
      var ranAt = String(linkReport.ran_at || "");
      if (!ranAt) {
        return "No link check yet. Manual only - checks a small paced batch of the scene's actual watch/member link (cached, no cookies).";
      }
      var bits = [];
      if (linkReport.checked != null) {
        bits.push(
          "last check: " +
            formatCount(linkReport.checked) +
            " checked" +
            (linkReport.member_checked != null
              ? " (" + formatCount(linkReport.member_checked) + " member link" + (linkReport.member_checked === 1 ? "" : "s") + ")"
              : "") +
            ", " +
            formatCount(linkReport.alive || 0) +
            " alive, " +
            formatCount(linkReport.dead || 0) +
            " dead, " +
            formatCount(linkReport.restricted || 0) +
            " login wall" +
            ((linkReport.restricted || 0) === 1 ? "" : "s") +
            ", " +
            formatCount(linkReport.unknown || 0) +
            " unverified"
        );
      }
      if (linkReport.remaining) {
        bits.push(formatCount(linkReport.remaining) + " due for a later batch");
      }
      if (linkReport.cooldown_skipped) {
        bits.push(formatCount(linkReport.cooldown_skipped) + " on a cooled-down host");
      }
      if ((linkReport.rate_limited_hosts || []).length) {
        bits.push("paused host(s): " + linkReport.rate_limited_hosts.join(", "));
      }
      bits.push(ranAt.slice(0, 16).replace("T", " ") + " UTC");
      return bits.join(" \u00b7 ");
    }

    function linkCheckChipForRow(row) {
      if (!row) {
        return null;
      }
      var status = String(row.status || "");
      var prefix = row.member ? "member " : "";
      var label = row.member ? "Member link check" : "Link check";
      var when = String(row.checked_at || "").slice(0, 16).replace("T", " ");
      var urlNote = row.url ? " - " + row.url : "";
      if (status === "dead") {
        return h(
          "span",
          {
            className: "sm-host-chip sm-chip-dead",
            title:
              label +
              " " +
              when +
              " - HTTP " +
              (row.http != null ? row.http : "?") +
              " (" +
              (row.detail || "dead") +
              ")" +
              urlNote,
          },
          prefix + "dead " + (row.http != null ? row.http : "")
        );
      }
      if (status === "restricted") {
        return h(
          "span",
          {
            className: "sm-host-chip",
            title: label + " " + when + " - login wall, the page may exist behind it: " + (row.detail || "") + urlNote,
          },
          prefix + "login wall"
        );
      }
      if (status === "alive") {
        return h(
          "span",
          {
            className: "sm-host-chip",
            title: label + " " + when + " - returned HTTP " + (row.http || "200") + urlNote,
          },
          prefix + "alive"
        );
      }
      return h(
        "span",
        {
          className: "sm-host-chip",
          title: label + " " + when + " - could not verify: " + (row.detail || "no answer") + urlNote,
        },
        prefix + "unverified"
      );
    }

    function linkCheckChip(scene) {
      var row = scene && scene.id != null ? linkResultsByScene[String(scene.id)] : null;
      return row ? linkCheckChipForRow(row) : null;
    }

    /* The last run's non-alive results, straight from the stored report -
       an easy shortlist of member links that failed or need a human look. */
    function linkCheckIssuesBlock() {
      var rows = parseJsonList(linkReport.results).filter(function (row) {
        return row && row.status && row.status !== "alive";
      });
      if (!rows.length) {
        return null;
      }
      return h(
        "div",
        { className: "sm-linkcheck-issues", key: "linkcheck-issues" },
        h(
          "div",
          { className: "sm-linkcheck-head sm-linkcheck-issues-head" },
          h("span", { className: "name" }, "Link check issues"),
          h("span", { className: "num" }, formatCount(rows.length) + (rows.length === 1 ? " scene" : " scenes")),
          h(
            "span",
            { className: "sm-small sm-muted" },
            "last check - login walls are unverified, not proven dead"
          )
        ),
        rows.map(function (row, index) {
          var sceneId = row.scene_id != null ? String(row.scene_id) : "";
          var url = String(row.url || "");
          return h(
            "div",
            { key: "link-issue-" + sceneId + "-" + index, className: "sm-linkcheck-scene" },
            sceneId
              ? h(
                  "a",
                  {
                    className: "t sm-linkcheck-title-link",
                    href: window.location.origin + "/scenes/" + sceneId,
                    target: "_blank",
                    rel: "noopener noreferrer",
                  },
                  row.title || "Scene " + sceneId
                )
              : h("span", { className: "t" }, row.title || "Scene"),
            row.member ? h("span", { className: "sm-flag-chip" }, "member link") : null,
            row.host ? h("span", { className: "sm-host-chip" }, row.host) : null,
            linkCheckChipForRow(row),
            url
              ? h(
                  "a",
                  {
                    className: "sm-linkcheck-open",
                    href: url,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "Open the checked link in a new tab",
                  },
                  "Link \u2197"
                )
              : null
          );
        })
      );
    }

    function dropFromDeadList(sceneId) {
      setLiveScenes(function (prev) {
        if (!prev || !prev.dead) {
          return prev;
        }
        var wanted = String(sceneId);
        return Object.assign({}, prev, {
          dead: prev.dead.filter(function (row) {
            return String(row && row.id) !== wanted;
          }),
        });
      });
    }

    var totals = (report && report.totals) || {};
    var hasData = totals.offsite != null || totals.no_link != null;
    var offsiteTag = useTagByName(settingsOffsiteTagName(settings));
    var nolinkTag = useTagByName(settingsNoLinkTagName(settings));
    var deadTag = useTagByName(settingsDeadLinkTagName(settings), String(linkReport.ran_at || ""));

    /* The panel's counts come live from the two tag groups (the same scenes
       the rows expand to), so repaired or re-tagged scenes drop off without
       waiting for a coverage recompute. The stored report only seeds the
       panel until the lists arrive - or if the fetch fails. */
    var liveScenesState = useState(null);
    var liveScenes = liveScenesState[0];
    var setLiveScenes = liveScenesState[1];
    var offsiteTagId = offsiteTag && offsiteTag.id != null ? String(offsiteTag.id) : "";
    var nolinkTagId = nolinkTag && nolinkTag.id != null ? String(nolinkTag.id) : "";
    var deadTagId = deadTag && deadTag.id != null ? String(deadTag.id) : "";
    useEffect(function () {
      if (!offsiteTagId && !nolinkTagId && !deadTagId) {
        return undefined;
      }
      var cancelled = false;
      function fetchTag(tagId) {
        if (!tagId) {
          return Promise.resolve(null);
        }
        var rows = [];
        function fetchPage(page) {
          return getClient()
            .query({
              query: TAG_SCENES_DOC,
              variables: { tagId: tagId, page: page },
              fetchPolicy: "network-only",
            })
            .then(function (result) {
              var block = (result.data && result.data.findScenes) || {};
              var scenes = block.scenes || [];
              rows = rows.concat(scenes);
              if (scenes.length && page * 500 < (block.count || 0)) {
                return fetchPage(page + 1);
              }
              return rows;
            });
        }
        return fetchPage(1).catch(function () {
          return null;
        });
      }
      Promise.all([fetchTag(offsiteTagId), fetchTag(nolinkTagId), fetchTag(deadTagId)]).then(function (results) {
        if (!cancelled) {
          setLiveScenes({ offsite: results[0], nolink: results[1], dead: results[2] });
        }
      });
      return function () {
        cancelled = true;
      };
    }, [offsiteTagId, nolinkTagId, deadTagId, linkReloadTick]);

    /* Per-studio counts from the live lists: direct scenes per studio
       (off-site split into archived/external, with hosts). Network rows
       roll their sub-studios up at read time, like the report's rows. */
    var liveCounts = null;
    if (liveScenes) {
      liveCounts = { offsite: null, nolink: null, dead: null, totals: {} };
      if (liveScenes.offsite) {
        liveCounts.offsite = {};
        liveCounts.totals.offsite = { total: 0, archived: 0, external: 0 };
        liveScenes.offsite.forEach(function (scene) {
          if (!scene) {
            return;
          }
          var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
          var record = liveCounts.offsite[studioId];
          if (!record) {
            record = liveCounts.offsite[studioId] = { total: 0, archived: 0, external: 0, hosts: {} };
          }
          var site = siteUrls(sceneUrls(scene));
          var host = site.length ? hostOfUrl(site[0]) : "";
          var archived = host === "web.archive.org";
          record.total += 1;
          if (archived) {
            record.archived += 1;
          } else {
            record.external += 1;
          }
          if (host) {
            record.hosts[host] = (record.hosts[host] || 0) + 1;
          }
          liveCounts.totals.offsite.total += 1;
          if (archived) {
            liveCounts.totals.offsite.archived += 1;
          } else {
            liveCounts.totals.offsite.external += 1;
          }
        });
      }
      if (liveScenes.nolink) {
        liveCounts.nolink = {};
        liveCounts.totals.nolink = { total: 0 };
        liveScenes.nolink.forEach(function (scene) {
          if (!scene) {
            return;
          }
          var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
          var record = liveCounts.nolink[studioId];
          if (!record) {
            record = liveCounts.nolink[studioId] = { total: 0 };
          }
          record.total += 1;
          liveCounts.totals.nolink.total += 1;
        });
      }
      if (liveScenes.dead) {
        liveCounts.dead = {};
        liveCounts.totals.dead = { total: 0 };
        liveScenes.dead.forEach(function (scene) {
          if (!scene) {
            return;
          }
          var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : "";
          var record = liveCounts.dead[studioId];
          if (!record) {
            record = liveCounts.dead[studioId] = { total: 0 };
          }
          record.total += 1;
          liveCounts.totals.dead.total += 1;
        });
      }
    }

    /* A studio's raw count from the live lists: its own scenes plus, for a
       network row, its sub-studios' - mirroring the report's rollup. Null
       when the list is unavailable, so the report value is used instead. */
    function liveRawCount(kind, studio) {
      if (!liveCounts) {
        return null;
      }
      var bucket =
        kind === "offsite" ? liveCounts.offsite : kind === "dead" ? liveCounts.dead : liveCounts.nolink;
      if (!bucket) {
        return null;
      }
      var total = 0;
      var own = bucket[String(studio.id)];
      if (own) {
        total += own.total;
      }
      ((report && report.studios) || []).forEach(function (child) {
        if (child && child.group_id != null && String(child.group_id) === String(studio.id)) {
          var childRecord = bucket[String(child.id)];
          if (childRecord) {
            total += childRecord.total;
          }
        }
      });
      return total;
    }

    /* The same rollup for the off-site host chips. */
    function liveOffsiteHosts(studio) {
      var merged = {};
      function add(record) {
        if (!record) {
          return;
        }
        Object.keys(record.hosts || {}).forEach(function (host) {
          merged[host] = (merged[host] || 0) + record.hosts[host];
        });
      }
      add(liveCounts.offsite[String(studio.id)]);
      ((report && report.studios) || []).forEach(function (child) {
        if (child && child.group_id != null && String(child.group_id) === String(studio.id)) {
          add(liveCounts.offsite[String(child.id)]);
        }
      });
      return merged;
    }

    /* The header's totals: live when the lists loaded, else the report's. */
    function shownTotal(field) {
      if (liveCounts) {
        if (field === "offsite" && liveCounts.offsite) {
          return liveCounts.totals.offsite.total;
        }
        if (field === "offsite_archived" && liveCounts.offsite) {
          return liveCounts.totals.offsite.archived;
        }
        if (field === "offsite_external" && liveCounts.offsite) {
          return liveCounts.totals.offsite.external;
        }
        if (field === "no_link" && liveCounts.nolink) {
          return liveCounts.totals.nolink.total;
        }
        if (field === "dead" && liveCounts.dead) {
          return liveCounts.totals.dead.total;
        }
      }
      if (field === "dead") {
        return 0;
      }
      return totals[field] || 0;
    }

    var openState = useState(function () {
      return readUiPref("linkOpenGroups", {}); /* { offsite: true, nolink: true } */
    });
    var openGroups = openState[0];
    var setOpenGroups = openState[1];
    var studioState = useState({});
    var expandedStudios = studioState[0];
    var setExpandedStudios = studioState[1];
    var scenesState = useState({});
    var scenesByStudio = scenesState[0];
    var setScenesByStudio = scenesState[1];
    var loadingState = useState({});
    var loadingStudios = loadingState[0];
    var setLoadingStudios = loadingState[1];
    var repairState = useState(null);
    var repair = repairState[0];
    var setRepair = repairState[1];
    /* The repair box's "open the next scene after saving" option - kept in
       the browser so working through a sub-site stays one save per scene. */
    var repairQueueState = useState(function () {
      return readUiPref("repairQueue", {});
    });
    var repairQueue = repairQueueState[0] || {};
    /* On by default - saving just walks down the list; the box's untick is
       remembered. */
    var queueNext = repairQueue.on !== false;
    var setRepairQueue = repairQueueState[1];
    var collapsedGroupsState = useState(function () {
      return readUiPref("linkCollapsed", {});
    });
    var collapsedGroups = collapsedGroupsState[0];
    var setCollapsedGroups = collapsedGroupsState[1];
    var pendingListState = useState(null);
    var pendingListOverride = pendingListState[0];
    var setPendingListOverride = pendingListState[1];
    var pendingEntries = pendingListOverride !== null ? pendingListOverride : parseJsonList(settings.stashdb_pending);
    /* Live scene details (title, year, performers) for the pending rows - the
       stored record only carries the scene id and title. */
    var pendingSceneInfoState = useState({});
    var pendingSceneInfo = pendingSceneInfoState[0];
    var setPendingSceneInfo = pendingSceneInfoState[1];
    var pendingIdsKey = pendingEntries
      .map(function (entry) {
        return entry && entry.scene_id != null ? String(entry.scene_id) : "";
      })
      .filter(Boolean)
      .join(",");
    var knownMissingState = useState(null);
    var knownMissingOverride = knownMissingState[0];
    var setKnownMissingOverride = knownMissingState[1];
    var knownMissingEntries =
      knownMissingOverride !== null ? knownMissingOverride : parseJsonList(settings.known_missing_links);
    var knownMissingOpenState = useState(false);
    var knownMissingOpen = knownMissingOpenState[0];
    var setKnownMissingOpen = knownMissingOpenState[1];
    var knownMissingBusyState = useState(false);
    var knownMissingBusy = knownMissingBusyState[0];
    var setKnownMissingBusy = knownMissingBusyState[1];
    /* Scenes repaired or deleted out of the lists in this session - the
       stored report counts refresh on the next recompute, so subtract them
       locally like the known-missing ones until then. Keyed by scene id. */
    var droppedState = useState({});
    var droppedScenes = droppedState[0];
    var setDroppedScenes = droppedState[1];
    /* Export selection: every scene is ticked by default; this holds the
       exceptions (scene id -> true). */
    var knownMissingSelState = useState({});
    var knownMissingUnselected = knownMissingSelState[0];
    var setKnownMissingUnselected = knownMissingSelState[1];
    var knownMissingSelectedEntries = knownMissingEntries.filter(function (entry) {
      return entry && !knownMissingUnselected[String(entry.scene_id)];
    });
    var knownMissingByScene = {};
    knownMissingEntries.forEach(function (entry) {
      if (entry && entry.scene_id != null) {
        knownMissingByScene[String(entry.scene_id)] = entry;
      }
    });
    /* Silenced sub-sites: the scenes a sub-site had when it was silenced are
       hidden from the lists and counts; scenes that appear later still show
       up, and the Silenced block restores any time. */
    var silencedState = useState(null);
    var silencedOverride = silencedState[0];
    var setSilencedOverride = silencedState[1];
    var silencedEntries = silencedOverride !== null ? silencedOverride : parseJsonList(settings.silenced_links);
    var silencingState = useState("");
    var silencingStudio = silencingState[0];
    var setSilencingStudio = silencingState[1];
    var silencedOpenState = useState(false);
    var silencedOpen = silencedOpenState[0];
    var setSilencedOpen = silencedOpenState[1];
    /* The Silence box: the studio row (and group) whose Silence action is
       open for confirmation. Nothing is hidden until the box's Silence
       button is pressed. */
    var silenceDraftState = useState(null);
    var silenceDraft = silenceDraftState[0];
    var setSilenceDraft = silenceDraftState[1];
    var silencedSceneList = [];
    silencedEntries.forEach(function (record) {
      ((record && record.scenes) || []).forEach(function (scene) {
        if (scene && scene.id != null) {
          silencedSceneList.push({ record: record, scene: scene });
        }
      });
    });
    var silencedByScene = {};
    silencedSceneList.forEach(function (item) {
      silencedByScene[String(item.scene.id)] = true;
    });
    /* Manually flagged scenes: the scene page's flag button records one
       entry per scene in this setting. The flag rides on top of the
       link-state tags (the tag is what puts the scene in the list), so the
       row marker and the totals line come from here. */
    var flaggedState = useState(null);
    var flaggedOverride = flaggedState[0];
    var setFlaggedOverride = flaggedState[1];
    var flaggedEntries = flaggedOverride !== null ? flaggedOverride : parseFlaggedLinks(settings.flagged_links);
    var flaggedByScene = {};
    flaggedEntries.forEach(function (flagEntry) {
      flaggedByScene[String(flagEntry.scene_id)] = flagEntry;
    });
    var flaggedShown = flaggedEntries.filter(function (flagEntry) {
      var flagSceneId = String(flagEntry.scene_id);
      return !knownMissingByScene[flagSceneId] && !droppedScenes[flagSceneId] && !silencedByScene[flagSceneId];
    }).length;
    /* The Reported broken links block: the user's own shortlist, above the
       automatic groups, with the fix actions right there. Open by default. */
    var flaggedOpenState = useState(true);
    var flaggedOpen = flaggedOpenState[0];
    var setFlaggedOpen = flaggedOpenState[1];
    /* Live scene details (title, year, performers, cover) for the block's
       rows - the stored record is only a snapshot. */
    var flaggedSceneInfoState = useState({});
    var flaggedSceneInfo = flaggedSceneInfoState[0];
    var setFlaggedSceneInfo = flaggedSceneInfoState[1];
    var flaggedIdsKey = flaggedEntries
      .map(function (flagEntry) {
        return String(flagEntry.scene_id);
      })
      .join(",");

    /* Keep the panel's collapse state across refreshes. */
    useEffect(function () {
      writeUiPref("linkCollapsed", collapsedGroups);
    }, [collapsedGroups]);
    useEffect(function () {
      writeUiPref("linkOpenGroups", openGroups);
    }, [openGroups]);

    /* Fetch the pending scenes once per id set; the rows fall back to the
       stored title until the details arrive (or if the fetch fails). */
    useEffect(function () {
      var missing = (pendingIdsKey ? pendingIdsKey.split(",") : []).filter(function (id) {
        return !pendingSceneInfo[id];
      });
      var numeric = [];
      missing.forEach(function (id) {
        var parsed = parseInt(id, 10);
        if (!isNaN(parsed)) {
          numeric.push(parsed);
        }
      });
      if (!numeric.length) {
        return undefined;
      }
      var cancelled = false;
      getClient()
        .query({
          query: SCENES_BY_IDS_DOC,
          variables: { ids: numeric, page: 1 },
          fetchPolicy: "network-only",
        })
        .then(function (result) {
          if (cancelled) {
            return;
          }
          var block = (result.data && result.data.findScenes) || {};
          var found = {};
          (block.scenes || []).forEach(function (scene) {
            found[String(scene.id)] = scene;
          });
          setPendingSceneInfo(function (prev) {
            var next = Object.assign({}, prev);
            missing.forEach(function (id) {
              next[String(id)] = found[String(id)] || null;
            });
            return next;
          });
        })
        .catch(function () {
          /* Keep the stored title as the fallback. */
        });
      return function () {
        cancelled = true;
      };
    }, [pendingIdsKey]);

    /* Same for the reported-broken scenes: the block's rows use the live
       scene so Repair/Open/Delete behave exactly like the studio rows. */
    useEffect(function () {
      var missing = (flaggedIdsKey ? flaggedIdsKey.split(",") : []).filter(function (id) {
        return !flaggedSceneInfo[id];
      });
      var numeric = [];
      missing.forEach(function (id) {
        var parsed = parseInt(id, 10);
        if (!isNaN(parsed)) {
          numeric.push(parsed);
        }
      });
      if (!numeric.length) {
        return undefined;
      }
      var cancelled = false;
      getClient()
        .query({
          query: SCENES_BY_IDS_DOC,
          variables: { ids: numeric, page: 1 },
          fetchPolicy: "network-only",
        })
        .then(function (result) {
          if (cancelled) {
            return;
          }
          var block = (result.data && result.data.findScenes) || {};
          var found = {};
          (block.scenes || []).forEach(function (scene) {
            found[String(scene.id)] = scene;
          });
          setFlaggedSceneInfo(function (prev) {
            var next = Object.assign({}, prev);
            missing.forEach(function (id) {
              next[String(id)] = found[String(id)] || null;
            });
            return next;
          });
        })
        .catch(function () {
          /* The stored snapshot still renders the row. */
        });
      return function () {
        cancelled = true;
      };
    }, [flaggedIdsKey]);

    if (!hasData) {
      return null;
    }

    /* A studio can appear in both groups (off-site scenes and no-link scenes)
       and networks can show their own scenes - key the cache by all three. */
    function sceneKey(tagId, studioId, depth) {
      return String(tagId) + ":" + String(studioId) + ":" + String(depth);
    }

    function loadStudioScenes(tagId, studioId, depth, onLoaded) {
      var key = sceneKey(tagId, studioId, depth);
      if (!tagId || !studioId || scenesByStudio[key] || loadingStudios[key]) {
        return;
      }
      setLoadingStudios(function (prev) {
        var next = Object.assign({}, prev);
        next[key] = true;
        return next;
      });
      var rows = [];
      function fetchPage(page) {
        return getClient()
          .query({
            query: TAG_STUDIO_SCENES_DOC,
            variables: { tagId: tagId, studioId: studioId, depth: depth, page: page },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var block = (result.data && result.data.findScenes) || {};
            var scenes = block.scenes || [];
            rows = rows.concat(scenes);
            if (scenes.length && page * 500 < (block.count || 0)) {
              return fetchPage(page + 1);
            }
            return rows;
          });
      }
      fetchPage(1)
        .then(function (all) {
          setScenesByStudio(function (prev) {
            var next = Object.assign({}, prev);
            next[key] = all;
            return next;
          });
          setLoadingStudios(function (prev) {
            var next = Object.assign({}, prev);
            delete next[key];
            return next;
          });
          if (onLoaded) {
            onLoaded(all);
          }
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
          setLoadingStudios(function (prev) {
            var next = Object.assign({}, prev);
            delete next[key];
            return next;
          });
        });
    }

    /* A small studio (fewer than three visible scenes) opens the first
       scene's repair box straight away - with one or two scenes the repair
       is the only thing to do there, so save the extra click. The list key
       rides along so the save-time queue knows which list the box came
       from. Only when no repair box is already open (checked against the
       latest state, so a box opened while the scenes loaded is never
       clobbered). */
    function maybeAutoRepairScenes(rows, listKey) {
      var visible = (rows || []).filter(function (scene) {
        var sceneId = String(scene.id);
        return !knownMissingByScene[sceneId] && !droppedScenes[sceneId] && !silencedByScene[sceneId];
      });
      if (!visible.length || visible.length >= 3) {
        return;
      }
      var scene = visible[0];
      var candidates = repairCandidates(scene, shared);
      setRepair(function (prev) {
        if (prev) {
          return prev;
        }
        return {
          sceneId: String(scene.id),
          listKey: listKey,
          value: candidates.length ? candidates[0].url : "",
          keep: true,
          verified: false,
          busy: false,
        };
      });
    }

    function toggleStudio(tagId, studioId, depth) {
      if (expandedStudios[studioId]) {
        setExpandedStudios(function (prev) {
          var next = Object.assign({}, prev);
          delete next[studioId];
          return next;
        });
        return;
      }
      setExpandedStudios(function (prev) {
        var next = Object.assign({}, prev);
        next[studioId] = true;
        return next;
      });
      var key = sceneKey(tagId, studioId, depth);
      var cached = scenesByStudio[key];
      if (cached) {
        maybeAutoRepairScenes(cached, key);
      } else {
        loadStudioScenes(tagId, studioId, depth, function (rows) {
          maybeAutoRepairScenes(rows, key);
        });
      }
    }

    function toggleGroup(groupId) {
      var next = Object.assign({}, collapsedGroups);
      next[String(groupId)] = !next[String(groupId)];
      setCollapsedGroups(next);
    }

    /* --- Known missing links: scenes verified gone from the studio's site.
       Marked from the repair box; they drop out of the off-site/no-link
       counts and lists (per studio and host) and move to the panel's
       "Known missing links" block, which carries the studio outreach
       export (scene name, release date, performers + profile links). */

    var studioById = {};
    ((report && report.studios) || []).forEach(function (studio) {
      studioById[String(studio.id)] = studio;
    });

    function entryMatchesStudio(entry, studio) {
      var entryStudioId =
        entry && entry.studio_id != null && entry.studio_id !== "" ? String(entry.studio_id) : "";
      if (!entryStudioId) {
        return false;
      }
      var studioId = String(studio.id);
      if (entryStudioId === studioId) {
        return true;
      }
      /* A network row rolls its sub-studios up. */
      var owner = studioById[entryStudioId];
      return !!(owner && owner.group_id != null && String(owner.group_id) === studioId);
    }

    function knownMissingCountFor(kind, studio) {
      if (kind === "dead") {
        return 0;
      }
      return knownMissingEntries.filter(function (entry) {
        if (!entry) {
          return false;
        }
        var isNoLink = entry.state === "no_link";
        if (kind === "offsite" && isNoLink) {
          return false;
        }
        if (kind === "nolink" && !isNoLink) {
          return false;
        }
        return entryMatchesStudio(entry, studio);
      }).length;
    }

    function knownMissingGroupCount(kind) {
      var isOffsite = kind === "offsite";
      return knownMissingEntries.filter(function (entry) {
        if (!entry) {
          return false;
        }
        return isOffsite ? entry.state !== "no_link" : entry.state === "no_link";
      }).length;
    }

    function knownMissingStateCount(state) {
      return knownMissingEntries.filter(function (entry) {
        return entry && entry.state === state;
      }).length;
    }

    /* Scenes repaired/deleted this session (droppedScenes): same counting
       rules as the known-missing ones. */
    function droppedGroupCount(kind) {
      var isOffsite = kind === "offsite";
      return Object.keys(droppedScenes).filter(function (sceneId) {
        var dropped = droppedScenes[sceneId];
        if (!dropped) {
          return false;
        }
        return isOffsite ? dropped.state !== "no_link" : dropped.state === "no_link";
      }).length;
    }

    function droppedStateCount(state) {
      return Object.keys(droppedScenes).filter(function (sceneId) {
        var dropped = droppedScenes[sceneId];
        return dropped && dropped.state === state;
      }).length;
    }

    function droppedCountFor(kind, studio) {
      if (kind === "dead") {
        return 0;
      }
      var isOffsite = kind === "offsite";
      return Object.keys(droppedScenes).filter(function (sceneId) {
        var dropped = droppedScenes[sceneId];
        if (!dropped) {
          return false;
        }
        var isNoLink = dropped.state === "no_link";
        if (isOffsite && isNoLink) {
          return false;
        }
        if (!isOffsite && !isNoLink) {
          return false;
        }
        return entryMatchesStudio(dropped, studio);
      }).length;
    }

    function recordDroppedScene(scene, studioId, priorState, priorUrl) {
      setDroppedScenes(function (prev) {
        var nextDropped = Object.assign({}, prev);
        nextDropped[String(scene.id)] = {
          studio_id: studioId || "",
          state: priorState,
          url: priorUrl || "",
        };
        return nextDropped;
      });
      if (onSceneDropped) {
        onSceneDropped();
      }
    }

    /* Silenced sub-sites: same counting rules again, from the stored scene
       ids (per record, with network rollups). */
    function silencedSceneCount() {
      return silencedSceneList.length;
    }

    function silencedGroupCount(kind) {
      return silencedSceneList.filter(function (item) {
        return item.scene.group === kind;
      }).length;
    }

    function silencedStateCount(state) {
      return silencedSceneList.filter(function (item) {
        return item.scene.state === state;
      }).length;
    }

    function silencedRecordMatchesStudio(record, studio) {
      if (entryMatchesStudio({ studio_id: record && record.studio_id }, studio)) {
        return true;
      }
      /* A silenced network covers its sub-studios' rows too. */
      return !!(
        record &&
        record.studio_id != null &&
        studio.group_id != null &&
        String(studio.group_id) === String(record.studio_id)
      );
    }

    function silencedCountFor(kind, studio) {
      if (kind === "dead") {
        return 0;
      }
      return silencedSceneList.filter(function (item) {
        return item.scene.group === kind && silencedRecordMatchesStudio(item.record, studio);
      }).length;
    }

    function displayCount(kind, studio) {
      var raw = liveRawCount(kind, studio);
      if (raw == null) {
        raw = kind === "dead" ? 0 : kind === "offsite" ? studio.offsite || 0 : studio.no_link || 0;
      }
      return Math.max(
        0,
        raw -
          knownMissingCountFor(kind, studio) -
          droppedCountFor(kind, studio) -
          silencedCountFor(kind, studio)
      );
    }

    /* Host chips include the known-missing scenes; subtract them so the
       rows stay honest without waiting for a recompute. */
    function adjustedOffsiteHosts(studio) {
      var counts = {};
      var hosts = liveCounts && liveCounts.offsite ? liveOffsiteHosts(studio) : studio.offsite_hosts || {};
      Object.keys(hosts).forEach(function (host) {
        counts[host] = hosts[host];
      });
      knownMissingEntries.forEach(function (entry) {
        if (!entry || entry.state === "no_link" || !entryMatchesStudio(entry, studio)) {
          return;
        }
        var host = hostOfUrl(entry.url || entry.expected_url || "");
        if (host && counts[host]) {
          counts[host] -= 1;
          if (counts[host] <= 0) {
            delete counts[host];
          }
        }
      });
      Object.keys(droppedScenes).forEach(function (sceneId) {
        var dropped = droppedScenes[sceneId];
        if (!dropped || dropped.state === "no_link" || !entryMatchesStudio(dropped, studio)) {
          return;
        }
        var host = hostOfUrl(dropped.url || "");
        if (host && counts[host]) {
          counts[host] -= 1;
          if (counts[host] <= 0) {
            delete counts[host];
          }
        }
      });
      silencedSceneList.forEach(function (item) {
        if (item.scene.group !== "offsite" || !silencedRecordMatchesStudio(item.record, studio)) {
          return;
        }
        var host = item.scene.host;
        if (host && counts[host]) {
          counts[host] -= 1;
          if (counts[host] <= 0) {
            delete counts[host];
          }
        }
      });
      return counts;
    }

    function setKnownMissingSceneSelected(sceneId, selected) {
      setKnownMissingUnselected(function (prev) {
        var next = Object.assign({}, prev);
        if (selected) {
          delete next[String(sceneId)];
        } else {
          next[String(sceneId)] = true;
        }
        return next;
      });
    }

    function setKnownMissingGroupSelected(entries, selected) {
      setKnownMissingUnselected(function (prev) {
        var next = Object.assign({}, prev);
        entries.forEach(function (entry) {
          var entryId = String(entry.scene_id);
          if (selected) {
            delete next[entryId];
          } else {
            next[entryId] = true;
          }
        });
        return next;
      });
    }

    function updateKnownMissingList(next) {
      setKnownMissingOverride(next);
      saveSettingsPatch({ known_missing_links: JSON.stringify(next) }).catch(function (err) {
        Toast.error("Could not save the known missing links: " + (err && err.message ? err.message : err));
      });
    }

    function markLinkMissing(scene) {
      var sceneId = String(scene.id);
      var site = siteUrls(sceneUrls(scene));
      var storedUrl = site.length ? site[0] : "";
      var candidates = repairCandidates(scene, shared);
      var suggested = candidates.length ? candidates[0] : null;
      var expectedUrl =
        (suggested && suggested.original) || (storedUrl ? unwrapArchiveUrl(storedUrl) : null) || "";
      if (!expectedUrl && storedUrl) {
        var publicForm = publicFormOf(storedUrl, shared, scene);
        if (publicForm && publicForm !== storedUrl) {
          expectedUrl = publicForm;
        }
      }
      var memberUrl = suggested && suggested.member ? suggested.url : "";
      if (memberUrl && (memberUrl === expectedUrl || memberUrl === storedUrl)) {
        memberUrl = "";
      }
      var state = sceneLinkState(scene, shared).state;
      var entry = {
        scene_id: sceneId,
        studio_id: scene.studio && scene.studio.id != null ? String(scene.studio.id) : "",
        studio: (scene.studio && scene.studio.name) || "",
        title: scene.title || "",
        state: state === "no_link" ? "no_link" : state === "external" ? "external" : "archived",
        url: storedUrl,
        expected_url: expectedUrl,
        member_url: memberUrl,
        marked_at: new Date().toISOString(),
      };
      var next = knownMissingEntries.filter(function (existing) {
        return !existing || String(existing.scene_id) !== sceneId;
      });
      next.push(entry);
      updateKnownMissingList(next);
      setKnownMissingSceneSelected(sceneId, true);
      dropFromDeadList(sceneId);
      if (deadTagId) {
        /* The page is gone; the dead marker belongs with the known-missing
           record, not on the scene in Stash. */
        getClient()
          .mutate({
            mutation: BULK_SCENE_TAGS_DOC,
            variables: {
              input: { ids: [sceneId], tag_ids: { ids: [deadTagId], mode: "REMOVE" } },
            },
          })
          .catch(function () {
            /* the next link check or tag task removes it */
          });
      }
      /* With the box's next-scene option on, the walk continues after a
         "Link not present" too - the scene has left the list either way. */
      advanceRepairQueue(scene);
      /* The page is gone - there is nothing left to submit, so any pending
         StashDB record for the scene goes with it. */
      var pendingNext = pendingEntries.filter(function (pending) {
        return pending && String(pending.scene_id) !== sceneId;
      });
      if (pendingNext.length !== pendingEntries.length) {
        updatePendingList(pendingNext);
      }
      Toast.success(
        "Marked as a known missing link - the scene left the list; see Known missing links below for the studio outreach export."
      );
    }

    function unmarkLinkMissing(sceneId, title) {
      var next = knownMissingEntries.filter(function (entry) {
        return !entry || String(entry.scene_id) !== String(sceneId);
      });
      updateKnownMissingList(next);
      setKnownMissingSceneSelected(sceneId, true);
      Toast.success('"' + (title || "Scene") + '" is back in the broken links list.');
    }

    /* --- Manually flagged scenes: the scene page's "Report broken link"
       button writes the record; the panel's rows carry the "Flagged
       manually" marker. Repairing or deleting a scene clears its flag -
       the record is a reminder, not part of what put the scene in the
       list (that is the link-state tag). */

    function clearFlag(sceneId) {
      var wanted = String(sceneId);
      var next = flaggedEntries.filter(function (entry) {
        return !entry || String(entry.scene_id) !== wanted;
      });
      if (next.length === flaggedEntries.length) {
        return;
      }
      setFlaggedOverride(next);
      saveSettingsPatch({ flagged_links: JSON.stringify(next) }).catch(function (err) {
        Toast.error("Could not clear the broken-link flag: " + (err && err.message ? err.message : err));
      });
    }

    /* Unflag from the panel: the record goes and, when the link no longer
       needs a link-state tag, the tag goes too - the row drops out of the
       automatic lists as well, exactly like the scene page's toggle. */
    function unflagFlaggedScene(scene) {
      removeUnfittingLinkTags(scene, shared).then(function () {
        clearFlag(scene.id);
        Toast.success("Removed from Reported broken links.");
      });
    }

    /* --- Silenced sub-sites: hide the scenes a sub-site has right now from
       the lists and counts. The record keeps those scene ids, so scenes that
       appear later still show up; the Silenced block restores any time. */

    function updateSilencedList(next) {
      setSilencedOverride(next);
      saveSettingsPatch({ silenced_links: JSON.stringify(next) }).catch(function (err) {
        Toast.error("Could not save the silenced sub-sites: " + (err && err.message ? err.message : err));
      });
    }

    function silenceStudio(studio) {
      if (!studio || studio.id == null || silencingStudio) {
        return;
      }
      var studioId = String(studio.id);
      var tags = [];
      if (offsiteTag && offsiteTag.id) {
        tags.push(offsiteTag.id);
      }
      if (nolinkTag && nolinkTag.id) {
        tags.push(nolinkTag.id);
      }
      if (!tags.length) {
        Toast.error(
          'Nothing to silence yet - the "Off-site link" / "No link" tags do not exist. Run the sync or tag task first.'
        );
        return;
      }
      setSilencingStudio(studioId);
      var collected = [];
      var seen = {};
      var chain = Promise.resolve();
      tags.forEach(function (tagId) {
        chain = chain
          .then(function () {
            var rows = [];
            function fetchPage(page) {
              return getClient()
                .query({
                  query: TAG_STUDIO_SCENES_DOC,
                  variables: { tagId: tagId, studioId: studioId, depth: -1, page: page },
                  fetchPolicy: "network-only",
                })
                .then(function (result) {
                  var block = (result.data && result.data.findScenes) || {};
                  var scenes = block.scenes || [];
                  rows = rows.concat(scenes);
                  if (scenes.length && page * 500 < (block.count || 0)) {
                    return fetchPage(page + 1);
                  }
                  return rows;
                });
            }
            return fetchPage(1);
          })
          .then(function (rows) {
            rows.forEach(function (scene) {
              var sceneId = String(scene.id);
              if (seen[sceneId]) {
                return;
              }
              seen[sceneId] = true;
              var state = sceneLinkState(scene, shared);
              if (state.state !== "archived" && state.state !== "external" && state.state !== "no_link") {
                return;
              }
              collected.push({
                id: sceneId,
                group: state.state === "no_link" ? "nolink" : "offsite",
                state: state.state,
                host: state.host || "",
              });
            });
          });
      });
      chain
        .then(function () {
          setSilencingStudio("");
          setSilenceDraft(null);
          if (!collected.length) {
            Toast.error("Nothing to silence - no current scenes carry the link tags for this sub-site.");
            return;
          }
          var record = {
            studio_id: studioId,
            studio: studio.name || "",
            silenced_at: new Date().toISOString(),
            scenes: collected,
          };
          var next = silencedEntries.filter(function (existing) {
            return !existing || String(existing.studio_id) !== studioId;
          });
          next.push(record);
          updateSilencedList(next);
          Toast.success(
            "Silenced " +
              collected.length +
              " current scene(s) for " +
              (studio.name || "this sub-site") +
              " - new scenes still show up; restore any time in the Silenced block below."
          );
        })
        .catch(function (err) {
          setSilencingStudio("");
          setSilenceDraft(null);
          Toast.error("Could not silence the sub-site: " + (err && err.message ? err.message : err));
        });
    }

    function restoreSilenced(studioId, name) {
      var next = silencedEntries.filter(function (entry) {
        return !entry || String(entry.studio_id) !== String(studioId);
      });
      updateSilencedList(next);
      Toast.success('"' + (name || "The sub-site") + '" is back in the broken links lists.');
    }

    /* The Silence confirmation box under a studio row: what silence does,
       the optional verify link (opening the studio's scenes marks the box
       verified so you know the scenes were checked) and the Silence /
       Cancel pair. The row's Silence action opens the box; nothing is
       hidden until the box's Silence button fires. */
    function silenceBox(studio, isNetwork, count) {
      var draft = silenceDraft;
      if (!draft) {
        return null;
      }
      var studioId = String(studio.id);
      var busy = String(silencingStudio) === studioId;
      var verified = !!draft.verified;
      return h(
        "div",
        { key: "silence-" + studioId, className: "sm-repair-box sm-silence-box" },
        h(
          "div",
          { className: "sm-repair-title" },
          isNetwork
            ? "Silence the " + (studio.name || "network") + " network?"
            : "Silence \u201c" + (studio.name || "this sub-site") + "\u201d?"
        ),
        h(
          "div",
          { className: "sm-repair-old" },
          "Silencing hides its current broken/missing links (" +
            formatCount(count) +
            " in this list) from the lists and counts. Nothing touches the scenes or their tags - scenes that appear later still show up, and ",
          h("b", null, "Restore"),
          " in the Silenced block brings them back any time."
        ),
        h(
          "div",
          { className: "sm-repair-input-row" },
          h(
            "a",
            {
              className: "sm-linkcheck-open",
              href: studioScenesUrl(studio),
              target: "_blank",
              rel: "noopener noreferrer",
              title:
                "Open this " +
                (isNetwork ? "network's" : "sub-site's") +
                " scenes in Stash to check the links before silencing (optional - nothing is hidden until you press Silence)",
              onClick: function () {
                setSilenceDraft({ studioId: studioId, kind: draft.kind, name: draft.name, verified: true });
              },
            },
            "verify \u2197"
          ),
          h(
            "span",
            { className: "sm-small sm-muted" },
            verified
              ? "Verified - the scenes were opened; Silence when ready."
              : "Optional: open the scenes with verify \u2197 to check them before silencing."
          )
        ),
        h(
          "div",
          { className: "sm-repair-input-row" },
          h(
            Button,
            {
              variant: "success",
              size: "sm",
              disabled: busy,
              title:
                "Hide the " +
                (isNetwork ? "network's" : "sub-site's") +
                " current broken/missing links - Restore brings them back from the Silenced block",
              onClick: function () {
                silenceStudio(studio);
              },
            },
            busy ? "Silencing\u2026" : "Silence"
          ),
          h(
            Button,
            {
              variant: "secondary",
              size: "sm",
              disabled: busy,
              title: "Close the box without hiding anything",
              onClick: function () {
                setSilenceDraft(null);
              },
            },
            "Cancel"
          )
        )
      );
    }

    /* Fresh scene details (performers, release date) for the outreach
       export; the stored snapshots cover anything that cannot be fetched. */
    function fetchKnownMissingScenes(ids) {
      var byId = {};
      function fetchChunk(list) {
        if (!list.length) {
          return Promise.resolve(byId);
        }
        var chunk = list.slice(0, 200);
        var rest = list.slice(200);
        var numeric = [];
        chunk.forEach(function (id) {
          var parsed = parseInt(id, 10);
          if (!isNaN(parsed)) {
            numeric.push(parsed);
          }
        });
        if (!numeric.length) {
          return fetchChunk(rest);
        }
        return getClient()
          .query({
            query: SCENES_BY_IDS_DOC,
            variables: { ids: numeric, page: 1 },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var block = (result.data && result.data.findScenes) || {};
            (block.scenes || []).forEach(function (scene) {
              byId[String(scene.id)] = scene;
            });
            return fetchChunk(rest);
          })
          .catch(function () {
            /* Older schema without the batch argument? Fetch one by one,
               stopping at the first failure (the snapshots cover the rest). */
            var index = 0;
            function nextScene() {
              if (index >= chunk.length) {
                return fetchChunk(rest);
              }
              var id = chunk[index++];
              return getClient()
                .query({ query: FIND_SCENE_DOC, variables: { id: String(id) }, fetchPolicy: "network-only" })
                .then(function (result) {
                  var scene = result.data && result.data.findScene;
                  if (scene) {
                    byId[String(scene.id)] = scene;
                  }
                  return nextScene();
                })
                .catch(function () {
                  return byId;
                });
            }
            return nextScene();
          });
      }
      return fetchChunk(ids);
    }

    function buildKnownMissingRows(scenesById) {
      var rows = knownMissingEntries
        .filter(function (entry) {
          return entry && !knownMissingUnselected[String(entry.scene_id)];
        })
        .map(function (entry) {
        var scene = scenesById[String(entry.scene_id)] || null;
        var performers = ((scene && scene.performers) || [])
          .map(function (performer) {
            return {
              name: (performer && performer.name) || "",
              links: otherSiteLinks(performer && performer.stash_ids, "performers"),
            };
          })
          .filter(function (performer) {
            return !!performer.name;
          });
        var storedUrl = entry.url || "";
        if (!storedUrl && scene) {
          var site = siteUrls(sceneUrls(scene));
          storedUrl = site.length ? site[0] : "";
        }
        return {
          scene_id: String(entry.scene_id),
          title: (scene && scene.title) || entry.title || "",
          date: (scene && scene.date) || "",
          performers: performers,
          studio: (scene && scene.studio && scene.studio.name) || entry.studio || "",
          info_links: scene ? otherSiteLinks(scene.stash_ids, "scenes") : [],
          expected_url: entry.expected_url || "",
          stored_url: storedUrl,
          member_url: entry.member_url || "",
          marked_at: entry.marked_at || "",
        };
      });
      rows.sort(function (a, b) {
        var studioA = (a.studio || "").toLowerCase();
        var studioB = (b.studio || "").toLowerCase();
        if (studioA !== studioB) {
          return studioA < studioB ? -1 : 1;
        }
        return (a.title || "").toLowerCase() < (b.title || "").toLowerCase() ? -1 : 1;
      });
      return rows;
    }

    function performerNames(row) {
      return ((row && row.performers) || [])
        .map(function (performer) {
          return performer && performer.name ? performer.name : "";
        })
        .filter(Boolean)
        .join(", ");
    }

    function performerLinks(row) {
      var links = [];
      ((row && row.performers) || []).forEach(function (performer) {
        ((performer && performer.links) || []).forEach(function (link) {
          if (link) {
            links.push(link);
          }
        });
      });
      return links.join(" ");
    }

    function knownMissingRowsToCsv(rows) {
      var lines = [
        "scene_id,title,release_date,performers,performer_links,studio,info_links,expected_url,stored_url,member_url,marked_at",
      ];
      rows.forEach(function (row) {
        lines.push(
          [
            csvCell(row.scene_id),
            csvCell(row.title),
            csvCell(row.date),
            csvCell(performerNames(row)),
            csvCell(performerLinks(row)),
            csvCell(row.studio),
            csvCell((row.info_links || []).join(" ")),
            csvCell(row.expected_url),
            csvCell(row.stored_url),
            csvCell(row.member_url),
            csvCell(row.marked_at),
          ].join(",")
        );
      });
      return lines.join("\n") + "\n";
    }

    /* Performer names with their profile links on other known sites. */
    function performerLine(row) {
      return ((row && row.performers) || [])
        .map(function (performer) {
          var name = performer && performer.name ? performer.name : "";
          if (!name) {
            return "";
          }
          var links = (performer.links || []).filter(Boolean);
          return links.length ? name + " (" + links.join(", ") + ")" : name;
        })
        .filter(Boolean)
        .join(", ");
    }

    /* The plain listing: one block per studio, one entry per scene. */
    function knownMissingRowsToText(rows) {
      var lines = [
        "Known missing links - scenes no longer available on your site",
        "",
      ];
      var order = [];
      var byStudio = {};
      rows.forEach(function (row) {
        var studio = row.studio || "Unknown studio";
        if (!byStudio[studio]) {
          byStudio[studio] = [];
          order.push(studio);
        }
        byStudio[studio].push(row);
      });
      order.forEach(function (studio) {
        lines.push(studio + ":");
        byStudio[studio].forEach(function (row) {
          lines.push(
            "  - " +
              row.title +
              (row.date ? " (" + row.date + ")" : "") +
              (performerNames(row) ? " - " + performerNames(row) : "")
          );
          if (performerLinks(row)) {
            lines.push("    performers: " + performerLine(row));
          }
          if (row.expected_url) {
            lines.push("    page no longer available: " + row.expected_url);
          } else if (row.stored_url) {
            lines.push("    page no longer available: " + row.stored_url);
          }
          if (row.stored_url && row.stored_url !== row.expected_url) {
            var archived = ARCHIVE_URL_HOSTS.indexOf(hostOfUrl(row.stored_url)) !== -1;
            lines.push("    " + (archived ? "archive snapshot" : "stored link") + ": " + row.stored_url);
          }
          if (row.member_url) {
            lines.push("    member route checked: " + row.member_url + " (not present)");
          }
          (row.info_links || []).forEach(function (link) {
            var host = hostOfUrl(link);
            lines.push("    " + (host ? host + ": " : "") + link);
          });
          if (row.marked_at) {
            lines.push("    marked: " + String(row.marked_at).slice(0, 10));
          }
        });
        lines.push("");
      });
      return lines.join("\n") + "\n";
    }

    /* A ready-to-send e-mail: subject, greeting, the listing and a closing -
       copy it and address it to the studio's support contact. */
    function knownMissingEmail(rows) {
      var count = rows.length;
      var lines = [
        "Subject: Missing scenes on your site - restore request (" + count + (count === 1 ? " scene" : " scenes") + ")",
        "",
        "Hi,",
        "",
        "I subscribe to your site and notice that these scenes are no longer",
        "available - their pages do not open any more (I checked the member area",
        "too; links below). Could you let me know whether they can be restored,",
        "or where they moved to?",
        "",
        knownMissingRowsToText(rows),
        "Thanks!",
      ];
      return lines.join("\n");
    }

    function withKnownMissingRows(callback) {
      if (!knownMissingEntries.length) {
        Toast.error('No known missing links marked yet - use "Link not present" in a repair box first.');
        return;
      }
      if (!knownMissingSelectedEntries.length) {
        Toast.error("Nothing selected - tick at least one scene for the export.");
        return;
      }
      if (knownMissingBusy) {
        return;
      }
      setKnownMissingBusy(true);
      var ids = knownMissingSelectedEntries.map(function (entry) {
        return String(entry.scene_id);
      });
      fetchKnownMissingScenes(ids)
        .catch(function () {
          /* Offline or an older schema - fall back to the stored snapshots. */
          return {};
        })
        .then(function (scenesById) {
          return callback(buildKnownMissingRows(scenesById));
        })
        .catch(function (err) {
          Toast.error("Could not build the export: " + (err && err.message ? err.message : err));
        })
        .then(function () {
          setKnownMissingBusy(false);
        });
    }

    function exportKnownMissing(format) {
      withKnownMissingRows(function (rows) {
        var stamp = new Date().toISOString().slice(0, 10);
        var studios = [];
        rows.forEach(function (row) {
          if (row.studio && studios.indexOf(row.studio) === -1) {
            studios.push(row.studio);
          }
        });
        var label = studios.length === 1 ? studios[0] : studios.length ? studios.length + "_studios" : "all";
        /* Neutral file names - these may be attached to the studio e-mail. */
        var slug = fileSlug(label);
        var base = "missing_scenes_" + slug + "_" + stamp;
        if (format === "json") {
          downloadTextFile(
            base + ".json",
            JSON.stringify(
              { generated_at: new Date().toISOString(), total: rows.length, entries: rows },
              null,
              2
            ) + "\n",
            "application/json"
          );
        } else if (format === "csv") {
          downloadTextFile(base + ".csv", knownMissingRowsToCsv(rows), "text/csv");
        } else if (format === "email") {
          downloadTextFile("restore_request_" + slug + "_" + stamp + ".txt", knownMissingEmail(rows), "text/plain");
        } else {
          downloadTextFile(base + ".txt", knownMissingRowsToText(rows), "text/plain");
        }
        Toast.success("Exported " + rows.length + " known missing link(s)");
      });
    }

    function copyKnownMissing() {
      withKnownMissingRows(function (rows) {
        return copyTextToClipboard(knownMissingEmail(rows))
          .then(function () {
            Toast.success("Copied - paste it into your message to the studio.");
          })
          .catch(function () {
            Toast.error('Could not copy automatically - use "Download e-mail TXT" instead.');
          });
      });
    }

    /* Every studio row that carries this group's tag and can show scenes
       (network rows show sub-studios, not scenes). */
    /* Studio rows that carry this group's tag, plus the depth to fetch their
       scenes at: networks with their own direct scenes expand at depth 0,
       everything else at depth -1 (the studio and its descendants). */
    function expandableStudios(kind) {
      var isOffsite = kind === "offsite";
      var allStudios = (report && report.studios) || [];
      var parentIds = {};
      allStudios.forEach(function (studio) {
        if (studio.group_id != null) {
          parentIds[String(studio.group_id)] = true;
        }
      });
      var rows = [];
      allStudios.forEach(function (studio) {
        var count = displayCount(kind, studio);
        if (count <= 0) {
          return;
        }
        var isNetwork = !!parentIds[String(studio.id)];
        var depth = isNetwork ? 0 : -1;
        if (isNetwork) {
          var childrenCount = allStudios.reduce(function (sum, child) {
            if (child.group_id != null && String(child.group_id) === String(studio.id)) {
              return sum + displayCount(kind, child);
            }
            return sum;
          }, 0);
          if (count - childrenCount <= 0) {
            /* A network without its own scenes has nothing to fetch. */
            return;
          }
        }
        rows.push({ studio: studio, depth: depth });
      });
      return rows;
    }

    function expandAll() {
      setOpenGroups({ offsite: true, nolink: true, dead: true });
      setCollapsedGroups({});
      var nextExpanded = {};
      var offsiteId = offsiteTag && offsiteTag.id;
      var nolinkId = nolinkTag && nolinkTag.id;
      var deadId = deadTag && deadTag.id;
      var groups = [
        { kind: "offsite", tagId: offsiteId },
        { kind: "nolink", tagId: nolinkId },
        { kind: "dead", tagId: deadId },
      ];
      groups.forEach(function (group) {
        if (!group.tagId) {
          return;
        }
        expandableStudios(group.kind).forEach(function (entry) {
          nextExpanded[String(entry.studio.id)] = true;
          loadStudioScenes(group.tagId, String(entry.studio.id), entry.depth);
        });
      });
      setExpandedStudios(nextExpanded);
    }

    function collapseAll() {
      setOpenGroups({});
      setExpandedStudios({});
      setCollapsedGroups({});
    }

    function toggleExpandAll() {
      if (openGroups.offsite || openGroups.nolink || openGroups.dead) {
        collapseAll();
      } else {
        expandAll();
      }
    }

    /* Close the box after a save or a "Link not present" - or, with the
       box's "open the next scene" option on, move the box on to the next
       scene in the same list, so a sub-site can be worked through one
       action at a time. The scene just handled is skipped; scenes hidden
       from the list (repaired, known missing, silenced) are skipped too,
       and the end of the list simply closes the box. Only list boxes
       queue - a box opened from the StashDB inbox has nowhere to advance
       to. */
    function advanceRepairQueue(scene) {
      var listKey = repair && repair.listKey;
      var fromPending = !!(repair && repair.fromPending);
      if (!queueNext || fromPending || !listKey) {
        setRepair(null);
        return;
      }
      var list = scenesByStudio[listKey] || [];
      var index = -1;
      for (var i = 0; i < list.length; i++) {
        if (list[i] && list[i].id === scene.id) {
          index = i;
          break;
        }
      }
      for (var j = index + 1; index !== -1 && j < list.length; j++) {
        var nextScene = list[j];
        if (!nextScene) {
          continue;
        }
        var nextId = String(nextScene.id);
        if (droppedScenes[nextId] || knownMissingByScene[nextId] || silencedByScene[nextId]) {
          continue;
        }
        var candidates = repairCandidates(nextScene, shared);
        setRepair({
          sceneId: nextId,
          listKey: listKey,
          value: candidates.length ? candidates[0].url : "",
          keep: true,
          verified: false,
          busy: false,
        });
        window.setTimeout(function () {
          var element = document.getElementById("sm-repair-" + nextId);
          if (element && element.scrollIntoView) {
            element.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 300);
        return;
      }
      setRepair(null);
    }

    function saveRepair(scene, newUrl, submitToStashDb) {
      if (!newUrl) {
        return;
      }
      var keep = !repair || repair.keep !== false;
      var alsoStashDb = !!submitToStashDb;
      var oldUrls = sceneUrls(scene);
      var next = [newUrl].concat(keep ? oldUrls : []).filter(function (url, index, all) {
        return url && all.indexOf(url) === index;
      });
      var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : null;
      /* The state before the edit decides which list the scene was in; a
         successful repair drops it from that list right away. */
      var priorState = sceneLinkState(scene, shared).state;
      var priorUrl = siteUrls(sceneUrls(scene))[0] || "";
      setRepair(Object.assign({}, repair, { busy: true }));
      getClient()
        .mutate({ mutation: SCENE_UPDATE_DOC, variables: { input: { id: String(scene.id), urls: next } } })
        .then(function () {
          var updated = Object.assign({}, scene, { urls: next });
          if (sceneLinkState(updated, shared).state === "ok" && offsiteTag) {
            return getClient()
              .mutate({
                mutation: BULK_SCENE_TAGS_DOC,
                variables: {
                  input: { ids: [String(scene.id)], tag_ids: { ids: [String(offsiteTag.id)], mode: "REMOVE" } },
                },
              })
              .catch(function () {
                /* the next tag task also removes it */
              });
          }
          return null;
        })
        .then(function () {
          /* A repaired scene leaves the dead list too - the next check
             verifies the new URL. */
          if (!deadTagId) {
            return null;
          }
          return getClient()
            .mutate({
              mutation: BULK_SCENE_TAGS_DOC,
              variables: {
                input: { ids: [String(scene.id)], tag_ids: { ids: [deadTagId], mode: "REMOVE" } },
              },
            })
            .catch(function () {
              /* the next link check or tag task also removes it */
            });
        })
        .then(function () {
          var updated = Object.assign({}, scene, { urls: next });
          var state = sceneLinkState(updated, shared);
          dropFromDeadList(scene.id);
          /* The cache is keyed by tag+studio+depth and a scene can sit under
             several keys (its studio row and any parent rows) - update and
             drop it everywhere. */
          setScenesByStudio(function (prev) {
            var copy = {};
            Object.keys(prev).forEach(function (key) {
              var list = (prev[key] || []).map(function (row) {
                return row.id === scene.id ? Object.assign({}, row, { urls: next }) : row;
              });
              if (state.state === "ok") {
                list = list.filter(function (row) {
                  return row.id !== scene.id;
                });
              }
              copy[key] = list;
            });
            return copy;
          });
          if (
            state.state === "ok" &&
            (priorState === "archived" || priorState === "external" || priorState === "no_link")
          ) {
            /* Keep the counts honest until the next recompute. */
            recordDroppedScene(scene, studioId, priorState, priorUrl);
          }
          /* A saved link resolves the manual flag too - the user acted on
             the scene, whether it lands on the studio's site or not. */
          clearFlag(scene.id);
          advanceRepairQueue(scene);
          var publicUrl = publicFormOf(newUrl, shared, scene);
          var hasBoxRef = !!(stashDbRefFor(scene, boxInfo && boxInfo.endpoint) && publicUrl);
          var pendingRecorded = false;
          if (alsoStashDb) {
            /* The public form of the validated link goes to StashDB - never
               the member route. */
            queueStashDbEdit(scene, publicUrl);
          } else if (state.state === "ok" && hasBoxRef) {
            /* Nothing submitted - keep the update as a pending record so the
               StashDB option is not lost once the scene leaves the list. */
            recordPendingStashDb(scene, publicUrl);
            pendingRecorded = true;
          }
          var fromPending = !!(repair && repair.fromPending);
          if (state.state !== "ok") {
            Toast.success(
              fromPending
                ? "Link saved locally (it is still not on the studio's sites, so the StashDB record was left unchanged)"
                : "Link saved (it is still not on the studio's sites, so the scene stays listed)"
            );
          } else if (pendingRecorded) {
            Toast.success(
              fromPending
                ? "Link updated - the StashDB submission now carries the new URL; re-verify it in the StashDB updates box."
                : "Link repaired - the scene left the off-site list. StashDB update recorded as pending - verify and submit it from the StashDB updates box at the top of the panel."
            );
          } else {
            Toast.success(fromPending ? "Link updated" : "Link repaired - the scene left the off-site list");
          }
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
          setRepair(null);
        });
    }

    function deleteScene(scene) {
      var title = scene.title || "Untitled scene";
      var confirmed = window.confirm(
        'Delete "' +
          title +
          '" from Stash?\n\nThis removes the scene (and its metadata) from your library. A future full sync can re-import it while it still exists on StashDB.'
      );
      if (!confirmed) {
        return;
      }
      var studioId = scene.studio && scene.studio.id != null ? String(scene.studio.id) : null;
      var priorState = sceneLinkState(scene, shared).state;
      var priorUrl = siteUrls(sceneUrls(scene))[0] || "";
      getClient()
        .mutate({ mutation: SCENE_DESTROY_DOC, variables: { id: String(scene.id) } })
        .then(function () {
          setScenesByStudio(function (prev) {
            var copy = {};
            Object.keys(prev).forEach(function (key) {
              copy[key] = (prev[key] || []).filter(function (row) {
                return row.id !== scene.id;
              });
            });
            return copy;
          });
          if (priorState === "archived" || priorState === "external" || priorState === "no_link") {
            recordDroppedScene(scene, studioId, priorState, priorUrl);
          }
          clearFlag(scene.id);
          dropFromDeadList(scene.id);
          setRepair(null);
          Toast.success("Scene deleted");
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
        });
    }

    /* Queue a StashDB URL update. The browser cannot call StashDB (Stash's
       CSP blocks external connections), so the entry is written to the
       plugin settings and the "Submit StashDB Updates" task does the edit
       server-side - never with the member link. */
    function queueStashDbEdit(scene, publicUrl) {
      var ref = stashDbRefFor(scene, boxInfo && boxInfo.endpoint);
      if (!ref || !publicUrl) {
        Toast.error("StashDB submission skipped - no stash-box id for this scene.");
        return;
      }
      /* The pending list without this scene - filled by the first step below
         and read by the next one, so it lives in the function scope. */
      var pending = [];
      readConfiguration()
        .then(function (configuration) {
          var settingsNow = extractSettings(configuration);
          var queue = [];
          try {
            queue = JSON.parse(settingsNow.stashdb_queue || "[]");
          } catch (e) {
            queue = [];
          }
          if (!Array.isArray(queue)) {
            queue = [];
          }
          queue = queue.filter(function (entry) {
            return entry && String(entry.scene_id) !== String(scene.id);
          });
          queue.push({
            scene_id: String(scene.id),
            url: publicUrl,
            queued_at: new Date().toISOString(),
          });
          /* Submitting now - drop any pending record for the scene. */
          pending = parseJsonList(settingsNow.stashdb_pending).filter(function (entry) {
            return entry && String(entry.scene_id) !== String(scene.id);
          });
          return saveSettingsPatch({
            stashdb_queue: JSON.stringify(queue),
            stashdb_pending: JSON.stringify(pending),
          });
        })
        .then(function () {
          /* Submitting now - the scene's pending row goes right away. */
          setPendingListOverride(pending);
          return runPluginTask("Submit StashDB Updates", {});
        })
        .then(function () {
          Toast.success(
            "StashDB update queued - the submit task is running (result under Settings \u2192 Tasks \u2192 Logs)"
          );
        })
        .catch(function (err) {
          Toast.error(
            "Could not queue the StashDB update: " + (err && err.message ? err.message : err)
          );
        });
    }

    /* Remember a repair for later: no submission yet, just a record the panel
       shows with per-entry verification and a "Submit verified" action. */
    function recordPendingStashDb(scene, publicUrl) {
      var ref = stashDbRefFor(scene, boxInfo && boxInfo.endpoint);
      if (!ref || !publicUrl) {
        return;
      }
      /* The new pending list - filled by the first step below and shown by
         the next one, so it lives in the function scope. */
      var pending = [];
      readConfiguration()
        .then(function (configuration) {
          var settingsNow = extractSettings(configuration);
          pending = parseJsonList(settingsNow.stashdb_pending).filter(function (entry) {
            return entry && String(entry.scene_id) !== String(scene.id);
          });
          pending.push({
            scene_id: String(scene.id),
            title: scene.title || "",
            url: publicUrl,
            queued_at: new Date().toISOString(),
            verified: false,
          });
          return saveSettingsPatch({ stashdb_pending: JSON.stringify(pending) });
        })
        .then(function () {
          /* Show the new pending row right away - the panel's settings
             snapshot only refreshes on a page reload otherwise. */
          setPendingListOverride(pending);
        })
        .catch(function (err) {
          Toast.error(
            "Could not record the pending StashDB submission: " +
              (err && err.message ? err.message : err)
          );
        });
    }

    function updatePendingList(next) {
      setPendingListOverride(next);
      saveSettingsPatch({ stashdb_pending: JSON.stringify(next) }).catch(function (err) {
        Toast.error("Could not save the pending list: " + (err && err.message ? err.message : err));
      });
    }

    function togglePendingVerified(sceneId, verified) {
      var next = pendingEntries.map(function (entry) {
        if (entry && String(entry.scene_id) === String(sceneId)) {
          return Object.assign({}, entry, { verified: !!verified });
        }
        return entry;
      });
      updatePendingList(next);
    }

    /* Open the repair box for a scene from the StashDB updates inbox. The
       scene has left the lists when it was saved, so the inbox row is the
       only way back to its repair box. The live scene details (URLs, studio,
       performers) come from the inbox fetch; if they are not in yet, fetch
       them now so the box starts from the scene's real URLs. */
    function openPendingRepair(entry) {
      var sceneId = String(entry.scene_id);
      function open(scene) {
        var candidates = repairCandidates(scene, shared);
        var current = siteUrls(sceneUrls(scene))[0] || "";
        setRepair({
          sceneId: sceneId,
          /* Unlike a list scene, this one already has the saved link as its
             first URL - when no candidate is derived, start from it so the
             box edits what is there instead of an empty field. */
          value: candidates.length ? candidates[0].url : current,
          keep: true,
          verified: false,
          busy: false,
          /* The scene can still sit in a list too (the tag task has not
             caught up) - the flag keeps the box from opening twice. */
          fromPending: true,
        });
      }
      var info = pendingSceneInfo[sceneId];
      if (info) {
        open(info);
        return;
      }
      fetchKnownMissingScenes([sceneId]).then(function (scenesById) {
        var scene = scenesById[sceneId];
        if (!scene) {
          Toast.error("Could not load this scene from Stash - check it on its scene page instead.");
          return;
        }
        setPendingSceneInfo(function (prev) {
          var next = Object.assign({}, prev);
          next[sceneId] = scene;
          return next;
        });
        open(scene);
      });
    }

    /* The gate: only entries the human marked verified are submitted; the
       rest stay pending. */
    function submitPendingStashDb() {
      var verified = pendingEntries.filter(function (entry) {
        return entry && entry.verified;
      });
      if (!verified.length) {
        Toast.error("Nothing verified yet - open a link and tick its 'verified' box first.");
        return;
      }
      var remaining = pendingEntries.filter(function (entry) {
        return !(entry && entry.verified);
      });
      readConfiguration()
        .then(function (configuration) {
          var settingsNow = extractSettings(configuration);
          var byScene = {};
          parseJsonList(settingsNow.stashdb_queue).forEach(function (entry) {
            if (entry && entry.scene_id) {
              byScene[String(entry.scene_id)] = entry;
            }
          });
          verified.forEach(function (entry) {
            if (entry && entry.scene_id) {
              byScene[String(entry.scene_id)] = entry;
            }
          });
          var merged = Object.keys(byScene).map(function (key) {
            return byScene[key];
          });
          return saveSettingsPatch({
            stashdb_queue: JSON.stringify(merged),
            stashdb_pending: JSON.stringify(remaining),
          }).then(function () {
            setPendingListOverride(remaining);
          });
        })
        .then(function () {
          return runPluginTask("Submit StashDB Updates", {});
        })
        .then(function () {
          Toast.success(
            verified.length +
              " verified repair(s) queued - the submit task is running (result under Settings \u2192 Tasks \u2192 Logs)"
          );
        })
        .catch(function (err) {
          Toast.error(
            "Could not submit the pending repairs: " + (err && err.message ? err.message : err)
          );
        });
    }

    function discardPendingStashDb() {
      var confirmed = window.confirm(
        "Discard " +
          pendingEntries.length +
          " pending StashDB submission(s)? The local repairs stay; only the 'to submit' records are removed."
      );
      if (!confirmed) {
        return;
      }
      updatePendingList([]);
      Toast.success("Pending StashDB submissions discarded");
    }

    /* Remove one pending record from the inbox without submitting - for a
       repair that was already handled elsewhere (e.g. submitted from another
       Stash instance, since each instance keeps its own list) or is no
       longer wanted. Nothing is sent; the scene's saved links stay. */
    function discardPendingEntry(entry) {
      var sceneId = String(entry && entry.scene_id);
      var next = pendingEntries.filter(function (existing) {
        return !existing || String(existing.scene_id) !== sceneId;
      });
      updatePendingList(next);
      if (repair && repair.sceneId === sceneId && repair.fromPending) {
        /* The row's own repair box goes with it. */
        setRepair(null);
      }
      Toast.success("Pending StashDB submission discarded - the saved link stays");
    }

    /* The repair box for a scene - opened from the scene rows in the
       lists and from the StashDB updates inbox, where the scene has left
       the lists and the box is the only way to correct its link. */
    function repairBox(scene) {
      var sceneId = String(scene.id);
      var scenePageUrl = window.location.origin + "/scenes/" + sceneId;
      var site = siteUrls(sceneUrls(scene));
      /* The scene's cover image in Stash - a comparison aid while the site
         page (opened with verify) is checked against the scene. */
      var cover = scene.paths && scene.paths.screenshot ? scene.paths.screenshot : null;
      var candidates = repairCandidates(scene, shared);
      var suggested = candidates.length ? candidates[0] : null;
      /* The member-site search is offered on every box - any suggestion
         can turn out dead (legacy domains, moved pages). The same site
         gets one search link per performer, and the release year rides
         along on the title and search lines so the site's results are
         easy to filter for a human. */
      var searchUrl = memberSearchUrlFor(scene, shared);
      /* Site searches often miss a title because of its punctuation - a
         trailing "!" is enough. Offer the same search again with the
         special characters dropped whenever that changes the term. */
      var plainTitle = searchTermWithoutSpecialChars(scene.title);
      var plainSearchUrl = plainTitle ? memberSearchUrlFor(scene, shared, plainTitle) : null;
      var performerSearches = performerSearchLinksFor(scene, shared);
      var year = sceneYear(scene);
      var searchLabel =
        "Search the member site for \u201c" +
        (scene.title || "this title") +
        "\u201d" +
        (year ? " (" + year + ")" : "") +
        " \u2197";
      var plainSearchLabel =
        "\u201c" + plainTitle + "\u201d" + (year ? " (" + year + ")" : "") + " \u2197";
      /* Scene + performer names link to their Stash pages. */
      var performerNodes = (scene.performers || [])
        .filter(function (performer) {
          return performer && performer.name;
        })
        .map(function (performer, index) {
          return h(
            "span",
            { key: "repair-perf-" + (performer.id || index) },
            index ? ", " : "",
            performer.id
              ? h(
                  "a",
                  {
                    className: "sm-linkcheck-title-link",
                    href: window.location.origin + "/performers/" + performer.id,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "Open this performer in Stash",
                  },
                  performer.name
                )
              : performer.name
          );
        });
      return (
        h(
          "div",
          { key: "repair-" + sceneId, id: "sm-repair-" + sceneId, className: "sm-repair-box" },
          h(
            "div",
            { className: "sm-repair-title" },
            "Repair link - ",
            h(
              "a",
              {
                className: "sm-linkcheck-title-link",
                href: scenePageUrl,
                target: "_blank",
                rel: "noopener noreferrer",
                title: "Open this scene in Stash",
              },
              scene.title || "Untitled scene"
            ),
            year
              ? h(
                  "span",
                  {
                    className: "sm-repair-year",
                    title: "Released " + String(scene.date || year).trim(),
                  },
                  " (" + year + ")"
                )
              : null,
            performerNodes.length
              ? h("span", { className: "sm-repair-performers" }, " \u00b7 ", performerNodes)
              : null
          ),
          h("div", { className: "sm-repair-old" }, "Old: ", h("code", null, site.join("  ") || "(no link)")),
          suggested
            ? h(
                "div",
                { className: "sm-repair-label" },
                suggested.inferred
                  ? "Suggested - this studio's member route (from your \"" + suggested.routeMatch + "\" rule)"
                  : "Suggested - " + (suggested.member ? "archive unwrapped + your member route" : "archive unwrapped")
              )
            : null,
          h(
            "div",
            { className: "sm-repair-input-row" },
            h(Form.Control, {
              type: "text",
              className: "sm-repair-input",
              value: repair.value || "",
              placeholder: "https://...",
              title: "Paste the correct scene URL here, then verify and save",
              onChange: function (event) {
                /* Any edit re-locks the StashDB save until re-verified. */
                setRepair(Object.assign({}, repair, { value: event.target.value, verified: false }));
              },
            }),
            h(
              "a",
              {
                className: "sm-linkcheck-open",
                href: (repair.value || "").trim() || "#",
                target: "_blank",
                rel: "noopener noreferrer",
                title: "Open the entered URL in a new tab to check it (nothing is saved)",
                onClick: function (event) {
                  if (!(repair.value || "").trim()) {
                    event.preventDefault();
                    return;
                  }
                  /* Opening the link is the human check that unlocks the
                     StashDB save. */
                  setRepair(Object.assign({}, repair, { verified: true }));
                },
              },
              "verify \u2197"
            ),
            h(
              Button,
              {
                variant: "primary",
                size: "sm",
                disabled: repair.busy || !(repair.value || "").trim(),
                title:
                  "Save the link locally. Nothing is submitted now - a StashDB update is kept as a pending submission you can verify and send from the panel later.",
                onClick: function () {
                  saveRepair(scene, (repair.value || "").trim(), false);
                },
              },
              repair.busy ? "Saving\u2026" : "Save link"
            ),
            boxInfo && boxInfo.apiKey && stashDbRefFor(scene, boxInfo.endpoint)
              ? h(
                  Button,
                  {
                    variant: repair.verified ? "success" : "secondary",
                    size: "sm",
                    disabled: repair.busy || !(repair.value || "").trim() || !repair.verified,
                    title: repair.verified
                      ? "Save the link and sync the public (non-member) URL to StashDB now"
                      : "Locked until verified - open the link with verify \u2197 first, then this unlocks",
                    onClick: function () {
                      saveRepair(scene, (repair.value || "").trim(), true);
                    },
                  },
                  "Save & sync to StashDB"
                )
              : null,
            h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                disabled: repair.busy,
                title: "Close the repair box without saving anything",
                onClick: function () {
                  setRepair(null);
                },
              },
              "Cancel"
            ),
            h(
              "div",
              { className: "sm-repair-notpresent" },
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  disabled: repair.busy,
                  title:
                    "The page is no longer present on the studio's site - mark it as a known missing link: the scene leaves the lists and moves to Known missing links for a studio outreach export.",
                  onClick: function () {
                    markLinkMissing(scene);
                  },
                },
                "Link not present"
              ),
              h(
                "span",
                { className: "sm-small sm-muted" },
                " Not on the site any more? It moves to Known missing links below (un-mark any time)."
              )
            )
          ),
          h(
            "div",
            { className: "sm-repair-body" },
            h(
              "div",
              { className: "sm-repair-main" },
              h(
                "div",
                { className: "sm-repair-options" },
                h(
                  "label",
                  {
                    className: "sm-repair-keep",
                    title: "Keep the scene's current URLs below the new one (untick to replace them)",
                  },
                  h("input", {
                    type: "checkbox",
                    checked: repair.keep !== false,
                    onChange: function (event) {
                      setRepair(Object.assign({}, repair, { keep: event.target.checked }));
                    },
                  }),
                  " Keep the old link as an alternate"
                ),
                repair.fromPending
                  ? null
                  : h(
                      "label",
                      {
                        className: "sm-repair-next",
                        title:
                          "Save link, Save & sync to StashDB and Link not present move the box on to the next scene in this list - handy for working through a sub-site. Remembered in this browser.",
                      },
                      h("input", {
                        type: "checkbox",
                        checked: queueNext,
                        onChange: function (event) {
                          var next = { on: event.target.checked };
                          setRepairQueue(next);
                          writeUiPref("repairQueue", next);
                        },
                      }),
                      " Open the next scene after saving or Link not present"
                    )
              ),
              suggested && suggested.original && suggested.original !== repair.value
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "or ",
                    h(
                      "a",
                      {
                        title: "Fill the input with the unwrapped original URL - review or edit it before saving",
                        onClick: function () {
                          setRepair(Object.assign({}, repair, { value: suggested.original, verified: false }));
                        },
                      },
                      "use the original"
                    ),
                    ": ",
                    h("code", null, suggested.original)
                  )
                : null,
              suggested && searchUrl
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "Not the right page? ",
                    h(
                      "a",
                      {
                        href: searchUrl,
                        target: "_blank",
                        rel: "noopener noreferrer",
                        title: "Open the member site's search for this scene's title in a new tab",
                      },
                      searchLabel
                    ),
                    " and paste the correct URL above."
                  )
                : null,
              !suggested && searchUrl
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "Nothing suggested? ",
                    h(
                      "a",
                      {
                        href: searchUrl,
                        target: "_blank",
                        rel: "noopener noreferrer",
                        title: "Open the member site's search for this scene's title in a new tab",
                      },
                      searchLabel
                    ),
                    " - paste the scene's URL above when it turns up."
                  )
                : null,
              plainSearchUrl
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "No results? Search without the special characters: ",
                    h(
                      "a",
                      {
                        href: plainSearchUrl,
                        target: "_blank",
                        rel: "noopener noreferrer",
                        title:
                          "Open the member site's search for \u201c" +
                          plainTitle +
                          "\u201d - the same title with ! ? : and similar dropped, which site searches often miss",
                      },
                      plainSearchLabel
                    )
                  )
                : null,
              performerSearches.length
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "Search the member site for a performer: ",
                    performerSearches.map(function (link, index) {
                      return h(
                        "span",
                        { key: link.key },
                        index ? " \u00b7 " : "",
                        h(
                          "a",
                          {
                            href: link.url,
                            target: "_blank",
                            rel: "noopener noreferrer",
                            title:
                              "Open the member site's search results for \u201c" + link.name + "\u201d in a new tab",
                          },
                          link.name + " \u2197"
                        )
                      );
                    })
                  )
                : null,
              !suggested && !searchUrl
                ? h(
                    "div",
                    { className: "sm-repair-alt" },
                    "Tip: set the account's \"Member search URL\" (e.g. ",
                    h("code", null, "https://site-ma.brazzers.com/searchvideos?q={query}"),
                    ") to get a member-site search link for cases like this."
                  )
                : null,
            ),
            cover
              ? h(
                  "a",
                  {
                    className: "sm-repair-cover",
                    href: cover,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "The scene's cover image in Stash - open it full size to compare with the site page",
                  },
                  h("img", { src: cover, alt: "Scene cover" })
                )
              : null
          ),
          h(
            "div",
            { className: "sm-repair-hint" },
            "Saves as the scene's first URL. No suggestion? Paste the correct link, keep the archive as-is, or use Link not present when the page is gone from the studio's site."
          )
        )
      );
    }

    function sceneRow(scene, tagId, listKey) {
      var sceneId = String(scene.id);
      var state = sceneLinkState(scene, shared);
      var site = siteUrls(sceneUrls(scene));
      var host = state.host || (site.length ? hostOfUrl(site[0]) : "");
      var isRepairing = repair && repair.sceneId === sceneId;
      var hasFiles = !!(scene.files && scene.files.length);
      var scenePageUrl = window.location.origin + "/scenes/" + sceneId;
      var flaggedEntry = flaggedByScene[sceneId];
      var rows = [
        h(
          "div",
          { key: "scene-" + sceneId, className: "sm-linkcheck-scene" },
          h(
            "a",
            {
              className: "t sm-linkcheck-title-link",
              href: scenePageUrl,
              target: "_blank",
              rel: "noopener noreferrer",
            },
            scene.title || "Untitled scene"
          ),
          flaggedEntry
            ? h(
                "span",
                {
                  className: "sm-flag-chip",
                  title:
                    "Flagged manually from the scene page" +
                    (String(flaggedEntry.flagged_at || "").slice(0, 10)
                      ? " on " + String(flaggedEntry.flagged_at).slice(0, 10)
                      : "") +
                    " - the tag it carries is what keeps it in the list",
                },
                "\u2691 Flagged manually"
              )
            : null,
          host ? h("span", { className: "sm-host-chip warn" }, host) : null,
          linkCheckChip(scene),
          h(
            "button",
            {
              type: "button",
              className: "sm-repair-btn",
              onClick: function () {
                var candidates = repairCandidates(scene, shared);
                setRepair({
                  sceneId: sceneId,
                  listKey: listKey,
                  value: candidates.length ? candidates[0].url : "",
                  keep: true,
                  verified: false,
                  busy: false,
                });
              },
            },
            "Repair"
          ),
          h(
            "a",
            {
              href: scenePageUrl,
              className: "sm-linkcheck-open",
              target: "_blank",
              rel: "noopener noreferrer",
            },
            "Open \u2197"
          ),
          flaggedEntry
            ? h(
                "button",
                {
                  type: "button",
                  className: "sm-unflag-btn",
                  title:
                    "Remove the manual report - the link-state tag comes off too when the link no longer needs it",
                  onClick: function () {
                    unflagFlaggedScene(scene);
                  },
                },
                "Unflag"
              )
            : null,
          hasFiles
            ? null
            : h(
                "button",
                {
                  type: "button",
                  className: "sm-delete-btn",
                  title: "Delete this scene from Stash",
                  onClick: function () {
                    deleteScene(scene);
                  },
                },
                "Delete"
              )
        ),
      ];
      /* A box opened from the StashDB inbox (fromPending) renders under the
         pending row instead - the scene can sit in both places. A scene can
         also sit in the Reported broken links block and its studio row -
         each list renders the box from its own key only. */
      if (isRepairing && !repair.fromPending && repair.listKey === listKey) {
        rows.push(repairBox(scene));
      }
      return rows;
    }

    function groupBlock(kind) {
      var isOffsite = kind === "offsite";
      var isDead = kind === "dead";
      var tag = isDead ? deadTag : isOffsite ? offsiteTag : nolinkTag;
      var tagId = tag && tag.id;
      var countOf = function (studio) {
        return displayCount(kind, studio);
      };
      var allStudios = (report && report.studios) || [];
      var count = isDead
        ? Math.max(0, shownTotal("dead"))
        : Math.max(
            0,
            (isOffsite ? shownTotal("offsite") : shownTotal("no_link")) -
              knownMissingGroupCount(kind) -
              droppedGroupCount(kind) -
              silencedGroupCount(kind)
          );
      if (!count) {
        return null;
      }
      var expanded = !!openGroups[kind];
      var rows = [
        h(
          "div",
          { key: kind + "-head", className: "sm-linkcheck-head" + (isDead ? " sm-linkcheck-dead" : "") },
          h("span", { className: "name" }, isDead ? "\u2715 Dead links" : isOffsite ? "\u26a0 Off-site links" : "\u26a0 No link"),
          h("span", { className: "num" }, formatCount(count) + (count === 1 ? " scene" : " scenes")),
          isOffsite
            ? h(
                "span",
                { className: "sm-small sm-muted" },
                formatCount(
                  Math.max(
                    0,
                    shownTotal("offsite_archived") -
                      knownMissingStateCount("archived") -
                      droppedStateCount("archived") -
                      silencedStateCount("archived")
                  )
                ) +
                  " archived \u00b7 " +
                  formatCount(
                    Math.max(
                      0,
                      shownTotal("offsite_external") -
                        knownMissingStateCount("external") -
                        droppedStateCount("external") -
                        silencedStateCount("external")
                    )
                  ) +
                  " external"
              )
            : isDead
            ? h("span", { className: "sm-small sm-muted" }, "returned 404 or 410 - verify before deleting")
            : h("span", { className: "sm-small sm-muted" }, "nothing the watch button can open"),
          h("span", { className: "sm-grow" }),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setOpenGroups(function (prev) {
                  var next = Object.assign({}, prev);
                  if (next[kind]) {
                    delete next[kind];
                  } else {
                    next[kind] = true;
                  }
                  return next;
                });
              },
            },
            expanded ? "Hide studios" : "Show studios"
          )
        ),
      ];
      if (!expanded) {
        return rows;
      }
      if (!tagId) {
        rows.push(
          h(
            "div",
            { key: kind + "-notag", className: "sm-small sm-muted" },
            'The "' +
              (isDead
                ? settingsDeadLinkTagName(settings)
                : isOffsite
                ? settingsOffsiteTagName(settings)
                : settingsNoLinkTagName(settings)) +
              '" tag does not exist yet - run the sync or tag task first.'
          )
        );
        return rows;
      }
      /* Group the qualifying studios under their network, like the coverage
         report: the network row carries the rollup, its sub-studios nest
         underneath and can be collapsed. Only rows that actually have
         sub-studio rows count as networks. */
      var blocks = [];
      var claimed = {};
      var parentIds = {};
      allStudios.forEach(function (studio) {
        if (studio.group_id != null) {
          parentIds[String(studio.group_id)] = true;
        }
      });
      allStudios.forEach(function (studio) {
        if (studio.group_id) {
          return;
        }
        if (!parentIds[String(studio.id)]) {
          /* No sub-studio rows to nest - render standalone. */
          return;
        }
        var children = allStudios
          .filter(function (child) {
            return child.group_id != null && String(child.group_id) === String(studio.id) && countOf(child) > 0;
          })
          .sort(function (a, b) {
            return countOf(b) - countOf(a);
          });
        if (countOf(studio) <= 0 && children.length === 0) {
          /* Neither the network nor any of its sub-studios has scenes. */
          return;
        }
        claimed[String(studio.id)] = true;
        children.forEach(function (child) {
          claimed[String(child.id)] = true;
        });
        blocks.push({ network: studio, children: children });
      });
      /* Rows whose network did not qualify keep a standalone row. */
      allStudios.forEach(function (studio) {
        if (countOf(studio) <= 0) {
          return;
        }
        if (studio.id != null && claimed[String(studio.id)]) {
          return;
        }
        claimed[String(studio.id)] = true;
        blocks.push({ network: null, children: [studio] });
      });
      blocks.sort(function (a, b) {
        var aCount = a.network
          ? countOf(a.network)
          : a.children.reduce(function (sum, child) {
              return sum + countOf(child);
            }, 0);
        var bCount = b.network
          ? countOf(b.network)
          : b.children.reduce(function (sum, child) {
              return sum + countOf(child);
            }, 0);
        return bCount - aCount;
      });
      if (isOffsite) {
        var hostCounts = {};
        blocks.forEach(function (block) {
          var hosts = block.network ? adjustedOffsiteHosts(block.network) : adjustedOffsiteHosts(block.children[0]);
          Object.keys(hosts).forEach(function (host) {
            hostCounts[host] = (hostCounts[host] || 0) + hosts[host];
          });
        });
        var topHosts = Object.keys(hostCounts)
          .sort(function (a, b) {
            return hostCounts[b] - hostCounts[a];
          })
          .slice(0, 4);
        if (topHosts.length) {
          rows.push(
            h(
              "div",
              { key: kind + "-hosts", className: "sm-row", style: { margin: ".5rem 0 .6rem" } },
              topHosts.map(function (host) {
                return h("span", { key: host, className: "sm-host-chip warn" }, host + " \u00b7 " + formatCount(hostCounts[host]));
              })
            )
          );
        }
      }

      function buildStudioRow(studio, isNetwork) {
        var studioId = String(studio.id);
        var isOpen = !!expandedStudios[studioId];
        var studioHosts = isDead ? {} : adjustedOffsiteHosts(studio);
        var chips = Object.keys(studioHosts)
          .sort(function (a, b) {
            return studioHosts[b] - studioHosts[a];
          })
          .slice(0, 3);
        /* Networks show their own direct scenes (depth 0); studios show the
           studio and its descendants (depth -1). */
        var depth = isNetwork ? 0 : -1;
        var ownCount = 0;
        if (isNetwork) {
          var childrenCount = allStudios.reduce(function (sum, child) {
            if (child.group_id != null && String(child.group_id) === studioId) {
              return sum + countOf(child);
            }
            return sum;
          }, 0);
          ownCount = countOf(studio) - childrenCount;
        }
        var showScenes = !isNetwork || ownCount > 0;
        var draftOpen = !isDead && !!(silenceDraft && silenceDraft.studioId === studioId && silenceDraft.kind === kind);
        var cacheKey = sceneKey(tagId, studioId, depth);
        var list = scenesByStudio[cacheKey];
        var studioRows = [
          h(
            "div",
            {
              key: kind + "-studio-" + studioId,
              className: "sm-coverage-row" + (isNetwork ? " sm-coverage-network" : " sm-coverage-child"),
            },
            studio.id
              ? h(
                  "a",
                  {
                    href: studioScenesUrl(studio),
                    className: "sm-coverage-name sm-coverage-link",
                    title: "Open this studio's scenes in Stash",
                    onClick: function (event) {
                      event.preventDefault();
                      history.push(studioScenesUrl(studio));
                    },
                  },
                  studio.name
                )
              : h("span", { className: "sm-coverage-name" }, studio.name),
            isNetwork
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "sm-studios-toggle sm-small",
                    onClick: function () {
                      toggleGroup(studioId);
                    },
                  },
                  collapsedGroups[studioId] ? "Show sub-studios" : "Hide sub-studios"
                )
              : null,
            chips.map(function (host) {
              return h("span", { key: host, className: "sm-host-chip" }, host + " \u00b7 " + formatCount(studioHosts[host]));
            }),
            h("span", { className: "sm-grow" }),
            h("span", { className: "sm-small" }, h("b", null, formatCount(countOf(studio))), " scenes"),
            h(
              "button",
              {
                type: "button",
                className: "sm-studios-toggle sm-small",
                disabled: linkBusy || !studio.id,
                title:
                  "Check this studio's actual watch/member links in a paced batch (cached, no cookies, max " +
                  linkBatch +
                  " per run)",
                onClick: function () {
                  runLinkCheck({ studio_id: studioId, depth: depth });
                },
              },
              "Check links"
            ),
            showScenes
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "sm-studios-toggle sm-small",
                    onClick: function () {
                      toggleStudio(tagId, studioId, depth);
                    },
                  },
                  isOpen ? "Hide scenes" : "Show scenes"
                )
              : null,
            isDead
              ? null
              : h(
                  "button",
                  {
                    type: "button",
                    className: "sm-studios-toggle sm-small",
                    disabled: !!silencingStudio,
                    title: draftOpen
                      ? "Close the Silence box without hiding anything"
                      : "Silence this " +
                        (isNetwork ? "network's" : "sub-site's") +
                        " current scenes - a confirm box opens first (verify the scenes inside if you want); confirming drops them out of the lists and counts until restored.",
                    onClick: function () {
                      if (draftOpen) {
                        setSilenceDraft(null);
                      } else {
                        setSilenceDraft({ studioId: studioId, kind: kind, name: studio.name || "", verified: false });
                      }
                    },
                  },
                  silencingStudio === studioId ? "Silencing\u2026" : draftOpen ? "Cancel" : "Silence"
                )
          ),
        ];
        if (draftOpen) {
          studioRows.push(silenceBox(studio, isNetwork, countOf(studio)));
        }
        if (showScenes && isOpen) {
          if (list) {
            var visibleScenes = list.filter(function (scene) {
              var visibleId = String(scene.id);
              return !knownMissingByScene[visibleId] && !droppedScenes[visibleId] && !silencedByScene[visibleId];
            });
            if (visibleScenes.length) {
              visibleScenes.forEach(function (scene) {
                studioRows = studioRows.concat(sceneRow(scene, tagId, cacheKey));
              });
            } else if (list.length) {
              studioRows.push(
                h(
                  "div",
                  { key: kind + "-known-" + studioId, className: "sm-small sm-muted" },
                  "All the scenes here have left this list (repaired, deleted, or known missing)."
                )
              );
            } else {
              studioRows.push(
                h("div", { key: kind + "-empty-" + studioId, className: "sm-small sm-muted" }, "No scenes carry the tag anymore - recompute the report.")
              );
            }
          } else if (loadingStudios[cacheKey]) {
            studioRows.push(
              h(
                "div",
                { key: kind + "-loading-" + studioId, className: "sm-small sm-muted" },
                h(Spinner, { animation: "border", size: "sm" }),
                " Loading scenes\u2026"
              )
            );
          }
        }
        return studioRows;
      }

      blocks.forEach(function (block) {
        if (block.network) {
          rows = rows.concat(buildStudioRow(block.network, true));
          if (!collapsedGroups[String(block.network.id)]) {
            block.children.forEach(function (child) {
              rows = rows.concat(buildStudioRow(child, false));
            });
          }
        } else {
          block.children.forEach(function (child) {
            rows = rows.concat(buildStudioRow(child, false));
          });
        }
      });
      return rows;
    }

    /* The Reported broken links block: scenes flagged by hand from their
       scene page. It sits above the automatic groups so the user's own
       reports are the first thing to work through; each row carries the
       same Repair/Open/Delete actions as the studio lists plus Unflag, to
       take the report back. */
    function flaggedBlock() {
      if (!flaggedEntries.length) {
        return null;
      }
      var visible = flaggedEntries
        .filter(function (flagEntry) {
          var flagSceneId = String(flagEntry.scene_id);
          return !knownMissingByScene[flagSceneId] && !droppedScenes[flagSceneId] && !silencedByScene[flagSceneId];
        })
        .sort(function (a, b) {
          return String((b && b.flagged_at) || "").localeCompare(String((a && a.flagged_at) || ""));
        });
      var rows = [
        h(
          "div",
          { key: "reported-head", className: "sm-linkcheck-head sm-linkcheck-flagged" },
          h("span", { className: "name" }, "\u2691 Reported broken links"),
          h("span", { className: "num" }, formatCount(visible.length) + (visible.length === 1 ? " scene" : " scenes")),
          h("span", { className: "sm-small sm-muted" }, "flagged by hand from the scene page"),
          h("span", { className: "sm-grow" }),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setFlaggedOpen(!flaggedOpen);
              },
            },
            flaggedOpen ? "Hide list" : "Show list"
          )
        ),
      ];
      if (!flaggedOpen) {
        return rows;
      }
      if (!visible.length) {
        rows.push(
          h(
            "div",
            { key: "reported-empty", className: "sm-small sm-muted" },
            "Nothing to fix here - every reported scene has left the list (repaired, deleted, known missing or silenced)."
          )
        );
        return rows;
      }
      visible.forEach(function (flagEntry) {
        var flagSceneId = String(flagEntry.scene_id);
        var live = flaggedSceneInfo[flagSceneId];
        var scene =
          live ||
          {
            id: flagEntry.scene_id,
            title: flagEntry.title || "",
            urls: flagEntry.url ? [flagEntry.url] : [],
            studio: { id: flagEntry.studio_id || null, name: flagEntry.studio || "" },
          };
        rows = rows.concat(sceneRow(scene, null, "flagged"));
      });
      return rows;
    }

    /* The Known missing links block: scenes whose page is verified gone from
       the studio's site. Collapsed by default; expanded it lists the scenes
       per studio with their links and the studio outreach export. */
    function knownMissingBlock() {
      if (!knownMissingEntries.length) {
        return null;
      }
      var sorted = knownMissingEntries.slice().sort(function (a, b) {
        var studioA = String((a && a.studio) || "").toLowerCase();
        var studioB = String((b && b.studio) || "").toLowerCase();
        if (studioA !== studioB) {
          return studioA < studioB ? -1 : 1;
        }
        return String((a && a.title) || "").toLowerCase() < String((b && b.title) || "").toLowerCase() ? -1 : 1;
      });
      var rows = [
        h(
          "div",
          { key: "known-head", className: "sm-linkcheck-head sm-linkcheck-known" },
          h("span", { className: "name" }, "\u2713 Known missing links"),
          h("span", { className: "num" }, formatCount(sorted.length) + (sorted.length === 1 ? " scene" : " scenes")),
          h("span", { className: "sm-small sm-muted" }, "verified not present on the studio's site"),
          h("span", { className: "sm-grow" }),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setKnownMissingOpen(!knownMissingOpen);
              },
            },
            knownMissingOpen ? "Hide list" : "Show list"
          )
        ),
      ];
      if (!knownMissingOpen) {
        return rows;
      }
      var exportButton = function (key, label, title, onClick) {
        return h(
          Button,
          {
            key: key,
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: knownMissingBusy,
            title: title,
            onClick: onClick,
          },
          label
        );
      };
      rows.push(
        h(
          "div",
          { key: "known-export", className: "sm-row sm-known-export" },
          h(
            "span",
            { className: "sm-small" },
            h("b", null, formatCount(knownMissingSelectedEntries.length)),
            " of " + formatCount(sorted.length) + " selected"
          ),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setKnownMissingGroupSelected(sorted, true);
              },
            },
            "All"
          ),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setKnownMissingGroupSelected(sorted, false);
              },
            },
            "None"
          ),
          exportButton(
            "copy",
            "Copy e-mail template",
            "Copy a ready-to-send e-mail (subject, greeting, listing) for the ticked scenes to the clipboard",
            copyKnownMissing
          ),
          exportButton("email", "Download e-mail TXT", "The same ready-to-send e-mail as a .txt file", function () {
            exportKnownMissing("email");
          }),
          exportButton("txt", "Download listing TXT", "The plain per-studio listing", function () {
            exportKnownMissing("txt");
          }),
          exportButton("csv", "Export CSV", "One row per selected scene, with performer profile links", function () {
            exportKnownMissing("csv");
          }),
          exportButton("json", "Export JSON", "Structured data: performer objects with profile links", function () {
            exportKnownMissing("json");
          }),
          knownMissingBusy ? h(Spinner, { animation: "border", size: "sm" }) : null,
          h(
            "span",
            { className: "sm-small sm-muted" },
            "Tick the scenes to include - all are ticked by default. Links point at your other known sites only, never StashDB."
          )
        )
      );
      var studioOrder = [];
      var byStudio = {};
      sorted.forEach(function (entry) {
        var studio = (entry && entry.studio) || "Unknown studio";
        if (!byStudio[studio]) {
          byStudio[studio] = [];
          studioOrder.push(studio);
        }
        byStudio[studio].push(entry);
      });
      studioOrder.forEach(function (studio) {
        var entries = byStudio[studio];
        var allSelected = entries.every(function (entry) {
          return !knownMissingUnselected[String(entry.scene_id)];
        });
        rows.push(
          h(
            "div",
            { key: "known-studio-" + studio, className: "sm-coverage-row sm-coverage-child" },
            h(
              "label",
              { className: "sm-known-check", title: "Tick/untick all of this studio's scenes for the exports" },
              h("input", {
                type: "checkbox",
                checked: allSelected,
                onChange: function (event) {
                  setKnownMissingGroupSelected(entries, event.target.checked);
                },
              })
            ),
            h("span", { className: "sm-coverage-name" }, studio),
            h("span", { className: "sm-grow" }),
            h(
              "span",
              { className: "sm-small" },
              h("b", null, formatCount(entries.length)),
              " scene" + (entries.length === 1 ? "" : "s")
            )
          )
        );
        entries.forEach(function (entry) {
          var entryId = String(entry.scene_id);
          var entrySelected = !knownMissingUnselected[entryId];
          var scenePageUrl = window.location.origin + "/scenes/" + entryId;
          var storedUrl = String(entry.url || "");
          var expectedUrl = String(entry.expected_url || "");
          var memberUrl = String(entry.member_url || "");
          var stateLabel =
            entry.state === "no_link" ? "no link" : entry.state === "external" ? "external" : "archived";
          var storedIsArchive = storedUrl && ARCHIVE_URL_HOSTS.indexOf(hostOfUrl(storedUrl)) !== -1;
          rows.push(
            h(
              "div",
              { key: "known-" + entryId, className: "sm-linkcheck-scene" + (entrySelected ? "" : " sm-known-off") },
              h(
                "label",
                { className: "sm-known-check", title: "Include this scene in the exports" },
                h("input", {
                  type: "checkbox",
                  checked: entrySelected,
                  onChange: function (event) {
                    setKnownMissingSceneSelected(entryId, event.target.checked);
                  },
                })
              ),
              h(
                "a",
                {
                  className: "t sm-linkcheck-title-link",
                  href: scenePageUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                },
                entry.title || "Untitled scene"
              ),
              h("span", { className: "sm-host-chip" }, stateLabel),
              storedUrl
                ? h(
                    "a",
                    { className: "sm-linkcheck-open", href: storedUrl, target: "_blank", rel: "noopener noreferrer" },
                    storedIsArchive ? "Archive \u2197" : "Stored link \u2197"
                  )
                : null,
              expectedUrl && expectedUrl !== storedUrl
                ? h(
                    "a",
                    {
                      className: "sm-linkcheck-open",
                      href: expectedUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      title: "The page this scene should be on",
                    },
                    "Expected \u2197"
                  )
                : null,
              memberUrl
                ? h(
                    "a",
                    {
                      className: "sm-linkcheck-open",
                      href: memberUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                      title: "The member route that was checked",
                    },
                    "Member \u2197"
                  )
                : null,
              entry.marked_at
                ? h("span", { className: "sm-small sm-muted" }, "marked " + String(entry.marked_at).slice(0, 10))
                : null,
              h(
                "button",
                {
                  type: "button",
                  className: "sm-studios-toggle sm-small",
                  title: "Put the scene back in the broken links list",
                  onClick: function () {
                    unmarkLinkMissing(entryId, entry.title);
                  },
                },
                "Restore"
              )
            )
          );
        });
      });
      return rows;
    }

    /* The Silenced block: sub-sites whose current scenes were silenced.
       Collapsed by default; expanded it lists the records with a restore. */
    function silencedBlock() {
      if (!silencedEntries.length) {
        return null;
      }
      var sorted = silencedEntries.slice().sort(function (a, b) {
        var nameA = String((a && a.studio) || "").toLowerCase();
        var nameB = String((b && b.studio) || "").toLowerCase();
        return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
      });
      var totalScenes = silencedSceneCount();
      var rows = [
        h(
          "div",
          { key: "silenced-head", className: "sm-linkcheck-head sm-linkcheck-silenced" },
          h("span", { className: "name" }, "\uD83D\uDD07 Silenced"),
          h(
            "span",
            { className: "num" },
            formatCount(totalScenes) + (totalScenes === 1 ? " scene" : " scenes")
          ),
          h("span", { className: "sm-small sm-muted" }, "hidden until restored - new scenes still show up"),
          h("span", { className: "sm-grow" }),
          h(
            "button",
            {
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: function () {
                setSilencedOpen(!silencedOpen);
              },
            },
            silencedOpen ? "Hide list" : "Show list"
          )
        ),
      ];
      if (!silencedOpen) {
        return rows;
      }
      sorted.forEach(function (record) {
        var studioId = String((record && record.studio_id) || "");
        var name = (record && record.studio) || "Unknown sub-site";
        var count = ((record && record.scenes) || []).length;
        var silencedDate = String((record && record.silenced_at) || "").slice(0, 10);
        var studioRef = { id: studioId, name: name };
        rows.push(
          h(
            "div",
            { key: "silenced-" + studioId, className: "sm-coverage-row sm-coverage-child" },
            studioId
              ? h(
                  "a",
                  {
                    href: studioScenesUrl(studioRef),
                    className: "sm-coverage-name sm-coverage-link",
                    title: "Open this studio's scenes in Stash",
                    onClick: function (event) {
                      event.preventDefault();
                      history.push(studioScenesUrl(studioRef));
                    },
                  },
                  name
                )
              : h("span", { className: "sm-coverage-name" }, name),
            h(
              "span",
              { className: "sm-small" },
              h("b", null, formatCount(count)),
              " scene" + (count === 1 ? "" : "s")
            ),
            silencedDate ? h("span", { className: "sm-small sm-muted" }, "silenced " + silencedDate) : null,
            h("span", { className: "sm-grow" }),
            h(
              "button",
              {
                type: "button",
                className: "sm-studios-toggle sm-small",
                title: "Put these scenes back in the broken links lists",
                onClick: function () {
                  restoreSilenced(studioId, name);
                },
              },
              "Restore"
            )
          )
        );
      });
      return rows;
    }

    var allExpanded = !!(openGroups.offsite || openGroups.nolink || openGroups.dead);
    var catalog = totals.subscribed || 0;
    var queuePending = 0;
    try {
      var queueList = JSON.parse(settings.stashdb_queue || "[]");
      queuePending = Array.isArray(queueList) ? queueList.length : 0;
    } catch (e) {
      queuePending = 0;
    }
    var lastSubmit = null;
    try {
      lastSubmit = JSON.parse(settings.stashdb_submissions || "null");
    } catch (e) {
      lastSubmit = null;
    }
    var pendingVerified = pendingEntries.filter(function (entry) {
      return entry && entry.verified;
    }).length;
    var pendingRows = pendingEntries.length
      ? h(
          "div",
          { key: "stashdb-pending", className: "sm-stashdb-pending" },
          pendingEntries.map(function (entry) {
            var sceneId = String(entry.scene_id);
            var url = String(entry.url || "");
            var host = hostOfUrl(url);
            /* The fetched scene gives the row what the repair box has: the
               release year and the performers, each linking to Stash. */
            var info = pendingSceneInfo[sceneId] || null;
            var isRepairing = repair && repair.sceneId === sceneId;
            var year = info ? sceneYear(info) : "";
            var performerNodes = ((info && info.performers) || [])
              .filter(function (performer) {
                return performer && performer.name;
              })
              .map(function (performer, index) {
                return h(
                  "span",
                  { key: "pending-perf-" + (performer.id || index) },
                  index ? ", " : "",
                  performer.id
                    ? h(
                        "a",
                        {
                          className: "sm-linkcheck-title-link",
                          href: window.location.origin + "/performers/" + performer.id,
                          target: "_blank",
                          rel: "noopener noreferrer",
                          title: "Open this performer in Stash",
                        },
                        performer.name
                      )
                    : performer.name
                );
              });
            return h(
              "div",
              { key: "pending-" + sceneId, className: "sm-stashdb-pending-item" },
              h(
                "div",
                { className: "sm-stashdb-pending-row" },
                h(
                  "a",
                  {
                    className: "t sm-linkcheck-title-link",
                    href: window.location.origin + "/scenes/" + sceneId,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "Open this scene in Stash",
                  },
                  (info && info.title) || entry.title || "Scene " + sceneId
                ),
                year ? h("span", { className: "sm-repair-year" }, " (" + year + ")") : null,
                performerNodes.length
                  ? h("span", { className: "sm-repair-performers" }, " \u00b7 ", performerNodes)
                  : null,
                host ? h("span", { className: "sm-host-chip" }, host) : null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "sm-repair-btn",
                    title:
                      "Open the repair box for this scene - it has left the lists, so this is where a wrong link gets corrected (or Link not present drops it from the inbox)",
                    onClick: function () {
                      openPendingRepair(entry);
                    },
                  },
                  "Repair"
                ),
                h(
                  "a",
                  {
                    className: "sm-linkcheck-open",
                    href: url,
                    target: "_blank",
                    rel: "noopener noreferrer",
                  },
                  "Open to check \u2197"
                ),
                h(
                  "label",
                  { className: "sm-repair-keep" },
                  h("input", {
                    type: "checkbox",
                    checked: !!entry.verified,
                    onChange: function (event) {
                      togglePendingVerified(sceneId, event.target.checked);
                    },
                  }),
                  " verified"
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "sm-studios-toggle sm-small",
                    title:
                      "Remove this one from the inbox without submitting it - for a repair already handled elsewhere (say, submitted from another Stash instance). The saved link stays.",
                    onClick: function () {
                      discardPendingEntry(entry);
                    },
                  },
                  "Discard"
                )
              ),
              isRepairing && repair.fromPending && info ? repairBox(info) : null
            );
          })
        )
      : null;
    /* The StashDB updates inbox - pinned at the TOP of the panel so a repair
       saved with "Save link" is seen without scrolling. Blue (the
       repair-box accent) while repairs are waiting, so it reads apart from
       the plain broken-link heads below. */
    var stashDbInbox = null;
    if (pendingEntries.length || queuePending || (lastSubmit && lastSubmit.finished_at)) {
      var inboxHead = [
        h(
          "span",
          { key: "name", className: "name" },
          (pendingEntries.length ? "\u26a0 " : "") + "StashDB updates"
        ),
      ];
      if (pendingEntries.length) {
        inboxHead.push(
          h(
            "span",
            { key: "pending", className: "num" },
            pendingEntries.length +
              " repair" +
              (pendingEntries.length === 1 ? "" : "s") +
              " awaiting submission (" +
              pendingVerified +
              " verified)"
          )
        );
      } else if (queuePending) {
        inboxHead.push(
          h(
            "span",
            { key: "queued", className: "num" },
            queuePending + " update" + (queuePending === 1 ? "" : "s") + " queued for submission"
          )
        );
      }
      inboxHead.push(h("span", { key: "grow", className: "sm-grow" }));
      if (pendingEntries.length) {
        inboxHead.push(
          h(
            Button,
            {
              key: "submit-verified",
              variant: "primary",
              size: "sm",
              disabled: !pendingVerified,
              title: pendingVerified
                ? "Queue the verified repairs and run the submit task"
                : "Open each link and tick its 'verified' box first",
              onClick: submitPendingStashDb,
            },
            "Submit verified" + (pendingVerified ? " (" + pendingVerified + ")" : "")
          )
        );
        inboxHead.push(
          h(
            "button",
            {
              key: "discard",
              type: "button",
              className: "sm-studios-toggle sm-small",
              onClick: discardPendingStashDb,
            },
            "Discard all"
          )
        );
      }
      var inboxFoot = [];
      if (pendingEntries.length && queuePending) {
        inboxFoot.push(
          h(
            "span",
            { key: "queued" },
            queuePending + " update" + (queuePending === 1 ? "" : "s") + " queued for StashDB"
          )
        );
      }
      if (lastSubmit && Array.isArray(lastSubmit.results)) {
        var submitCounts = { submitted: 0, skipped: 0, error: 0, would_submit: 0 };
        lastSubmit.results.forEach(function (entry) {
          if (entry && submitCounts[entry.status] != null) {
            submitCounts[entry.status] += 1;
          }
        });
        var bits = [];
        if (submitCounts.submitted) {
          bits.push(submitCounts.submitted + " submitted");
        }
        if (submitCounts.skipped) {
          bits.push(submitCounts.skipped + " already there");
        }
        if (submitCounts.error) {
          bits.push(submitCounts.error + " failed (will retry)");
        }
        if (submitCounts.would_submit) {
          bits.push(submitCounts.would_submit + " dry-run");
        }
        inboxFoot.push(
          h(
            "span",
            { key: "last" },
            "last submit " +
              (lastSubmit.finished_at || "?") +
              (bits.length ? ": " + bits.join(", ") : ": nothing to submit")
          )
        );
      }
      stashDbInbox = h(
        "div",
        {
          key: "stashdb-inbox",
          className: "sm-stashdb-inbox" + (pendingEntries.length ? " sm-stashdb-inbox-attn" : ""),
        },
        h("div", { className: "sm-stashdb-inbox-head" }, inboxHead),
        pendingRows,
        inboxFoot.length
          ? h("div", { className: "sm-small sm-muted sm-stashdb-status" }, inboxFoot)
          : null
      );
    }
    var knownOffsiteShown = Math.max(
      0,
      shownTotal("offsite") -
        knownMissingGroupCount("offsite") -
        droppedGroupCount("offsite") -
        silencedGroupCount("offsite")
    );
    var knownArchivedShown = Math.max(
      0,
      shownTotal("offsite_archived") -
        knownMissingStateCount("archived") -
        droppedStateCount("archived") -
        silencedStateCount("archived")
    );
    var knownExternalShown = Math.max(
      0,
      shownTotal("offsite_external") -
        knownMissingStateCount("external") -
        droppedStateCount("external") -
        silencedStateCount("external")
    );
    var knownNoLinkShown = Math.max(
      0,
      shownTotal("no_link") - knownMissingGroupCount("nolink") - droppedGroupCount("nolink") - silencedGroupCount("nolink")
    );
    return h(
      "div",
      { className: "sm-linkcheck" },
      stashDbInbox,
      h(
        "div",
        { className: "sm-coverage-totals sm-linkcheck-totals" },
        h(
          "span",
          null,
          h("strong", null, formatCount(knownOffsiteShown)),
          " off-site links (" + formatPercentDecimal(knownOffsiteShown, catalog) + ") \u00b7 ",
          h("strong", { className: "sm-missing-count" }, formatCount(knownArchivedShown)),
          " archived \u00b7 ",
          h("strong", { className: "sm-missing-count" }, formatCount(knownExternalShown)),
          " external \u00b7 ",
          h("strong", { className: knownNoLinkShown ? "sm-missing-count" : null }, formatCount(knownNoLinkShown)),
          " no link (" + formatPercentDecimal(knownNoLinkShown, catalog) + ")"
        ),
        flaggedShown
          ? h(
              "span",
              {
                key: "flags",
                className: "sm-flag-count",
                title: "Scenes reported as broken from their scene page - cleared by Repair or Delete",
              },
              "\u2691 " + formatCount(flaggedShown) + " flagged manually"
            )
          : null,
        h("span", { className: "sm-grow" }),
        h(
          "button",
          {
            type: "button",
            className: "sm-studios-toggle sm-small",
            onClick: toggleExpandAll,
          },
          allExpanded ? "Collapse all" : "Expand all"
        )
      ),
      h(
        "div",
        { className: "sm-row sm-linkcheck-controls", key: "linkcheck-controls" },
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: linkBusy,
            title:
              "Check the next batch of actual watch/member links (at most " +
              linkBatch +
              " per run). Manual only: one request at a time, " +
              "paced per host, cached, no cookies; archive and metadata links are skipped.",
            onClick: function () {
              runLinkCheck({});
            },
          },
          linkBusy ? "Checking\u2026" : "Check links (next " + linkBatch + ")"
        ),
        h("span", { className: "sm-small sm-muted" }, linkCheckSummary())
      ),
      linkCheckIssuesBlock(),
      flaggedBlock(),
      groupBlock("dead"),
      groupBlock("offsite"),
      groupBlock("nolink"),
      knownMissingBlock(),
      silencedBlock()
    );
  }

  /* The same repair/search helpers as the Broken or missing links dialog,
     inlined for a Missing or Removed preview row. */
  function MissingRemovedRepairBox(props) {
    var scene = props.scene;
    var shared = props.shared || {};
    var boxInfo = props.boxInfo || null;
    var Toast = api.hooks.useToast();
    var site = siteUrls(sceneUrls(scene));
    var candidates = repairCandidates(scene, shared);
    var suggested = candidates.length ? candidates[0] : null;
    var initial = suggested ? suggested.url : site[0] || "";
    var valueState = useState(initial);
    var value = valueState[0];
    var setValue = valueState[1];
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var searchUrl = memberSearchUrlFor(scene, shared);
    var plainTitle = searchTermWithoutSpecialChars(scene.title);
    var plainSearchUrl = plainTitle ? memberSearchUrlFor(scene, shared, plainTitle) : null;
    var performerSearches = performerSearchLinksFor(scene, shared);
    var year = sceneYear(scene);
    var cover = scene.paths && scene.paths.screenshot ? scene.paths.screenshot : null;
    var scenePageUrl = window.location.origin + "/scenes/" + String(scene.id);
    var endpoint = boxInfo && boxInfo.endpoint ? boxInfo.endpoint : "";
    var stashId = stashDbRefFor(scene, endpoint) || "";
    if (!stashId && Array.isArray(scene.stash_ids)) {
      for (var i = 0; i < scene.stash_ids.length; i++) {
        if (scene.stash_ids[i] && scene.stash_ids[i].stash_id) {
          stashId = String(scene.stash_ids[i].stash_id);
          break;
        }
      }
    }
    var base = stashBoxBaseUrl(endpoint);
    var stashdbUrl = base && stashId ? base + "/scenes/" + encodeURIComponent(stashId) : "";
    var performerNodes = (scene.performers || [])
      .filter(function (performer) {
        return performer && performer.name;
      })
      .map(function (performer, index) {
        return h(
          "span",
          { key: "missing-removed-perf-" + (performer.id || index) },
          index ? ", " : "",
          performer.id
            ? h(
                "a",
                {
                  className: "sm-linkcheck-title-link",
                  href: window.location.origin + "/performers/" + performer.id,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: "Open this performer in Stash",
                },
                performer.name
              )
            : performer.name
        );
      });
    function saveLink() {
      var nextUrl = String(value || "").trim();
      if (!nextUrl || busy) {
        return;
      }
      var nextUrls = [nextUrl]
        .concat(sceneUrls(scene))
        .filter(function (url, index, all) {
          return url && all.indexOf(url) === index;
        });
      setBusy(true);
      getClient()
        .mutate({
          mutation: SCENE_UPDATE_DOC,
          variables: { input: { id: String(scene.id), urls: nextUrls } },
        })
        .then(function () {
          setBusy(false);
          Toast.success("Link saved on the scene - the scene is still tagged Missing or Removed until StashDB is fixed.");
          if (props.onSaved) {
            props.onSaved(scene.id, nextUrls);
          }
        })
        .catch(function (err) {
          setBusy(false);
          Toast.error("Could not save the link: " + (err && err.message ? err.message : err));
        });
    }
    return h(
      "div",
      { className: "sm-repair-box sm-missing-removed-repair" },
      h(
        "div",
        { className: "sm-repair-title" },
        "Fix link - ",
        h(
          "a",
          {
            className: "sm-linkcheck-title-link",
            href: scenePageUrl,
            target: "_blank",
            rel: "noopener noreferrer",
            title: "Open this scene in Stash",
          },
          scene.title || "Untitled scene"
        ),
        year
          ? h("span", { className: "sm-repair-year", title: "Released " + String(scene.date || year).trim() }, " (" + year + ")")
          : null,
        performerNodes.length ? h("span", { className: "sm-repair-performers" }, " \u00b7 ", performerNodes) : null
      ),
      h("div", { className: "sm-repair-old" }, "Old: ", h("code", null, site.join("  ") || "(no link)")),
      suggested
        ? h(
            "div",
            { className: "sm-repair-label" },
            suggested.inferred
              ? "Suggested - this studio's member route (from your \"" + suggested.routeMatch + "\" rule)"
              : "Suggested - " + (suggested.member ? "archive unwrapped + your member route" : "archive unwrapped")
          )
        : null,
      h(
        "div",
        { className: "sm-repair-input-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-repair-input",
          value: value,
          placeholder: "https://...",
          title: "Paste the correct scene URL here, then save it to the scene",
          onChange: function (event) {
            setValue(event.target.value);
          },
        }),
        h(
          "a",
          {
            className: "sm-linkcheck-open",
            href: (value || "").trim() || "#",
            target: "_blank",
            rel: "noopener noreferrer",
            title: "Open the entered URL in a new tab to check it (nothing is saved)",
          },
          "verify \u2197"
        ),
        h(
          Button,
          {
            variant: "primary",
            size: "sm",
            disabled: busy || !(value || "").trim(),
            title: "Save this URL as the scene's first link (the old links stay as alternates)",
            onClick: saveLink,
          },
          busy ? "Saving\u2026" : "Save link"
        )
      ),
      suggested && suggested.original && suggested.original !== value
        ? h(
            "div",
            { className: "sm-repair-alt" },
            "or ",
            h(
              "a",
              {
                title: "Fill the input with the unwrapped original URL - review or edit it before saving",
                onClick: function () {
                  setValue(suggested.original);
                },
              },
              "use the original"
            ),
            ": ",
            h("code", null, suggested.original)
          )
        : null,
      h(
        "div",
        { className: "sm-repair-body" },
        h(
          "div",
          { className: "sm-repair-main" },
          stashdbUrl
            ? h(
                "div",
                { className: "sm-repair-alt" },
                "Wrong tag on StashDB? ",
                h(
                  "a",
                  {
                    href: stashdbUrl,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "Open this scene on StashDB to inspect or fix its tags",
                  },
                  "Open on StashDB \u2197"
                ),
                " and fix the tags there."
              )
            : null,
          searchUrl
            ? h(
                "div",
                { className: "sm-repair-alt" },
                "Not the right page? ",
                h(
                  "a",
                  {
                    href: searchUrl,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title: "Open the member site's search for this scene's title in a new tab",
                  },
                  "Search the member site for \u201c" +
                    (scene.title || "this title") +
                    "\u201d" +
                    (year ? " (" + year + ")" : "") +
                    " \u2197"
                ),
                " and paste the correct URL above."
              )
            : null,
          plainSearchUrl
            ? h(
                "div",
                { className: "sm-repair-alt" },
                "No results? Search without the special characters: ",
                h(
                  "a",
                  {
                    href: plainSearchUrl,
                    target: "_blank",
                    rel: "noopener noreferrer",
                    title:
                      "Open the member site's search for \u201c" +
                      plainTitle +
                      "\u201d - the same title with ! ? : and similar dropped",
                  },
                  "\u201c" + plainTitle + "\u201d" + (year ? " (" + year + ")" : "") + " \u2197"
                )
              )
            : null,
          performerSearches.length
            ? h(
                "div",
                { className: "sm-repair-alt" },
                "Search the member site for a performer: ",
                performerSearches.map(function (link, index) {
                  return h(
                    "span",
                    { key: link.key },
                    index ? " \u00b7 " : "",
                    h(
                      "a",
                      {
                        href: link.url,
                        target: "_blank",
                        rel: "noopener noreferrer",
                        title: "Open the member site's search results for \u201c" + link.name + "\u201d in a new tab",
                      },
                      link.name + " \u2197"
                    )
                  );
                })
              )
            : null
        ),
        cover
          ? h(
              "a",
              {
                className: "sm-repair-cover",
                href: cover,
                target: "_blank",
                rel: "noopener noreferrer",
                title: "The scene's cover image in Stash - open it full size to compare with the site page",
              },
              h("img", { src: cover, alt: "Scene cover" })
            )
          : null
      ),
      h(
        "div",
        { className: "sm-repair-hint" },
        "Saving updates the scene's first link locally. If StashDB has the tag wrong, fix it on StashDB and the next sync will pick the scene up again."
      )
    );
  }

  /* The Missing or Removed preview, grouped and folded the same way as the
     broken-links section: networks roll up their sub-studios, each studio
     opens its scenes, and every preview scene keeps the repair tools. */
  function MissingRemovedSceneList(props) {
    var scenes = props.scenes || [];
    var isPreview = !!props.preview;
    var settings = props.settings || {};
    var shared = props.shared || {};
    var boxInfo = props.boxInfo || null;
    var history = Router.useHistory();
    var queryState = useState("");
    var query = queryState[0];
    var setQuery = queryState[1];
    var openSceneState = useState(null);
    var openSceneId = openSceneState[0];
    var setOpenSceneId = openSceneState[1];
    var expandedState = useState({});
    var expandedStudios = expandedState[0];
    var setExpandedStudios = expandedState[1];
    var networksState = useState({});
    var expandedNetworks = networksState[0];
    var setExpandedNetworks = networksState[1];
    var limitState = useState({});
    var studioLimits = limitState[0];
    var setStudioLimits = limitState[1];

    var needle = query.trim().toLowerCase();
    var filtered = needle
      ? scenes.filter(function (scene) {
          return [
            scene.title,
            scene.studio,
            scene.date,
            scene.id,
            scene.stash_id,
            scene.local_id,
            scene.repair_scene && scene.repair_scene.studio && scene.repair_scene.studio.name,
          ]
            .map(function (value) {
              return String(value || "").toLowerCase();
            })
            .some(function (value) {
              return value.indexOf(needle) !== -1;
            });
        })
      : scenes;

    var coverage = parseCoverageReport(settings.coverage_report);
    var metaById = {};
    ((coverage && coverage.studios) || []).forEach(function (studio) {
      if (studio && studio.id != null) {
        metaById[String(studio.id)] = {
          id: String(studio.id),
          name: studio.name || "Unknown studio",
          group_id: studio.group_id != null ? String(studio.group_id) : "",
        };
      }
    });

    var studioScenes = {};
    var studioNames = {};
    var UNKNOWN_STUDIO_KEY = "__unknown_studio__";
    filtered.forEach(function (scene) {
      var repairStudio =
        scene.repair_scene && scene.repair_scene.studio ? scene.repair_scene.studio : null;
      var studioId =
        scene.studio_id ||
        (repairStudio && repairStudio.id) ||
        (scene.studio && scene.studio.id) ||
        "";
      var studioName = scene.studio || (repairStudio && repairStudio.name) || "";
      if (!studioId) {
        // Scenes with no studio (or reports from older versions without a
        // studio id) get their own row: Unknown studio, or one per name.
        studioId = studioName ? "name:" + studioName : UNKNOWN_STUDIO_KEY;
      }
      studioId = String(studioId);
      if (!studioNames[studioId]) {
        studioNames[studioId] =
          studioId === UNKNOWN_STUDIO_KEY
            ? "Unknown studio"
            : studioName ||
              (metaById[studioId] && metaById[studioId].name) ||
              "Unknown studio";
      }
      if (!studioScenes[studioId]) {
        studioScenes[studioId] = [];
      }
      studioScenes[studioId].push(scene);
    });

    var blocksById = {};
    function getBlock(id) {
      var key = String(id);
      if (!blocksById[key]) {
        var meta = metaById[key] || { id: key, name: studioNames[key] || key, group_id: "" };
        blocksById[key] = {
          id: key,
          name: meta.name || studioNames[key] || key,
          ownScenes: studioScenes[key] || [],
          children: [],
        };
      }
      return blocksById[key];
    }
    Object.keys(studioScenes).forEach(function (studioId) {
      var meta = metaById[studioId] || { id: studioId, name: studioNames[studioId] || studioId, group_id: "" };
      var parentId = meta.group_id ? String(meta.group_id) : "";
      if (parentId && metaById[parentId]) {
        getBlock(parentId).children.push({
          id: studioId,
          name: studioNames[studioId] || meta.name || studioId,
          scenes: studioScenes[studioId],
        });
      } else {
        getBlock(studioId).ownScenes = studioScenes[studioId];
      }
    });
    function blockTotal(block) {
      return (
        block.ownScenes.length +
        block.children.reduce(function (sum, child) {
          return sum + child.scenes.length;
        }, 0)
      );
    }
    function sortBlock(block) {
      block.children.sort(function (a, b) {
        return b.scenes.length - a.scenes.length;
      });
      return block;
    }
    var blocks = Object.keys(blocksById)
      .map(function (id) {
        return sortBlock(blocksById[id]);
      })
      .sort(function (a, b) {
        return blockTotal(b) - blockTotal(a);
      });

    function toggleMap(setter, id) {
      setter(function (prev) {
        var next = Object.assign({}, prev);
        if (next[id]) {
          delete next[id];
        } else {
          next[id] = true;
        }
        return next;
      });
    }

    function studioLink(studioId, name) {
      var label = name || "Unknown studio";
      var cleanId = String(studioId || "");
      /* Unknown-studio rows (and name-only fallbacks) have no Stash studio
         id to filter to, so keep them as a plain group label. */
      if (!/^\d+$/.test(cleanId)) {
        return h("span", { className: "sm-coverage-name" }, label);
      }
      var href = studioScenesUrl({ id: cleanId, name: label });
      return h(
        "a",
        {
          href: href,
          className: "sm-coverage-name sm-coverage-link",
          title: "Open this studio's scenes in Stash",
          onClick: function (event) {
            event.preventDefault();
            history.push(href);
          },
        },
        label
      );
    }

    function renderScene(scene, index) {
      var url = String(scene.stashdb_url || "");
      var title = scene.title || scene.stash_id || scene.id || "Untitled scene";
      var sceneKey = String(scene.id || scene.local_id || index);
      var repairScene = scene.repair_scene || null;
      var repairOpen = !!(repairScene && openSceneId === sceneKey && shared);
      return h(
        Fragment,
        { key: "missing-removed-wrap-" + sceneKey },
        h(
          "div",
          { className: "sm-linkcheck-scene" },
          url
            ? h(
                "a",
                {
                  className: "t sm-linkcheck-title-link",
                  href: url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: "Open this scene on StashDB",
                },
                title
              )
            : h("span", { className: "t" }, title),
          scene.date ? h("span", { className: "sm-small sm-muted" }, scene.date) : null,
          (function () {
            var blockedTags = Array.isArray(scene.blocked_tags)
              ? scene.blocked_tags
              : scene.blocked
              ? ["blocked tag"]
              : [];
            if (!blockedTags.length) {
              return null;
            }
            var blockedLabel =
              blockedTags.slice(0, 3).join(", ") +
              (blockedTags.length > 3 ? " +" + (blockedTags.length - 3) : "");
            return h(
              "span",
              {
                className: "sm-host-chip sm-chip-blocked",
                title: "In your Blocked tags list: " + blockedTags.join(", "),
              },
              "blocked tag: " + blockedLabel
            );
          })(),
          scene.status
            ? h(
                "span",
                {
                  className:
                    "sm-host-chip" + (scene.status === "deleted" ? " sm-chip-dead" : ""),
                  title:
                    scene.status === "deleted"
                      ? "Fileless scene carrying the Missing or Removed tag - cleanup would delete it"
                      : "Scene has a local file - cleanup keeps it",
                },
                scene.status === "deleted"
                  ? isPreview
                    ? "would be deleted"
                    : "deleted"
                  : "kept (local file)"
              )
            : null,
          repairScene && shared
            ? h(
                "button",
                {
                  type: "button",
                  className: "sm-repair-btn",
                  title: "Open the link repair/search helpers for this scene",
                  onClick: function () {
                    setOpenSceneId(repairOpen ? null : sceneKey);
                  },
                },
                repairOpen ? "Close" : "Repair"
              )
            : null,
          scene.local_id
            ? h(
                "a",
                {
                  className: "sm-linkcheck-open",
                  href: window.location.origin + "/scenes/" + String(scene.local_id),
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: "Open this scene in Stash",
                },
                "Scene \u2197"
              )
            : null,
          url
            ? h(
                "a",
                {
                  className: "sm-linkcheck-open",
                  href: url,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  title: "Open this scene on StashDB",
                },
                "StashDB \u2197"
              )
            : null
        ),
        repairOpen
          ? h(MissingRemovedRepairBox, {
              key: "repair-" + sceneKey,
              scene: repairScene,
              shared: shared,
              boxInfo: boxInfo,
              onSaved: function (sceneId, urls) {
                if (props.onLinkSaved) {
                  props.onLinkSaved(sceneId, urls);
                }
              },
            })
          : null
      );
    }

    function renderSceneList(studioId, list) {
      var limit = studioLimits[studioId] || 100;
      var shown = limit ? list.slice(0, limit) : list;
      return h(
        Fragment,
        null,
        shown.map(function (scene, index) {
          return renderScene(scene, index);
        }),
        list.length > shown.length
          ? h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "sm-small",
                onClick: function () {
                  setStudioLimits(function (prev) {
                    var next = Object.assign({}, prev);
                    next[studioId] = limit + 100;
                    return next;
                  });
                },
              },
              "Show more (" + formatCount(list.length - shown.length) + " remaining)"
            )
          : null
      );
    }

    function renderStudioRow(studio, isNetwork, children, isChild) {
      var studioId = String(studio.id);
      var ownScenes = studio.scenes || studio.ownScenes || [];
      var kids = children || [];
      var isOpen = !!expandedStudios[studioId];
      var networkOpen = !!expandedNetworks[studioId];
      var total = ownScenes.length + kids.reduce(function (sum, child) {
        return sum + child.scenes.length;
      }, 0);
      var row = h(
        "div",
        {
          key: "missing-removed-studio-" + studioId,
          className:
            "sm-coverage-row " +
            (isNetwork
              ? "sm-coverage-network"
              : isChild
              ? "sm-coverage-child"
              : "sm-missing-removed-studio"),
        },
        studioLink(studioId, studio.name),
        isNetwork
          ? h("span", { className: "sm-entry-kind" }, "network")
          : isChild
          ? null
          : h("span", { className: "sm-entry-kind" }, "studio"),
        kids.length
          ? h(
              "button",
              {
                type: "button",
                className: "sm-studios-toggle sm-small",
                onClick: function () {
                  toggleMap(setExpandedNetworks, studioId);
                },
              },
              networkOpen ? "Hide sub-studios" : "Show sub-studios"
            )
          : null,
        h("span", { className: "sm-grow" }),
        h(
          "span",
          { className: "sm-small" },
          h("b", null, formatCount(isNetwork ? total : ownScenes.length)),
          " scene" + ((isNetwork ? total : ownScenes.length) === 1 ? "" : "s")
        ),
        ownScenes.length
          ? h(
              "button",
              {
                type: "button",
                className: "sm-studios-toggle sm-small",
                onClick: function () {
                  toggleMap(setExpandedStudios, studioId);
                },
              },
              isOpen ? "Hide scenes" : "Show scenes"
            )
          : null,
        props.onRunCleanup && /^\d+$/.test(studioId)
          ? h(
              "button",
              {
                type: "button",
                className: "sm-studios-toggle sm-small text-danger",
                title:
                  "Clean up only " +
                  (studio.name || "this studio") +
                  (isNetwork ? " and its sub-studios" : "") +
                  " - delete fileless Missing or Removed scenes, keep local files",
                onClick: function () {
                  var label = studio.name || "this studio";
                  var scopeLabel = isNetwork ? label + " and its sub-studios" : label;
                  if (
                    !window.confirm(
                      "Clean up Missing or Removed scenes in " +
                        scopeLabel +
                        "?\n\nFileless matches will be deleted. Scenes with local files are kept."
                    )
                  ) {
                    return;
                  }
                  props.onRunCleanup({ studio_id: studioId, studio_name: label });
                },
              },
              "Clean up"
            )
          : null
      );
      var rows = [row];
      if (isOpen && ownScenes.length) {
        rows.push(
          h(
            "div",
            { key: "missing-removed-scenes-" + studioId, className: "sm-missing-removed-scenes" },
            renderSceneList(studioId, ownScenes)
          )
        );
      }
      if (isNetwork && kids.length && networkOpen) {
        kids.forEach(function (child) {
          rows = rows.concat(renderStudioRow(child, false, [], true));
        });
      }
      return rows;
    }

    var hasNetworkGroups = blocks.some(function (block) {
      return block.children.length > 0;
    });
    var anyStudioOpen =
      Object.keys(expandedStudios).length > 0 || Object.keys(expandedNetworks).length > 0;

    function collapseAllStudios() {
      setExpandedStudios({});
      setExpandedNetworks({});
    }

    function expandAllStudios() {
      var networks = {};
      var studios = {};
      blocks.forEach(function (block) {
        if (block.children.length) {
          networks[block.id] = true;
        }
        if (block.ownScenes.length) {
          studios[block.id] = true;
        }
        block.children.forEach(function (child) {
          if (child.scenes.length) {
            studios[child.id] = true;
          }
        });
      });
      setExpandedNetworks(networks);
      setExpandedStudios(studios);
    }

    return h(
      "div",
      { className: "sm-missing-removed-list" },
      h(
        "div",
        { className: "sm-row sm-missing-removed-toolbar" },
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "18rem" },
          placeholder: "Filter scenes\u2026",
          value: query,
          onChange: function (event) {
            setQuery(event.target.value);
            setStudioLimits({});
          },
        }),
        h(
          "span",
          { className: "sm-small sm-muted" },
          formatCount(filtered.length) +
            " of " +
            formatCount(scenes.length) +
            " scene" +
            (scenes.length === 1 ? "" : "s")
        ),
        hasNetworkGroups || anyStudioOpen
          ? h(
              Fragment,
              null,
              h("span", { className: "sm-grow" }),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  className: "sm-small",
                  title: anyStudioOpen
                    ? "Collapse every network, sub-studio and scene group"
                    : "Expand every network, sub-studio and scene group",
                  onClick: anyStudioOpen ? collapseAllStudios : expandAllStudios,
                },
                anyStudioOpen ? "Collapse all" : "Expand all"
              )
            )
          : null
      ),
      filtered.length
        ? blocks.map(function (block) {
            return h(
              "div",
              { key: "missing-removed-block-" + block.id, className: "sm-missing-removed-block" },
              renderStudioRow(
                { id: block.id, name: block.name, scenes: block.ownScenes },
                block.children.length > 0,
                block.children
              )
            );
          })
        : h("div", { className: "sm-small sm-muted" }, "No scenes match this filter.")
    );
  }

  /* Missing or Removed: StashDB's editorial tag for scenes whose studio no
     longer carries them. Built-in skip-on-import keeps them out of the
     library; the panel shows which StashDB scenes were skipped (with links to
     inspect/fix them) and offers the optional cleanup for scenes imported
     before this check existed. */
  function MissingRemovedPanel(props) {
    var settings = props.settings;
    var boxInfo = props.boxInfo || null;
    var onOptionChange = props.onOptionChange;
    var onRunCleanup = props.onRunCleanup;
    var onReload = props.onReload;
    var Toast = api.hooks.useToast();
    var previewState = useState(null);
    var preview = previewState[0];
    var setPreview = previewState[1];
    var previewBusyState = useState(false);
    var previewBusy = previewBusyState[0];
    var setPreviewBusy = previewBusyState[1];
    var keptOpenState = useState(false);
    var keptOpen = keptOpenState[0];
    var setKeptOpen = keptOpenState[1];
    var skip = settingSkipMissingRemoved(settings);
    var skippedReport = parseJsonMap(settings.missing_removed_report);
    var cleanupReport = parseJsonMap(settings.missing_removed_cleanup_report);
    var skippedScenes = parseJsonList(skippedReport.scenes);
    var cleanupScenes = parseJsonList(cleanupReport.scenes);
    var cleanupKeptScenes = cleanupScenes.filter(function (scene) {
      return scene && scene.status === "kept";
    });
    var cleanupDeletedScenes = cleanupScenes.filter(function (scene) {
      return !scene || scene.status !== "kept";
    });
    var skippedCount =
      skippedReport.count != null ? toInt(skippedReport.count, skippedScenes.length) : skippedScenes.length;
    var cleanupDeleted = toInt(cleanupReport.deleted, 0);
    var cleanupKept = toInt(cleanupReport.kept, 0);

    /* A fresh cleanup report opens with the kept list rolled up. */
    useEffect(function () {
      setKeptOpen(false);
    }, [cleanupReport.finished_at]);

    function loadPreview() {
      if (previewBusy) {
        return;
      }
      setPreviewBusy(true);
      var endpoint = boxInfo && boxInfo.endpoint ? boxInfo.endpoint : "";
      getClient()
        .query({
          query: FIND_TAG_DOC,
          variables: { name: "Missing or Removed" },
          fetchPolicy: "network-only",
        })
        .then(function (result) {
          var tags = result && result.data && result.data.findTags ? result.data.findTags.tags : [];
          if (!tags.length) {
            setPreview({ found: false, deleted: 0, kept: 0, scenes: [] });
            return null;
          }
          var tagId = String(tags[0].id);
          var rows = [];
          function fetchPage(page) {
            return getClient()
              .query({
                query: MISSING_REMOVED_SCENES_DOC,
                variables: { tagId: tagId, page: page },
                fetchPolicy: "network-only",
              })
              .then(function (res) {
                var block = (res && res.data && res.data.findScenes) || {};
                var scenes = block.scenes || [];
                rows = rows.concat(scenes);
                if (scenes.length && page * 500 < (block.count || 0)) {
                  return fetchPage(page + 1);
                }
                return rows;
              });
          }
          return fetchPage(1).then(function (all) {
            var base = stashBoxBaseUrl(endpoint);
            var blockedNames = {};
            parseBlockedTags(settings.blocked_tags).forEach(function (tag) {
              var clean = String(tag.name || "").trim();
              if (clean) {
                blockedNames[clean.toLowerCase()] = clean;
              }
            });
            var entries = (all || []).map(function (scene) {
              var stashId = stashDbRefFor(scene, endpoint) || "";
              if (!stashId && Array.isArray(scene.stash_ids)) {
                for (var i = 0; i < scene.stash_ids.length; i++) {
                  if (scene.stash_ids[i] && scene.stash_ids[i].stash_id) {
                    stashId = String(scene.stash_ids[i].stash_id);
                    break;
                  }
                }
              }
              var hasFiles = !!(scene.files && scene.files.length);
              var blockedTags = [];
              (scene.tags || []).forEach(function (tag) {
                var raw = String((tag && tag.name) || "").trim();
                var key = raw.toLowerCase();
                if (!key || !blockedNames[key]) {
                  return;
                }
                var display = blockedNames[key] || raw;
                if (blockedTags.indexOf(display) === -1) {
                  blockedTags.push(display);
                }
              });
              return {
                id: String(scene.id),
                local_id: String(scene.id),
                stash_id: stashId,
                title: scene.title || "",
                studio_id: (scene.studio && scene.studio.id != null && String(scene.studio.id)) || "",
                studio: (scene.studio && scene.studio.name) || "",
                date: scene.date || "",
                stashdb_url:
                  base && stashId ? base + "/scenes/" + encodeURIComponent(stashId) : "",
                status: hasFiles ? "kept" : "deleted",
                blocked: blockedTags.length > 0,
                blocked_tags: blockedTags,
                repair_scene: scene,
              };
            });
            entries.sort(function (a, b) {
              var studioA = String(a.studio || "").toLowerCase();
              var studioB = String(b.studio || "").toLowerCase();
              if (studioA !== studioB) {
                return studioA < studioB ? -1 : 1;
              }
              return String(a.title || "").toLowerCase() < String(b.title || "").toLowerCase() ? -1 : 1;
            });
            setPreview({
              found: true,
              deleted: entries.filter(function (entry) {
                return entry.status === "deleted";
              }).length,
              kept: entries.filter(function (entry) {
                return entry.status === "kept";
              }).length,
              scenes: entries,
            });
          });
        })
        .then(
          function () {
            setPreviewBusy(false);
          },
          function (err) {
            setPreviewBusy(false);
            Toast.error("Could not build the cleanup preview: " + (err && err.message ? err.message : err));
          }
        );
    }

    function queueCleanup(args) {
      /* Keep the preview list on screen while the task runs - the user can
         see what is being cleaned and does not lose the list to a blank
         panel that looks like a reload. */
      if (onRunCleanup) {
        onRunCleanup(args || {});
      }
    }

    function updatePreviewScene(sceneId, urls) {
      setPreview(function (prev) {
        if (!prev || !prev.scenes) {
          return prev;
        }
        var wanted = String(sceneId);
        return Object.assign({}, prev, {
          scenes: prev.scenes.map(function (entry) {
            if (String(entry.local_id || entry.id) !== wanted) {
              return entry;
            }
            return Object.assign({}, entry, {
              repair_scene: Object.assign({}, entry.repair_scene || {}, { urls: urls }),
            });
          }),
        });
      });
    }

    return h(
      Panel,
      {
        title: "Missing or Removed",
        badge: skippedCount
          ? formatCount(skippedCount) + " skipped"
          : cleanupDeleted
          ? formatCount(cleanupDeleted) + " cleaned"
          : null,
      },
      h(
        "div",
        { className: "sm-subtitle sm-small" },
        "StashDB tags scenes that are no longer available from their original studio (or whose studio no longer exists) as \u201cMissing or Removed\u201d. " +
          "SMASH skips those scenes on import by default; this panel records what was skipped so you can open them on StashDB, check for mistakes, or fix their tags there."
      ),
      h(
        "div",
        { className: "sm-row sm-missing-removed-controls" },
        h(
          "div",
          { className: "form-check" },
          h(Form.Check, {
            type: "switch",
            id: "sm-skip-missing-removed",
            label: "Skip Missing or Removed scenes on import",
            checked: skip,
            onChange: function (event) {
              onOptionChange({ skip_missing_removed: event.target.checked });
            },
          })
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: previewBusy,
            title:
              "Preview the local Missing or Removed scenes first: fileless scenes that would be deleted and local-file scenes that would be kept, with StashDB links.",
            onClick: loadPreview,
          },
          previewBusy ? "Checking\u2026" : "Preview cleanup"
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            title:
              "Delete fileless scenes already imported with the Missing or Removed tag; scenes with local files are kept and listed. The affected list is saved with StashDB links.",
            onClick: function () {
              if (
                !window.confirm(
                  "Clean up already-imported Missing or Removed scenes?\n\nFileless scenes carrying the tag will be deleted. Scenes with local files are kept and listed with their StashDB links."
                )
              ) {
                return;
              }
              queueCleanup({});
            },
          },
          "Clean up existing"
        ),
        onReload
          ? h(
              Button,
              {
                variant: "link",
                size: "sm",
                className: "sm-small",
                title: "Re-read the report after a sync or cleanup task finishes",
                onClick: onReload,
              },
              "Reload data"
            )
          : null
      ),
      preview
        ? h(
            "div",
            { className: "sm-missing-removed-report" },
            h(
              "div",
              { className: "sm-small" },
              h(
                "strong",
                null,
                preview.found
                  ? "Cleanup preview: " +
                      formatCount(preview.deleted) +
                      " fileless scene" +
                      (preview.deleted === 1 ? "" : "s") +
                      " would be deleted \u00b7 " +
                      formatCount(preview.kept) +
                      " kept (local file)"
                  : "Cleanup preview: no local \u201cMissing or Removed\u201d tag found"
              )
            ),
            preview.scenes && preview.scenes.length
              ? h(MissingRemovedSceneList, {
                  key: "missing-removed-preview-list",
                  scenes: preview.scenes,
                  preview: true,
                  settings: settings,
                  shared: props.shared,
                  boxInfo: boxInfo,
                  onLinkSaved: updatePreviewScene,
                  onRunCleanup: queueCleanup,
                })
              : null
          )
        : null,
      skippedReport.finished_at
        ? h(
            "div",
            { className: "sm-missing-removed-report" },
            h(
              "div",
              { className: "sm-small" },
              h(
                "strong",
                null,
                "Last sync skipped " + formatCount(skippedCount) + " scene" + (skippedCount === 1 ? "" : "s")
              ),
              skippedReport.finished_at ? h("span", { className: "sm-muted" }, " \u00b7 " + skippedReport.finished_at) : null,
              skippedReport.skip_enabled === false
                ? h("span", { className: "sm-status-bad" }, " \u00b7 skip is currently off")
                : null
            ),
            skippedScenes.length
              ? h(MissingRemovedSceneList, {
                  key: "missing-removed-skipped-list",
                  scenes: skippedScenes,
                  settings: settings,
                  shared: props.shared,
                  boxInfo: boxInfo,
                })
              : h(
                  "div",
                  { className: "sm-small sm-muted" },
                  "No scenes were skipped for this reason in the last sync."
                )
          )
        : skip
        ? h(
            "div",
            { className: "sm-small sm-muted" },
            "No Missing or Removed report yet - run a sync to populate it."
          )
        : null,
      cleanupReport.finished_at
        ? h(
            "div",
            { className: "sm-missing-removed-report" },
            h(
              "div",
              { className: "sm-small" },
              h("strong", null, "Last cleanup"),
              h(
                "span",
                { className: "sm-muted" },
                " \u00b7 " +
                  (cleanupReport.scope ? String(cleanupReport.scope) + " \u00b7 " : "") +
                  formatCount(cleanupDeleted) +
                  " fileless deleted \u00b7 " +
                  formatCount(cleanupKept) +
                  " kept (local file) \u00b7 " +
                  String(cleanupReport.finished_at || "")
              )
            ),
            cleanupReport.found === false
              ? h(
                  "div",
                  { className: "sm-small sm-muted" },
                  "No local \u201cMissing or Removed\u201d tag was found - nothing to clean up."
                )
              : cleanupScenes.length
              ? h(
                  Fragment,
                  { key: "missing-removed-cleanup-sections" },
                  cleanupDeletedScenes.length
                    ? h(MissingRemovedSceneList, {
                        key: "missing-removed-cleanup-deleted",
                        scenes: cleanupDeletedScenes,
                        settings: settings,
                        shared: props.shared,
                        boxInfo: boxInfo,
                      })
                    : h(
                        "div",
                        { className: "sm-small sm-muted" },
                        "No fileless scenes were deleted in this run."
                      ),
                  cleanupKeptScenes.length
                    ? h(
                        "div",
                        { key: "missing-removed-kept", className: "sm-missing-removed-kept" },
                        h(
                          "div",
                          { className: "sm-missing-removed-kept-head" },
                          h(
                            "span",
                            { className: "sm-small" },
                            h("strong", null, "Kept with local files"),
                            h(
                              "span",
                              { className: "sm-muted" },
                              " \u00b7 " +
                                formatCount(cleanupKeptScenes.length) +
                                " scene" +
                                (cleanupKeptScenes.length === 1 ? "" : "s") +
                                " not deleted - this report is a snapshot from cleanup time"
                            )
                          ),
                          h("span", { className: "sm-grow" }),
                          h(
                            Button,
                            {
                              variant: "link",
                              size: "sm",
                              className: "sm-small",
                              onClick: function () {
                                setKeptOpen(function (prev) {
                                  return !prev;
                                });
                              },
                            },
                            keptOpen ? "Hide kept scenes" : "Show kept scenes"
                          )
                        ),
                        keptOpen
                          ? h(MissingRemovedSceneList, {
                              key: "missing-removed-cleanup-kept",
                              scenes: cleanupKeptScenes,
                              settings: settings,
                              shared: props.shared,
                              boxInfo: boxInfo,
                            })
                          : null
                      )
                    : null
                )
              : h("div", { className: "sm-small sm-muted" }, "No scenes needed cleanup.")
          )
        : null
    );
  }

  /* The link check section: its own panel with a totals line, mirroring the
     coverage report. */
  function LinkCheckPanel(props) {
    var settings = props.settings;
    var shared = props.shared;
    var boxInfo = props.boxInfo || null;
    var report = parseCoverageReport(settings.coverage_report);
    var totals = (report && report.totals) || {};
    var hasData = report && (totals.offsite != null || totals.no_link != null);
    /* Scenes repaired/deleted out of the lists this session (counts refresh
       on the next recompute). */
    var droppedBadgeState = useState(0);
    var droppedBadgeCount = droppedBadgeState[0];
    var setDroppedBadgeCount = droppedBadgeState[1];
    /* The badge tracks the panel's live counts: the tag totals when they
       load, the stored report until then (or if the fetch fails). */
    var badgeOffsiteTag = useTagByName(settingsOffsiteTagName(settings));
    var badgeNolinkTag = useTagByName(settingsNoLinkTagName(settings));
    var badgeLiveState = useState(null);
    var badgeLive = badgeLiveState[0];
    var setBadgeLive = badgeLiveState[1];
    var badgeOffsiteTagId = badgeOffsiteTag && badgeOffsiteTag.id != null ? String(badgeOffsiteTag.id) : "";
    var badgeNolinkTagId = badgeNolinkTag && badgeNolinkTag.id != null ? String(badgeNolinkTag.id) : "";
    useEffect(function () {
      if (!badgeOffsiteTagId && !badgeNolinkTagId) {
        return undefined;
      }
      var cancelled = false;
      function fetchCount(tagId) {
        if (!tagId) {
          return Promise.resolve(null);
        }
        return getClient()
          .query({
            query: TAG_SCENE_COUNT_DOC,
            variables: { tagId: tagId },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var block = (result.data && result.data.findScenes) || {};
            return block.count || 0;
          })
          .catch(function () {
            return null;
          });
      }
      Promise.all([fetchCount(badgeOffsiteTagId), fetchCount(badgeNolinkTagId)]).then(function (results) {
        if (!cancelled) {
          setBadgeLive({ offsite: results[0], nolink: results[1] });
        }
      });
      return function () {
        cancelled = true;
      };
    }, [badgeOffsiteTagId, badgeNolinkTagId]);

    if (!hasData) {
      return h(
        Panel,
        { title: LINK_CHECK_TITLE },
        h(
          "div",
          { className: "sm-muted sm-small" },
          "No link data yet - click Recompute on the Coverage report (or run the Export Coverage & Missing List task)."
        )
      );
    }

    var knownMissingCount = parseJsonList(settings.known_missing_links).length;
    var silencedCount = parseJsonList(settings.silenced_links).reduce(function (sum, record) {
      return sum + ((record && record.scenes) || []).length;
    }, 0);
    var rawOffsiteTotal =
      badgeLive && badgeLive.offsite != null ? badgeLive.offsite : totals.offsite || 0;
    var rawNoLinkTotal =
      badgeLive && badgeLive.nolink != null ? badgeLive.nolink : totals.no_link || 0;
    var total = Math.max(
      0,
      rawOffsiteTotal + rawNoLinkTotal - knownMissingCount - droppedBadgeCount - silencedCount
    );
    var catalog = totals.subscribed || 0;
    return h(
      Panel,
      { title: LINK_CHECK_TITLE, badge: formatPercentDecimal(total, catalog) + " of catalog" },
      h(LinkCheckGroups, {
        settings: settings,
        shared: shared,
        report: report,
        boxInfo: boxInfo,
        onSceneDropped: function () {
          setDroppedBadgeCount(function (count) {
            return count + 1;
          });
        },
      })
    );
  }

  function CoveragePanel(props) {
    var settings = props.settings;
    var shared = props.shared;
    var onRunExport = props.onRunExport;
    var Toast = api.hooks.useToast();

    var exportState = useState(null);
    var exportStatus = exportState[0];
    var setExportStatus = exportState[1];
    var exportStudioState = useState("");
    var exportStudio = exportStudioState[0];
    var setExportStudio = exportStudioState[1];
    var collapsedGroupsState = useState(function () {
      return readUiPref("coverageCollapsed", {});
    });
    var collapsedGroups = collapsedGroupsState[0];
    var setCollapsedGroups = collapsedGroupsState[1];

    /* Keep the coverage report's collapse state across refreshes. */
    useEffect(function () {
      writeUiPref("coverageCollapsed", collapsedGroups);
    }, [collapsedGroups]);

    function toggleGroup(groupId) {
      var next = Object.assign({}, collapsedGroups);
      next[String(groupId)] = !next[String(groupId)];
      setCollapsedGroups(next);
    }
    var history = Router.useHistory();

    var report = parseCoverageReport(settings.coverage_report);
    var totals = report ? report.totals || {} : null;

    /* "N of M imported" link (catalog size), shared by the subscription and
       per-studio rows. */
    function importedLink(studio) {
      if (studio.box_scene_count == null) {
        return null;
      }
      var imported = studio.imported_total != null ? studio.imported_total : studio.subscribed;
      var behind = (imported || 0) < studio.box_scene_count;
      return h(
        "a",
        {
          href: "#sm-setup",
          className: "sm-small sm-box-count" + (behind ? " sm-box-count-behind" : ""),
          title: importSyncHint(studio, settings) + " Click to jump to Setup & sync.",
          onClick: function (event) {
            event.preventDefault();
            scrollToSetup();
          },
        },
        formatCount(imported) + " of " + formatCount(studio.box_scene_count) + " imported"
      );
    }

    function runBrowserExport(format) {
      var tagName = settingsTagName(settings);
      setExportStatus({ busy: true, progress: 0, total: 0 });
      getClient()
        .query({ query: FIND_TAG_DOC, variables: { name: tagName }, fetchPolicy: "network-only" })
        .then(function (result) {
          var tags = (result.data && result.data.findTags && result.data.findTags.tags) || [];
          if (!tags.length) {
            throw new Error('The "' + tagName + '" tag does not exist yet - run the sync or tag task first.');
          }
          return collectMissingScenes(tags[0].id, function (scanned, total) {
            setExportStatus({ busy: true, progress: scanned, total: total });
          });
        })
        .then(function (collected) {
          var scenes = collected.rows;
          if (exportStudio) {
            scenes = scenes.filter(function (scene) {
              return scene.studio && String(scene.studio.id) === String(exportStudio);
            });
          }
          var rows = buildMissingExportRows(scenes, shared);
          var selectedStudio = null;
          var totalSubscribed = collected.subscribed;
          if (exportStudio) {
            selectedStudio =
              ((report && report.studios) || []).find(function (studio) {
                return String(studio.id) === String(exportStudio);
              }) || null;
            totalSubscribed = selectedStudio ? selectedStudio.subscribed : rows.length;
          }
          var stamp = new Date().toISOString().slice(0, 10);
          var studioNames = [];
          rows.forEach(function (row) {
            if (row.studio && studioNames.indexOf(row.studio) === -1) {
              studioNames.push(row.studio);
            }
          });
          var label =
            studioNames.length === 1
              ? studioNames[0]
              : studioNames.length
              ? studioNames.length + "_studios"
              : "all";
          var base = "smash_missing_" + fileSlug(label) + "_" + stamp;
          if (format === "json") {
            var payload = {
              generated_at: new Date().toISOString(),
              totals: {
                subscribed: totalSubscribed,
                local: Math.max(0, totalSubscribed - rows.length),
                missing: rows.length,
              },
              missing: rows,
            };
            downloadTextFile(base + ".json", JSON.stringify(payload, null, 2) + "\n", "application/json");
          } else if (format === "csv") {
            downloadTextFile(base + ".csv", missingRowsToCsv(rows), "text/csv");
          } else {
            var urls = rows
              .map(function (row) {
                return row.stream_url;
              })
              .filter(Boolean);
            downloadTextFile(base + ".txt", urls.join("\n") + (urls.length ? "\n" : ""), "text/plain");
          }
          Toast.success(
            "Exported " + rows.length + " missing scene(s)" +
              (selectedStudio ? " for " + selectedStudio.name : "")
          );
          setExportStatus(null);
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
          setExportStatus(null);
        });
    }

    var body = [];
    if (!report) {
      body.push(
        h(
          "div",
          { className: "sm-muted sm-small" },
          "No coverage report yet - click Recompute (or run the Export Coverage task). " +
            "You can still export the missing list directly from the browser below."
        )
      );
    } else {
      body.push(
        h(
          "div",
          { className: "sm-coverage-totals" },
          h("strong", null, formatCount(totals.subscribed)),
          " subscribed \u00b7 ",
          h("strong", null, formatCount(totals.local)),
          " local (" + formatPercent(totals.local, totals.subscribed) + ") \u00b7 ",
          h("strong", { className: totals.missing ? "sm-missing-count" : null }, formatCount(totals.missing)),
          " missing"
        )
      );
      var studioRows = report.studios || [];
      var groupsWithChildren = {};
      studioRows.forEach(function (row) {
        if (row.group_id) {
          groupsWithChildren[String(row.group_id)] = true;
        }
      });
      studioRows.forEach(function (studio) {
        if (studio.group_id && collapsedGroups[String(studio.group_id)]) {
          return;
        }
        var isNetwork = !studio.group_id;
        var entryStat = studio.entry_status || null;
        var hasKids = isNetwork && groupsWithChildren[String(studio.id)];
        body.push(
          h(
            "div",
            {
              key: "studio-" + (studio.id || studio.name),
              className:
                "sm-coverage-row sm-coverage-studio" +
                (studio.group_id ? " sm-coverage-child" : " sm-coverage-network"),
            },
            studio.id
              ? h(
                  "a",
                  {
                    href: studioScenesUrl(studio),
                    className: "sm-coverage-name sm-coverage-link",
                    title: "Open this studio's scenes in Stash",
                    onClick: function (event) {
                      event.preventDefault();
                      history.push(studioScenesUrl(studio));
                    },
                  },
                  studio.name
                )
              : h("span", { className: "sm-coverage-name" }, studio.name),
            isNetwork && entryStat
              ? h("span", { className: statusChipClass(entryStat.status) }, statusLabel(entryStat))
              : null,
            hasKids
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "sm-small sm-muted sm-studios-toggle",
                    onClick: function () {
                      toggleGroup(studio.id);
                    },
                  },
                  collapsedGroups[String(studio.id)] ? "Show sub-studios" : "Hide sub-studios"
                )
              : null,
            h(
              "span",
              { className: "sm-small sm-muted sm-grow" },
              (studio.accounts || [])
                .filter(function (name) {
                  return name !== studio.name;
                })
                .join(", ")
            ),
            h(
              "span",
              { className: "sm-small sm-muted" },
              formatCount(studio.local) + "/" + formatCount(studio.subscribed) + " (" + formatPercent(studio.local, studio.subscribed) + ")"
            ),
            importedLink(studio),
            h("span", { className: "sm-small" }, formatCount(studio.missing) + " missing")
          )
        );
      });
      var behindRows = (report.studios || []).filter(function (studio) {
        var imported = studio.imported_total != null ? studio.imported_total : studio.subscribed;
        return studio.box_scene_count != null && (imported || 0) < studio.box_scene_count;
      });
      if (behindRows.length) {
        body.push(
          h(
            "div",
            { key: "import-hint", className: "sm-small sm-muted mt-2" },
            "Some studios show fewer imported scenes than their StashDB catalog - raise the import limit or clear the release-date filter in ",
            h(
              "a",
              {
                href: "#sm-setup",
                className: "sm-link",
                onClick: function (event) {
                  event.preventDefault();
                  scrollToSetup();
                },
              },
              "Setup & sync"
            ),
            ", then re-run the sync."
          )
        );
      }
      body.push(
        h(
          "div",
          { key: "report-meta", className: "sm-small sm-muted mt-2" },
          "Report generated " + (report.finished_at || "?") + (report.dry_run ? " (dry run)" : "")
        )
      );
    }

    return h(
      Panel,
      { title: "Coverage report", badge: totals ? formatPercent(totals.local, totals.subscribed) + " downloaded" : null },
      body,
      h(
        "div",
        { className: "sm-row sm-select-row mt-2" },
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Export studio: ",
          h(
            Form.Control,
            {
              as: "select",
              className: "sm-small sm-select",
              style: { maxWidth: "17rem" },
              value: exportStudio,
              title: "Limit the browser export to one studio (the server-side files always cover everything)",
              onChange: function (event) {
                setExportStudio(event.target.value);
              },
            },
            h("option", { value: "" }, "All studios"),
            ((report && report.studios) || [])
              .filter(function (studio) {
                return studio.id;
              })
              .map(function (studio) {
                return h(
                  "option",
                  { key: String(studio.id), value: String(studio.id) },
                  studio.name + " (" + formatCount(studio.missing) + " missing)"
                );
              })
          )
        ),
        h(Button, { variant: "secondary", size: "sm", className: "sm-small", onClick: onRunExport }, "Recompute (task)"),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !!exportStatus,
            onClick: function () {
              runBrowserExport("json");
            },
          },
          "Export JSON"
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !!exportStatus,
            onClick: function () {
              runBrowserExport("csv");
            },
          },
          "Export CSV"
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !!exportStatus,
            onClick: function () {
              runBrowserExport("txt");
            },
          },
          "Export URLs (TXT)"
        )
      ),
      exportStatus
        ? h(
            "div",
            { className: "sm-small sm-muted" },
            "Scanning\u2026 " + exportStatus.progress + (exportStatus.total ? " of " + exportStatus.total : "") + " subscribed scene(s)"
          )
        : null,
      h(
        "div",
        { className: "sm-small sm-muted" },
        settings.export_path
          ? "Server files: the export task writes smash_missing.json/.csv/.txt and smash_known_missing_links.json/.csv/.txt to " + settings.export_path
          : "Tip: set an export directory under Setup & sync to have the task write files for a downloader to poll."
      )
    );
  }

  /* --------------------------------------------------------- blocked tags -- */

  /* The blocked-tags row in "Setup & sync": a search box that blocks a tag
     on the spot (no expanding needed) and a "Blocked tags" button next to
     it that unfolds the picked tags and how the cleanup works. The sync
     skips StashDB scenes carrying a blocked tag (matched by name) and the
     tag reconcile cleans up what was imported earlier: fileless scenes are
     deleted, scenes with a local file keep the "Blocked" marker. */
  function BlockedTagsSelector(props) {
    var settings = props.settings || {};
    var Toast = api.hooks.useToast();
    var onOptionChange = props.onOptionChange;
    var blockedTagName = settingsBlockedTagName(settings);
    var blocked = parseBlockedTags(settings.blocked_tags);
    var blockedNames = {};
    blocked.forEach(function (entry) {
      blockedNames[entry.name.toLowerCase()] = true;
    });

    /* The details fold-out (per browser). */
    var openState = useState(readUiPref("blockedTagsOpen", false) === true);
    var open = openState[0];
    var setOpen = openState[1];

    function toggleOpen(value) {
      setOpen(value);
      writeUiPref("blockedTagsOpen", value);
    }

    var termState = useState("");
    var term = termState[0];
    var setTerm = termState[1];
    var resultsState = useState(null);
    var results = resultsState[0];
    var setResults = resultsState[1];
    var errorState = useState(null);
    var error = errorState[0];
    var setError = errorState[1];

    /* Browse dropdown: the whole tag list appears under the box while it is
       focused and empty, so a tag can be picked without typing. */
    var browseOpenState = useState(false);
    var browseOpen = browseOpenState[0];
    var setBrowseOpen = browseOpenState[1];
    var browseState = useState(null);
    var browse = browseState[0];
    var setBrowse = browseState[1];

    function openBrowse() {
      setBrowseOpen(true);
      if (browse !== null) {
        return;
      }
      getClient()
        .query({
          query: BROWSE_TAGS_DOC,
          variables: { per_page: -1 },
          fetchPolicy: "network-only",
        })
        .then(function (result) {
          var tags = (result.data && result.data.findTags && result.data.findTags.tags) || [];
          setBrowse(tags);
        })
        .catch(function (err) {
          setError(String(err && err.message ? err.message : err));
        });
    }

    /* Tags SMASH manages itself are never offered for blocking. */
    function isPluginTag(name) {
      var lower = String(name || "").toLowerCase();
      if (lower.indexOf("sub: ") === 0) {
        return true;
      }
      return [
        settingsTagName(settings),
        settingsMissingTagName(settings),
        settingsLockedTagName(settings),
        settingsOffsiteTagName(settings),
        settingsNoLinkTagName(settings),
        settingsBlockedTagName(settings),
      ].some(function (managed) {
        return String(managed || "").toLowerCase() === lower;
      });
    }

    function tagRow(tag, keyPrefix) {
      return h(
        "div",
        { className: "sm-search-result", key: keyPrefix + (tag.id != null ? tag.id : tag.name) },
        h(
          "div",
          { className: "sm-search-result-meta" },
          h("span", { className: "sm-result-name" }, tag.name),
          " \u00b7 " + (tag.scene_count || 0) + " scene(s)"
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            onClick: function () {
              addTag(tag.id, tag.name);
            },
          },
          "Block"
        )
      );
    }

    function preventFocusLoss(event) {
      event.preventDefault();
    }

    /* Debounced search over the local tags. */
    useEffect(function () {
      var query = term.trim();
      if (!query) {
        setResults(null);
        setError(null);
        return;
      }
      var cancelled = false;
      var timer = setTimeout(function () {
        getClient()
          .query({
            query: SEARCH_TAGS_DOC,
            variables: { term: query, per_page: 20 },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            if (cancelled) {
              return;
            }
            var tags = (result.data && result.data.findTags && result.data.findTags.tags) || [];
            setResults(
              tags.filter(function (tag) {
                return !blockedNames[String(tag.name || "").toLowerCase()];
              })
            );
          })
          .catch(function (err) {
            if (!cancelled) {
              setError(String(err && err.message ? err.message : err));
            }
          });
      }, 250);
      return function () {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [term]);

    function save(next) {
      onOptionChange({ blocked_tags: JSON.stringify(next) });
    }

    function addTag(id, name) {
      var lower = name.toLowerCase();
      if (blocked.some(function (entry) { return entry.name.toLowerCase() === lower; })) {
        return;
      }
      save(blocked.concat([{ id: id != null ? String(id) : "", name: name }]));
      /* Keep the search term and the other results so a run of tags can be
         blocked with one click each; only this row leaves the list. */
      setResults(function (prev) {
        return prev
          ? prev.filter(function (tag) {
              return String(tag.name || "").toLowerCase() !== lower;
            })
          : prev;
      });
      Toast.success('Blocked "' + name + '" - the cleanup runs on the next sync or tag task');
    }

    function removeTag(name) {
      save(
        blocked.filter(function (entry) {
          return entry.name.toLowerCase() !== name.toLowerCase();
        })
      );
    }

    /* Remove blocked content: the same count + confirm cleanup as the
       account's disabled studios, for fileless scenes carrying one of the
       blocked tags. Scenes with a local file stay (the tag task keeps them
       under the "Blocked" tag). */
    var removeBlockedState = useState({
      open: false,
      busy: false,
      counting: false,
      scenes: 0,
      tagIds: [],
    });
    var removeBlocked = removeBlockedState[0];
    var setRemoveBlocked = removeBlockedState[1];

    function resetRemoveBlocked() {
      setRemoveBlocked({ open: false, busy: false, counting: false, scenes: 0, tagIds: [] });
    }

    function openRemoveBlocked() {
      if (!blocked.length) {
        return;
      }
      setRemoveBlocked({ open: true, busy: true, counting: true, scenes: 0, tagIds: [] });
      Promise.all(
        blocked.map(function (entry) {
          var stored = String(entry.id || "").trim();
          if (stored) {
            return Promise.resolve(stored);
          }
          return findTagIdByName(entry.name);
        })
      )
        .then(function (ids) {
          var unique = [];
          ids.forEach(function (id) {
            if (id && unique.indexOf(id) === -1) {
              unique.push(id);
            }
          });
          if (!unique.length) {
            setRemoveBlocked({ open: true, busy: false, counting: false, scenes: 0, tagIds: [] });
            return null;
          }
          return getClient()
            .query({
              query: COUNT_BLOCKED_FILELESS_DOC,
              variables: { ids: unique },
              fetchPolicy: "network-only",
            })
            .then(function (result) {
              var count = result && result.data && result.data.findScenes ? result.data.findScenes.count : 0;
              setRemoveBlocked({
                open: true,
                busy: false,
                counting: false,
                scenes: count || 0,
                tagIds: unique,
              });
            });
        })
        .catch(function (err) {
          resetRemoveBlocked();
          Toast.error("Could not look up the blocked content: " + (err && err.message ? err.message : err));
        });
    }

    function confirmRemoveBlocked() {
      var ids = removeBlocked.tagIds || [];
      if (!ids.length || !removeBlocked.scenes) {
        resetRemoveBlocked();
        return;
      }
      setRemoveBlocked({
        open: true,
        busy: true,
        counting: false,
        scenes: removeBlocked.scenes,
        tagIds: ids,
      });
      var deleted = 0;
      var failed = 0;
      function deleteBatch() {
        return getClient()
          .query({
            query: BLOCKED_FILELESS_SCENES_DOC,
            variables: { ids: ids, page: 1 },
            fetchPolicy: "network-only",
          })
          .then(function (result) {
            var scenes = result && result.data && result.data.findScenes ? result.data.findScenes.scenes : [];
            if (!scenes || !scenes.length) {
              return null;
            }
            var sceneIds = scenes.map(function (scene) {
              return String(scene.id);
            });
            /* Stash's bulk delete, with no file-deletion flags - these are
               fileless scenes by construction. */
            return getClient()
              .mutate({
                mutation: SCENES_DESTROY_DOC,
                variables: {
                  input: { ids: sceneIds, delete_file: false, delete_generated: false },
                },
              })
              .then(function () {
                deleted += sceneIds.length;
                return deleteBatch();
              })
              .catch(function () {
                failed += sceneIds.length;
                return null;
              });
          });
      }
      deleteBatch()
        .then(function () {
          resetRemoveBlocked();
          if (deleted) {
            Toast.success(
              "Removed " + deleted + " blocked fileless scene(s)" + (failed ? ", " + failed + " failed" : "")
            );
          } else {
            Toast.error("Nothing was removed" + (failed ? " (" + failed + " failed)" : ""));
          }
        })
        .catch(function (err) {
          resetRemoveBlocked();
          Toast.error("Could not remove the blocked scenes: " + (err && err.message ? err.message : err));
        });
    }

    var blockedReport = null;
    if (typeof settings.blocked_report === "string" && settings.blocked_report.trim()) {
      try {
        blockedReport = JSON.parse(settings.blocked_report);
      } catch (e) {
        blockedReport = null;
      }
    }
    var reportParts = [];
    if (blockedReport) {
      if (blockedReport.deleted) {
        reportParts.push(blockedReport.deleted + " deleted");
      }
      if (blockedReport.kept) {
        reportParts.push(blockedReport.kept + " kept (local file)");
      }
      if (blockedReport.marker_removed) {
        reportParts.push(blockedReport.marker_removed + " marker(s) removed");
      }
    }

    var rows = [];
    var cleanTerm = term.trim();
    if (results) {
      results.forEach(function (tag) {
        if (!isPluginTag(tag.name)) {
          rows.push(tagRow(tag, "tag-"));
        }
      });
      var exact = results.some(function (tag) {
        return String(tag.name || "").toLowerCase() === cleanTerm.toLowerCase();
      });
      if (cleanTerm && !exact && !blockedNames[cleanTerm.toLowerCase()] && !isPluginTag(cleanTerm)) {
        rows.push(
          h(
            "div",
            { className: "sm-search-result", key: "term" },
            h(
              "div",
              { className: "sm-search-result-meta" },
              h("span", { className: "sm-result-name" }, cleanTerm),
              " \u00b7 no local tag (yet) - blocked by name"
            ),
            h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                onClick: function () {
                  addTag("", cleanTerm);
                },
              },
              "Block name"
            )
          )
        );
      }
      if (!rows.length) {
        rows.push(
          h("div", { className: "sm-small sm-muted", key: "none" }, "No tags match \u201c" + cleanTerm + "\u201d.")
        );
      }
    }

    /* Browse rows: the tags while the box is focused and empty (all of
       them, most-used first, so the list can just be scrolled through). */
    var browseRows = [];
    if (browseOpen && !cleanTerm && browse) {
      browse
        .filter(function (tag) {
          return (
            !isPluginTag(tag.name) &&
            !blockedNames[String(tag.name || "").toLowerCase()]
          );
        })
        .forEach(function (tag) {
          browseRows.push(tagRow(tag, "browse-"));
        });
    }

    return h(
      "div",
      { className: "sm-blocked-selector" },
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small",
          style: { maxWidth: "22rem" },
          placeholder: "Search your tags to block\u2026",
          value: term,
          onFocus: function () {
            if (!term.trim()) {
              openBrowse();
            }
          },
          onBlur: function () {
            setBrowseOpen(false);
          },
          onChange: function (event) {
            setTerm(event.target.value);
            if (!event.target.value.trim()) {
              openBrowse();
            }
          },
        }),
        h(
          Button,
          {
            variant: open ? "primary" : "secondary",
            size: "sm",
            className: "sm-small",
            title: open
              ? "Hide the picked tags"
              : "Show the picked tags and how the cleanup works",
            onClick: function () {
              toggleOpen(!open);
            },
          },
          (open ? "\u25be " : "\u25b8 ") +
            "Blocked tags" +
            (blocked.length ? " (" + blocked.length + " blocked)" : "")
        ),
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            className: "sm-small",
            disabled: !blocked.length,
            title: blocked.length
              ? "Delete the fileless scenes carrying one of the blocked tags right now - asks to confirm. Scenes with a local file are kept."
              : "Block a tag first - then this deletes the fileless scenes carrying it",
            onClick: function () {
              openRemoveBlocked();
            },
          },
          "Remove blocked content"
        )
      ),
      removeBlocked.open
        ? h(
            "div",
            { className: "sm-row sm-small sm-remove-blocked" },
            removeBlocked.counting
              ? h("span", { className: "sm-muted" }, "Counting the fileless blocked scene(s)…")
              : h(
                  "span",
                  null,
                  "Delete " +
                    removeBlocked.scenes +
                    " fileless scene(s) carrying a blocked tag? Scenes with a local file are kept (they keep the “" +
                    blockedTagName +
                    "” tag)."
                ),
            h(
              Button,
              {
                variant: "danger",
                size: "sm",
                className: "sm-small",
                disabled: removeBlocked.busy || !removeBlocked.scenes,
                onClick: function () {
                  confirmRemoveBlocked();
                },
              },
              removeBlocked.counting
                ? "Counting…"
                : removeBlocked.busy
                ? "Removing…"
                : removeBlocked.scenes
                ? "Remove " + removeBlocked.scenes + " scene(s)"
                : "Nothing to remove"
            ),
            h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "sm-small",
                onClick: function () {
                  resetRemoveBlocked();
                },
              },
              "Cancel"
            )
          )
        : null,
      error ? h("div", { className: "sm-small sm-status-bad" }, "Tag search failed: " + error) : null,
      rows.length
        ? h(
            "div",
            { className: "sm-search-results", onMouseDown: preventFocusLoss },
            rows
          )
        : null,
      browseRows.length
        ? h(
            Fragment,
            null,
            h(
              "div",
              { className: "sm-small sm-muted sm-blocked-browse-hint" },
              "All tags, most-used first - type above to search"
            ),
            h(
              "div",
              { className: "sm-search-results", onMouseDown: preventFocusLoss },
              browseRows
            )
          )
        : null,
      open
        ? h(
            "div",
            { className: "sm-blocked-details" },
            h(
              "div",
              { className: "sm-subtitle sm-small" },
              "Scenes carrying these tags are skipped on import (matched by name on StashDB). Anything already imported is cleaned " +
                "up on the next sync or " +
                TASK_RECONCILE +
                " run - fileless scenes are deleted, scenes with a local file lose the subscription tags and keep the \u201c" +
                blockedTagName +
                "\u201d tag instead."
            ),
            blocked.length
              ? h(
                  "div",
                  { className: "sm-row sm-blocked-chips" },
                  blocked.map(function (entry) {
                    return h(
                      "span",
                      { className: "sm-chip sm-chip-blocked", key: entry.name },
                      entry.name,
                      h(
                        "button",
                        {
                          type: "button",
                          className: "sm-chip-x",
                          title: "Unblock - the cleanup stops on the next tag task",
                          onClick: function () {
                            removeTag(entry.name);
                          },
                        },
                        "\u00d7"
                      )
                    );
                  })
                )
              : h("div", { className: "sm-small sm-muted" }, "No blocked tags yet."),
            reportParts.length
              ? h(
                  "div",
                  { className: "sm-small sm-muted sm-blocked-cleanup" },
                  "Last cleanup: " +
                    reportParts.join(", ") +
                    (blockedReport && blockedReport.finished_at ? " \u00b7 " + blockedReport.finished_at : "")
                )
              : null
          )
        : null
    );
  }

  /* ------------------------------------------------------------ prospects -- */

  function ProspectsPanel(props) {
    var boxInfo = props.boxInfo;
    var termState = useState("");
    var term = termState[0];
    var setTerm = termState[1];
    var resultsState = useState(null);
    var results = resultsState[0];
    var setResults = resultsState[1];
    var busyState = useState(false);
    var busy = busyState[0];
    var setBusy = busyState[1];
    var errorState = useState(null);
    var error = errorState[0];
    var setError = errorState[1];
    var expandedState = useState(null);
    var expanded = expandedState[0];
    var setExpanded = expandedState[1];

    function search() {
      var query = term.trim();
      if (!query) {
        return;
      }
      setBusy(true);
      setError(null);
      setResults(null);
      setExpanded(null);
      searchBoxStudiosMerged(boxInfo, query)
        .then(function (studios) {
          setResults(studios);
        })
        .catch(function (err) {
          setError(String(err && err.message ? err.message : err));
        })
        .then(function () {
          setBusy(false);
        });
    }

    var rows = [];
    if (results) {
      if (!results.length) {
        rows.push(h("div", { key: "empty", className: "sm-muted sm-small" }, "No results"));
      }
      results.forEach(function (result, index) {
        var meta = [];
        if (result.parentName) {
          meta.push("part of " + result.parentName);
        }
        if (result.subStudioCount != null) {
          meta.push(result.subStudioCount + " sub-studio(s)");
        }
        var isOpen = expanded === result.boxId;
        rows.push(
          h(
            "div",
            { className: "sm-prospect", key: (result.boxId || index) + "-" + index },
            h(
              "div",
              { className: "sm-search-result" },
              h(
                "div",
                { className: "sm-search-result-meta" },
                h("div", { className: "sm-result-name" }, result.name),
                meta.length ? h("div", null, meta.join(" \u00b7 ")) : null
              ),
              h(
                Button,
                {
                  size: "sm",
                  variant: isOpen ? "primary" : "secondary",
                  className: "sm-small",
                  onClick: function () {
                    setExpanded(isOpen ? null : result.boxId);
                  },
                },
                isOpen ? "Hide stats" : "Worth it?"
              )
            ),
            isOpen
              ? h(
                  "div",
                  { className: "sm-prospect-stats" },
                  /* subStudioCount is null whenever the browser-side search
                     is CSP-blocked (the usual case) - the task re-checks
                     sub-studios server-side, so the hint just skips a query
                     when it is known. */
                  h(WorthItStats, {
                    boxInfo: boxInfo,
                    boxId: result.boxId,
                    kind: result.subStudioCount > 0 ? "network" : "studio",
                  })
                )
              : null
          )
        );
      });
    }

    return h(
      Panel,
      { title: "Prospects - worth subscribing?", badge: null },
      h(
        "div",
        { className: "sm-subtitle sm-small" },
        "Check any studio or network on StashDB before subscribing: catalog size, release pace, era coverage and how much of it you already have locally."
      ),
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small sm-grow",
          placeholder: "Search StashDB studios (e.g. a network or studio)",
          value: term,
          onChange: function (event) {
            setTerm(event.target.value);
          },
          onKeyDown: function (event) {
            if (event.key === "Enter") {
              search();
            }
          },
        }),
        h(
          Button,
          { variant: "primary", size: "sm", className: "sm-small", disabled: busy, onClick: search },
          busy ? "Searching\u2026" : "Search"
        )
      ),
      error ? h(Alert, { variant: "danger", className: "sm-small mt-2 mb-2" }, error) : null,
      h("div", { className: "sm-search-results" }, rows)
    );
  }

  function SubscriptionManagerPage() {
    var Toast = api.hooks.useToast();
    var loadState = useState(true);
    var loading = loadState[0];
    var setLoading = loadState[1];
    var errorState = useState(null);
    var loadError = errorState[0];
    var setLoadError = errorState[1];
    var boxState = useState({ endpoint: DEFAULT_ENDPOINT, apiKey: "", keySource: "not configured" });
    var boxInfo = boxState[0];
    var setBoxInfo = boxState[1];
    var settingsState = useState({});
    var settings = settingsState[0];
    var setSettings = settingsState[1];
    var stateState = useState(emptyState());
    var pluginState = stateState[0];
    var setPluginState = stateState[1];
    var malformedState = useState(false);
    var stateMalformed = malformedState[0];
    var setStateMalformed = malformedState[1];
    var savingState = useState(false);
    var saving = savingState[0];
    var setSaving = savingState[1];
    var reloadState = useState(0);
    var reloadFlag = reloadState[0];
    var setReloadFlag = reloadState[1];
    var syncTargetState = useState("");
    var syncTarget = syncTargetState[0];
    var setSyncTarget = syncTargetState[1];
    /* Accounts folded to their header row (UI preference, per browser). */
    var collapsedAccountsState = useState(readCollapsedAccounts());
    var collapsedAccounts = collapsedAccountsState[0];
    var setCollapsedAccounts = collapsedAccountsState[1];

    useEffect(function () {
      var cancelled = false;
      setLoading(true);
      setLoadError(null);
      readConfiguration()
        .then(function (configuration) {
          if (cancelled) {
            return;
          }
          var loadedSettings = extractSettings(configuration);
          var info = resolveBoxInfo(configuration, loadedSettings);
          var parsed = parseState(loadedSettings.state);
          setSettings(loadedSettings);
          setBoxInfo(info);
          if (parsed === null) {
            setStateMalformed(true);
            setPluginState(emptyState());
          } else {
            setStateMalformed(false);
            setPluginState(parsed);
          }
        })
        .catch(function (err) {
          if (!cancelled) {
            setLoadError(String(err && err.message ? err.message : err));
          }
        })
        .then(function () {
          if (!cancelled) {
            setLoading(false);
          }
        });
      return function () {
        cancelled = true;
      };
    }, [reloadFlag]);

    function persistState(nextState) {
      setPluginState(nextState);
      setSaving(true);
      refreshSharedData();
      saveSettingsPatch({ state: JSON.stringify(nextState) })
        .catch(function (err) {
          Toast.error("Could not save subscription state: " + (err && err.message ? err.message : err));
        })
        .then(function () {
          setSaving(false);
        });
    }

    function patchAccount(accountId, patch) {
      var next = JSON.parse(JSON.stringify(pluginState));
      next.accounts = next.accounts.map(function (account) {
        if (account.id !== accountId) {
          return account;
        }
        return Object.assign({}, account, patch);
      });
      persistState(next);
    }

    function addAccount() {
      var next = JSON.parse(JSON.stringify(pluginState));
      next.accounts.push({ id: uid("acc_"), name: DEFAULT_ACCOUNT_NAME, enabled: true, studios: [] });
      persistState(next);
    }

    function removeAccount(accountId) {
      var next = JSON.parse(JSON.stringify(pluginState));
      next.accounts = next.accounts.filter(function (account) {
        return account.id !== accountId;
      });
      persistState(next);
    }

    /* Collapse/expand one account (its title-line button) or every account
       (the panel's "Collapse all / Expand all"). Sub-studio lists are never
       touched - a network keeps whatever "Show sub-studios" state it had. */
    function setAccountCollapsed(accountId, collapsed) {
      var key = String(accountId);
      var next = collapsedAccounts.filter(function (id) {
        return id !== key;
      });
      if (collapsed) {
        next.push(key);
      }
      setCollapsedAccounts(next);
      writeCollapsedAccounts(next);
    }

    function setAllAccountsCollapsed(collapsed) {
      var next = collapsed
        ? (pluginState.accounts || []).map(function (account) {
            return String(account.id);
          })
        : [];
      setCollapsedAccounts(next);
      writeCollapsedAccounts(next);
    }

    function addEntry(accountId, entry) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      var exists = (target.studios || []).some(function (existing) {
        return String(existing.box_id) === String(entry.box_id);
      });
      if (exists) {
        Toast.error("'" + entry.name + "' is already part of this account");
        return;
      }
      target.studios = (target.studios || []).concat([entry]);
      /* An account that still carries its default (or a blank) name picks up
         the name of the site/network that was just added. Grid child
         overrides (the parent network is already in the account) are not
         site additions and don't rename it. */
      var addedName = (entry.name || "").trim();
      var currentName = (target.name || "").trim();
      var isChildOverride =
        entry.kind === "child" &&
        entry.parent_box_id &&
        target.studios.some(function (existing) {
          return String(existing.box_id) === String(entry.parent_box_id);
        });
      if (addedName && !isChildOverride && (!currentName || currentName === DEFAULT_ACCOUNT_NAME)) {
        target.name = addedName;
      }
      persistState(next);
    }

    function removeEntry(accountId, boxId) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      target.studios = (target.studios || []).filter(function (entry) {
        // Removing a network also removes its stored sub-studio entries.
        if (String(entry.box_id) === String(boxId)) {
          return false;
        }
        if (String(entry.parent_box_id || "") === String(boxId) && entry.kind === "child") {
          return false;
        }
        return true;
      });
      persistState(next);
    }

    function toggleEntry(accountId, boxId, enabled) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      target.studios = (target.studios || []).map(function (entry) {
        if (String(entry.box_id) === String(boxId)) {
          return Object.assign({}, entry, { enabled: enabled });
        }
        return entry;
      });
      persistState(next);
    }

    /* Patch one entry in an account (e.g. the via-member flag). */
    function patchEntry(accountId, boxId, patch) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      target.studios = (target.studios || []).map(function (entry) {
        if (String(entry.box_id) === String(boxId)) {
          return Object.assign({}, entry, patch);
        }
        return entry;
      });
      persistState(next);
    }

    /* Bulk enable/disable for a network's sub-studios (All/None buttons).
       Which entries are needed depends on the network toggle: with the
       network ON, overrides only matter for excluded (disabled) children;
       with it OFF, checked children need their own enabled entries. */
    function setEntryChildren(accountId, parentEntry, enabled) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      var children = Array.isArray(parentEntry.children) ? parentEntry.children : [];
      var childBoxIds = {};
      children.forEach(function (child) {
        childBoxIds[String(child.box_id)] = true;
      });
      var parentEnabled = parentEntry.enabled !== false;
      target.studios = target.studios || [];
      var isManagedChild = function (entry) {
        return (
          entry.kind === "child" &&
          String(entry.parent_box_id) === String(parentEntry.box_id) &&
          childBoxIds[String(entry.box_id)]
        );
      };
      if (enabled === parentEnabled) {
        /* All + network on, or None + network off: the network toggle already
           says it, so drop the stored overrides. */
        target.studios = target.studios.filter(function (entry) {
          return !isManagedChild(entry);
        });
      } else {
        children.forEach(function (child) {
          var existing = target.studios.find(function (entry) {
            return (
              entry.kind === "child" &&
              String(entry.parent_box_id) === String(parentEntry.box_id) &&
              String(entry.box_id) === String(child.box_id)
            );
          });
          if (existing) {
            existing.enabled = enabled;
          } else {
            target.studios.push({
              box_id: child.box_id,
              name: child.name,
              kind: "child",
              parent_box_id: parentEntry.box_id,
              parent_name: parentEntry.name,
              enabled: enabled,
            });
          }
        });
      }
      persistState(next);
    }

    /* Add a sub-site to a network's grid: append it to the children list and
       make sure it is enabled for the network's current state. */
    function addSubSite(accountId, parentEntry, child) {
      var next = JSON.parse(JSON.stringify(pluginState));
      var target = next.accounts.find(function (account) {
        return account.id === accountId;
      });
      if (!target) {
        return;
      }
      var entry = (target.studios || []).find(function (candidate) {
        return candidate.kind === "parent" && String(candidate.box_id) === String(parentEntry.box_id);
      });
      if (!entry) {
        return;
      }
      entry.children = Array.isArray(entry.children) ? entry.children : [];
      if (
        !entry.children.some(function (candidate) {
          return String(candidate.box_id) === String(child.boxId);
        })
      ) {
        entry.children.push({ box_id: String(child.boxId), name: child.name });
      }
      var childEntry = (target.studios || []).find(function (candidate) {
        return (
          candidate.kind === "child" &&
          String(candidate.parent_box_id) === String(parentEntry.box_id) &&
          String(candidate.box_id) === String(child.boxId)
        );
      });
      if (entry.enabled !== false) {
        /* Network on: covered by default - drop any exclusion override. */
        if (childEntry && childEntry.enabled === false) {
          target.studios = target.studios.filter(function (candidate) {
            return !(
              candidate.kind === "child" &&
              String(candidate.parent_box_id) === String(parentEntry.box_id) &&
              String(candidate.box_id) === String(child.boxId)
            );
          });
        }
      } else if (childEntry) {
        childEntry.enabled = true;
      } else {
        target.studios.push({
          box_id: String(child.boxId),
          name: child.name,
          kind: "child",
          parent_box_id: parentEntry.box_id,
          parent_name: parentEntry.name,
          enabled: true,
        });
      }
      persistState(next);
    }

    function onOptionChange(patch) {
      var next = Object.assign({}, settings, patch);
      setSettings(next);
      setSaving(true);
      saveSettingsPatch(patch)
        .catch(function (err) {
          Toast.error("Could not save settings: " + (err && err.message ? err.message : err));
        })
        .then(function () {
          setSaving(false);
        });
    }

    function onCreateTag() {
      var name = settingsTagName(settings);
      getClient()
        .mutate({ mutation: CREATE_TAG_DOC, variables: { input: { name: name } } })
        .then(function () {
          Toast.success('Tag "' + name + '" is ready');
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
        });
    }

    function queueTask(taskName, argsMap, note) {
      runPluginTask(taskName, argsMap)
        .then(function (result) {
          var jobId = result && result.data ? result.data.runPluginTask : null;
          Toast.success(
            "Task queued" +
              (note ? " for " + note : "") +
              (jobId ? " (job " + jobId + ")" : "") +
              " - follow it under Settings \u2192 Tasks"
          );
        })
        .catch(function (err) {
          Toast.error(String(err && err.message ? err.message : err));
        });
    }

    var report = null;
    if (typeof settings.last_sync_report === "string" && settings.last_sync_report.trim()) {
      try {
        report = JSON.parse(settings.last_sync_report);
      } catch (e) {
        report = null;
      }
    }

    var coversReport = null;
    if (typeof settings.covers_report === "string" && settings.covers_report.trim()) {
      try {
        coversReport = JSON.parse(settings.covers_report);
      } catch (e) {
        coversReport = null;
      }
    }

    var performerReport = null;
    if (
      typeof settings.performer_images_report === "string" &&
      settings.performer_images_report.trim()
    ) {
      try {
        performerReport = JSON.parse(settings.performer_images_report);
      } catch (e) {
        performerReport = null;
      }
    }

    var content = [];

    if (loading) {
      content.push(
        h(
          "div",
          { className: "sm-row", key: "loading" },
          h(Spinner, { animation: "border", size: "sm" }),
          h("span", { className: "sm-muted" }, "Loading subscription data\u2026")
        )
      );
    } else if (loadError) {
      content.push(h(Alert, { variant: "danger", key: "error" }, "Could not load plugin configuration: " + loadError));
    } else {
      var syncTargets = syncTargetOptions(pluginState);
      var selectedTarget = null;
      syncTargets.forEach(function (target) {
        if (target.id === syncTarget) {
          selectedTarget = target;
        }
      });
      var effectiveSyncTarget = selectedTarget ? selectedTarget.id : "";
      var syncNote = selectedTarget ? selectedTarget.label : "";
      content.push(
        h(OptionsPanel, {
          key: "options",
          settings: settings,
          boxInfo: boxInfo,
          saving: saving,
          report: report,
          coversReport: coversReport,
          performerReport: performerReport,
          syncTarget: effectiveSyncTarget,
          syncTargets: syncTargets,
          onSyncTargetChange: setSyncTarget,
          onOptionChange: onOptionChange,
          onRun: function () {
            queueTask(TASK_SYNC, effectiveSyncTarget ? { target: effectiveSyncTarget } : {}, syncNote);
          },
          onFullSync: function () {
            queueTask(
              TASK_SYNC,
              effectiveSyncTarget ? { full: "true", target: effectiveSyncTarget } : { full: "true" },
              syncNote
            );
          },
          onFetchCovers: function () {
            queueTask(TASK_COVERS, {});
          },
          onFetchPerformers: function () {
            queueTask(TASK_PERFORMERS, {});
          },
          onFetchStudios: function () {
            queueTask(TASK_STUDIOS, {});
          },
          onReconcile: function () {
            queueTask(TASK_RECONCILE, {});
          },
          onRepair: function () {
            queueTask(TASK_REWRITE, effectiveSyncTarget ? { target: effectiveSyncTarget } : {}, syncNote);
          },
          onDryRun: function () {
            queueTask(
              TASK_SYNC,
              effectiveSyncTarget ? { dry_run: "true", target: effectiveSyncTarget } : { dry_run: "true" },
              syncNote
            );
          },
          onCreateTag: onCreateTag,
          onReload: function () {
            setReloadFlag(reloadFlag + 1);
          },
        })
      );

      if (stateMalformed) {
        content.push(
          h(
            Alert,
            { variant: "danger", key: "malformed" },
            "The stored subscription state is not valid JSON.",
            h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "ml-2",
                onClick: function () {
                  persistState(emptyState());
                },
              },
              "Reset state"
            )
          )
        );
      }

      var accountList = pluginState.accounts || [];
      var allAccountsCollapsed =
        accountList.length > 0 &&
        accountList.every(function (account) {
          return collapsedAccounts.indexOf(String(account.id)) !== -1;
        });

      content.push(
        h(
          Panel,
          {
            key: "accounts",
            title: "Subscription accounts",
            badge: (pluginState.accounts || []).length + " account(s)",
            actions: (pluginState.accounts || []).length
              ? h(
                  Button,
                  {
                    variant: "secondary",
                    size: "sm",
                    title: allAccountsCollapsed
                      ? "Expand every account to its full settings and studio list"
                      : "Collapse every account to its header row",
                    onClick: function () {
                      setAllAccountsCollapsed(!allAccountsCollapsed);
                    },
                  },
                  allAccountsCollapsed ? "Expand all" : "Collapse all"
                )
              : null,
          },
          h(
            "div",
            { className: "sm-subtitle sm-small" },
            "Group parent networks and individual studios under an account. An enabled network includes all of its sub-studios - " +
              "uncheck any sub-studio you don't have to leave it out. With a network disabled, only the checked sub-studios are " +
              "subscribed. Run the sync task after making changes."
          ),
          (pluginState.accounts || []).map(function (account) {
            return h(AccountCard, {
              key: account.id,
              account: account,
              boxInfo: boxInfo,
              collapsed: collapsedAccounts.indexOf(String(account.id)) !== -1,
              onToggleCollapse: function (value) {
                setAccountCollapsed(account.id, value);
              },
              onPatch: patchAccount,
              onRemove: removeAccount,
              onAddEntry: addEntry,
              onRemoveEntry: removeEntry,
              onToggleEntry: toggleEntry,
              onSetChildren: setEntryChildren,
              onAddSubSite: addSubSite,
              onPatchEntry: patchEntry,
            });
          }),
          h(
            Button,
            {
              variant: "primary",
              size: "sm",
              onClick: function () {
                addAccount();
              },
            },
            "+ Add subscription account"
          )
        )
      );

      content.push(
        h(CoveragePanel, {
          key: "coverage",
          settings: settings,
          shared: {
            settings: settings,
            state: pluginState,
            studioMap: parseStudioMap(settings.studio_map),
          },
          onRunExport: function () {
            queueTask(TASK_EXPORT, {});
          },
        })
      );

      content.push(
        h(LinkCheckPanel, {
          key: "linkcheck",
          settings: settings,
          boxInfo: boxInfo,
          shared: {
            settings: settings,
            state: pluginState,
            studioMap: parseStudioMap(settings.studio_map),
          },
        })
      );

      content.push(
        h(MissingRemovedPanel, {
          key: "missing-removed",
          settings: settings,
          boxInfo: boxInfo,
          shared: {
            settings: settings,
            state: pluginState,
            studioMap: parseStudioMap(settings.studio_map),
          },
          onOptionChange: onOptionChange,
          onRunCleanup: function (args) {
            queueTask(TASK_CLEANUP_MISSING, args || {});
          },
          onReload: function () {
            setReloadFlag(reloadFlag + 1);
          },
        })
      );

      content.push(h(ProspectsPanel, { key: "prospects", boxInfo: boxInfo }));
    }

    return h(
      "div",
      { className: "sm-page" },
      h("h1", null, "SMASH"),
      h(
        "div",
        { className: "sm-subtitle" },
        "Populate Stash with metadata-only scenes from StashDB for the studios you subscribe to, filter them natively, and stream fileless " +
          "scenes straight from the official site."
      ),
      content
    );
  }

  /* -------------------------------------------------------- registration -- */

  /*
   * Patch helper: after-hooks are invoked with (...renderArgs, result).
   * React calls function components with (props, legacyContext), so the
   * render result is ALWAYS the last argument - never assume it is the second
   * parameter. Treating the raw legacy context object as the result renders
   * it as a child and crashes the whole app ("Objects are not valid as a
   * React child (found: object with keys {})").
   */
  function patchResult(args) {
    return args[args.length - 1];
  }

  api.patch.after("SceneCard.Overlays", function () {
    var props = arguments[0];
    return h(Fragment, null, patchResult(arguments), h(SceneStreamBadge, { scene: props.scene }));
  });

  api.patch.after("ScenePage", function () {
    var props = arguments[0];
    return h(Fragment, null, patchResult(arguments), h(SceneExternalActions, { scene: props.scene }));
  });

  api.patch.after("FilteredSceneList", function () {
    return h(
      Fragment,
      null,
      patchResult(arguments),
      h(SubscribedOnlyToggle, null),
      h(MissingDownloadsToggle, null),
      h(LocalOnlyToggle, null),
      h(BrokenScenesToggle, { key: "hide-broken", mode: "hide" }),
      h(BrokenScenesToggle, { key: "show-broken", mode: "show" })
    );
  });

  patchMainNav();

  api.register.route(PLUGIN_ROUTE, SubscriptionManagerPage);
  api.register.route(PLUGIN_ROUTE_ALIAS, SubscriptionManagerPage);

  console.log("[smash] UI plugin loaded");
})();
