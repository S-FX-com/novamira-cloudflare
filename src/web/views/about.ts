// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  aboutHref,
  externalHref,
  html,
  hrefAttr,
  url,
  type Html,
} from "../html.js";
import type { ConfigView } from "./types.js";

export interface AboutOptions {
  /**
   * Where this deployment's source code is published (GNU AGPL section 13: every
   * user of a network service may receive the Corresponding Source of the version
   * they are using). Always an `https:` URL; see `externalHref`.
   */
  readonly sourceUrl: string;
}

export function renderAboutPage(
  view: Pick<ConfigView, "version">,
  options: AboutOptions,
): Html {
  return html`<section class="page flow-page about-page"><header class="page-head"><div><h1>About Novamira HQ</h1><p>Your team's dashboard for Novamira sites and hosting accounts.</p></div></header><section class="panel about-panel"><div class="panel-head"><div><h2>Novamira HQ</h2><p>Manage hosting accounts and environments, set up Novamira on your sites and review what your team has done.</p></div></div><dl class="details-list about-details"><div><dt>Version</dt><dd>${view.version}</dd></div><div><dt>Developed by</dt><dd>Dynamic.ooo</dd></div><div><dt>Copyright</dt><dd>© 2026 Ovation S.r.l.</dd></div><div><dt>License</dt><dd><a class="text-link"${aboutHref("license")}>AGPL-3.0-or-later</a></dd></div></dl><footer class="button-row about-actions"><a class="button secondary"${aboutHref("website")}>Novamira website ↗</a><a class="button secondary"${externalHref(options.sourceUrl)}>Source code ↗</a></footer></section><section class="panel about-panel"><div class="panel-head"><div><h2>Legal notices</h2><p>Novamira HQ is free software under the GNU AGPL: every user of this service may receive the corresponding source code of the version running here through the source link above. The notices and licenses of the third-party components it includes are listed separately.</p><a class="text-link about-legal-link"${hrefAttr(url("/assets/third-party-notices.txt"))}>Read third-party notices</a></div></div></section></section>`;
}
