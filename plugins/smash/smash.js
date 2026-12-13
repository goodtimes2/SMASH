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
 *   - a "Subscribed Only" toggle in the scenes list toolbar that filters the
 *     wall down to the subscription tag, plus a "Missing downloads" toggle
 *     for subscribed scenes without a local file,
 *   - expiry-aware treatments: stream-only scenes of expired accounts get a
 *     locked badge / renew overlay, and the nav link shows a dot when a
 *     subscription is expired or expiring,
 *   - manager-page coverage reports (downloaded vs subscribed) with
 *     browser exports of the missing-scene list, and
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
  var TASK_RECONCILE = "Apply Subscription Tags";
  var TASK_EXPORT = "Export Coverage & Missing List";

  var DEFAULT_TAG_NAME = "Subscribed";
  var DEFAULT_MISSING_TAG = "Missing";
  var DEFAULT_LOCKED_TAG = "Locked";
  var DEFAULT_REMIND_DAYS = 14;
  var DEFAULT_MAX_SCENES = 25;
  var DEFAULT_ENDPOINT = "https://stashdb.org/graphql";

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

  var CREATE_TAG_DOC = gql(
    "mutation SM_CreateSubscribedTag($input: TagCreateInput!) { tagCreate(input: $input) { id name } }"
  );

  /* Record a play (count / history) when an external watch link is clicked. */
  var ADD_PLAY_DOC = gql(
    "mutation SM_AddExternalPlay($id: ID!) { sceneAddPlay(id: $id) { count } }"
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

  /* Worth-it stats: scene counts / latest release for a studio or network. */
  var BOX_SCENE_COUNT_DOC =
    "query SM_BoxSceneCount($input: SceneQueryInput!) { queryScenes(input: $input) { count } }";
  var BOX_LATEST_SCENE_V1 =
    "query SM_BoxLatestScene($input: SceneQueryInput!) { queryScenes(input: $input) { scenes { date release_date } } }";
  var BOX_LATEST_SCENE_V2 =
    "query SM_BoxLatestScene($input: SceneQueryInput!) { queryScenes(input: $input) { scenes { date } } }";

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

  function searchBoxStudios(endpoint, apiKey, term) {
    var variants = [
      { query: BOX_STUDIO_SEARCH_V1, variables: { term: term, page: 1, per_page: 25 } },
      { query: BOX_STUDIO_SEARCH_V2, variables: { term: term, page: 1, per_page: 25 } },
      { query: BOX_STUDIO_SEARCH_V3, variables: { term: term, limit: 25 } },
    ];
    function attempt(index) {
      return stashBoxRequest(endpoint, apiKey, variants[index].query, variants[index].variables)
        .then(function (data) {
          var studios = data.queryStudios ? data.queryStudios.studios || [] : data.searchStudio || [];
          return studios.map(normalizeBoxStudio);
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

  /* ------------------------------------------------ subscribed tag lookup -- */

  function useTagByName(name) {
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
    }, [name]);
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
    return h(
      "div",
      { className: "sm-watch-panel" + (props.inline ? " inline" : "") + (expired ? " sm-watch-panel-expired" : ""), style: style },
      h(
        "div",
        { className: "sm-watch-panel-inner" },
        expired
          ? h("div", { className: "sm-watch-kicker" }, "Subscription expired - payment required to stream")
          : h("div", { className: "sm-watch-kicker" }, "No local file attached - streaming from your subscription"),
        h("h4", { className: "sm-watch-title" }, scene.title || "Untitled scene"),
        expired
          ? h(
              "div",
              { className: "sm-expired-note" },
              "\ud83d\udd12 " + accountName + " expired" + (access.status.expires_at ? " on " + access.status.expires_at : "") + ". Downloaded scenes stay playable - this one has no local file."
            )
          : null,
        h(
          "button",
          {
            type: "button",
            className: "btn sm-watch-button",
            onClick: function () {
              if (expired) {
                openExternalUrl(renewUrl);
              } else {
                openWatchLink(scene, primary);
              }
            },
          },
          expired ? "Renew on " + accountName : "Watch on " + studioLabel(scene),
          h("span", { className: "sm-arrow" }, " \u2197")
        ),
        urls.length > 1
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
              })
            )
          : null
      )
    );
  }

  /* Small button rendered next to the scene actions for scenes with a file. */
  function OpenOnSiteButton(props) {
    var scene = props.scene;
    var urls = sceneUrls(scene);
    if (!sceneHasFiles(scene) || !urls.length) {
      return null;
    }
    return h(
      Button,
      {
        variant: "secondary",
        className: "minimal sm-toolbar-chip",
        title: urls[0],
        onClick: function () {
          openWatchLink(scene, urls[0]);
        },
      },
      "Open on " + studioLabel(scene),
      h("span", { className: "sm-arrow" }, " \u2197")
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
    var toolbarTarget = usePortalTarget(".scene-toolbar", [sceneId]);

    if (!scene) {
      return null;
    }

    var urls = sceneUrls(scene);
    var nodes = [];

    if (!urls.length) {
      return null;
    }

    if (!sceneHasFiles(scene)) {
      if (playerTarget) {
        nodes.push(ReactDOM.createPortal(h(WatchPanel, { scene: scene }), playerTarget));
      } else {
        nodes.push(h(WatchPanel, { scene: scene, inline: true }));
      }
    } else if (toolbarTarget) {
      nodes.push(
        ReactDOM.createPortal(
          h("span", { className: "scene-toolbar-group sm-scene-toolbar-group" }, h(OpenOnSiteButton, { scene: scene })),
          toolbarTarget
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

    var targetUrl = tag ? NavUtils.makeTagScenesUrl({ id: tag.id, name: tag.name }) : null;
    var isActive = !!targetUrl && location.pathname + location.search === targetUrl;

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        disabled: !tag,
        title: tag
          ? 'Show only scenes with the "' + tag.name + '" tag (everything covered by enabled subscriptions)'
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

    var targetUrl = tag ? NavUtils.makeTagScenesUrl({ id: tag.id, name: tag.name }) : null;
    var isActive = !!targetUrl && location.pathname + location.search === targetUrl;

    var button = h(
      Button,
      {
        variant: isActive ? "primary" : "secondary",
        className: "sm-subscribed-toggle sm-toolbar-btn",
        disabled: !tag,
        title: tag
          ? 'Show only subscribed scenes without a local file ("' + tag.name + '" tag) - run the tag task on the SMASH page to refresh it'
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

  /* ------------------------------------------------------------ nav link -- */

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
      "Subscriptions",
      dot
    );
  }

  function patchMainNav() {
    api.patch.after("MainNavBar.MenuItems", function () {
      return h(Fragment, null, patchResult(arguments), h(NavSubscriptionsLink, null));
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
        props.badge ? h(Badge, { variant: "secondary", className: "ml-2" }, props.badge) : null
      ),
      props.children
    );
  }

  function OptionsPanel(props) {
    var settings = props.settings;
    var boxInfo = props.boxInfo;
    var saving = props.saving;
    var onOptionChange = props.onOptionChange;
    var onRun = props.onRun;
    var onFullSync = props.onFullSync;
    var onReconcile = props.onReconcile;
    var onDryRun = props.onDryRun;
    var onReload = props.onReload;
    var onCreateTag = props.onCreateTag;
    var report = props.report;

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
            "Add your StashDB API key under Settings \u2192 Metadata Providers (Stash-boxes), or paste it in the override below. " +
              "The sync task reads it from Stash's stash-box configuration."
          ),
      h(
        "div",
        { className: "sm-row mt-2" },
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
        h(Button, { variant: "secondary", className: "sm-small", onClick: onCreateTag }, "Create tag now"),
        h(Button, { variant: "link", className: "sm-small", onClick: onReload }, "Reload data")
      ),
      h("hr", { className: "sm-divider" }),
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
        "StashDB overrides (leave empty to use Stash's stash-box configuration):"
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
        "Stream URL rewrites (JSON) - route addon networks through your bundle, e.g.:"
      ),
      h(Form.Control, {
        as: "textarea",
        rows: 3,
        className: "sm-small",
        style: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" },
        placeholder:
          '[{"match": "digitalplayground.com", "set_host": "site-ma.brazzers.com"}]',
        value: settings.stream_url_rewrites || "",
        onChange: function (event) {
          onOptionChange({ stream_url_rewrites: event.target.value });
        },
      }),
      h(
        "div",
        { className: "sm-row sm-small sm-muted" },
        "Export directory (server-side) - the export task writes smash_missing.json/.csv/.txt there for external downloaders. Leave empty to disable:"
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
      ),
      report
        ? h(
            "div",
            { className: "mt-3 sm-small sm-muted" },
            h("div", null, "Last run: " + report.finished_at + (report.dry_run ? " (dry run)" : "")),
            h(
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
                  ? "Tagged " + report.stats.scenes_tagged + " scene(s), untagged " + report.stats.scenes_untagged + "."
                  : "")
            )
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
        searchBoxStudiosProxied(boxInfo, query)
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
      if (existing[studio.boxId]) {
        Toast.error("'" + studio.name + "' is already part of this account");
        return;
      }
      if (!asNetwork) {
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
      setBusy(true);
      fetchBoxSubStudios(boxInfo.endpoint, boxInfo.apiKey, studio.boxId)
        .then(function (children) {
          onAdd({
            box_id: studio.boxId,
            name: studio.name,
            kind: "parent",
            enabled: true,
            children: children,
          });
          Toast.success(
            children.length
              ? "Added network " + studio.name + " with " + children.length + " sub-studio(s)"
              : "Added network " + studio.name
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
                      onClick: function () {
                        addBoxStudio(result, false);
                      },
                    },
                    "Studio"
                  ),
                  h(
                    Button,
                    {
                      size: "sm",
                      variant: "secondary",
                      onClick: function () {
                        addBoxStudio(result, true);
                      },
                    },
                    "Network"
                  )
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
          placeholder: tab === "stashdb" ? "Search StashDB studios (e.g. Brazzers, Mofos)" : "Search local studios",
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

  function daysAgoIso(days) {
    var d = new Date();
    d.setDate(d.getDate() - days);
    var m = d.getMonth() + 1;
    var day = d.getDate();
    return d.getFullYear() + "-" + (m < 10 ? "0" : "") + m + "-" + (day < 10 ? "0" : "") + day;
  }

  function formatCount(value) {
    if (value == null) {
      return "?";
    }
    return Number(value).toLocaleString();
  }

  /*
   * "Worth it?" stats for a studio/network: StashDB catalog size, release
   * pace, local coverage and an approximate missing count. Count queries run
   * on demand (2-4 per lookup) so the StashDB rate limit stays happy.
   */
  function WorthItStats(props) {
    var boxInfo = props.boxInfo;
    var boxId = props.boxId;
    var kind = props.kind === "network" ? "network" : "studio";
    var sinceDate = props.sinceDate || null;

    var dataState = useState(null);
    var data = dataState[0];
    var setData = dataState[1];

    useEffect(function () {
      var cancelled = false;
      if (!boxId || !boxInfo || !boxInfo.endpoint) {
        return;
      }
      setData({ loading: true });

      var inputBase =
        kind === "network"
          ? { parentStudio: String(boxId) }
          : { studios: { value: [String(boxId)], modifier: "EQUALS" } };

      function countFor(extra) {
        var input = Object.assign({ page: 1, per_page: 1, direction: "DESC", sort: "DATE" }, inputBase, extra || {});
        return stashBoxRequest(boxInfo.endpoint, boxInfo.apiKey, BOX_SCENE_COUNT_DOC, { input: input }).then(
          function (result) {
            return (result.queryScenes && result.queryScenes.count) || 0;
          }
        );
      }

      function latestRelease() {
        var input = Object.assign({ page: 1, per_page: 1, direction: "DESC", sort: "DATE" }, inputBase);
        return stashBoxRequest(boxInfo.endpoint, boxInfo.apiKey, BOX_LATEST_SCENE_V1, { input: input })
          .catch(function () {
            return stashBoxRequest(boxInfo.endpoint, boxInfo.apiKey, BOX_LATEST_SCENE_V2, { input: input });
          })
          .then(function (result) {
            var scenes = (result.queryScenes && result.queryScenes.scenes) || [];
            if (!scenes.length) {
              return null;
            }
            return scenes[0].release_date || scenes[0].date || null;
          })
          .catch(function () {
            return null;
          });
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
              return { studioId: null, sceneCount: 0 };
            }
            return getClient()
              .query({
                query: LOCAL_SCENE_COUNT_DOC,
                variables: {
                  scene_filter: { studios: { value: [studios[0].id], modifier: "INCLUDES", depth: -1 } },
                },
                fetchPolicy: "network-only",
              })
              .then(function (countResult) {
                var count = (countResult.data && countResult.data.findScenes && countResult.data.findScenes.count) || 0;
                return { studioId: studios[0].id, sceneCount: count };
              });
          })
          .catch(function () {
            return { studioId: null, sceneCount: null };
          });
      }

      var promises = [
        countFor(),
        countFor({ date: { value: daysAgoIso(30), modifier: "GREATER_THAN" } }),
        latestRelease(),
        sinceDate ? countFor({ date: { value: sinceDate, modifier: "GREATER_THAN" } }) : Promise.resolve(null),
        resolveLocalStats(),
      ];

      Promise.all(promises)
        .then(function (values) {
          if (cancelled) {
            return;
          }
          setData({
            loading: false,
            boxTotal: values[0],
            boxRecent30: values[1],
            latest: values[2],
            addedSince: values[3],
            local: values[4],
          });
        })
        .catch(function (err) {
          if (!cancelled) {
            setData({ loading: false, error: String(err && err.message ? err.message : err) });
          }
        });

      return function () {
        cancelled = true;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [boxId, kind, sinceDate]);

    if (!data || data.loading) {
      return h(
        "div",
        { className: "sm-worthit sm-small sm-muted" },
        h(Spinner, { animation: "border", size: "sm" }),
        " Checking StashDB\u2026"
      );
    }
    if (data.error) {
      return h(
        "div",
        { className: "sm-worthit sm-small sm-status-bad" },
        "Could not reach StashDB from the browser (" + data.error + "). The sync task can still import this studio."
      );
    }

    var localCount = data.local ? data.local.sceneCount : null;
    var missing = localCount != null ? Math.max(0, (data.boxTotal || 0) - localCount) : null;
    var lines = [
      h(
        "div",
        { key: "box", className: "sm-worthit-line" },
        h("span", { className: "sm-worthit-label" }, "StashDB catalog:"),
        " " + formatCount(data.boxTotal) + " scene(s) \u00b7 " + formatCount(data.boxRecent30) + " released in the last 30 days" +
          (data.latest ? " \u00b7 latest " + data.latest : "")
      ),
      h(
        "div",
        { key: "local", className: "sm-worthit-line" },
        h("span", { className: "sm-worthit-label" }, "Your library:"),
        localCount == null
          ? " could not check the local library"
          : localCount === 0 && (!data.local || !data.local.studioId)
          ? " no linked local studio yet"
          : " " + formatCount(localCount) + " local scene(s)"
      ),
    ];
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
    if (sinceDate && data.addedSince != null) {
      lines.push(
        h(
          "div",
          { key: "since", className: "sm-worthit-line sm-worthit-since" },
          h("span", { className: "sm-worthit-label" }, "Since it ended:"),
          " " + formatCount(data.addedSince) + " scene(s) released after " + sinceDate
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
      searchBoxStudiosProxied(boxInfo, query)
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
                studio.parentId
                  ? null
                  : h(
                      Button,
                      {
                        size: "sm",
                        variant: "secondary",
                        className: "sm-small",
                        onClick: function () {
                          if (onAddSite) {
                            onAddSite(studio, true);
                          }
                          setAdded(studio.name + " to this account");
                        },
                      },
                      "Add as network"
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

    var entries = account.studios || [];
    var status = accountStatus(account);
    var hasDate = !!status.expires_at;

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

    function toggleExpiryEditor(boxId) {
      var next = Object.assign({}, expiryOpen);
      next[String(boxId)] = !next[String(boxId)];
      setExpiryOpen(next);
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
       in this account, flagged via-member (an addon of this subscription). */
    function addAccountSite(studio, asNetwork) {
      if (!onAddEntry || !studio || !studio.boxId) {
        return;
      }
      var base = {
        box_id: String(studio.boxId),
        name: studio.name,
        kind: asNetwork ? "parent" : studio.parentId ? "child" : "parent",
        parent_box_id: studio.parentId || null,
        parent_name: studio.parentName || null,
        enabled: true,
        via_member: true,
      };
      function revealEntry() {
        window.setTimeout(function () {
          var element = document.getElementById("sm-entry-" + account.id + "-" + String(studio.boxId));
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
      fetchBoxSubStudios(boxInfo.endpoint, boxInfo.apiKey, studio.boxId).then(function (children) {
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

      var childRows = visibleChildren.map(function (child) {
        var checked = childChecked(child);
        return h(
          "div",
          { className: "sm-child-row", key: child.box_id },
          h(Form.Check, {
            type: "checkbox",
            id: "sm-child-" + account.id + "-" + child.box_id,
            checked: checked,
            onChange: function (event) {
              toggleChild(entry, child, event.target.checked);
            },
          }),
          h("span", null, child.name)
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
          h("span", { className: "sm-entry-name" }, entry.name),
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
            ? h("span", { className: "sm-small sm-muted" }, "sub-studios load on the next sync")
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
      { className: "sm-account" },
      h(
        "div",
        { className: "sm-account-header" },
        h(Form.Control, {
          type: "text",
          className: "sm-account-name-input",
          value: account.name || "",
          placeholder: "Account name (e.g. Brazzers / Aylo)",
          onChange: function (event) {
            onPatch(account.id, { name: event.target.value });
          },
        }),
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
          placeholder: "e.g. site-ma.brazzers.com",
          value: account.member_host || "",
          onChange: function (event) {
            onPatch(account.id, { member_host: event.target.value });
          },
        })
      ),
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
        shared.studioMap[studioId].forEach(function (accountId) {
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
      return {
        scene_id: String(scene.id),
        title: scene.title || "",
        studio: (scene.studio && scene.studio.name) || "",
        studio_id: studioId,
        accounts: accountNames,
        access: info && info.status.status === "expired" ? "expired" : "active",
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
    var studiosOpenState = useState(false);
    var studiosOpen = studiosOpenState[0];
    var setStudiosOpen = studiosOpenState[1];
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
      (report.accounts || []).forEach(function (account) {
        var entries = account.entries || [];
        if (entries.length === 1) {
          /* Single-entry account: one row is the whole subscription. */
          var only = entries[0];
          var onlyStat = only.status || { status: account.status || "lifetime" };
          body.push(
            h(
              "div",
              { key: "acc-" + (account.id || account.name), className: "sm-coverage-row" },
              h("span", { className: statusChipClass(onlyStat.status) }, statusLabel(onlyStat)),
              h("span", { className: "sm-coverage-name" }, only.name),
              h(
                "span",
                { className: "sm-small sm-muted" },
                only.kind === "network" ? (only.child_count || 0) + " sub-studios" : "studio"
              ),
              importedLink(only),
              h("span", { className: "sm-grow" }),
              h(
                "span",
                { className: "sm-small sm-muted" },
                formatCount(only.local) + "/" + formatCount(only.subscribed) + " local (" + formatPercent(only.local, only.subscribed) + ")"
              ),
              h("span", { className: "sm-small" }, formatCount(only.missing) + " missing")
            )
          );
          return;
        }
        body.push(
          h(
            "div",
            { key: "acc-" + (account.id || account.name), className: "sm-coverage-row" },
            h(
              "span",
              { className: statusChipClass(account.status || "lifetime") },
              statusLabel({ status: account.status || "lifetime", days_left: account.days_left })
            ),
            h("span", { className: "sm-coverage-name" }, account.name),
            h("span", { className: "sm-grow" }),
            h(
              "span",
              { className: "sm-small sm-muted" },
              formatCount(account.local) + "/" + formatCount(account.subscribed) + " local (" + formatPercent(account.local, account.subscribed) + ")"
            ),
            h("span", { className: "sm-small" }, formatCount(account.missing) + " missing")
          )
        );
        (account.entries || []).forEach(function (entry) {
          var entryStat = entry.status || { status: "lifetime" };
          body.push(
            h(
              "div",
              { key: "entry-" + (entry.box_id || entry.name), className: "sm-coverage-row sm-coverage-entry" },
              h("span", { className: statusChipClass(entryStat.status) }, statusLabel(entryStat)),
              h("span", { className: "sm-coverage-name" }, entry.name),
              h(
                "span",
                { className: "sm-small sm-muted" },
                entry.kind === "network"
                  ? (entry.child_count || 0) + " sub-studios"
                  : "studio"
              ),
              importedLink(entry),
              h("span", { className: "sm-grow" }),
              h(
                "span",
                { className: "sm-small sm-muted" },
                formatCount(entry.local) + "/" + formatCount(entry.subscribed) + " local (" + formatPercent(entry.local, entry.subscribed) + ")"
              ),
              h("span", { className: "sm-small" }, formatCount(entry.missing) + " missing")
            )
          );
        });
      });
      if ((report.studios || []).length) {
        body.push(
          h(
            "button",
            {
              key: "studio-toggle",
              type: "button",
              className: "sm-small sm-muted sm-studios-toggle",
              onClick: function () {
                setStudiosOpen(!studiosOpen);
              },
            },
            (studiosOpen ? "Hide" : "Show") + " per-studio breakdown (" + (report.studios || []).length + ")"
          )
        );
        if (studiosOpen) {
          (report.studios || []).forEach(function (studio) {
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
                h("span", { className: "sm-small sm-muted sm-grow" }, (studio.accounts || []).join(", ")),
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
        }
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
        { className: "sm-row mt-2" },
        h(
          "label",
          { className: "sm-small sm-muted" },
          "Export studio: ",
          h(
            Form.Control,
            {
              as: "select",
              className: "sm-small",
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
          ? "Server files: the export task writes smash_missing.json/.csv/.txt to " + settings.export_path
          : "Tip: set an export directory under Setup & sync to have the task write files for a downloader to poll."
      )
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
      searchBoxStudiosProxied(boxInfo, query)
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
        "Check any studio or network on StashDB before subscribing: catalog size, release pace and how much of it you already have locally."
      ),
      h(
        "div",
        { className: "sm-row" },
        h(Form.Control, {
          type: "text",
          className: "sm-small sm-grow",
          placeholder: "Search StashDB studios (e.g. Brazzers, Mofos)",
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
      next.accounts.push({ id: uid("acc_"), name: "New account", enabled: true, studios: [] });
      persistState(next);
    }

    function removeAccount(accountId) {
      var next = JSON.parse(JSON.stringify(pluginState));
      next.accounts = next.accounts.filter(function (account) {
        return account.id !== accountId;
      });
      persistState(next);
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

    function queueTask(taskName, argsMap) {
      runPluginTask(taskName, argsMap)
        .then(function (result) {
          var jobId = result && result.data ? result.data.runPluginTask : null;
          Toast.success("Task queued" + (jobId ? " (job " + jobId + ")" : "") + " - follow it under Settings \u2192 Tasks");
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
      content.push(
        h(OptionsPanel, {
          key: "options",
          settings: settings,
          boxInfo: boxInfo,
          saving: saving,
          report: report,
          onOptionChange: onOptionChange,
          onRun: function () {
            queueTask(TASK_SYNC, {});
          },
          onFullSync: function () {
            queueTask(TASK_SYNC, { full: "true" });
          },
          onReconcile: function () {
            queueTask(TASK_RECONCILE, {});
          },
          onDryRun: function () {
            queueTask(TASK_SYNC, { dry_run: "true" });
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

      content.push(
        h(
          Panel,
          { key: "accounts", title: "Subscription accounts", badge: (pluginState.accounts || []).length + " account(s)" },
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
    return h(Fragment, null, patchResult(arguments), h(SubscribedOnlyToggle, null), h(MissingDownloadsToggle, null));
  });

  patchMainNav();

  api.register.route(PLUGIN_ROUTE, SubscriptionManagerPage);
  api.register.route(PLUGIN_ROUTE_ALIAS, SubscriptionManagerPage);

  console.log("[smash] UI plugin loaded");
})();
