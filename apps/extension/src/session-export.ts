/**
 * Captures a Chrome tab's full authenticated session state (cookies including HttpOnly/CHIPS,
 * localStorage, sessionStorage, and IndexedDB with structured-clone fidelity) for E2EE handoff
 * to Browsish.
 *
 * Host permission is requested strictly per-site inside the user's click gesture via
 * `optional_host_permissions` and kept once granted so subsequent handoffs on the same site
 * don't re-prompt. Pending handoffs are staged in `chrome.storage.session` so approval survives
 * macOS Chrome dismissing the extension popup when showing the native permission sheet.
 */
import type { TabDescriptor } from "@loopin/browser-agent";
import {
  HANDOFF_PROTOCOL_VERSION,
  buildCookieOriginPattern,
  type EncodedStructuredValue,
  type SessionHandoffCookie,
  type SessionHandoffIdbDatabase,
  type SessionHandoffIdbIndex,
  type SessionHandoffIdbRecord,
  type SessionHandoffIdbStore,
  type SessionHandoffPayload,
  type SessionHandoffSameSite,
} from "@loopin/protocol";

/** Total serialized JSON budget for IndexedDB across all databases of an origin (16 MiB). */
export const DEFAULT_MAX_IDB_BYTES = 16 * 1024 * 1024;

/** Session-storage key for a handoff waiting on Chrome's native permission sheet. */
export const PENDING_HANDOFF_STORAGE_KEY = "loopin_pending_browsish_handoff";

/** Pending handoff expires after 2 minutes if the user dismisses or denies Chrome's prompt. */
const PENDING_HANDOFF_TTL_MS = 2 * 60_000;

export interface PendingBrowsishHandoff {
  handoffId: string;
  tab: TabDescriptor;
  pattern: string;
  siteDomain: string;
  stagedAt: number;
}

export interface PageStorageExportResult {
  localStorage: [string, string][];
  sessionStorage: [string, string][];
  indexedDb: SessionHandoffIdbDatabase[];
  warnings: string[];
}

/**
 * Runs inside the target tab's `MAIN` world via `chrome.scripting.executeScript`.
 * MUST remain completely self-contained (zero outer closures or imports).
 */
