// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The Sites page: the toolbar, the search and hosting filters, `#sites-status`,
 * `#sites-result`, and everything inside it down to one environment's action
 * menu.
 *
 * **What the Go did.** `renderSitesPage` (`views.go:571-620`) used gomponents;
 * `renderSitesResult`, `renderSiteGroup`, `renderSiteItem`, `renderEnvironment`
 * and `renderSetupButton` (`:903-1049`) wrote angle brackets into a
 * `strings.Builder` and pasted URLs together with `url.QueryEscape`. Every
 * fragment here is an `html` template and every link is a `url()`.
 *
 * **The markup is a contract with a frozen asset.** `src/web/static/
 * sites-filter.js` selects `#sites-result .provider-sites`, `.site-grid`,
 * `.site-row`, `.hosting-visibility`, `.show-hidden-sites` and
 * `input[data-bind="sites.search"]`, and it *observes* `#sites-result` for
 * mutations. That is why `#sites-result` is patched **outer** (replacing it
 * re-triggers filtering) and `#sites-status` **inner** (an outer patch of the
 * status would fire the observer every time a spinner appeared). The asset is
 * is vendored and must not be reformatted: when the markup and a selector
 * disagree, the markup moves.
 *
 * `relative-time.js` overwrites the `textContent` of any `[data-checked-at]`
 * element, which is why the "Last updated: " label lives in the `<small>` and
 * the stamp in a `<span>` inside it. Go rendered an absolute `time.Kitchen`
 * stamp there (`views.go:890`); handing it to the shipped script instead costs
 * nothing and matches the provider table.
 *
 * **What is deleted, not ported.**
 *
 * - The "Add a site" button and `renderSiteForm` (`views.go:582-589`), with the
 *   whole site-profile surface. HQ holds no WordPress credential.
 * - `renderConnectedDirectly` and the `section.site-group.connected-directly`
 *   block (`views.go:675-717`), `siteProfileEditButton`,
 *   `siteProfileRemoveButton` (`:719-731`), and `setupAgainLink` with its "Fix
 *   set up" label (`:1051-1058`) — there is no saved site connection to replace.
 *   `sites-filter.js` still names `.site-group` in one selector; it now matches
 *   nothing, which is fine and is not a reason to touch the asset.
 * - Every connection state: the per-environment "Connected / Not connected"
 *   pill, the Connect button, the site-profile panel, the "Manually added
 *   sites" group and the Connection filter. HQ is a hosting tool; whether a
 *   site is authorized for an AI client is the site CLI's business on each
 *   developer's machine, and HQ neither holds nor asks for that state. The
 *   `data-nm-state` and `data-connection-filter` row attributes went with the
 *   states they bucketed, and the frozen `sites-filter.js` keeps working
 *   without them: its status filter stays on "all" when the select is absent.
 *
 * **The Sites row menu is where Setup starts.** `Set up Novamira…` links to
 * `/novamira-setup` with the profile, environment and display names, gated by
 * {@link setupSupported}. It is the only in-app entry to the Setup page, so a
 * provider that cannot be set up never shows it.
 *
 * **Layering note.** {@link SiteGroup} is imported type-only from
 * `services/sites.ts`, and `displayLabel` as a value. The dependency runs
 * views → services, never the reverse: a service may not import a view, which
 * is what keeps a page renderable in a test with no server.
 */

import { itemCount } from "./components.js";
import {
  ENVIRONMENT_PUSH_PROVIDERS,
  NOVAMIRA_SETUP_PROVIDERS,
  providerLabel,
  type HostingEnvironment,
  type HostingSite,
} from "../../hosting/types.js";
import * as ds from "../datastar.js";
import { get, hideSite, signal } from "../expr.js";
import {
  attr,
  classAttr,
  hrefAttr,
  html,
  idAttr,
  url,
  type Html,
} from "../html.js";
import { displayLabel, type SiteGroup } from "../services/sites.js";
import { renderNotice } from "./layout.js";
import {
  providerLabelFor,
  type ConfigView,
  type DashboardNotice,
} from "./types.js";

/* -------------------------------------------------------------------------- */
/* The page                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * `/sites`.
 *
 * The page renders the latest process-local snapshot immediately, then refreshes
 * in the background on mount. Existing rows remain visible during refresh.
 *
 * The result is the hosting inventory: sites and environments as the
 * configured hosting providers report them, grouped by hosting account.
 *
 * The `@get`'s include scope is `sites` and nothing else. It may never carry
 * `token` or `providerForm`: a `@get`'s filtered signals are serialized into
 * `?datastar=…`, and `expr.get` refuses both outright.
 */
