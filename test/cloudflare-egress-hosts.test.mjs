// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The outbound URL policy against hostile input (DESIGN section 8).
 *
 * Every verdict below was assigned by hand from the WHATWG-canonical host
 * (`new URL(...).hostname`), not copied from the implementation's output: for
 * each IP spelling the comment says what the parser canonicalises it to, and
 * the test then proves the policy agrees.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { defaultApiBaseUrl } from "../dist/config/schema.js";
import {
  OutboundUrlError,
  PANEL_PORTS,
  PROVIDER_API_HOSTS,
  isForbiddenHostname,
  validateOutboundUrl,
} from "../dist/cloudflare/egress/index.js";
import { PROVIDER_DEFAULTS } from "../dist/config/schema.js";

/** `[label, url, verdict]`; verdict is "ok" or the refusal reason. */
const DEFAULT_POLICY = [
  /* -- allowed -------------------------------------------------------- */
  ["plain https", "https://example.com/", "ok"],
  ["a provider API", "https://api.kinsta.com/v2/sites?x=1", "ok"],
  ["uppercase scheme and host", "HTTPS://EXAMPLE.COM/Path", "ok"],
  ["explicit default port", "https://example.com:443/", "ok"],
  ["deep sub-domain", "https://a.b.c.example.co.uk/p", "ok"],
  ["punycode label", "https://xn--bcher-kva.example/", "ok"],
  ["unicode label (IDN)", "https://bücher.example/", "ok"],
  // The last label is not numeric, so this is a DNS name, not an address.
  ["a DNS name that starts like an IP", "https://127.0.0.1.example.com/", "ok"],
  ["a dotted name with digits", "https://10-0-0-1.example.com/", "ok"],
  ["trailing-dot FQDN", "https://example.com./", "ok"],
  ["hyphens", "https://a--b.example.com/", "ok"],
  // `localhost` / `internal` / `local` are only refused as the *suffix*.
  ["localhost as a leading label", "https://localhost.example.com/", "ok"],
  ["internal as a middle label", "https://my.internal.example.com/", "ok"],
  ["local inside a label", "https://notlocal.example.com/", "ok"],
  // `\` is a path separator in a special URL: the host is evil.com.
  [
    "backslash before an @ (host is evil.com, no userinfo)",
    "https://evil.com\\@example.com/",
    "ok",
  ],
  ["percent-encoded path", "https://example.com/%2e%2e/%2f", "ok"],
  ["a fragment", "https://example.com/#frag", "ok"],

  /* -- scheme --------------------------------------------------------- */
  ["http", "http://example.com/", "scheme"],
  ["ftp", "ftp://example.com/", "scheme"],
  ["file", "file:///etc/passwd", "scheme"],
  ["data", "data:text/plain,hello", "scheme"],
  ["javascript", "javascript:alert(1)", "scheme"],
  ["wss", "wss://example.com/", "scheme"],
  ["blob", "blob:https://example.com/uuid", "scheme"],

  /* -- unparseable ---------------------------------------------------- */
  ["empty", "", "invalid_url"],
  ["words", "not a url", "invalid_url"],
  ["protocol-relative", "//example.com/", "invalid_url"],
  ["no host", "https://", "invalid_url"],
  ["only a path", "/api/v2", "invalid_url"],
  // A numeric last label makes the whole host an IPv4 address, and a 5-part
  // address is a parse failure.
  ["a host ending in a number", "https://example.0x7f/", "invalid_url"],
  ["five numeric parts", "https://1.2.3.4.5/", "invalid_url"],
  ["a space in the host", "https://exa mple.com/", "invalid_url"],

  /* -- userinfo ------------------------------------------------------- */
  ["user", "https://user@example.com/", "userinfo"],
  ["user and password", "https://user:pass@example.com/", "userinfo"],
  ["empty user, password", "https://:pass@example.com/", "userinfo"],
  // The host is evil.com; example.com is the user name.
  ["the classic @ trick", "https://example.com@evil.com/", "userinfo"],
  ["userinfo on an IP", "https://a:b@127.0.0.1/", "userinfo"],

  /* -- IPv4 in every spelling: all canonicalise to dotted decimal ----- */
  ["dotted loopback", "https://127.0.0.1/", "ip_literal"],
  ["loopback with port", "https://127.0.0.1:443/", "ip_literal"],
  ["unspecified", "https://0.0.0.0/", "ip_literal"],
  // `0` is 0.0.0.0.
  ["single zero", "https://0/", "ip_literal"],
  // `127.1` is 127.0.0.1.
  ["short form", "https://127.1/", "ip_literal"],
  ["short form, three parts", "https://127.0.1/", "ip_literal"],
  // 2130706433 = 0x7f000001 = 127.0.0.1.
  ["decimal integer", "https://2130706433/", "ip_literal"],
  ["hex integer", "https://0x7f000001/", "ip_literal"],
  ["hex dotted", "https://0x7f.0x0.0x0.0x1/", "ip_literal"],
  ["octal dotted", "https://0177.0.0.1/", "ip_literal"],
  ["octal integer", "https://017700000001/", "ip_literal"],
  ["zero-padded decimal", "https://127.000.000.001/", "ip_literal"],
  ["mixed radix", "https://0x7f.0.0.01/", "ip_literal"],
  // IDNA maps full-width digits and the ideographic full stop to ASCII.
  ["full-width digits", "https://１２７.０.０.１/", "ip_literal"],
  ["ideographic full stops", "https://127。0。0。1/", "ip_literal"],
  ["percent-encoded digits", "https://%31%32%37.0.0.1/", "ip_literal"],
  ["trailing-dot IPv4", "https://127.0.0.1./", "ip_literal"],
  ["RFC 1918 10/8", "https://10.0.0.1/", "ip_literal"],
  ["RFC 1918 172.16/12", "https://172.16.5.4/", "ip_literal"],
  ["RFC 1918 192.168/16", "https://192.168.1.1/", "ip_literal"],
  [
    "link-local metadata address",
    "https://169.254.169.254/latest/",
    "ip_literal",
  ],
  ["alibaba metadata address", "https://100.100.100.200/", "ip_literal"],
  ["decimal metadata address", "https://2852039166/", "ip_literal"],
  ["a public IPv4 is refused too", "https://8.8.8.8/", "ip_literal"],

  /* -- IPv6 ----------------------------------------------------------- */
  ["IPv6 loopback", "https://[::1]/", "ip_literal"],
  ["IPv6 loopback with port", "https://[::1]:2083/", "ip_literal"],
  ["IPv6 unspecified", "https://[::]/", "ip_literal"],
  ["IPv4-mapped IPv6 (dotted)", "https://[::ffff:127.0.0.1]/", "ip_literal"],
  // ::ffff:7f00:1 is the same address in hex.
  ["IPv4-mapped IPv6 (hex)", "https://[::ffff:7f00:1]/", "ip_literal"],
  [
    "IPv4-mapped IPv6 (long form)",
    "https://[0:0:0:0:0:ffff:7f00:1]/",
    "ip_literal",
  ],
  ["IPv6 link-local", "https://[fe80::1]/", "ip_literal"],
  ["IPv6 unique-local", "https://[fd00::1]/", "ip_literal"],
  [
    "a public IPv6 is refused too",
    "https://[2606:4700:4700::1111]/",
    "ip_literal",
  ],
  [
    "IPv6 with a zone-like suffix is not even a URL",
    "https://[fe80::1%25eth0]/",
    "invalid_url",
  ],

  /* -- reserved and local names -------------------------------------- */
  ["localhost", "https://localhost/", "forbidden_host"],
  ["LOCALHOST", "https://LOCALHOST/", "forbidden_host"],
  ["localhost., trailing dot", "https://localhost./", "forbidden_host"],
  [
    "localhost with a port (the host is judged before the port)",
    "https://localhost:8443/",
    "forbidden_host",
  ],
  ["*.localhost", "https://foo.localhost/", "forbidden_host"],
  ["deep *.localhost with a dot", "https://a.b.localhost./", "forbidden_host"],
  ["*.local (mDNS)", "https://printer.local/", "forbidden_host"],
  ["*.local, trailing dot", "https://printer.local./", "forbidden_host"],
  ["*.internal", "https://db.internal/", "forbidden_host"],
  ["GCP metadata", "https://metadata.google.internal/", "forbidden_host"],
  [
    "GCP metadata, trailing dot",
    "https://metadata.google.internal./",
    "forbidden_host",
  ],
  [
    "a cluster-local service",
    "https://api.svc.cluster.local/",
    "forbidden_host",
  ],
  ["*.localdomain", "https://host.localdomain/", "forbidden_host"],
  ["metadata.goog", "https://metadata.goog/", "forbidden_host"],
  ["a single-label metadata alias", "https://metadata/", "forbidden_host"],
  ["a single-label intranet name", "https://intranet/", "forbidden_host"],
  ["instance-data", "https://instance-data/", "forbidden_host"],
  // IDNA folds the circled letter to a plain `l`.
  ["a homoglyph of localhost", "https://ⓛocalhost/", "forbidden_host"],
  // Wildcard-DNS services that spell an address as a "public" name.
  ["nip.io", "https://169.254.169.254.nip.io/", "forbidden_host"],
  ["sslip.io", "https://127-0-0-1.sslip.io/", "forbidden_host"],
  ["localtest.me", "https://localtest.me/", "forbidden_host"],
  ["lvh.me sub-domain", "https://anything.lvh.me/", "forbidden_host"],

  /* -- ports (default policy: 443 only) ------------------------------- */
  ["a panel port is not default", "https://example.com:2083/", "port"],
  ["8443", "https://example.com:8443/", "port"],
  ["ssh", "https://example.com:22/", "port"],
  ["http port", "https://example.com:80/", "port"],
  ["port zero", "https://example.com:0/", "port"],
  ["highest port", "https://example.com:65535/", "port"],
];

