import type { TabCommand } from "@loopin/protocol";
import type { LocalAttachedTab } from "./storage";

export type ActivityKind = "query" | "mutation";

export interface TabActivity {
  lastQueryAt?: number;
  lastMutationAt?: number;
  lastCommandAt?: number;
  lastCommandKind?: ActivityKind;
  lastCommandLabel?: string;
}

export interface InFlightActivity {
  count: number;
  kind: ActivityKind;
  label: string;
  startedAt: number;
}

export type BadgeConnectionStatus = "disconnected" | "connecting" | "connected";

export type VisualActivityMode =
  | "paused"
  | "connecting"
  | "active-mutation"
  | "active-query"
  | "recent-mutation"
  | "recent-query"
  | "idle";

export interface IconDotSpec {
  color: string;
  ringColor?: string;
  pulse: boolean;
}

export interface ToolbarVisualState {
  mode: VisualActivityMode;
  badgeText: string;
  badgeColor: string;
  title: string;
  dot: IconDotSpec | null;
}

/** Keep recent query/mutation indicators visible in the toolbar and top pill for 3 minutes. */
export const RECENT_ACTIVITY_WINDOW_MS = 3 * 60 * 1000;

export const BADGE_COLORS = {
  idle: "#16a34a",
  paused: "#d97706",
  connecting: "#64748b",
  query: "#2563eb",
  mutation: "#7c3aed",
} as const;

function truncateLabel(value: string, maxLen = 28): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function classifyCommand(command: TabCommand): { kind: ActivityKind; label: string } {
  switch (command.type) {
    case "browser_snapshot":
      return { kind: "query", label: "Reading page" };
    case "browser_take_screenshot":
      return { kind: "query", label: "Taking screenshot" };
    case "browser_wait_for":
      if (command.text) return { kind: "query", label: `Waiting for "${truncateLabel(command.text, 20)}"` };
      if (command.textGone) return { kind: "query", label: "Waiting for text to clear" };
      return { kind: "query", label: "Waiting" };
    case "browser_hover":
      return { kind: "query", label: `Hovering "${truncateLabel(command.element, 20)}"` };
    case "browser_click":
      return {
        kind: "mutation",
        label: `${command.doubleClick ? "Double-clicking" : "Clicking"} "${truncateLabel(command.element, 20)}"`,
      };
    case "browser_type":
      return { kind: "mutation", label: `Typing in "${truncateLabel(command.element, 20)}"` };
    case "browser_select_option":
      return { kind: "mutation", label: `Selecting in "${truncateLabel(command.element, 20)}"` };
    case "browser_drag":
      return { kind: "mutation", label: `Dragging "${truncateLabel(command.startElement, 20)}"` };
    case "browser_press_key":
      return { kind: "mutation", label: `Pressing ${truncateLabel(command.key, 16)}` };
    case "browser_navigate":
      return { kind: "mutation", label: "Navigating" };
    case "browser_navigate_back":
      return { kind: "mutation", label: "Going back" };
    case "browser_navigate_forward":
      return { kind: "mutation", label: "Going forward" };
    case "browser_evaluate":
      return {
        kind: "mutation",
        label: command.element ? `Evaluating "${truncateLabel(command.element, 20)}"` : "Running script",
      };
  }
}

export function recordCommandActivity(
  prev: TabActivity | undefined,
  kind: ActivityKind,
  label: string,
  now: number,
): TabActivity {
  return {
    lastQueryAt: kind === "query" ? now : prev?.lastQueryAt,
    lastMutationAt: kind === "mutation" ? now : prev?.lastMutationAt,
    lastCommandAt: now,
    lastCommandKind: kind,
    lastCommandLabel: label,
  };
}

export function formatRelativeAge(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1_000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}

export function getRecentActivityKind(
  activity: TabActivity | undefined,
  now: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): { kind: ActivityKind; at: number } | null {
  if (!activity) return null;
  const recentMutation =
    activity.lastMutationAt !== undefined && now - activity.lastMutationAt < windowMs
      ? activity.lastMutationAt
      : null;
  if (recentMutation !== null) {
    return { kind: "mutation", at: recentMutation };
  }
  const recentQuery =
    activity.lastQueryAt !== undefined && now - activity.lastQueryAt < windowMs
      ? activity.lastQueryAt
      : null;
  if (recentQuery !== null) {
    return { kind: "query", at: recentQuery };
  }
  return null;
}

