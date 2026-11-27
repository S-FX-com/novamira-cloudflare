// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Stateful provider simulators for the setup-leftovers-*.test.mjs files: a
 * Hostinger account, a cPanel account and a WHM server, each with failure
 * injection at every step. Not a test itself (the glob does not pick it up).
 *
 * Every simulator keeps real state (files, plugins) so a test asserts what is
 * actually left on the "site", not just which requests were sent.
 */

import { CliError } from "../../dist/errors.js";
import { setupSlug } from "../../dist/hosting/setup-run.js";
import { HOSTINGER_NOVAMIRA_SOURCE } from "../../dist/hosting/providers/hostinger-setup.js";
import { DOMAINS_DATA, NO_TOOLKIT, ZIP, ok } from "./cpanel-fixture.mjs";
import { BASE, CPANEL, whmOk } from "./whm-fixture.mjs";

/** A job id as the store makes them: 32 hex characters. */
export const RUN_ID = "0123456789abcdef0123456789abcdef";
export const OTHER_RUN_ID = "fedcba9876543210fedcba9876543210";

export const slugFor = (runId = RUN_ID) => setupSlug(runId, () => "unused");

/** What the shared HTTP client throws for a rejected credential. */
export const unauthorized = (label = "Hostinger") =>
  new CliError("credential_invalid", `${label} rejected the credential.`, {
    details: { status: 401 },
  });

export const networkError = (label = "Hostinger") =>
  new CliError("network_error", `${label} could not be reached.`);

/* -------------------------------------------------------------------------- */
/* Hostinger                                                                   */
/* -------------------------------------------------------------------------- */

const INSTALLATION = {
  id: 123,
  username: "u123",
  domain: "example.com",
  url: "https://example.com/",
  is_valid: true,
};

/**
 * A Hostinger account with one WordPress installation. `options.on(step, info)`
 * runs at the start of every step (`installations`, `php`, `plugins`, `files`,
 * `upload-urls`, `download`, `tus-post`, `tus-patch`, `activate`, `deactivate`,
 * `uninstall`) and may throw. `options.stuck` keeps the helper listed, active
 * and impossible to deactivate; `options.activationFails` makes the activation
 * request itself fail without effect; `options.activationHalf` lets the
 * activation take effect while its answer is lost (it throws afterwards).
 */
