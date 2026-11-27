// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared plumbing of the real-workerd scripts (`scripts/workerd-e2e.mjs`):
 * a free port, polling, `wrangler dev --local` in its own process group that is
 * always killed, a raw `node:http` client that keeps the exact headers a browser
 * would send (undici's `fetch` overwrites `Sec-Fetch-Mode`), and a tiny cookie
 * jar. Nothing here is part of `bun run check`; the scripts that use it need
 * workerd and take a few minutes.
 */

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";

export { sleep };

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

export async function until(
  label,
  probe,
  { timeoutMs = 15_000, everyMs = 100 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${label} (last: ${String(last?.message ?? last)})`,
      );
    }
    await sleep(everyMs);
  }
}

/** `wrangler dev --local` in its own process group, output captured. */
export function startWrangler(root, dir, port, inspectorPort, { verbose }) {
  const logPath = join(dir, "wrangler.log");
  const lines = [];
  const child = spawn(
    join(root, "node_modules", ".bin", "wrangler"),
    [
      "dev",
      "--local",
      "--config",
      join(dir, "wrangler.jsonc"),
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      join(dir, "state"),
    ],
    {
      cwd: dir,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        CI: "1",
      },
    },
  );
  const sink = (chunk) => {
    const text = chunk.toString();
    writeFileSync(logPath, text, { flag: "a" });
    for (const line of text.split("\n")) if (line.trim()) lines.push(line);
    if (lines.length > 600) lines.splice(0, lines.length - 600);
    if (verbose)
      process.stdout.write(
        `   | ${text.replace(/\n$/, "").replace(/\n/g, "\n   | ")}\n`,
      );
  };
  child.stdout.on("data", sink);
  child.stderr.on("data", sink);
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  return {
    child,
    lines,
    logPath,
    get exited() {
      return exited;
    },
  };
}

/** Kill the whole process group (wrangler, workerd, esbuild) and say whether it is gone. */
export async function stopWrangler(handle) {
  if (handle === undefined || handle.child.pid === undefined)
    return { gone: true };
  const pgid = handle.child.pid;
  const alive = () => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!alive()) break;
    try {
      process.kill(-pgid, signal);
    } catch {
      // already gone
    }
    for (let attempt = 0; attempt < 30 && alive(); attempt += 1)
      await sleep(100);
  }
  return { gone: !alive(), pgid };
}

/** A raw HTTP request that keeps the exact headers (a browser's, not undici's). */
export function rawRequest(
  base,
  path,
  { method = "GET", headers = {}, body } = {},
) {
  return new Promise((resolveResponse, reject) => {
    const url = new URL(`${base}${path}`);
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const lower = res.headers;
        const chunks = [];
        let done;
        const finished = new Promise((resolveDone) => {
          done = resolveDone;
        });
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done());
        res.on("error", () => done());
        resolveResponse({
          status: res.statusCode,
          headers: {
            get: (name) => {
              const value = lower[name.toLowerCase()];
              return value === undefined
                ? null
                : Array.isArray(value)
                  ? value.join(", ")
                  : value;
            },
            getSetCookie: () => lower["set-cookie"] ?? [],
          },
          async text() {
            await finished;
            return Buffer.concat(chunks).toString("utf8");
          },
          async json() {
            return JSON.parse(await this.text());
          },
          destroy() {
            res.destroy();
            request.destroy();
          },
        });
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

const NAV = {
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  "sec-fetch-site": "none",
  accept: "text/html",
};
const XHR = {
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
  "sec-fetch-site": "same-origin",
  accept: "*/*",
};

/** A browser with a cookie jar. `request(path, {kind: "nav" | "xhr", ...})`. */
export function browser(base, publicOrigin) {
  const jar = new Map();
  function absorb(response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
      const equals = pair.indexOf("=");
      const name = pair.slice(0, equals);
      const value = pair.slice(equals + 1);
      const maxAge = attributes.find((attribute) =>
        /^max-age=/i.test(attribute),
      );
      if (
        value === "" ||
        (maxAge !== undefined && Number(maxAge.split("=")[1]) === 0)
      )
        jar.delete(name);
      else jar.set(name, value);
    }
  }
  async function request(
    path,
    { kind = "nav", headers = {}, cookies = true, method, body } = {},
  ) {
    const cookie =
      cookies && jar.size > 0
        ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }
        : {};
    const response = await rawRequest(base, path, {
      ...(method === undefined ? {} : { method }),
      ...(body === undefined ? {} : { body }),
      headers: { ...(kind === "nav" ? NAV : XHR), ...cookie, ...headers },
    });
    absorb(response);
    return response;
  }
  return {
    jar,
    request,
    NAV,
    XHR,
    publicOrigin,
    /** The session cookie value, or undefined. */
    get session() {
      return jar.get("__Host-hq_session");
    },
  };
}
