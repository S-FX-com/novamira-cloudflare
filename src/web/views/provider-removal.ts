// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import { html, hrefAttr, url, type Html } from "../html.js";
import * as ds from "../datastar.js";
import { post } from "../expr.js";

export interface ProviderRemovalView {
  readonly profile: string;
  readonly confirmation: string;
}

export function renderProviderRemoval(view: ProviderRemovalView): Html {
  const action = post(
    url("/_dashboard/providers/remove", {
      profile: view.profile,
      confirmation: view.confirmation,
    }),
    { include: [] },
  );
  return html`<section class="page flow-page"><header class="page-head"><h1>Remove hosting account</h1></header><section class="panel action-panel"><h2>${view.profile}</h2><p>Your websites and installed plugins will not be deleted. Only Novamira HQ's saved access to this hosting account is removed.</p><div class="button-row"><button class="button secondary" type="button"${ds.on("click", action)}>Remove hosting account</button><a class="button secondary"${hrefAttr(url("/hosting-accounts"))}>Cancel</a></div></section></section>`;
}