test("the default policy gives every hostile input the hand-assigned verdict", () => {
  assert.ok(DEFAULT_POLICY.length >= 60, "the table has 60+ rows");
  for (const [label, input, verdict] of DEFAULT_POLICY) {
    if (verdict === "ok") {
      const url = validateOutboundUrl(input);
      assert.equal(url.protocol, "https:", label);
      assert.ok(!url.hostname.endsWith("."), `${label}: host has no dot`);
      continue;
    }
    assert.throws(
      () => validateOutboundUrl(input),
      (error) => {
        assert.ok(error instanceof OutboundUrlError, label);
        assert.equal(error.code, "usage_error", label);
        assert.equal(error.reason, verdict, `${label}: ${input}`);
        return true;
      },
      label,
    );
  }
});

test("the validated URL has no trailing host dot and is what gets fetched", () => {
  assert.equal(
    validateOutboundUrl("https://Example.COM./a b").href,
    "https://example.com/a%20b",
  );
  assert.equal(
    validateOutboundUrl("https://evil.com\\@example.com/").href,
    "https://evil.com/@example.com/",
  );
});

test("URL objects are validated the same way as strings", () => {
  assert.ok(validateOutboundUrl(new URL("https://example.com/")));
  assert.throws(() => validateOutboundUrl(new URL("https://127.0.0.1/")), {
    reason: "ip_literal",
  });
});

