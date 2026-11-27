// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The persistent product handoff: prepare in HQ, then work in the agent. */

import { hrefAttr, html, url, type Html } from "../html.js";

export function renderHowToUsePage(): Html {
  return html`<section class="page"><header class="page-head"><div><h1>How to use it</h1><p>Prepare your sites in Novamira HQ, then work with them from your AI agent.</p></div></header><section class="how-to-card" aria-label="Novamira workflow"><ol class="how-to-steps"><li><span class="how-to-number">1</span><div><strong>Add a hosting account</strong><p>Connect the hosting account that runs your WordPress sites. Novamira HQ discovers its sites and environments.</p><div class="how-to-actions"><a class="button secondary"${hrefAttr(
    url("/hosting-accounts", { new: "host" }),
  )}>Add hosting account</a></div></div></li><li><span class="how-to-number">2</span><div><strong>Set up Novamira</strong><p>Open Sites, choose an environment's menu and select Set up Novamira. Setup installs and configures the Novamira plugin on that site.</p><div class="how-to-actions"><a class="button secondary"${hrefAttr(
    url("/sites"),
  )}>Open Sites</a></div></div></li><li><span class="how-to-number">3</span><div><strong>Ask your AI</strong><p>Authorize the site from your own computer with the Novamira CLI, then mention the site by name in your AI client. Novamira HQ prepares the hosting side only: it does not contain an AI chat and never holds a site's credentials.</p></div></li></ol></section></section>`;
}