export function getTabVisualState(
  tab: LocalAttachedTab,
  wsStatus: BadgeConnectionStatus,
  inFlight: InFlightActivity | undefined,
  now: number,
): ToolbarVisualState {
  if (!tab.activeTabGranted) {
    return {
      mode: "paused",
      badgeText: "!",
      badgeColor: BADGE_COLORS.paused,
      title: "loopin — Access paused after switching sites (click to resume)",
      dot: null,
    };
  }

  if (wsStatus !== "connected") {
    return {
      mode: "connecting",
      badgeText: "...",
      badgeColor: BADGE_COLORS.connecting,
      title: "loopin — Reconnecting to service…",
      dot: null,
    };
  }

  if (inFlight && inFlight.count > 0) {
    if (inFlight.kind === "mutation") {
      return {
        mode: "active-mutation",
        badgeText: "ACT",
        badgeColor: BADGE_COLORS.mutation,
        title: `loopin — Agent acting: ${inFlight.label}`,
        dot: { color: "#a855f7", ringColor: "#e9d5ff", pulse: true },
      };
    }
    return {
      mode: "active-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      title: `loopin — Agent querying: ${inFlight.label}`,
      dot: { color: "#3b82f6", ringColor: "#bfdbfe", pulse: true },
    };
  }

  const recent = getRecentActivityKind(tab.activity, now);
  if (recent) {
    const ago = formatRelativeAge(now - recent.at);
    const detail = tab.activity?.lastCommandLabel ? ` · ${tab.activity.lastCommandLabel}` : "";
    if (recent.kind === "mutation") {
      return {
        mode: "recent-mutation",
        badgeText: "MUT",
        badgeColor: BADGE_COLORS.mutation,
        title: `loopin — Agent mutated tab (${ago}${detail})`,
        dot: { color: "#8b5cf6", pulse: false },
      };
    }
    return {
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      title: `loopin — Agent queried tab (${ago}${detail})`,
      dot: { color: "#3b82f6", pulse: false },
    };
  }

  return {
    mode: "idle",
    badgeText: "ON",
    badgeColor: BADGE_COLORS.idle,
    title: "loopin — Tab shared with agent (idle)",
    dot: null,
  };
}

export function getGlobalVisualState(
  tabs: LocalAttachedTab[],
  wsStatus: BadgeConnectionStatus,
  inFlightByTab: ReadonlyMap<number, InFlightActivity>,
  now: number,
): ToolbarVisualState | null {
  if (tabs.length === 0) return null;

  if (tabs.some((t) => !t.activeTabGranted)) {
    return {
      mode: "paused",
      badgeText: "!",
      badgeColor: BADGE_COLORS.paused,
      title: "loopin — A shared tab needs a click to resume access",
      dot: null,
    };
  }

  if (wsStatus !== "connected") {
    return {
      mode: "connecting",
      badgeText: "...",
      badgeColor: BADGE_COLORS.connecting,
      title: "loopin — Reconnecting to service…",
      dot: null,
    };
  }

  let activeMutation: InFlightActivity | undefined;
  let activeQuery: InFlightActivity | undefined;
  let latestMutationAt: number | null = null;
  let latestQueryAt: number | null = null;

  for (const tab of tabs) {
    const inFlight = inFlightByTab.get(tab.tabId);
    if (inFlight && inFlight.count > 0) {
      if (inFlight.kind === "mutation") activeMutation = inFlight;
      else activeQuery = inFlight;
    }
    const recent = getRecentActivityKind(tab.activity, now);
    if (recent?.kind === "mutation") {
      latestMutationAt = Math.max(latestMutationAt ?? 0, recent.at);
    } else if (recent?.kind === "query") {
      latestQueryAt = Math.max(latestQueryAt ?? 0, recent.at);
    }
  }

  if (activeMutation) {
    return {
      mode: "active-mutation",
      badgeText: "ACT",
      badgeColor: BADGE_COLORS.mutation,
      title: `loopin — Agent acting: ${activeMutation.label}`,
      dot: { color: "#a855f7", ringColor: "#e9d5ff", pulse: true },
    };
  }

  if (activeQuery) {
    return {
      mode: "active-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      title: `loopin — Agent querying: ${activeQuery.label}`,
      dot: { color: "#3b82f6", ringColor: "#bfdbfe", pulse: true },
    };
  }

  if (latestMutationAt !== null) {
    return {
      mode: "recent-mutation",
      badgeText: "MUT",
      badgeColor: BADGE_COLORS.mutation,
      title: `loopin — Agent mutated a shared tab (${formatRelativeAge(now - latestMutationAt)})`,
      dot: { color: "#8b5cf6", pulse: false },
    };
  }

  if (latestQueryAt !== null) {
    return {
      mode: "recent-query",
      badgeText: "QRY",
      badgeColor: BADGE_COLORS.query,
      title: `loopin — Agent queried a shared tab (${formatRelativeAge(now - latestQueryAt)})`,
      dot: { color: "#3b82f6", pulse: false },
    };
  }

  return {
    mode: "idle",
    badgeText: tabs.length > 1 ? String(tabs.length) : "ON",
    badgeColor: BADGE_COLORS.idle,
    title:
      tabs.length > 1
        ? `loopin — ${tabs.length} tabs shared (idle)`
        : "loopin — 1 tab shared (idle)",
    dot: null,
  };
}

/**
 * Returns milliseconds until the earliest recent-activity window expires (or null if none are active).
 */
export function nextActivityExpiryDelayMs(
  tabs: LocalAttachedTab[],
  now: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): number | null {
  let earliestRemaining: number | null = null;
  for (const tab of tabs) {
    for (const ts of [tab.activity?.lastMutationAt, tab.activity?.lastQueryAt]) {
      if (ts === undefined) continue;
      const remaining = ts + windowMs - now;
      if (remaining > 0 && (earliestRemaining === null || remaining < earliestRemaining)) {
        earliestRemaining = remaining;
      }
    }
  }
  return earliestRemaining;
}