export function fakeHostinger(options = {}) {
  const calls = [];
  const transfers = [];
  const state = {
    /** name -> { version, status } for every plugin the inventory lists. */
    plugins: new Map(),
    /** `wp-content/plugins` directory name -> Map(file -> size). */
    dirs: new Map(),
    activations: 0,
    deactivations: 0,
    uninstalls: 0,
  };
  if (options.existing) {
    state.plugins.set("novamira", { ...options.existing });
    state.dirs.set("novamira", new Map([["novamira.php", 1]]));
  }
  for (const [name, files] of Object.entries(options.dirs ?? {}))
    state.dirs.set(name, new Map(Object.entries(files)));
  for (const [name, plugin] of Object.entries(options.plugins ?? {}))
    state.plugins.set(name, { ...plugin });

  const listing = (items) => ({ items, total_items: items.length });
  const hook = async (step, info) => {
    await options.on?.(step, { ...info, state });
  };
  const helperOf = (slug) => state.dirs.get(slug)?.has(`${slug}.php`);

  const http = {
    baseUrl: "https://developers.hostinger.com",
    async json(request) {
      const url = new URL(request.path);
      const body = request.body?.value;
      calls.push({
        path: url.pathname,
        query: url.search,
        method: request.method ?? "GET",
        body,
        signal: request.signal,
      });
      request.signal?.throwIfAborted();
      const path = url.pathname;
      if (path.endsWith("/wordpress/installations")) {
        await hook("installations", { path });
        return [{ ...INSTALLATION, ...options.installation }];
      }
      if (path.endsWith("/php/details")) {
        await hook("php", { path });
        return { php_version_full: "8.3.33" };
      }
      if (path.endsWith("/plugins")) {
        await hook("plugins", { path });
        const rows = [...state.plugins].map(([name, plugin]) => ({
          name,
          ...plugin,
        }));
        // WordPress lists any directory that holds a plugin file; the listing
        // can lag behind an upload when `options.unlisted` is set.
        if (!options.unlisted)
          for (const [name, files] of state.dirs)
            if (
              // Only a whole plugin file (a header to read) is a plugin.
              (files.get(`${name}.php`) ?? 0) > 0 &&
              !state.plugins.has(name)
            )
              rows.push({ name, version: "0.0.0", status: "inactive" });
        return rows;
      }
      if (path.endsWith("/files")) {
        await hook("files", {
          path,
          directory: url.searchParams.get("directory"),
        });
        const directory = url.searchParams.get("directory");
        if (directory === "wp-content/plugins")
          return listing([...state.dirs.keys()].map((name) => ({ name })));
        const slug = directory?.split("/").at(-1);
        return listing(
          [...(state.dirs.get(slug) ?? new Map())].map(([name, size]) => ({
            name,
            size_bytes: size,
          })),
        );
      }
      if (path.endsWith("/files/upload-urls")) {
        await hook("upload-urls", { path });
        return {
          url: "https://srv711-files.hstgr.io/upload",
          auth_key: "test-upload-key",
          rest_auth_key: "test-rest-key",
        };
      }
      if (path.endsWith("/plugins/activate")) {
        await hook("activate", { path, slug: body.plugin });
        if (options.activationFails) throw networkError();
        state.activations += 1;
        const slug = body.plugin;
        state.plugins.set(slug, { version: "1.0.0", status: "active" });
        if (state.dirs.get(slug)?.has("novamira.zip")) {
          state.plugins.set("novamira", {
            version: "1.12.4",
            status: "active",
          });
          state.dirs.set("novamira", new Map([["novamira.php", 1]]));
        }
        if (options.activationHalf) throw networkError();
        return {};
      }
      if (path.endsWith("/plugins/deactivate")) {
        await hook("deactivate", { path, slug: body.plugin });
        state.deactivations += 1;
        if (options.stuck) return {};
        const plugin = state.plugins.get(body.plugin);
        if (plugin) plugin.status = "inactive";
        return {};
      }
      if (path.endsWith("/plugins/uninstall")) {
        await hook("uninstall", { path, plugins: body.plugins });
        state.uninstalls += 1;
        for (const slug of body.plugins) {
          if (slug === "novamira")
            throw new Error("must never uninstall novamira");
          if (state.plugins.get(slug)?.status === "active") continue;
          state.plugins.delete(slug);
          state.dirs.delete(slug);
        }
        return {};
      }
      throw new Error(`Unexpected Hostinger API request: ${path}`);
    },
  };

  const fetcher = async (input, init) => {
    const url = String(input);
    transfers.push({ url, method: init.method, headers: init.headers });
    if (url === HOSTINGER_NOVAMIRA_SOURCE) {
      await hook("download", { url });
      return new Response(Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3]));
    }
    const target = new URL(url);
    const slug = target.pathname.split("/").at(-2);
    const name = target.pathname.split("/").at(-1);
    if (init.method === "POST") {
      await hook("tus-post", { slug, name });
      if (!state.dirs.has(slug)) state.dirs.set(slug, new Map());
      state.dirs.get(slug).set(name, 0);
      return new Response(null, { status: 201 });
    }
    await hook("tus-patch", { slug, name });
    state.dirs.get(slug).set(name, init.body.length);
    return new Response(null, {
      status: 204,
      headers: { "Upload-Offset": String(init.body.length) },
    });
  };

  return {
    http,
    fetcher,
    calls,
    transfers,
    state,
    /** The helper directory (if any) of one run. */
    dirOf: (runId = RUN_ID) => state.dirs.get(slugFor(runId)),
    pluginOf: (runId = RUN_ID) => state.plugins.get(slugFor(runId)),
    requestsTo: (suffix) => calls.filter((call) => call.path.endsWith(suffix)),
    setupRequest: (extra = {}) => ({
      kind: "setup-novamira",
      envId: "123",
      runId: RUN_ID,
      ...extra,
    }),
  };
}

