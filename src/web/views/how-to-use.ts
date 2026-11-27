// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** The persistent product handoff: prepare in HQ, then work in the agent. */

import { hrefAttr, html, url, type Html } from "../html.js";

export interface HowToUseOptions {
  /**
   * The deployment's public origin (`https://hq.example`). With it the page
   * states the MCP endpoint; without it the page says nothing about MCP, because
   * a card that cannot name the real endpoint would be a stub.
   */
  readonly publicOrigin?: string;
}

function mcpCard(publicOrigin: string): Html {
  return html`<section class="how-to-card" aria-label="Use Novamira HQ from an AI client"><h2>Use Novamira HQ from an AI client</h2><p>Novamira HQ's hosting tools are also available to AI clients that support remote MCP servers. Add this endpoint to your client:</p><p><code class="mcp-endpoint">${`${publicOrigin}/mcp`}</code></p><p>You sign in with your work account and choose what that client may do. These tools cover hosting only: they list sites, check logs and statistics, and plan and run backups, pushes and restores, with the same confirmations as this dashboard. Working inside a site stays with the Novamira CLI on your own computer.</p></section>`;
}

export function renderHowToUsePage(options: HowToUseOptions = {}): Html {
  return html`<section class="page"><header class="page-head"><div><h1>How to use it</h1><p>Prepare your sites in Novamira HQ, then work with them from your AI agent.</p></div></header><section class="how-to-card" aria-label="Novamira workflow"><ol class="how-to-steps"><li><span class="how-to-number">1</span><div><strong>Add a hosting account</strong><p>Connect the hosting account that runs your WordPress sites. Novamira HQ discovers its sites and environments.</p><div class="how-to-actions"><a class="button secondary"${hrefAttr(
    url("/hosting-accounts", { new: "host" }),
  )}>Add hosting account</a></div></div></li><li><span class="how-to-number">2</span><div><strong>Set up Novamira</strong><p>Open Sites, choose an environment's menu and select Set up Novamira. Setup installs and configures the Novamira plugin on that site.</p><div class="how-to-actions"><a class="button secondary"${hrefAttr(
    url("/sites"),
  )}>Open Sites</a></div></div></li><li><span class="how-to-number">3</span><div><strong>Ask your AI</strong><p>Authorize the site from your own computer with the Novamira CLI, then mention the site by name in your AI client. Novamira HQ prepares the hosting side only: it does not contain an AI chat and never holds a site's credentials.</p></div></li></ol></section>${options.publicOrigin === undefined ? false : mcpCard(options.publicOrigin)}</section>`;
}
