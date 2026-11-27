// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Placeholder entry; replaced by the real Worker during assembly. */
import { DurableObject } from "cloudflare:workers";

import type { Env } from "./env.js";

export class Workspace extends DurableObject<Env> {
  override fetch(): Response {
    return new Response("not implemented", { status: 501 });
  }
}

export default {
  fetch(): Response {
    return new Response("not implemented", { status: 501 });
  },
};
