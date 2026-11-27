// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Migration } from "../sql.js";
import { core } from "./001-core.js";
import { runtime } from "./002-runtime.js";
import { worker } from "./003-worker.js";

/** Ordered, append-only. An applied migration is never edited. */
export const MIGRATIONS: readonly Migration[] = [core, runtime, worker];
