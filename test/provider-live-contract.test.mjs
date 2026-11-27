// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The rule that keeps live provider calls out of automation.
 *
 * Live provider calls are gated behind an explicit operator action and never run
 * in checks or CI, so a leaked CI secret can never hand an attacker the
 * operator's whole hosting estate. The rule is written down in `AGENTS.md`; this
 * suite enforces it rather than documenting it: no workflow file may name a
 * provider credential or the live-provider gate.
 *
 * Nothing here performs a live provider call. The suite reads files only, and an
 * absent workflow directory is a pass: the scan covers whatever workflows exist
 * when it runs.
 */

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import { PROVIDER_KINDS, defaultCredentialEnv } from "../dist/config/schema.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const conventions = await readFile(join(root, "AGENTS.md"), "utf8");

const workflowDirectory = join(root, ".github/workflows");
const workflows = await Promise.all(
  (await readdir(workflowDirectory).catch(() => []))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map(async (name) => ({
      name,
      text: await readFile(join(workflowDirectory, name), "utf8"),
    })),
);

test("no workflow carries a provider credential", () => {
  const credentials = [
    ...PROVIDER_KINDS.map((kind) => defaultCredentialEnv(kind)),
    "PRESSABLE_CLIENT_ID",
    "WPE_API_USER_ID",
    "ROCKETNET_USERNAME",
    "NOVAMIRA_HQ_LIVE_PROVIDERS",
  ];

  for (const { name, text } of workflows) {
    for (const credential of credentials) {
      assert.ok(
        !text.includes(credential),
        `${name} names ${credential}; no workflow may carry a provider credential or enable live provider calls`,
      );
    }
  }
});

test("the rule the gate enforces is written down where changes are made", () => {
  assert.match(conventions, /No workflow may carry provider credentials/);
});