/* -------------------------------------------------------------------------- */
/* Allowed hosts and ports                                                    */
/* -------------------------------------------------------------------------- */

const PINNED = { allowedHosts: ["api.kinsta.com"] };

test("an allowedHosts list requires the host to match, exactly", () => {
  for (const url of [
    "https://api.kinsta.com/",
    "https://API.KINSTA.COM./v2",
    "https://api.kinsta.com:443/",
  ])
    assert.ok(validateOutboundUrl(url, PINNED), url);
  for (const url of [
    "https://evil.com/",
    "https://api.kinsta.com.evil.com/",
    "https://evilapi.kinsta.com/",
    "https://sub.api.kinsta.com/",
    "https://kinsta.com/",
    "https://api-kinsta.com/",
  ])
    assert.throws(
      () => validateOutboundUrl(url, PINNED),
      {
        reason: "host_not_allowed",
      },
      url,
    );
  assert.throws(
    () => validateOutboundUrl("https://api.kinsta.com:8443/", PINNED),
    {
      reason: "port",
    },
  );
});

test("a *.suffix pattern matches on label boundaries only", () => {
  const options = { allowedHosts: ["*.hstgr.io"] };
  for (const url of [
    "https://srv123-files.hstgr.io/x",
    "https://a.b.hstgr.io/",
  ])
    assert.ok(validateOutboundUrl(url, options), url);
  for (const url of [
    "https://hstgr.io/",
    "https://evilhstgr.io/",
    "https://hstgr.io.evil.com/",
    "https://hstgr.io.evil.com/?hstgr.io",
  ])
    assert.throws(
      () => validateOutboundUrl(url, options),
      {
        reason: "host_not_allowed",
      },
      url,
    );
});

test("allowedHosts never overrides the forbidden-host rules", () => {
  assert.throws(
    () =>
      validateOutboundUrl("https://127.0.0.1/", {
        allowedHosts: ["127.0.0.1"],
      }),
    { reason: "ip_literal" },
  );
  assert.throws(
    () =>
      validateOutboundUrl("https://localhost/", {
        allowedHosts: ["localhost"],
      }),
    { reason: "forbidden_host" },
  );
});