export async function exportPageStorageAndIdb(
  maxIdbBytes: number,
): Promise<PageStorageExportResult> {
  const TAG_KEY = "$__t";
  const warnings: string[] = [];

  const readWebStorage = (storage: Storage, label: string): [string, string][] => {
    try {
      const entries: [string, string][] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key === null) continue;
        const val = storage.getItem(key);
        if (val !== null) entries.push([key, val]);
      }
      return entries;
    } catch (err) {
      warnings.push(`Could not read ${label}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };

  const stdBase64Encode = (bytes: Uint8Array): string => {
    const chunks: string[] = [];
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      chunks.push(String.fromCharCode(...bytes.subarray(i, i + step)));
    }
    return btoa(chunks.join(""));
  };

  const encodeValue = async (
    value: unknown,
    path: string,
  ): Promise<EncodedStructuredValue> => {
    if (value === null) return null;
    if (value === undefined) return { [TAG_KEY]: "undef" };
    if (typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number") {
      if (Number.isNaN(value)) return { [TAG_KEY]: "num", v: "NaN" };
      if (value === Infinity) return { [TAG_KEY]: "num", v: "Inf" };
      if (value === -Infinity) return { [TAG_KEY]: "num", v: "-Inf" };
      if (Object.is(value, -0)) return { [TAG_KEY]: "num", v: "-0" };
      return value;
    }
    if (typeof value === "bigint") {
      return { [TAG_KEY]: "bigint", v: value.toString() };
    }
    if (value instanceof Date) {
      const ms = value.getTime();
      return { [TAG_KEY]: "date", v: Number.isNaN(ms) ? null : ms };
    }
    if (value instanceof RegExp) {
      return { [TAG_KEY]: "regexp", s: value.source, f: value.flags };
    }
    if (value instanceof ArrayBuffer) {
      return { [TAG_KEY]: "ab", b64: stdBase64Encode(new Uint8Array(value)) };
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return { [TAG_KEY]: "ta", ctor: value.constructor.name, b64: stdBase64Encode(bytes) };
    }
    if (typeof File !== "undefined" && value instanceof File) {
      const bytes = new Uint8Array(await value.arrayBuffer());
      return {
        [TAG_KEY]: "file",
        name: value.name,
        type: value.type,
        lastModified: value.lastModified,
        b64: stdBase64Encode(bytes),
      };
    }
    if (typeof Blob !== "undefined" && value instanceof Blob) {
      const bytes = new Uint8Array(await value.arrayBuffer());
      return { [TAG_KEY]: "blob", type: value.type, b64: stdBase64Encode(bytes) };
    }
    if (value instanceof Map) {
      const entries: EncodedStructuredValue[] = [];
      for (const [k, v] of value.entries()) {
        entries.push([await encodeValue(k, `${path}.key`), await encodeValue(v, `${path}.val`)]);
      }
      return { [TAG_KEY]: "map", entries };
    }
    if (value instanceof Set) {
      const values: EncodedStructuredValue[] = [];
      for (const item of value.values()) {
        values.push(await encodeValue(item, `${path}[]`));
      }
      return { [TAG_KEY]: "set", values };
    }
    if (value instanceof Error) {
      return {
        [TAG_KEY]: "error",
        name: value.name,
        message: value.message,
        ...(typeof value.stack === "string" ? { stack: value.stack } : {}),
      };
    }
    if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) {
      warnings.push(`Skipped non-transferable CryptoKey at ${path}`);
      return { [TAG_KEY]: "undef" };
    }
    if (Array.isArray(value)) {
      const out: EncodedStructuredValue[] = [];
      for (let i = 0; i < value.length; i++) {
        out.push(await encodeValue(value[i], `${path}[${i}]`));
      }
      return out;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (Object.prototype.hasOwnProperty.call(record, TAG_KEY)) {
        const entries: EncodedStructuredValue[] = [];
        for (const k of keys) {
          entries.push([k, await encodeValue(record[k], `${path}.${k}`)]);
        }
        return { [TAG_KEY]: "obj", entries };
      }
      const out: Record<string, EncodedStructuredValue> = {};
      for (const k of keys) {
        out[k] = await encodeValue(record[k], `${path}.${k}`);
      }
      return out;
    }
    warnings.push(`Skipped unsupported value (${typeof value}) at ${path}`);
    return { [TAG_KEY]: "undef" };
  };

  const openDb = (name: string): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error(`Failed to open IndexedDB "${name}"`));
      req.onblocked = () => reject(new Error(`Opening IndexedDB "${name}" was blocked`));
    });

  const readStoreRaw = (
    store: IDBObjectStore,
  ): Promise<Array<{ key: IDBValidKey; value: unknown }>> =>
    new Promise((resolve, reject) => {
      const rows: Array<{ key: IDBValidKey; value: unknown }> = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(rows);
          return;
        }
        rows.push({ key: cursor.primaryKey, value: cursor.value });
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error(`Failed reading store "${store.name}"`));
    });

  const localStorageEntries = readWebStorage(window.localStorage, "localStorage");
  const sessionStorageEntries = readWebStorage(window.sessionStorage, "sessionStorage");
  const indexedDb: SessionHandoffIdbDatabase[] = [];

  if (typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function") {
    let dbInfos: IDBDatabaseInfo[] = [];
    try {
      dbInfos = await indexedDB.databases();
    } catch (err) {
      warnings.push(
        `Could not list IndexedDB databases: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Export each database; track approximate serialized size and skip oversized cache DBs cleanly.
    let usedBytes = 0;
    const candidates: Array<{ name: string; version: number; db: SessionHandoffIdbDatabase; bytes: number }> = [];

    for (const info of dbInfos) {
      if (!info.name) continue;
      let db: IDBDatabase | null = null;
      try {
        db = await openDb(info.name);
        const storeNames = Array.from(db.objectStoreNames);
        const stores: SessionHandoffIdbStore[] = [];
        let dbBytes = 0;
        let exceeded = false;

        if (storeNames.length > 0) {
          // Read raw rows in a single readonly transaction so the transaction never auto-commits
          // while awaiting async Blob/File encoding.
          const rawStores: Array<{
            name: string;
            keyPath: string | string[] | null;
            autoIncrement: boolean;
            indexes: SessionHandoffIdbIndex[];
            rawRows: Array<{ key: IDBValidKey; value: unknown }>;
          }> = [];

          const tx = db.transaction(storeNames, "readonly");
          for (const storeName of storeNames) {
            const store = tx.objectStore(storeName);
            const indexes: SessionHandoffIdbIndex[] = [];
            for (const indexName of Array.from(store.indexNames)) {
              const idx = store.index(indexName);
              indexes.push({
                name: idx.name,
                keyPath: Array.isArray(idx.keyPath) ? [...idx.keyPath] : idx.keyPath,
                unique: idx.unique,
                multiEntry: idx.multiEntry,
              });
            }
            const rawRows = await readStoreRaw(store);
            rawStores.push({
              name: store.name,
              keyPath:
                store.keyPath === null
                  ? null
                  : Array.isArray(store.keyPath)
                    ? [...store.keyPath]
                    : store.keyPath,
              autoIncrement: store.autoIncrement,
              indexes,
              rawRows,
            });
          }

          for (const rawStore of rawStores) {
            const records: SessionHandoffIdbRecord[] = [];
            for (let i = 0; i < rawStore.rawRows.length; i++) {
              const row = rawStore.rawRows[i]!;
              const encodedKey = await encodeValue(row.key, `${info.name}.${rawStore.name}[${i}].key`);
              const encodedVal = await encodeValue(row.value, `${info.name}.${rawStore.name}[${i}].value`);
              const recordSize = JSON.stringify(encodedKey).length + JSON.stringify(encodedVal).length + 32;
              dbBytes += recordSize;
              if (dbBytes > maxIdbBytes) {
                exceeded = true;
                break;
              }
              records.push({ key: encodedKey, value: encodedVal });
            }
            if (exceeded) break;
            stores.push({
              name: rawStore.name,
              keyPath: rawStore.keyPath,
              autoIncrement: rawStore.autoIncrement,
              indexes: rawStore.indexes,
              records,
            });
          }
        }

        if (exceeded) {
          warnings.push(
            `Skipped IndexedDB "${info.name}" (exceeds ${Math.round(maxIdbBytes / (1024 * 1024))} MB transfer budget)`,
          );
        } else {
          candidates.push({
            name: db.name,
            version: db.version,
            db: { name: db.name, version: db.version, stores },
            bytes: dbBytes,
          });
        }
      } catch (err) {
        warnings.push(
          `Skipped IndexedDB "${info.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        db?.close();
      }
    }

    // Prioritize smaller databases first (auth DBs like firebaseLocalStorageDb are typically a few KB).
    candidates.sort((a, b) => a.bytes - b.bytes);
    for (const candidate of candidates) {
      if (usedBytes + candidate.bytes > maxIdbBytes) {
        warnings.push(
          `Skipped IndexedDB "${candidate.name}" (total IndexedDB transfer budget reached)`,
        );
        continue;
      }
      usedBytes += candidate.bytes;
      indexedDb.push(candidate.db);
    }
  }

  return {
    localStorage: localStorageEntries,
    sessionStorage: sessionStorageEntries,
    indexedDb,
    warnings,
  };
}

function normalizeSameSite(value: chrome.cookies.SameSiteStatus | undefined): SessionHandoffSameSite {
  switch (value) {
    case "no_restriction":
    case "lax":
    case "strict":
    case "unspecified":
      return value;
    default:
      return "unspecified";
  }
}

function toHandoffCookie(cookie: chrome.cookies.Cookie): SessionHandoffCookie {
  const partitionKey = (
    cookie as chrome.cookies.Cookie & {
      partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
    }
  ).partitionKey;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: normalizeSameSite(cookie.sameSite),
    session: cookie.session,
    ...(!cookie.session && typeof cookie.expirationDate === "number"
      ? { expirationDate: cookie.expirationDate }
      : {}),
    ...(partitionKey?.topLevelSite
      ? {
          partitionTopLevelSite: partitionKey.topLevelSite,
          ...(typeof partitionKey.hasCrossSiteAncestor === "boolean"
            ? { partitionHasCrossSiteAncestor: partitionKey.hasCrossSiteAncestor }
            : {}),
        }
      : {}),
  };
}

async function resolveTabCookieStoreId(tabId: number): Promise<string | undefined> {
  if (typeof chrome.cookies?.getAllCookieStores !== "function") return undefined;
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    return stores.find((s) => s.tabIds.includes(tabId))?.id;
  } catch {
    return undefined;
  }
}

async function readTabCookies(url: string, tabId: number): Promise<SessionHandoffCookie[]> {
  const storeId = await resolveTabCookieStoreId(tabId);
  const baseDetails: chrome.cookies.GetAllDetails = { url, ...(storeId ? { storeId } : {}) };
  const unpartitioned = await chrome.cookies.getAll(baseDetails);

  let partitioned: chrome.cookies.Cookie[] = [];
  try {
    partitioned = await chrome.cookies.getAll({
      ...baseDetails,
      partitionKey: {},
    } as chrome.cookies.GetAllDetails);
  } catch {
    // Older Chromium builds without CHIPS partitionKey filtering
  }

  const seen = new Set<string>();
  const merged: SessionHandoffCookie[] = [];
  for (const raw of [...unpartitioned, ...partitioned]) {
    const mapped = toHandoffCookie(raw);
    const dedupeKey = [
      mapped.name,
      mapped.domain,
      mapped.path,
      mapped.partitionTopLevelSite ?? "",
      String(mapped.partitionHasCrossSiteAncestor ?? ""),
    ].join("\0");
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    merged.push(mapped);
  }
  return merged;
}

export async function checkChromeCookiePermission(url: string): Promise<{
  granted: boolean;
  pattern: string;
  siteDomain: string;
}> {
  const { pattern, siteDomain } = buildCookieOriginPattern(url);
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  return { granted, pattern, siteDomain };
}

export async function stagePendingBrowsishHandoff(pending: PendingBrowsishHandoff): Promise<void> {
  await chrome.storage.session.set({ [PENDING_HANDOFF_STORAGE_KEY]: pending });
}

export async function clearPendingBrowsishHandoff(handoffId?: string): Promise<void> {
  if (!handoffId) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
    return;
  }
  const stored = (await chrome.storage.session.get(PENDING_HANDOFF_STORAGE_KEY))[
    PENDING_HANDOFF_STORAGE_KEY
  ] as PendingBrowsishHandoff | undefined;
  if (stored?.handoffId === handoffId) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
  }
}

/**
 * Atomically claims a staged pending handoff from `chrome.storage.session` if it is fresh and
 * (when `requireGranted` is true) its site origin permission is now granted.
 */
export async function claimPendingBrowsishHandoff(
  options: { requireGranted?: boolean; now?: number } = {},
): Promise<PendingBrowsishHandoff | null> {
  const stored = (await chrome.storage.session.get(PENDING_HANDOFF_STORAGE_KEY))[
    PENDING_HANDOFF_STORAGE_KEY
  ] as PendingBrowsishHandoff | undefined;
  if (!stored || typeof stored.handoffId !== "string" || typeof stored.pattern !== "string") {
    return null;
  }
  const now = options.now ?? Date.now();
  if (now - stored.stagedAt > PENDING_HANDOFF_TTL_MS) {
    await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
    return null;
  }
  if (options.requireGranted) {
    const granted = await chrome.permissions.contains({ origins: [stored.pattern] });
    if (!granted) return null;
  }
  await chrome.storage.session.remove(PENDING_HANDOFF_STORAGE_KEY);
  return stored;
}

/**
 * Captures the tab's cookies + Web Storage + IndexedDB in the background service worker.
 * Requires the site's optional host permission to already be granted (and keeps it granted so
 * future handoffs on the same site do not re-prompt).
 */
export async function captureChromeTabSession(
  tab: TabDescriptor,
  options: { maxIdbBytes?: number } = {},
): Promise<SessionHandoffPayload> {
  if (!tab.url) {
    throw new Error("Open a website tab first to send it to Browsish.");
  }
  const { origin, pattern, siteDomain } = buildCookieOriginPattern(tab.url);

  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (!granted) {
    throw new Error(`Cookie access for ${siteDomain} has not been granted yet.`);
  }

  const [cookies, [scriptResult]] = await Promise.all([
    readTabCookies(tab.url, tab.tabId),
    chrome.scripting.executeScript({
      target: { tabId: tab.tabId },
      world: "MAIN",
      func: exportPageStorageAndIdb,
      args: [options.maxIdbBytes ?? DEFAULT_MAX_IDB_BYTES],
    }),
  ]);

  const exported: PageStorageExportResult = scriptResult?.result ?? {
    localStorage: [],
    sessionStorage: [],
    indexedDb: [],
    warnings: ["Could not read page storage; only cookies were exported."],
  };

  return {
    v: HANDOFF_PROTOCOL_VERSION,
    ts: Date.now(),
    url: tab.url,
    origin,
    ...(tab.title ? { title: tab.title } : {}),
    cookies,
    localStorage: exported.localStorage,
    sessionStorage: exported.sessionStorage,
    indexedDb: exported.indexedDb,
    ...(exported.warnings.length > 0 ? { warnings: exported.warnings } : {}),
  };
}
