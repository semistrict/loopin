export type IndicatorKind = "query" | "mutation";

export interface PageIndicator {
  pointAt(
    el: Element,
    opts: {
      kind: IndicatorKind;
      label: string;
      ripple?: "single" | "double";
      glideMs?: number;
      keepActive?: boolean;
    },
  ): Promise<void>;
  dragBetween(startEl: Element, endEl: Element, label: string): Promise<void>;
  showActivity(opts: { kind: IndicatorKind; label: string; keepActive?: boolean }): void;
  finishActivity(): void;
  syncRecent(state: { kind: IndicatorKind; at: number; label?: string }): void;
  setHidden(hidden: boolean): void;
  destroy(): void;
}

export const STOP_EVENT_NAME = "__loopin_user_stop__";

const HOST_ATTR = "data-loopin-overlay";
const RECENT_WINDOW_MS = 3 * 60 * 1000;
const CURSOR_LINGER_MS = 10_000;
const CURSOR_WIGGLE_MS = 4_500;
const HIGHLIGHT_MS = 1_100;
const GLOW_SETTLE_MS = 950;
const AGE_REFRESH_MS = 15_000;

const STYLES = `
:host {
  all: initial;
  --accent-query: #2563eb;
  --glow-query: rgba(37, 99, 235, 0.24);
  --tint-query: rgba(37, 99, 235, 0.11);
  --accent-mutation: #7c3aed;
  --glow-mutation: rgba(124, 58, 237, 0.28);
  --tint-mutation: rgba(124, 58, 237, 0.13);
  --accent: var(--accent-query);
  --glow: var(--glow-query);
  --tint: var(--tint-query);
}

.root {
  position: fixed;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
}

.root[data-hidden="true"] {
  visibility: hidden !important;
}

.root[data-kind="query"] {
  --accent: var(--accent-query);
  --glow: var(--glow-query);
  --tint: var(--tint-query);
}

.root[data-kind="mutation"] {
  --accent: var(--accent-mutation);
  --glow: var(--glow-mutation);
  --tint: var(--tint-mutation);
}

.edge-glow {
  position: fixed;
  inset: 0;
  box-shadow: inset 0 0 0 2.5px var(--accent), inset 0 0 24px var(--glow);
  opacity: 0;
  transition: opacity 280ms ease;
}

.edge-glow[data-visible="true"] {
  opacity: 1;
  animation: loopin-edge-pulse 2.2s ease-in-out infinite;
}

.top-bar {
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translate(-50%, -14px);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(420px, calc(100vw - 24px));
  height: 30px;
  padding: 0 6px 0 11px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.90);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1;
  box-shadow:
    0 6px 20px rgba(15, 23, 42, 0.28),
    0 0 0 1px rgba(255, 255, 255, 0.14),
    0 0 14px var(--bar-glow, var(--glow));
  backdrop-filter: blur(10px);
  opacity: 0;
  pointer-events: none;
  transition:
    opacity 220ms ease,
    transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
    box-shadow 220ms ease;
}

.top-bar[data-bar-kind="query"] {
  --bar-accent: var(--accent-query);
  --bar-glow: var(--glow-query);
}

.top-bar[data-bar-kind="mutation"] {
  --bar-accent: var(--accent-mutation);
  --bar-glow: var(--glow-mutation);
}

.top-bar[data-visible="true"] {
  opacity: 1;
  transform: translate(-50%, 0);
}

.bar-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--bar-accent, var(--accent));
  box-shadow: 0 0 0 2.5px var(--bar-glow, var(--glow));
}

.top-bar[data-active="true"] .bar-dot {
  animation: loopin-dot-pulse 950ms ease-in-out infinite;
}

.bar-brand {
  font-weight: 650;
  letter-spacing: -0.015em;
  color: #ffffff;
  flex: none;
}

.bar-sep {
  color: rgba(248, 250, 252, 0.35);
  flex: none;
}

.bar-status {
  color: rgba(248, 250, 252, 0.88);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.bar-stop {
  pointer-events: auto;
  cursor: pointer;
  flex: none;
  margin-left: 2px;
  height: 20px;
  padding: 0 9px;
  border: 0;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
  letter-spacing: -0.01em;
  transition: background-color 120ms ease, transform 100ms ease;
}

.bar-stop:hover {
  background: #ef4444;
}

.bar-stop:active {
  transform: scale(0.95);
}

.bar-stop:focus-visible {
  outline: 2px solid #ffffff;
  outline-offset: 1px;
}

.target-box {
  position: fixed;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  border-radius: 6px;
  border: 2px solid var(--accent);
  background: var(--tint);
  box-shadow: 0 0 0 3px var(--glow);
  opacity: 0;
  transition:
    opacity 180ms ease,
    transform 180ms cubic-bezier(0.22, 1, 0.36, 1),
    width 180ms cubic-bezier(0.22, 1, 0.36, 1),
    height 180ms cubic-bezier(0.22, 1, 0.36, 1);
  will-change: transform, width, height, opacity;
}

.target-box[data-visible="true"] {
  opacity: 1;
}

.cursor-wrap {
  position: fixed;
  left: 0;
  top: 0;
  opacity: 0;
  transition: opacity 260ms ease;
  will-change: transform, opacity;
}

.cursor-wrap[data-visible="true"] {
  opacity: 1;
}

.pointer-bob {
  display: inline-block;
  transform-origin: 3px 3px;
}

.cursor-wrap[data-wiggling="true"] .pointer-bob {
  animation: loopin-wiggle 680ms ease-in-out infinite;
}

.cursor-wrap[data-clicking="true"] .pointer-svg {
  transform: scale(0.84);
}

.pointer-svg {
  display: block;
  width: 24px;
  height: 24px;
  transform-origin: 4px 3px;
  transition: transform 110ms ease;
  filter: drop-shadow(0 2px 5px rgba(15, 23, 42, 0.34));
}

.pointer-path {
  fill: var(--accent);
  stroke: #ffffff;
  stroke-width: 1.75;
  stroke-linejoin: round;
  transition: fill 160ms ease;
}

.pill {
  position: absolute;
  left: 18px;
  top: 17px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  padding: 4px 9px 4px 7px;
  border-radius: 999px;
  background: var(--accent);
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.25);
  transition: background-color 160ms ease;
}

.cursor-wrap[data-flip-x="true"] .pill {
  left: auto;
  right: 12px;
}

.cursor-wrap[data-flip-y="true"] .pill {
  top: auto;
  bottom: 18px;
}

.pill-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.92);
}

.cursor-wrap[data-wiggling="true"] .pill-dot {
  animation: loopin-dot-pulse 900ms ease-in-out infinite;
}

.pill-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.ripple {
  position: fixed;
  left: 0;
  top: 0;
  width: 14px;
  height: 14px;
  margin-left: -7px;
  margin-top: -7px;
  border-radius: 50%;
  border: 2px solid var(--accent);
  background: var(--tint);
  animation: loopin-ripple 540ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

@keyframes loopin-wiggle {
  0%, 100% {
    transform: rotate(-6deg) translate(0px, 0px);
  }
  33% {
    transform: rotate(7deg) translate(2px, -2px);
  }
  66% {
    transform: rotate(-3deg) translate(-1.5px, 1.5px);
  }
}

@keyframes loopin-edge-pulse {
  0%, 100% {
    opacity: 0.95;
  }
  50% {
    opacity: 0.55;
  }
}

@keyframes loopin-dot-pulse {
  0%, 100% {
    transform: scale(1);
    opacity: 1;
  }
  50% {
    transform: scale(1.38);
    opacity: 0.65;
  }
}

@keyframes loopin-ripple {
  0% {
    transform: translate3d(var(--rx), var(--ry), 0) scale(0.45);
    opacity: 0.95;
  }
  100% {
    transform: translate3d(var(--rx), var(--ry), 0) scale(2.9);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .cursor-wrap,
  .target-box,
  .edge-glow,
  .top-bar {
    transition-duration: 1ms;
  }
  .edge-glow[data-visible="true"],
  .top-bar[data-active="true"] .bar-dot,
  .cursor-wrap[data-wiggling="true"] .pointer-bob,
  .cursor-wrap[data-wiggling="true"] .pill-dot {
    animation: none;
  }
}
`;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  } catch {
    return false;
  }
}