test("allowedPorts replaces the default and is checked against the effective port", () => {
  const panels = { allowedPorts: PANEL_PORTS };
  for (const url of [
    "https://panel.example.com/",
    "https://panel.example.com:443/",
    "https://panel.example.com:2083/",
    "https://panel.example.com:2087/",
    "https://panel.example.com:8443/",
  ])
    assert.ok(validateOutboundUrl(url, panels), url);
  for (const url of [
    "https://panel.example.com:22/",
    "https://panel.example.com:2082/",
    "https://panel.example.com:8080/",
  ])
    assert.throws(
      () => validateOutboundUrl(url, panels),
      { reason: "port" },
      url,
    );
  assert.deepEqual([...PANEL_PORTS], [443, 2083, 2087, 8443]);
});

/* -------------------------------------------------------------------------- */
/* isForbiddenHostname                                                        */
/* -------------------------------------------------------------------------- */

test("isForbiddenHostname answers for raw hosts in every encoding", () => {
  for (const host of [
    "127.0.0.1",
    "2130706433",
    "0x7f.1",
    "017700000001",
    "[::1]",
    "::1",
    "::ffff:127.0.0.1",
    "LOCALHOST.",
    "foo.localhost",
    "printer.local.",
    "db.internal",
    "host.localdomain",
    "metadata",
    "169.254.169.254.nip.io",
    "",
    "   ",
    "a b",
    "evil.com/@127.0.0.1",
    "evil.com?x",
    "evil.com#x",
    "user@evil.com",
    "a\\b.com",
    "exa\u0000mple.com",
  ])
    assert.equal(isForbiddenHostname(host), true, JSON.stringify(host));
  for (const host of [
    "example.com",
    "Example.COM.",
    "a.b.example.org",
    "127.0.0.1.example.com",
    "xn--bcher-kva.example",
    "api.kinsta.com",
  ])
    assert.equal(isForbiddenHostname(host), false, host);
});

/* -------------------------------------------------------------------------- */
/* Messages never echo the raw input                                          */
/* -------------------------------------------------------------------------- */

test("a refusal never echoes a credential or the raw input", () => {
  for (const input of [
    "https://admin:hunter2@example.com/",
    "https://example.com@evil.com/",
    "http://secret-host.example.com/?token=hunter2",
    "https://127.0.0.1/?token=hunter2",
  ]) {
    let caught;
    try {
      validateOutboundUrl(input);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, input);
    const text = JSON.stringify([caught.message, caught.details]);
    assert.ok(!text.includes("hunter2"), input);
    assert.ok(!text.includes("token="), input);
    assert.ok(!text.includes("admin"), input);
  }
});

test("an invalid allowedHosts pattern is a programming error, not a silent allow-all", async () => {
  const { createEgressFetch } =
    await import("../dist/cloudflare/egress/index.js");
  for (const pattern of [
    "*",
    "*.com",
    "",
    "a*.example.com",
    "exa mple.com",
    "example.com.",
  ])
    assert.throws(
      () =>
        createEgressFetch(async () => new Response(""), {
          purpose: "site",
          allowedHosts: [pattern],
        }),
      { code: "internal_error" },
      JSON.stringify(pattern),
    );
  assert.throws(
    () =>
      createEgressFetch(async () => new Response(""), {
        purpose: "site",
        allowedHosts: [],
      }),
    { code: "internal_error" },
  );
});

/* -------------------------------------------------------------------------- */
/* The hosts are the adapters' real ones                                      */
/* -------------------------------------------------------------------------- */

test("PROVIDER_API_HOSTS is exactly the host of each SaaS adapter's real default URL", () => {
  const panels = new Set(["cpanel", "whm", "plesk"]);
  for (const kind of Object.keys(PROVIDER_DEFAULTS)) {
    if (panels.has(kind)) {
      assert.equal(PROVIDER_API_HOSTS[kind], undefined, kind);
      continue;
    }
    assert.deepEqual(
      [...PROVIDER_API_HOSTS[kind]],
      [new URL(defaultApiBaseUrl(kind)).hostname],
      kind,
    );
  }
  // Pressable's OAuth token endpoint is on the same host as its API.
  assert.equal(
    new URL(PROVIDER_DEFAULTS.pressable.tokenUrl).hostname,
    PROVIDER_API_HOSTS.pressable[0],
  );
  assert.equal(Object.keys(PROVIDER_API_HOSTS).length, 10);
});
