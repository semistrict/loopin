import { describe, expect, it } from "vitest";
import {
  BADGE_COLORS,
  RECENT_ACTIVITY_WINDOW_MS,
  classifyCommand,
  getGlobalVisualState,
  getTabVisualState,
  nextActivityExpiryDelayMs,
  recordCommandActivity,
  type InFlightActivity,
} from "../src/activity";
import type { LocalAttachedTab } from "../src/storage";

const BASE_TIME = 1_700_000_000_000;

function makeTab(overrides: Partial<LocalAttachedTab> = {}): LocalAttachedTab {
  return {
    tabId: 10,
    windowId: 1,
    url: "https://github.com/settings/tokens",
    title: "Personal Access Tokens",
    activeTabGranted: true,
    ...overrides,
  };
}

describe("activity classification and toolbar state", () => {
  it("classifies read-only commands as query and action/navigation commands as mutation", () => {
    expect(classifyCommand({ type: "browser_snapshot" })).toEqual({
      kind: "query",
      label: "Reading page",
    });
    expect(classifyCommand({ type: "browser_take_screenshot" }).kind).toBe("query");
    expect(classifyCommand({ type: "browser_wait_for", time: 1 }).kind).toBe("query");
    expect(classifyCommand({ type: "browser_hover", element: "Menu", ref: "e1" })).toEqual({
      kind: "query",
      label: 'Hovering "Menu"',
    });

    expect(classifyCommand({ type: "browser_click", element: "Generate token", ref: "e2" })).toEqual({
      kind: "mutation",
      label: 'Clicking "Generate token"',
    });
    expect(
      classifyCommand({ type: "browser_type", element: "Note", ref: "e3", text: "hi" }).kind,
    ).toBe("mutation");
    expect(
      classifyCommand({ type: "browser_navigate", url: "https://github.com/settings" }).kind,
    ).toBe("mutation");
    expect(classifyCommand({ type: "browser_evaluate", function: "() => 1" }).kind).toBe("mutation");
  });

  it("shows blue QRY for active/recent queries and violet ACT/MUT for active/recent mutations", () => {
    const idleTab = makeTab();
    expect(getTabVisualState(idleTab, "connected", undefined, BASE_TIME)).toMatchObject({
      mode: "idle",
      badgeText: "ON",
      badgeColor: BADGE_COLORS.idle,
      dot: null,
    });

    const inFlightQuery: InFlightActivity = {
      count: 1,
      kind: "query",
      label: "Reading page",
      startedAt: BASE_TIME,
    };
    expect(getTabVisualState(idleTab, "connected", inFlightQuery, BASE_TIME)).toMatchObject({
      mode: "active-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      dot: { pulse: true },
    });

    const inFlightMutation: InFlightActivity = {
      count: 1,
      kind: "mutation",
      label: 'Clicking "Save"',
      startedAt: BASE_TIME,
    };
    expect(getTabVisualState(idleTab, "connected", inFlightMutation, BASE_TIME)).toMatchObject({
      mode: "active-mutation",
      badgeText: "ACT",
      badgeColor: BADGE_COLORS.mutation,
      dot: { pulse: true },
    });

    // Recent query shows blue QRY within 3 minutes and reverts to ON after expiry
    const queriedTab = makeTab({
      activity: recordCommandActivity(undefined, "query", "Reading page", BASE_TIME),
    });
    expect(getTabVisualState(queriedTab, "connected", undefined, BASE_TIME + 30_000)).toMatchObject({
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      dot: { pulse: false },
    });
    expect(
      getTabVisualState(queriedTab, "connected", undefined, BASE_TIME + RECENT_ACTIVITY_WINDOW_MS),
    ).toMatchObject({
      mode: "idle",
      badgeText: "ON",
      badgeColor: BADGE_COLORS.idle,
      dot: null,
    });

    // A follow-up snapshot after a mutation still shows violet MUT during the 3-minute window
    let activity = recordCommandActivity(undefined, "mutation", 'Clicking "Save"', BASE_TIME);
    activity = recordCommandActivity(activity, "query", "Reading page", BASE_TIME + 5_000);
    const mutatedTab = makeTab({ activity });
    expect(getTabVisualState(mutatedTab, "connected", undefined, BASE_TIME + 20_000)).toMatchObject({
      mode: "recent-mutation",
      badgeText: "MUT",
      badgeColor: BADGE_COLORS.mutation,
      dot: { pulse: false },
    });
    // Once the mutation ages out, the newer query still shows blue QRY until it also expires
    expect(
      getTabVisualState(mutatedTab, "connected", undefined, BASE_TIME + RECENT_ACTIVITY_WINDOW_MS + 1_000),
    ).toMatchObject({
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
    });
  });

  it("prioritizes paused > active > recent mutation > recent query > idle in the global badge", () => {
    const empty = new Map<number, InFlightActivity>();
    const tab1 = makeTab({
      tabId: 1,
      activity: recordCommandActivity(undefined, "query", "Reading page", BASE_TIME),
    });
    const tab2 = makeTab({
      tabId: 2,
      activity: recordCommandActivity(undefined, "mutation", 'Clicking "Generate"', BASE_TIME + 1_000),
    });

    expect(getGlobalVisualState([tab1, tab2], "connected", empty, BASE_TIME + 10_000)).toMatchObject({
      mode: "recent-mutation",
      badgeText: "MUT",
      badgeColor: BADGE_COLORS.mutation,
    });

    const paused = makeTab({ tabId: 3, activeTabGranted: false });
    expect(
      getGlobalVisualState([tab1, tab2, paused], "connected", empty, BASE_TIME + 10_000),
    ).toMatchObject({
      mode: "paused",
      badgeText: "!",
      badgeColor: BADGE_COLORS.paused,
    });

    expect(nextActivityExpiryDelayMs([tab1, tab2], BASE_TIME + 10_000)).toBe(
      RECENT_ACTIVITY_WINDOW_MS - 10_000,
    );
  });
});
