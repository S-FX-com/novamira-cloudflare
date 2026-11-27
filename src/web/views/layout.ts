// SPDX-FileCopyrightText: 2026 Ovation S.r.l. <dev@novamira.ai>
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The app shell: the document, the sidebar, the nav, the `#main` wrapper and the
 * `#toast`. Everything inside `#main` is 6b's.
 *
 * **What the Go did.** `renderDashboardDocument` (views.go:63-102) built the
 * document with gomponents and then welded four already-rendered strings into it
 * with `Raw(...)`: the sidebar, the main element, the toast. The structure is
 * ported here exactly, because it is load-bearing in three places that are easy
 * to break by tidying:
 *
 * - `data-signals` sits on `.shell` — not on `<body>`, not on `#main`. Both
 *   `#main` and `#nav` are outer-patched over SSE, and an outer patch replaces
 *   the element; a signal store on either would be destroyed by the first patch.
 * - `#toast` is a **sibling of `.shell`**, outside it, because every SSE handler
 *   patches it and it must therefore exist on every page regardless of what
 *   `#main` currently holds.
 * - `#nav` lives inside `<aside class="sidebar">`, and the aside itself carries
 *   no id and is never patched.
 *
 * **What HQ deletes.** Go's sidebar "New" menu had two entries, and the first —
 * `/sites?new=site`, "Single site / URL + application password" — opened the
 * site-profile form. Under the boundary rule that form does not exist, and the
 * hosted build has no site-connection form either (site connections belong to
 * each developer's own Novamira CLI), so the menu has one entry and collapses to
 * a plain link; the `newMenuOpen` nested signal, its `data-on:click__outside`
 * handler and the `.new-pop` popover go with it.
 *
 * `?new=host` opens the provider form. Any other value of `new` is ignored
 * silently: there is no other form to open, and refusing the query string would
 * only turn a stale bookmark into an error page.
 *
 * The one entry is an `<a href>` rather than a `<button>`: a navigation is a
 * link, and a link works without JavaScript. `.new-button` in `app.css` carries
 * the `display` and `width` that keep an anchor a full-width button, and the
 * element type is pinned by the shell test so a later edit cannot quietly undo
 * the pair.
 *
 * **The three script tags are external, always.** The CSP is
 * `script-src 'self' 'unsafe-eval'` with no `'unsafe-inline'`, so an inline
 * `<script>` would not run and a `style=` attribute with an interpolation would
 * not apply. `unsafe-eval` is there because Datastar evaluates its expressions,
 * and is the only reason.
 */

import * as ds from "../datastar.js";
import {
  attr,
  classAttr,
  hrefAttr,
  html,
  idAttr,
  url,
  type Html,
} from "../html.js";
import { toSignalRecord, type DashboardSignals } from "../signals.js";
import {
  statusClass,
  type ConfigView,
  type DashboardNotice,
  type DashboardPage,
} from "./types.js";

/**
 * Who is signed in, for the shell. Display only: it is a label and carries no
 * authority, and nothing about roles is shown.
 */
export interface DocumentIdentity {
  readonly label: string;
}

export interface DocumentInput {
  readonly page: DashboardPage;
  readonly view: ConfigView;
  readonly signals: DashboardSignals;
  readonly notice: DashboardNotice;
  /** The signed-in user, shown in the sidebar with a Sign out control. */
  readonly identity?: DocumentIdentity;
  /** False only on the global first-run onboarding screen. */
  readonly activeNav?: boolean;
  /** The page body, from `views/pages.ts`'s `renderPageBody`. */
  readonly body: Html;
}

/**
 * `<!doctype html>` through `</html>`.
 *
 * The `<head>` is Go's, link for link and script for script: the stylesheet,
 * Datastar as a module, and the two small scripts of ours that read
 * `data-checked-at` and filter the site list. Both are `defer`, and both
 * tolerate their target elements being absent, which is exactly the state 6a
 * leaves the document in.
 */
export function renderDocument(input: DocumentInput): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${pageTitle(input.page)} — Novamira HQ</title>
<link rel="stylesheet" href="/assets/app.css">
<script type="module" src="/assets/datastar.js"></script>
<script src="/assets/ui-feedback.js" defer></script>
<script src="/assets/relative-time.js" defer></script>
<script src="/assets/sites-filter.js" defer></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<div class="shell"${ds.signals(toSignalRecord(input.signals))}>${renderSidebar(input.view, input.page, input.activeNav, input.identity === undefined ? undefined : { label: input.identity.label, csrf: input.signals.token })}<div class="main-region">${renderToast(input.page === "providers" ? { level: "neutral", message: "" } : input.notice)}${renderMain(input.page, input.body)}</div></div>
</body>
</html>
`;
}

/**
 * The sidebar: brand, the one "Add hosting account" action, the nav, and the
 * version pill.
 *
 * `view` is taken whole rather than as a version string so that 6b can put the
 * profile and push counts back without changing the signature.
 */
export function renderSidebar(
  view: ConfigView,
  page: DashboardPage,
  activeNav = true,
  identity?: SidebarIdentity,
): Html {
  return html`<aside class="sidebar"><a class="brand"${hrefAttr(url("/hosting-accounts"))} aria-label="Novamira HQ dashboard home"><img class="brand-logo" src="/assets/novamira-hq-logo-white.svg" alt="Novamira HQ" width="170" height="25"></a><div id="sidebar-navigation" class="sidebar-navigation"><div class="new-menu"><a${classAttr(
    "button",
    "primary",
    "new-button",
  )}${hrefAttr(url("/hosting-accounts", { new: "host" }))}>Add hosting account</a></div>${renderNav(page, activeNav)}${identity === undefined ? false : renderIdentity(identity)}<div class="sidebar-foot"><div class="sidebar-about-row"><a class="sidebar-about"${hrefAttr(url("/about"))}${page === "about" ? attr("aria-current", "page") : false}>About Novamira HQ</a>${view.version ? html`<small class="sidebar-version">v${view.version}</small>` : false}</div></div></div></aside>`;
}

/** What the sidebar needs to show who is signed in and to sign them out. */
export interface SidebarIdentity {
  readonly label: string;
  /** The session's CSRF token, for the sign-out form's hidden `csrf` field. */
  readonly csrf: string;
}

/**
 * The signed-in user and the Sign out control.
 *
 * Sign-out is a plain HTML form `POST /auth/logout` with a hidden `csrf` field —
 * no script involved, so it works whatever state the page's signals are in, and
 * the Worker's logout route accepts the token from this field. The sidebar is
 * never an SSE patch target (`#nav` and `#main` are; the aside is not), so the
 * token in this form stays valid for the life of the page. The label is escaped
 * text; nothing about roles is rendered.
 */
export function renderIdentity(identity: SidebarIdentity): Html {
  return html`<div class="sidebar-identity"><span class="sidebar-user"><span class="sr-only">Signed in as </span>${identity.label}</span><form class="sidebar-signout" method="post" action="/auth/logout"><input type="hidden" name="csrf"${attr("value", identity.csrf)}><button class="sidebar-signout-button" type="submit">Sign out</button></form></div>`;
}

/**
 * `#nav`, one of the three catalogued patch targets.
 *
 * `navLink` marks a link active for its own page plus two aliases:
 * `novamira-setup` highlights Sites, and `push-new` highlights Push.
 * `/sites` is the hosting inventory. `How to use it` is HQ's persistent
 * handoff guide; it is a page rather than first-run copy so a team member can
 * return to it after configuring hosting accounts.
 */
export function renderNav(page: DashboardPage, showActive = true): Html {
  const current = showActive
    ? page === "history"
      ? "providers"
      : page
    : undefined;
  return html`<nav${idAttr("nav")} class="nav" aria-label="Dashboard sections">${[
    navLink(current, "sites", "/sites", "Sites"),
    navLink(current, "providers", "/hosting-accounts", "Hosting accounts"),
    navLink(current, "pushes", "/push", "Push"),
  ]}</nav>`;
}

function navLink(
  current: DashboardPage | undefined,
  page: DashboardPage,
  href: string,
  label: string,
): Html {
  const active =
    current === page ||
    (current === "novamira-setup" && page === "sites") ||
    (current === "push-new" && page === "pushes");
  return html`<a${classAttr("nav-link", active && "active")}${hrefAttr(
    url(href),
  )}${active ? attr("aria-current", "page") : false}>${label}</a>`;
}

/**
 * `#main`, the second catalogued patch target and the element every page-level
 * SSE response replaces outer-mode.
 */
export function renderMain(page: DashboardPage, body: Html): Html {
  // The per-page class 6a promised. No stylesheet rule uses it — `app.css` is
  // frozen — and that is fine: it is a hook, and it makes an outer `#main` patch
  // self-describing, so a test can tell "the providers page was patched here"
  // from "some page was patched here" without parsing the body.
  return html`<main${idAttr("main")} tabindex="-1"${classAttr("main", `main-${page}`)}>${body}<footer class="mobile-about-footer"><a${hrefAttr(url("/about"))}>About Novamira HQ</a></footer></main>`;
}

function pageTitle(page: DashboardPage): string {
  const titles: Record<DashboardPage, string> = {
    about: "About",
    history: "Hosting history",
    providers: "Hosting accounts",
    sites: "Sites",
    "how-to-use": "How to use it",
    pushes: "Push",
    "push-new": "New push",
    "novamira-setup": "Novamira setup",
  };
  return titles[page];
}

/**
 * `#toast`, the third catalogued patch target.
 *
 * An empty message renders the element with no `show` class, which is what
 * keeps it out of the way; the element itself is always present because every
 * SSE handler patches it unconditionally.
 */
export function renderToast(notice: DashboardNotice): Html {
  const shown = notice.message !== "";
  return html`<div${idAttr("toast")}${classAttr(
    "toast",
    shown && "show",
    shown && statusClass(notice.level),
  )} role="status" aria-live="polite" aria-atomic="true"><span>${notice.message}</span><button class="toast-dismiss" type="button" aria-label="Dismiss notification">×</button></div>`;
}

/**
 * An inline notice inside a page body: the provider flash, a form error, a
 * per-group failure on the sites page.
 *
 * It renders `CliError.message` and never `CliError.details`. `failureEnvelope`'s
 * `redact()` runs on the JSON path only, so a notice string built from `details`
 * would walk straight past it — which is why every handler builds its notice
 * from `asCliError(error).message` and routes the `code` to `onDiagnostic`.
 */
export function renderNotice(notice: DashboardNotice): Html {
  return html`<div${classAttr("notice", statusClass(notice.level))}>${notice.message}</div>`;
}