function formatAge(ageMs: number): string {
  const sec = Math.max(0, Math.floor(ageMs / 1_000));
  if (sec < 10) return "just now";
  if (sec < 60) return `${sec}s ago`;
  return `${Math.floor(sec / 60)}m ago`;
}

function defaultIdlePosition(): { x: number; y: number } {
  const vw = Math.max(320, window.innerWidth || 1024);
  return { x: Math.max(48, vw - 175), y: 68 };
}

function elementCenter(el: Element): { x: number; y: number; rect: DOMRect } | null {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const vw = Math.max(1, window.innerWidth || 1024);
  const vh = Math.max(1, window.innerHeight || 768);
  const x = clamp(rect.left + rect.width / 2, 8, vw - 8);
  const y = clamp(rect.top + rect.height / 2, 8, vh - 8);
  return { x, y, rect };
}

export function createPageIndicator(onStop?: () => void): PageIndicator {
  let host: HTMLDivElement | null = null;
  let root: HTMLDivElement | null = null;
  let edgeGlow: HTMLDivElement | null = null;
  let topBar: HTMLDivElement | null = null;
  let barStatus: HTMLSpanElement | null = null;
  let targetBox: HTMLDivElement | null = null;
  let cursorWrap: HTMLDivElement | null = null;
  let pillText: HTMLSpanElement | null = null;

  let pos: { x: number; y: number } | null = null;
  let activeHold = false;
  let activeLabel: string | null = null;
  let activeKind: IndicatorKind = "query";
  let lastMutationAt: number | null = null;
  let lastQueryAt: number | null = null;
  let lastActionLabel: string | null = null;

  let glideRaf: number | null = null;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;
  let wiggleTimer: ReturnType<typeof setTimeout> | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let glowTimer: ReturnType<typeof setTimeout> | null = null;
  let barTimer: ReturnType<typeof setInterval> | null = null;

  const ensureMounted = (): boolean => {
    if (typeof document === "undefined" || !document.documentElement) return false;
    if (host && host.isConnected && root) return true;

    for (const stale of Array.from(document.documentElement.children)) {
      if (stale.hasAttribute(HOST_ATTR)) {
        stale.remove();
      }
    }

    host = document.createElement("div");
    host.setAttribute(HOST_ATTR, "");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
      "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;";

    const shadow = host.attachShadow({ mode: "closed" });
    const styleEl = document.createElement("style");
    styleEl.textContent = STYLES;

    root = document.createElement("div");
    root.className = "root";
    root.dataset.kind = "query";

    edgeGlow = document.createElement("div");
    edgeGlow.className = "edge-glow";

    topBar = document.createElement("div");
    topBar.className = "top-bar";
    topBar.dataset.barKind = "query";
    const barDot = document.createElement("span");
    barDot.className = "bar-dot";
    const barBrand = document.createElement("span");
    barBrand.className = "bar-brand";
    barBrand.textContent = "loopin";
    const barSep = document.createElement("span");
    barSep.className = "bar-sep";
    barSep.textContent = "·";
    barStatus = document.createElement("span");
    barStatus.className = "bar-status";
    const barStop = document.createElement("button");
    barStop.type = "button";
    barStop.className = "bar-stop";
    barStop.textContent = "Stop";
    barStop.title = "Stop sharing this tab with your agent";
    barStop.addEventListener("click", (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      api.destroy();
      onStop?.();
      window.dispatchEvent(new CustomEvent(STOP_EVENT_NAME));
    });
    topBar.append(barDot, barBrand, barSep, barStatus, barStop);

    targetBox = document.createElement("div");
    targetBox.className = "target-box";

    cursorWrap = document.createElement("div");
    cursorWrap.className = "cursor-wrap";

    const pointerBob = document.createElement("div");
    pointerBob.className = "pointer-bob";

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "pointer-svg");
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("class", "pointer-path");
    path.setAttribute("d", "M4 3L19 11.2L11.8 13.1L8.4 20L4 3Z");
    svg.appendChild(path);
    pointerBob.appendChild(svg);

    const pill = document.createElement("div");
    pill.className = "pill";
    const dot = document.createElement("span");
    dot.className = "pill-dot";
    pillText = document.createElement("span");
    pillText.className = "pill-text";
    pill.append(dot, pillText);

    cursorWrap.append(pointerBob, pill);
    root.append(edgeGlow, targetBox, cursorWrap, topBar);
    shadow.append(styleEl, root);
    document.documentElement.appendChild(host);
    return true;
  };

  const applyCursorPosition = (x: number, y: number) => {
    if (!cursorWrap) return;
    const vw = Math.max(320, window.innerWidth || 1024);
    const vh = Math.max(240, window.innerHeight || 768);
    cursorWrap.dataset.flipX = x > vw - 210 ? "true" : "false";
    cursorWrap.dataset.flipY = y > vh - 70 ? "true" : "false";
    cursorWrap.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  };

  const cancelGlide = () => {
    if (glideRaf !== null) {
      cancelAnimationFrame(glideRaf);
      glideRaf = null;
    }
  };

  const glideTo = (targetX: number, targetY: number, durationMs: number): Promise<void> => {
    cancelGlide();
    const start = pos;
    pos = { x: targetX, y: targetY };

    if (!start || durationMs <= 0 || prefersReducedMotion()) {
      applyCursorPosition(targetX, targetY);
      return Promise.resolve();
    }

    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) {
      applyCursorPosition(targetX, targetY);
      return Promise.resolve();
    }

    // Gentle perpendicular curve offset so the cursor arcs organically across the page.
    const arcOffset = clamp(dist * 0.12, 8, 42) * (dx >= 0 ? -1 : 1);
    const ctrlX = (start.x + targetX) / 2 - (dy / dist) * arcOffset;
    const ctrlY = (start.y + targetY) / 2 + (dx / dist) * arcOffset;

    return new Promise((resolve) => {
      const t0 = performance.now();
      const step = (now: number) => {
        const raw = Math.min(1, (now - t0) / durationMs);
        const t = 1 - (1 - raw) ** 3;
        const u = 1 - t;
        const x = u * u * start.x + 2 * u * t * ctrlX + t * t * targetX;
        const y = u * u * start.y + 2 * u * t * ctrlY + t * t * targetY;
        applyCursorPosition(x, y);
        if (raw < 1) {
          glideRaf = requestAnimationFrame(step);
        } else {
          glideRaf = null;
          resolve();
        }
      };
      glideRaf = requestAnimationFrame(step);
    });
  };

  const updateTopBar = () => {
    if (!topBar || !barStatus) return;
    const now = Date.now();

    if (activeHold && activeLabel) {
      topBar.dataset.barKind = activeKind;
      topBar.dataset.active = "true";
      topBar.dataset.visible = "true";
      barStatus.textContent = activeLabel;
      return;
    }

    const hasRecentMutation =
      lastMutationAt !== null && now - lastMutationAt < RECENT_WINDOW_MS;
    const hasRecentQuery =
      lastQueryAt !== null && now - lastQueryAt < RECENT_WINDOW_MS;

    if (hasRecentMutation && lastMutationAt !== null) {
      topBar.dataset.barKind = "mutation";
      topBar.dataset.active = now - lastMutationAt < 3_000 ? "true" : "false";
      topBar.dataset.visible = "true";
      const age = formatAge(now - lastMutationAt);
      barStatus.textContent =
        age === "just now" && lastActionLabel
          ? lastActionLabel
          : `Mutated ${age}`;
      return;
    }

    if (hasRecentQuery && lastQueryAt !== null) {
      topBar.dataset.barKind = "query";
      topBar.dataset.active = now - lastQueryAt < 3_000 ? "true" : "false";
      topBar.dataset.visible = "true";
      const age = formatAge(now - lastQueryAt);
      barStatus.textContent =
        age === "just now" && lastActionLabel
          ? lastActionLabel
          : `Queried ${age}`;
      return;
    }

    topBar.dataset.active = "false";
    topBar.dataset.visible = "false";
    if (barTimer !== null) {
      clearInterval(barTimer);
      barTimer = null;
    }
  };

  const ensureBarTicker = () => {
    if (barTimer !== null) return;
    barTimer = setInterval(updateTopBar, AGE_REFRESH_MS);
  };

  const clearActionTimers = () => {
    if (fadeTimer !== null) {
      clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    if (wiggleTimer !== null) {
      clearTimeout(wiggleTimer);
      wiggleTimer = null;
    }
    if (glowTimer !== null) {
      clearTimeout(glowTimer);
      glowTimer = null;
    }
  };

  const scheduleSettle = () => {
    clearActionTimers();
    if (activeHold) return;
    glowTimer = setTimeout(() => {
      glowTimer = null;
      if (edgeGlow && !activeHold) edgeGlow.dataset.visible = "false";
    }, GLOW_SETTLE_MS);
    wiggleTimer = setTimeout(() => {
      wiggleTimer = null;
      if (cursorWrap && !activeHold) cursorWrap.dataset.wiggling = "false";
    }, CURSOR_WIGGLE_MS);
    fadeTimer = setTimeout(() => {
      fadeTimer = null;
      if (cursorWrap && !activeHold) cursorWrap.dataset.visible = "false";
    }, CURSOR_LINGER_MS);
  };

  const recordTimestamp = (kind: IndicatorKind, label: string, at = Date.now()) => {
    if (kind === "mutation") lastMutationAt = at;
    else lastQueryAt = at;
    lastActionLabel = label;
    ensureBarTicker();
  };

  const activateCursorVisual = (kind: IndicatorKind, label: string, keepActive: boolean) => {
    if (!root || !cursorWrap || !edgeGlow || !pillText) return;
    activeKind = kind;
    activeHold = keepActive;
    activeLabel = keepActive ? label : null;
    recordTimestamp(kind, label);

    root.dataset.kind = kind;
    pillText.textContent = label;
    cursorWrap.dataset.visible = "true";
    cursorWrap.dataset.wiggling = "true";
    edgeGlow.dataset.visible = "true";
    updateTopBar();

    if (keepActive) {
      clearActionTimers();
    } else {
      scheduleSettle();
    }
  };

  const highlightRect = (rect: DOMRect) => {
    if (!targetBox) return;
    const pad = 3;
    targetBox.style.transform = `translate3d(${Math.round(rect.left - pad)}px, ${Math.round(rect.top - pad)}px, 0)`;
    targetBox.style.width = `${Math.round(Math.max(8, rect.width + pad * 2))}px`;
    targetBox.style.height = `${Math.round(Math.max(8, rect.height + pad * 2))}px`;
    targetBox.dataset.visible = "true";

    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (targetBox) targetBox.dataset.visible = "false";
    }, HIGHLIGHT_MS);
  };

  const spawnRipple = (x: number, y: number) => {
    if (!root) return;
    if (cursorWrap) {
      cursorWrap.dataset.clicking = "true";
      setTimeout(() => {
        if (cursorWrap) cursorWrap.dataset.clicking = "false";
      }, 150);
    }
    const ripple = document.createElement("div");
    ripple.className = "ripple";
    ripple.style.setProperty("--rx", `${Math.round(x)}px`);
    ripple.style.setProperty("--ry", `${Math.round(y)}px`);
    root.appendChild(ripple);
    const cleanup = () => ripple.remove();
    ripple.addEventListener("animationend", cleanup, { once: true });
    setTimeout(cleanup, 700);
  };

  const api: PageIndicator = {
    async pointAt(el, opts) {
      if (!ensureMounted()) return;
      const center = elementCenter(el);
      if (!center) {
        api.showActivity({ kind: opts.kind, label: opts.label, keepActive: opts.keepActive });
        return;
      }
      activateCursorVisual(opts.kind, opts.label, opts.keepActive ?? false);
      highlightRect(center.rect);
      await glideTo(center.x, center.y, opts.glideMs ?? 175);
      if (opts.ripple === "single") {
        spawnRipple(center.x, center.y);
      } else if (opts.ripple === "double") {
        spawnRipple(center.x, center.y);
        setTimeout(() => spawnRipple(center.x, center.y), 140);
      }
    },

    async dragBetween(startEl, endEl, label) {
      if (!ensureMounted()) return;
      const start = elementCenter(startEl);
      if (start) {
        activateCursorVisual("mutation", label, true);
        highlightRect(start.rect);
        await glideTo(start.x, start.y, 160);
      }
      const end = elementCenter(endEl);
      if (end) {
        highlightRect(end.rect);
        await glideTo(end.x, end.y, 210);
        spawnRipple(end.x, end.y);
      }
      api.finishActivity();
    },

    showActivity(opts) {
      if (!ensureMounted()) return;
      const target = pos ?? defaultIdlePosition();
      activateCursorVisual(opts.kind, opts.label, opts.keepActive ?? false);
      applyCursorPosition(target.x, target.y);
      pos = target;
    },

    finishActivity() {
      activeHold = false;
      activeLabel = null;
      updateTopBar();
      scheduleSettle();
    },

    syncRecent(state) {
      if (!ensureMounted()) return;
      if (Date.now() - state.at >= RECENT_WINDOW_MS) return;
      if (state.kind === "mutation") {
        lastMutationAt = Math.max(lastMutationAt ?? 0, state.at);
      } else {
        lastQueryAt = Math.max(lastQueryAt ?? 0, state.at);
      }
      if (state.label) lastActionLabel = state.label;
      ensureBarTicker();
      updateTopBar();
    },

    setHidden(hidden) {
      if (!root) return;
      root.dataset.hidden = hidden ? "true" : "false";
    },

    destroy() {
      cancelGlide();
      clearActionTimers();
      if (highlightTimer !== null) {
        clearTimeout(highlightTimer);
        highlightTimer = null;
      }
      if (barTimer !== null) {
        clearInterval(barTimer);
        barTimer = null;
      }
      activeHold = false;
      activeLabel = null;
      if (host) {
        host.remove();
        host = null;
      }
      root = null;
      edgeGlow = null;
      topBar = null;
      barStatus = null;
      targetBox = null;
      cursorWrap = null;
      pillText = null;
    },
  };

  return api;
}