/* -------------------------------------------------------------------------- */
/* cPanel                                                                      */
/* -------------------------------------------------------------------------- */

const SITE_FILES = {
  "public_html/wp-config.php": "<?php",
  "public_html/wp-includes/version.php": "<?php\n$wp_version = '7.1.3';\n",
  "public_html/.htaccess":
    "# BEGIN WordPress\nRewriteRule . /index.php [L]\n# END WordPress\n",
};

/**
 * A cPanel account without WP Toolkit over an in-memory file tree, with the
 * Fileman calls cPanel 138 answers. `routes` are cPanel routes (key
 * `METHOD /execute/...`); `uapi(module, fn, params)` is the shared handler WHM
 * proxies too. `options.on(step, info)` runs first in `list_files`,
 * `get_file_content`, `upload`, `rename` and `delete_file` and may throw (the
 * fixture turns a throw into a transport failure).
 * `options.mtime` is the age every listed entry reports (epoch seconds).
 * `options.installer` (`ok` | `fail:<code>` | `running` | `silent`) is what the
 * installer does when the site is next requested.
 */
export function memoryAccount(options = {}) {
  const files = new Map(
    Object.entries({ ...SITE_FILES, ...(options.files ?? {}) }),
  );
  const deleted = [];
  const triggers = [];
  const mtime = () => options.mtime ?? Math.floor(Date.now() / 1000);
  const list = (dir, type) =>
    [
      ...new Set(
        [...files.keys()]
          .filter((p) => p.startsWith(`${dir}/`))
          .map((p) => p.slice(dir.length + 1).split("/")[0]),
      ),
    ]
      .filter(
        (name) =>
          (type === "dir") ===
          [...files.keys()].some((p) => p.startsWith(`${dir}/${name}/`)),
      )
      .map((file) => ({ file, type, mtime: mtime() }));
  const failure = (message) => [
    200,
    { status: 0, errors: [message], data: null },
  ];
  const fileman = async (fn, params) => {
    switch (fn) {
      case "list_files": {
        await options.on?.("list_files", { dir: params.dir });
        return ok(list(params.dir, params.types ?? "file"));
      }
      case "get_file_content": {
        const path = `${params.dir}/${params.file}`;
        await options.on?.("get_file_content", { path });
        return typeof files.get(path) === "string"
          ? ok({ content: files.get(path) })
          : failure(`The file “${path}” does not exist.`);
      }
      case "rename_file": {
        await options.on?.("rename", params);
        if (files.has(params.destination)) return failure("already exists");
        if (!files.has(params.source)) return failure("no such file");
        files.set(params.destination, files.get(params.source));
        files.delete(params.source);
        return ok(null);
      }
      case "delete_file": {
        await options.on?.("delete_file", { path: params.path });
        const hit = [...files.keys()].filter(
          (p) => p === params.path || p.startsWith(`${params.path}/`),
        );
        if (hit.length === 0)
          return failure(`The system cannot find the file “${params.path}”.`);
        if (options.deleteFails?.test(params.path))
          return failure("Permission denied");
        for (const p of hit) files.delete(p);
        deleted.push(params.path);
        return ok({ path: params.path });
      }
      default:
        return ok(null);
    }
  };
  const routes = {
    ...NO_TOOLKIT,
    "GET /execute/DomainInfo/domains_data": () => ok(DOMAINS_DATA),
    "GET /execute/Fileman/list_files": (url) =>
      fileman("list_files", Object.fromEntries(url.searchParams)),
    "GET /execute/Fileman/get_file_content": (url) =>
      fileman("get_file_content", Object.fromEntries(url.searchParams)),
    "GET /execute/Fileman/delete_file": (url) =>
      fileman("delete_file", Object.fromEntries(url.searchParams)),
    "POST /execute/Fileman/rename_file": (url, init) =>
      fileman(
        "rename_file",
        Object.fromEntries(new URLSearchParams(String(init.body))),
      ),
    "POST /execute/Fileman/upload_files": async (url, init) => {
      const form = init.body;
      const dir = form.get("dir");
      const file = form.get("file-1");
      const bytes = new Uint8Array(await file.arrayBuffer());
      await options.on?.("upload", { dir, name: file.name });
      const path = `${dir}/${file.name}`;
      if (files.has(path))
        return ok({
          succeeded: 0,
          failed: 1,
          uploads: [{ status: 0, file: file.name, reason: "exists" }],
        });
      files.set(
        path,
        /\.php(\.part)?$/.test(file.name)
          ? new TextDecoder().decode(bytes)
          : bytes,
      );
      return ok({
        succeeded: 1,
        failed: 0,
        uploads: [{ status: 1, file: file.name, size: bytes.length }],
      });
    },
  };
  /** The site, as the cPanel adapter reads it, and the installer's outcome. */
  const site = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "license.dynamic.ooo")
      return new Response(ZIP, {
        headers: { "content-type": "application/zip" },
      });
    triggers.push(init);
    const installer = [...files.keys()].find((p) =>
      /^public_html\/wp-content\/mu-plugins\/novamira-hq-setup-[0-9a-f-]{36}\.php$/.test(
        p,
      ),
    );
    const mode = options.installer ?? "ok";
    if (installer && mode !== "silent") {
      const slug = installer.split("/").pop().slice(0, -4);
      if (mode === "running")
        files.set(`public_html/wp-content/${slug}/lock`, "");
      else {
        files.set(
          `public_html/wp-content/${slug}/status.json`,
          JSON.stringify(
            mode === "ok"
              ? { ok: true, version: "1.12.8", aiEnabled: true }
              : { ok: false, error: mode.slice(5) },
          ),
        );
        files.delete(installer);
        files.delete(`public_html/wp-content/${slug}/novamira.zip`);
      }
    }
    return new Response("{}", { status: 404 });
  };
  return {
    files,
    deleted,
    triggers,
    routes,
    site,
    list,
    /** The generated paths currently on the site, optionally of one run. */
    leftovers: (runId) =>
      [...files.keys()].filter((p) =>
        p.includes(runId === undefined ? "novamira-hq-setup-" : slugFor(runId)),
      ),
    /** Put one run's installer and working directory on the site. */
    seed(runId = RUN_ID, extra = {}) {
      const slug = slugFor(runId);
      files.set(`public_html/wp-content/mu-plugins/${slug}.php`, "<?php");
      files.set(`public_html/wp-content/${slug}/index.php`, "");
      files.set(`public_html/wp-content/${slug}/.htaccess`, "deny");
      for (const [name, content] of Object.entries(extra))
        files.set(`public_html/wp-content/${slug}/${name}`, content);
      return slug;
    },
  };
}

