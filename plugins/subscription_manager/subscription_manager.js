/*
 * Subscription Manager & External Launcher - UI plugin (zero build).
 *
 * Everything in here runs against window.PluginApi from the stock Stash UI:
 *   - a manager page (registered at /subscriptions) where you
 *     group studios/networks under subscription accounts and toggle them,
 *   - a "Stream on <Studio>" badge on scene cards without local files,
 *   - a "Watch on <Studio>" overlay on the scene page player area for
 *     fileless scenes (opening the official scene URL in a new tab),
 *   - an "Open on Site" button next to the scene actions when a local file
 *     exists, and
 *   - a "Subscribed Only" toggle in the scenes list toolbar that filters the
 *     wall down to the subscription tag.
 *
 * No JSX / bundler required: React.createElement only.
 */
(function () {
  "use strict";

  var api = window.PluginApi;
  if (!api) {
    console.error("[subscription-manager] window.PluginApi is unavailable; plugin UI not loaded.");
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
    console.error("[subscription-manager] Apollo Client 'gql' tag is unavailable; plugin UI not loaded.");
    return;
  }

  var PLUGIN_ID = "subscription_manager";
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
  var PLUGIN_ROUTE_ALIAS = "/plugin/subscription_manager";
  var TASK_SYNC = "Sync Subscriptions (StashDB)";
  var TASK_RECONCILE = "Apply Subscription Tags";

  var DEFAULT_TAG_NAME = "Subscribed";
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

  function settingsTagName(settings) {
    var name = settings && settings.subscribed_tag_name;
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
    return DEFAULT_TAG_NAME;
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

  /* ------------------------------------------------ subscribed tag lookup -- */

  function useSubscribedTag() {
    var tagState = useState(null);
    var tag = tagState[0];
    var setTag = tagState[1];
    useEffect(function () {
      var cancelled = false;
      readConfiguration()
        .then(function (configuration) {
          var settings = extractSettings(configuration);
          var name = settingsTagName(settings);
          return getClient().query({
            query: FIND_TAG_DOC,
            variables: { name: name },
            fetchPolicy: "network-only",
          });
        })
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
    }, []);
    return tag;
  }

  /* ------------------------------------------------------- scene patches -- */

  /* Badge on scene cards: "Stream on <Studio>" for fileless scenes with URLs. */
  function SceneStreamBadge(props) {
    var scene = props.scene;
    if (!scene || sceneHasFiles(scene)) {
      return null;
    }
    var urls = sceneUrls(scene);
    if (!urls.length) {
      return null;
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
    var urls = sceneUrls(scene);
    var primary = urls[0];
    var background = scene.paths && scene.paths.screenshot ? scene.paths.screenshot : null;
    var style = { backgroundImage: "linear-gradient(rgba(10,10,12,0.22), rgba(10,10,12,0.55))" + (background ? ", url(\"" + background + "\")" : "") };
    return h(
      "div",
      { className: "sm-watch-panel" + (props.inline ? " inline" : ""), style: style },
      h(
        "div",
        { className: "sm-watch-panel-inner" },
        h("div", { className: "sm-watch-kicker" }, "No local file attached - streaming from your subscription"),
        h("h4", { className: "sm-watch-title" }, scene.title || "Untitled scene"),
        h(
          "button",
          {
            type: "button",
            className: "btn sm-watch-button",
            onClick: function () {
              openWatchLink(scene, primary);
            },
          },
          "Watch on " + studioLabel(scene),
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
          : 'The "' + DEFAULT_TAG_NAME + '" tag does not exist yet - run the sync task or create it on the Subscription Manager page',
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

  /* ------------------------------------------------------------ nav link -- */

  function patchMainNav() {
    api.patch.after("MainNavBar.MenuItems", function () {
      var NavLink = Router.NavLink;
      return h(
        Fragment,
        null,
        patchResult(arguments),
        h(
          NavLink,
          { to: PLUGIN_ROUTE, className: "nav-link sm-nav-link", title: "StashDB subscription manager" },
          "Subscriptions"
        )
      );
    });
  }

  /* --------------------------------------------------------------- page -- */

  function Panel(props) {
    return h(
      "div",
      { className: "sm-section" },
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
    var onReconcile = props.onReconcile;
    var onDryRun = props.onDryRun;
    var onReload = props.onReload;
    var onCreateTag = props.onCreateTag;
    var report = props.report;

    return h(
      Panel,
      { title: "Setup & sync", badge: saving ? "Saving\u2026" : null },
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

  function AccountCard(props) {
    var account = props.account;
    var boxInfo = props.boxInfo;
    var onPatch = props.onPatch;
    var onRemove = props.onRemove;
    var onRemoveEntry = props.onRemoveEntry;
    var onToggleEntry = props.onToggleEntry;
    var onAddEntry = props.onAddEntry;

    var entries = account.studios || [];

    function childEntriesFor(parentEntry) {
      return entries.filter(function (entry) {
        return entry.kind === "child" && String(entry.parent_box_id) === String(parentEntry.box_id);
      });
    }

    function toggleChild(entry, child, enabled) {
      var existing = childEntriesFor(entry).find(function (candidate) {
        return String(candidate.box_id) === String(child.box_id);
      });
      if (existing) {
        onToggleEntry(account.id, existing.box_id, enabled);
      } else {
        onAddEntry(account.id, {
          box_id: child.box_id,
          name: child.name,
          kind: "child",
          parent_box_id: entry.box_id,
          parent_name: entry.name,
          enabled: enabled,
        });
      }
    }

    var rows = entries.map(function (entry) {
      var isNetwork = entry.kind === "parent";
      var children = isNetwork && Array.isArray(entry.children) ? entry.children : [];
      var childRows = children.map(function (child) {
        var childEntry = childEntriesFor(entry).find(function (candidate) {
          return String(candidate.box_id) === String(child.box_id);
        });
        var checked = childEntry ? childEntry.enabled !== false : true;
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
          entry.parent_name && !isNetwork ? h("span", { className: "sm-small sm-muted" }, "part of " + entry.parent_name) : null,
          isNetwork && children.length ? h("span", { className: "sm-small sm-muted" }, children.length + " sub-studio(s)") : null,
          h("span", { className: "sm-grow" }),
          h(
            Button,
            {
              variant: "link",
              size: "sm",
              className: "sm-small text-danger p-0",
              title: "Remove from this account",
              onClick: function () {
                onRemoveEntry(account.id, entry.box_id);
              },
            },
            "Remove"
          )
        ),
        childRows.length ? h("div", { className: "sm-entry-children" }, childRows) : null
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
        h(
          Button,
          {
            variant: "secondary",
            size: "sm",
            title: "Remove this account",
            onClick: function () {
              onRemove(account.id);
            },
          },
          "Delete account"
        )
      ),
      h("div", { className: "sm-entries" }, rows.length ? rows : h("div", { className: "sm-muted sm-small" }, "No studios yet - add one below.")),
      h(AddStudioSection, { account: account, boxInfo: boxInfo, onAdd: function (entry) { onAddEntry(account.id, entry); } })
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
    }

    return h(
      "div",
      { className: "sm-page" },
      h("h1", null, "Subscription Manager & External Launcher"),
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
    return h(Fragment, null, patchResult(arguments), h(SubscribedOnlyToggle, null));
  });

  patchMainNav();

  api.register.route(PLUGIN_ROUTE, SubscriptionManagerPage);
  api.register.route(PLUGIN_ROUTE_ALIAS, SubscriptionManagerPage);

  console.log("[subscription-manager] UI plugin loaded");
})();