export function renderSitesPage(
  view: ConfigView,
  snapshot?: import("../services/sites.js").SitesResult,
): Html {
  const load = get(url("/_dashboard/sites", { include_envs: true }), {
    include: ["sites"],
  });
  const refresh = get(
    url("/_dashboard/sites", { include_envs: true, refresh: true }),
    { include: ["sites"] },
  );
  return html`<section class="page"><header class="page-head"><div><h1>Sites</h1><p>Sites and environments from your hosting accounts.</p></div><a class="button primary"${hrefAttr(url("/hosting-accounts", { new: "host" }))}>Add hosting account</a></header><form class="toolbar sites-toolbar"${ds.indicator(
    "sites.loading",
  )}${ds.init(load)}${ds.onSubmit(
    refresh,
  )}><label class="search"><span>Search</span><input type="search"${ds.bind(
    "sites.search",
  )} placeholder="Search by name or domain…"></label><label><span>Hosting</span><select${ds.on("change", load)}${ds.bind(
    "sites.profile",
  )}><option value="__all__">All hosting accounts</option>${view.profiles.map(
    (profile) =>
      html`<option${attr("value", profile.name)}>${profile.name} (${providerLabelFor(
        profile.provider,
      )})</option>`,
  )}</select></label><button class="button secondary" type="submit">Refresh</button><div class="sites-toolbar-meta"><div${idAttr(
    "sites-status",
  )} class="sites-status">${renderSitesStatus(
    snapshot?.storedAt ?? null,
  )}</div><label class="hosting-hidden-toggle" title="Visibility preferences are saved in this browser"><input type="checkbox" class="show-hidden-sites"> Show hidden sites</label></div></form>${snapshot ? renderSitesResult({ ...snapshot, notice: { level: "neutral", message: "" } }) : html`<div${idAttr("sites-result")} class="results empty">Loading sites…</div>`}</section>`;
}

/* -------------------------------------------------------------------------- */
/* #sites-status                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The **contents** of `#sites-status` — no wrapper, because the fragment is
 * patched inner.
 *
 * `checkedAtMillis` is when the provider listing was stored: it answers
 * "how old are these sites?", which is what the Refresh button beside it acts
 * on.
 */
export function renderSitesStatus(checkedAtMillis: number | null): Html {
  return html`<small class="last-updated">Last updated: ${
    checkedAtMillis === null
      ? "never"
      : html`<span${ds.checkedAt(checkedAtMillis)}>just now</span>`
  }</small><span class="loading-inline ds-toggle"${ds.classes({
    open: signal("sites.loading"),
  })}><span class="spinner" aria-hidden="true"></span><span>Fetching sites</span></span>`;
}

/* -------------------------------------------------------------------------- */
/* #sites-result                                                              */
/* -------------------------------------------------------------------------- */

export interface SitesResultView {
  readonly groups: readonly SiteGroup[];
  /** Non-empty replaces the whole result with the notice, as Go's did. */
  readonly notice: DashboardNotice;
}

export function renderSitesResult(view: SitesResultView): Html {
  if (view.notice.message !== "") {
    return html`<div${idAttr("sites-result")} class="results">${renderNotice(
      view.notice,
    )}</div>`;
  }
  return html`<div${idAttr("sites-result")} class="results">${
    view.groups.length === 0
      ? html`<div class="empty">No sites found.</div>`
      : view.groups.map((group) => renderSiteGroup(group))
  }</div>`;
}

/** Go's `renderSiteGroup` (`views.go:927-953`). */
function renderSiteGroup(group: SiteGroup): Html {
  const head = html`<summary class="group-head"><div class="inventory-group-heading"><h2>${group.profile}</h2><p>Hosting account · ${providerLabel(
    group.provider,
  )}</p></div>`;
  if (group.stale) {
    return html`<section class="provider-sites"><details class="inventory-group" open${attr("id", `inventory-hosting-${encodeURIComponent(group.profile)}`)}>${head}<span class="pill warn">API unavailable</span></summary>${renderNotice(
      {
        level: "warn",
        message:
          `Could not refresh this hosting provider. Showing its last known sites; this does not mean the sites are offline. ${group.error ?? ""}`.trim(),
      },
    )}${
      group.sites.length === 0
        ? html`<div class="empty">No sites were present in the last successful response.</div>`
        : html`<div class="site-grid">${group.sites.map((site) =>
            renderSiteItem(group, site),
          )}</div>`
    }</details></section>`;
  }
  if (group.error !== undefined && group.error !== "") {
    return html`<section class="provider-sites"><details class="inventory-group" open${attr("id", `inventory-hosting-${encodeURIComponent(group.profile)}`)}>${head}<span class="pill danger">error</span></summary><div class="empty error">${group.error}</div></details></section>`;
  }
  return html`<section class="provider-sites"><details class="inventory-group" open${attr("id", `inventory-hosting-${encodeURIComponent(group.profile)}`)}>${head}${itemCount(group.sites.length, "site", "sites")}</summary>${
    group.sites.length === 0
      ? html`<div class="empty">No sites returned by this provider.</div>`
      : html`<div class="site-grid">${group.sites.map((site) =>
          renderSiteItem(group, site),
        )}</div>`
  }</details></section>`;
}