/* -------------------------------------------------------------------------- */
/* WHM                                                                         */
/* -------------------------------------------------------------------------- */

const SESSION_SECRET = "SESSIONSECRET";
export const COOKIE = "COOKIEVALUE";

/**
 * A WHM server with the same account as {@link memoryAccount}: Fileman through
 * `uapi_cpanel`, the one-time login at `https://whm.example.test:2083`, and a
 * session whose state tests can inspect and break (`logout`, `probe`).
 */
export function whmServer(accountOptions = {}, options = {}) {
  const account = memoryAccount(accountOptions);
  const session = { logins: 0, cookie: undefined, logouts: 0, probes: 0 };
  const proxy = (data) =>
    whmOk("uapi_cpanel", {
      uapi: { status: 1, errors: null, messages: null, warnings: null, data },
    });
  const fromCpanel = async (module, fn, params) => {
    if (module === "Variables" && fn === "get_user_information")
      return proxy({ home: "/home/wptest" });
    if (module === "DomainInfo" && fn === "domains_data")
      return proxy({
        main_domain: {
          domain: "wp.example.test",
          documentroot: "/home/wptest/public_html",
          homedir: "/home/wptest",
        },
        addon_domains: [],
        sub_domains: [],
        parked_domains: [],
      });
    const key = `/execute/${module}/${fn}`;
    const route = account.routes[`GET ${key}`] ?? account.routes[`POST ${key}`];
    if (route === undefined) return proxy(null);
    const query = new URLSearchParams(params).toString();
    const [, body] = await route(new URL(`https://x/?${query}`), {
      body: query,
    });
    return whmOk("uapi_cpanel", { uapi: body });
  };
  const uapi = (params) =>
    fromCpanel(
      params.get("cpanel.module"),
      params.get("cpanel.function"),
      Object.fromEntries(
        [...params].filter(
          ([key]) => !key.startsWith("cpanel.") && key !== "api.version",
        ),
      ),
    );
  const LOGIN = `GET ${CPANEL}/cpsess123/login/`;
  const routes = {
    [`GET ${BASE}/json-api/listaccts`]: () =>
      whmOk("listaccts", {
        acct: [{ user: "wptest", domain: "wp.example.test", suspended: 0 }],
      }),
    [`GET ${BASE}/json-api/verify_user_has_feature`]: () =>
      whmOk("verify_user_has_feature", {
        has_feature: 0,
        query_feature: "wp-toolkit",
      }),
    [`GET ${BASE}/json-api/uapi_cpanel`]: (url) => uapi(url.searchParams),
    [`POST ${BASE}/json-api/uapi_cpanel`]: (url, init) =>
      uapi(new URLSearchParams(String(init.body))),
    [`GET ${BASE}/json-api/create_user_session`]: () => {
      if (options.createSession) return options.createSession();
      return whmOk("create_user_session", {
        url: `https://cpanel.other-host.test:2083/cpsess123/login/?session=${SESSION_SECRET}`,
        session: `wptest:${SESSION_SECRET}`,
        cp_security_token: "/cpsess123",
        expires: 1_900_000_000,
        service: "cpaneld",
      });
    },
    [LOGIN]: (url, init) => {
      session.logins += 1;
      if (options.login) return options.login(url, init);
      if (
        session.logins > 1 ||
        url.searchParams.get("session") !== SESSION_SECRET
      )
        return [401, "<html>Access denied</html>", "text/html"];
      session.cookie = COOKIE;
      return [
        307,
        "",
        "text/html",
        [
          ["location", "/cpsess123/frontend/jupiter/index.html?login=1"],
          [
            "set-cookie",
            `cpsession=${COOKIE}; HttpOnly; path=/; port=2083; secure`,
          ],
        ],
      ];
    },
    [`POST ${CPANEL}/cpsess123/execute/Fileman/upload_files`]: async (
      url,
      init,
    ) => {
      if (
        session.cookie === undefined ||
        init.headers?.cookie !== `cpsession=${session.cookie}`
      )
        return [401, "<html>Access denied</html>", "text/html"];
      const answer = await account.routes["POST /execute/Fileman/upload_files"](
        url,
        init,
      );
      return answer;
    },
    [`GET ${CPANEL}/cpsess123/logout/`]: (url, init) => {
      session.logouts += 1;
      if (options.logout) return options.logout(url, init);
      if (init.headers?.cookie === `cpsession=${session.cookie}`)
        session.cookie = undefined;
      return [200, "<html>Logged out</html>", "text/html"];
    },
    [`GET ${CPANEL}/cpsess123/execute/Variables/get_user_information`]: (
      url,
      init,
    ) => {
      session.probes += 1;
      if (options.probe) return options.probe(url, init, session);
      if (
        session.cookie !== undefined &&
        init.headers?.cookie === `cpsession=${session.cookie}`
      )
        return [200, { status: 1, data: { home: "/home/wptest" } }];
      return [401, "<html>Access denied</html>", "text/html"];
    },
  };
  return { account, session, routes };
}
