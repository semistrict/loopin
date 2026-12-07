# loopin browser guide

loopin lets you drive the user's real browser: their logins, on their screen, with a ghost cursor showing each action. Two hosts, one CLI (`loopin`) for both:

- **Loopin.app** (default): a Mac browser where every tab is shared with you. You open pages yourself.
- **loopin Chrome extension** (when the user asks for Chrome, the extension, or a tab they already have open there): the user shares each tab by hand.

If a `loopin` MCP server's `browser_*` tools are already connected, use them in place of the CLI; the steps are the same, and `browser_tabs` lists tabs.

## Open a URL in Loopin.app

1. Open it: `open -b com.semistrict.loopin.browser "<url>"`. It opens in a new selected tab and is shared from the moment it opens; nothing for the user to switch on.
2. Find it: `loopin tabs` and pick the row whose URL is that page (it may have redirected; match on host and path). A tab can take a moment to appear: list again if it is missing.
3. Select it: `loopin select <shareId>` prints its snapshot, and later commands without `--tab` go to it.
4. Work, then finish (see **Working in a tab**).

To reuse the tab you already selected, `loopin navigate "<url>"` instead of opening a new one.

## Open a URL with the Chrome extension

1. Open it: `open -a "Google Chrome" "<url>"` (or the user's Chromium browser).
2. Ask the user to click the loopin toolbar icon on that tab and switch on **This tab**. You cannot share a tab yourself here.
3. Then `loopin tabs` and `loopin select <shareId>` as above.

Extension access is `activeTab`: same-origin navigation keeps it, but a cross-origin jump (including SSO redirects) pauses it with `ACTIVE_TAB_REQUIRED`. Ask the user to click the loopin icon on the tab once to resume. The page overlay has a **Stop** button: after the user presses it, commands fail with `TAB_NOT_FOUND`. Treat that as the user taking the tab back.

## Working in a tab

- `loopin --help` lists every command. Read with `snapshot` (`--interactive` to trim it) and act on its `[ref=eN]` refs; refs go stale after the page changes, so take a fresh snapshot.
- Give every action an `--element "<label>"` the user can read: it shows next to the cursor on their screen ("Generate token", not "e14").
- To see how something looks, `loopin screenshot --ref <ref> --out <file>` captures just that element; without `--ref` it captures the viewport.
- Let the user complete passkeys, 2FA and payment confirmations themselves; wait with `loopin wait --text ...`.
- When the task is done, `loopin done "<short summary>"`. The page shows a green check so the user knows they can take over.

## When something is missing

Run these checks only when a step above fails:

- **Not signed in** (`loopin status` says so, or commands fail on auth): `loopin login`, then tell the user to confirm the code and fingerprint on Bouncer and approve.
- **`open -b` can't find the app:** Loopin.app isn't installed or has never been opened. Ask the user to install and open it, or offer the Chrome extension.
- **`loopin tabs` shows no Loopin browser:** the app is signed out. Ask the user to click the loopin toolbar button in Loopin and **Sign in**.

When the user states a lasting preference ("always use Chrome for loopin"), save it to memory and follow it from then on.
