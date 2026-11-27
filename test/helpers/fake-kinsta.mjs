// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A fake Kinsta control-plane API, as a `fetch` (the platform edge).
 *
 * It is the `baseFetch` the composition tests and the workerd end-to-end inject
 * under the REAL egress guard, HTTP client, Kinsta adapter, stores and job
 * engine, so provider HTTP is faked at the edge and nothing above it is. It uses
 * only web-standard APIs (`Request`, `Response`, `URL`): the same module is
 * bundled into the generated Worker entry that runs in workerd.
 *
 * It answers by method and path under `https://api.kinsta.com/v2` and records
 * every request. A request to any other host is a test failure (it answers 599
 * and is recorded in `unexpected`), which is how the tests prove nothing leaves
 * through another route. The bearer token must equal `secret`, so a stored
 * credential that did not decrypt (or reached the wrong provider) is a 401.
 */

export const KINSTA_ORIGIN = "https://api.kinsta.com";
export const KINSTA_BASE = `${KINSTA_ORIGIN}/v2`;

const ENVIRONMENTS = [
  {
    id: "env-live",
    name: "live",
    display_name: "Live",
    is_blocked: false,
    is_premium: false,
    wordpress_version: "6.8",
    primaryDomain: { name: "acme.example.com" },
  },
  {
    id: "env-stg",
    name: "staging",
    display_name: "Staging",
    is_blocked: false,
    is_premium: false,
    wordpress_version: "6.8",
    primaryDomain: { name: "staging.acme.example.com" },
  },
];

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.secret] the API key the fake accepts
 * @param {string} [options.company]
 * @param {number} [options.pollsBeforeDone] operation polls answered "still
 *   working" before the operation reports done
 */
export function createFakeKinsta(options = {}) {
  const secret = options.secret ?? "kinsta-fake-api-key-not-a-real-secret";
  const company = options.company ?? "company-1";
  const state = {
    requests: [],
    /** Requests that were not for api.kinsta.com (a failure if any). */
    unexpected: [],
    /** The mutating requests (anything but GET), in order. */
    mutations: [],
    operations: new Map(),
    polls: new Map(),
    nextOperation: 1,
    pollsBeforeDone: options.pollsBeforeDone ?? 0,
    /** Respond to the next request whose "METHOD path" matches with this. */
    failures: [],
    backups: [
      {
        id: 1111,
        name: "Nightly",
        note: "scripted backup",
        type: "manual",
        created_at: 1_700_000_000_000,
      },
    ],
    /** Requests matching a hold wait for its promise (to freeze a job mid-flight). */
    holds: [],
  };

  function operation(kind) {
    const id = `op-${kind}-${String(state.nextOperation)}`;
    state.nextOperation += 1;
    state.operations.set(id, { kind, done: false });
    return id;
  }

  async function handle(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/v2/u, "");
    const method = request.method;
    const line = `${method} ${path}`;
    state.requests.push({
      method,
      path,
      search: url.search,
      authorization: request.headers.get("authorization"),
      body: method === "GET" ? undefined : await request.clone().text(),
    });
    if (method !== "GET") state.mutations.push(line);

    const failure = state.failures.find((entry) => entry.match.test(line));
    if (failure !== undefined) {
      state.failures.splice(state.failures.indexOf(failure), 1);
      return json(failure.status, failure.body ?? { message: "scripted" });
    }
    if (request.headers.get("authorization") !== `Bearer ${secret}`) {
      return json(401, { message: "Unauthorized" });
    }
    for (const hold of state.holds) {
      if (hold.match.test(line)) {
        hold.reached = true;
        await hold.promise;
      }
    }

    if (method === "GET" && path === "/validate") {
      return json(200, { status: "ok", company });
    }
    if (method === "GET" && path === "/sites") {
      return json(200, {
        company: {
          sites: [
            {
              id: "site-1",
              name: "acme",
              display_name: "Acme",
              status: "live",
              environments: ENVIRONMENTS,
            },
          ],
        },
      });
    }
    if (method === "GET" && path === "/sites/site-1/environments") {
      return json(200, { site: { environments: ENVIRONMENTS } });
    }
    if (
      method === "GET" &&
      /^\/sites\/environments\/[^/]+\/backups$/u.test(path)
    ) {
      return json(200, { environment: { backups: state.backups } });
    }
    if (method === "PUT" && path === "/sites/site-1/environments") {
      const id = operation("push");
      return json(202, { status: 202, operation_id: id, message: "Working" });
    }
    if (
      method === "POST" &&
      /^\/sites\/environments\/[^/]+\/backups\/restore$/u.test(path)
    ) {
      const id = operation("restore");
      return json(202, { status: 202, operation_id: id, message: "Working" });
    }
    if (method === "POST" && path === "/sites/tools/clear-cache") {
      const id = operation("cache");
      return json(202, { status: 202, operation_id: id, message: "Working" });
    }
    const status = /^\/operations\/([^/]+)$/u.exec(path);
    if (method === "GET" && status !== null) {
      const id = status[1];
      const known = state.operations.get(id);
      if (known === undefined) return json(404, { message: "unknown" });
      const polls = (state.polls.get(id) ?? 0) + 1;
      state.polls.set(id, polls);
      if (polls <= state.pollsBeforeDone) {
        return json(200, { status: 202, message: "Still working" });
      }
      known.done = true;
      return json(200, { status: 200, message: "Done" });
    }
    return json(404, { message: `unscripted ${line}` });
  }

  /** The platform-edge fetch. */
  function fetchImpl(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== KINSTA_ORIGIN) {
      state.unexpected.push(`${request.method} ${url.origin}${url.pathname}`);
      return Promise.resolve(
        new Response("fake kinsta: unexpected host", { status: 599 }),
      );
    }
    return handle(request);
  }

  return {
    state,
    secret,
    fetch: fetchImpl,
    /** Mutating requests of one kind, e.g. `PUT /sites/site-1/environments`. */
    mutationsMatching: (pattern) =>
      state.mutations.filter((line) => pattern.test(line)),
    failNext: (match, status = 500, body) => {
      state.failures.push({ match, status, ...(body ? { body } : {}) });
    },
    /**
     * Freeze every request whose "METHOD /path" matches until `release()` is
     * called. Returns the hold; `hold.reached` turns true when a request is
     * waiting on it.
     */
    hold: (match) => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      const hold = { match, promise, reached: false, release };
      state.holds.push(hold);
      return hold;
    },
    releaseAll: () => {
      for (const hold of state.holds.splice(0)) hold.release();
    },
  };
}