/** Go's `renderSiteItem` (`views.go:955-1004`). */
function renderSiteItem(group: SiteGroup, site: HostingSite): Html {
  const title = displayLabel(site.displayName, site.name, site.id);
  const domain = site.primaryDomain ?? "";
  const envs = site.environments ?? [];

  if (envs.length > 1) {
    return html`<details${classAttr(
      "site-row",
      "site-row-multi",
    )}${ds.hostingSiteKey(group.profile, site.id)}><summary class="site-main"><span class="site-chevron"></span><span class="site-name">${title}</span><span class="site-domain">${domain}</span><span class="site-state"><span class="pill">${String(
      envs.length,
    )} environments</span></span></summary><div class="env-subrows">${envs.map(
      (env) => renderEnvironment(group, site, env, title),
    )}</div></details>`;
  }

  const only = envs[0];
  return html`<div class="site-row"${ds.hostingSiteKey(group.profile, site.id)}><span class="site-name">${title}</span><span class="site-domain">${domain}</span><span class="site-state"><details class="profile-menu"><summary class="button tiny quiet"${attr("aria-label", `More actions for ${title}`)}>⋯</summary><div class="profile-menu-popover">${only ? hostingProfileMenu(group, site, only, title) : false}${renderVisibility(group, site)}</div></details></span></div>`;
}

/** Go's `renderEnvironment` (`views.go:1006-1029`). */
function renderEnvironment(
  group: SiteGroup,
  site: HostingSite,
  env: HostingEnvironment,
  siteLabel: string,
): Html {
  const name = displayLabel(env.displayName, env.name, env.id);
  const pushFromHere =
    ENVIRONMENT_PUSH_PROVIDERS.has(group.provider) &&
    (site.environments?.length ?? 0) > 1
      ? html`<a class="profile-menu-action"${hrefAttr(
          url("/push/new", {
            profile: group.profile,
            site: site.id,
            source: env.id,
          }),
        )}>Configure push…</a>`
      : false;
  const environmentDetails = env.isPremium
    ? html`<details class="profile-rename"><summary class="button tiny quiet profile-menu-action">Environment details</summary><p class="field-help">Hosting tier: Premium</p></details>`
    : false;
  return html`<div class="env-subrow"><span class="env-name">${name}</span><span class="site-domain">${
    env.primaryDomain ?? ""
  }</span><span class="site-state">${
    env.isBlocked ? html`<span class="pill warn">blocked</span>` : false
  }<details class="profile-menu"><summary class="button tiny quiet"${attr("aria-label", `More actions for ${siteLabel}: ${name}`)}>⋯</summary><div class="profile-menu-popover">${hostingProfileMenu(group, site, env, siteLabel)}${pushFromHere}${environmentDetails}${renderVisibility(group, site)}</div></details></span></div>`;
}

function renderVisibility(group: SiteGroup, site: HostingSite): Html {
  const label = `${displayLabel(site.displayName, site.name, site.id)} (${site.primaryDomain ?? site.id}) — ${group.profile}`;
  return html`<button class="button tiny quiet profile-menu-action hosting-visibility" type="button"${ds.on("click", hideSite(JSON.stringify([group.profile, site.id]), label))}>Hide from list</button>`;
}

function hostingProfileMenu(
  group: SiteGroup,
  site: HostingSite,
  env: HostingEnvironment,
  label: string,
): Html | false {
  const setup = setupSupported(group.provider, env)
    ? html`<a class="profile-menu-action"${hrefAttr(
        url("/novamira-setup", {
          profile: group.profile,
          env: env.id,
          site: label,
          envname: env.displayName || env.name,
        }),
      )}>Set up Novamira…</a>`
    : false;
  const restore = ["kinsta", "pantheon", "rocketnet", "instawp"].includes(
    group.provider,
  )
    ? html`<a class="profile-menu-action"${hrefAttr(url("/backup-restore", { profile: group.profile, site: site.id, env: env.id }))}>Restore backup…</a>`
    : false;
  const createBackup = [
    "kinsta",
    "pantheon",
    "rocketnet",
    "wpengine",
    "cloudways",
    "instawp",
    "xcloud",
    "cpanel",
    "whm",
  ].includes(group.provider)
    ? html`<a class="profile-menu-action"${hrefAttr(url("/backup-create", { profile: group.profile, site: site.id, env: env.id }))}>Create backup…</a>`
    : false;
  const tools =
    group.provider !== "hostinger"
      ? html`<a class="profile-menu-action"${hrefAttr(url("/hosting-tools", { profile: group.profile, site: site.id, env: env.id }))}>Hosting tools &amp; backups…</a>`
      : false;
  return html`${setup}${tools}${createBackup}${restore}`;
}

function setupSupported(
  provider: SiteGroup["provider"],
  env: HostingEnvironment,
): boolean {
  return (
    NOVAMIRA_SETUP_PROVIDERS.has(provider) &&
    (provider !== "plesk" || env.id.startsWith("wp:")) &&
    (provider !== "hostinger" || !env.id.startsWith("agency:"))
  );
}
