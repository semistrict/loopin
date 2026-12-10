/**
 * Browsish E2EE session handoff: Bouncer device login scoped to Browsish + client-side
 * ECDH-P256 / HKDF-SHA-256 / AES-256-GCM sealing + opaque upload to `/api/handoff/session`.
 */
import {
  BouncerDeviceClient,
  deviceKeysFingerprint,
  mlDsaDeviceProofSigner,
} from "@bouncer/client/device";
import {
  HandoffPubkeyResponseSchema,
  HandoffSessionResponseSchema,
  base64UrlDecode,
  buildBrowserDeviceKeys,
  sealSessionHandoffEnvelope,
  type HandoffPubkeyResponse,
  type HandoffSessionResponse,
  type SessionHandoffPayload,
} from "@loopin/protocol";
import type { LastBrowsishHandoff } from "../agent-api";
import type { DeviceSession, PendingDeviceLogin, TabDescriptor } from "../state/store";
import type { AgentContext } from "./context";
import { authResultToDeviceSession, isRefusal } from "./session";

const SESSION_REFRESH_MARGIN_MS = 60_000;
const RESUME_POLL_DELAY_MS = 1_500;

export interface BrowsishHandoff {
  readonly lastHandoff: LastBrowsishHandoff | null;
  startLogin(): Promise<void>;
  cancelLogin(): Promise<void>;
  resumeLoginIfPending(): Promise<void>;
  signOut(): Promise<void>;
  handoff(payload: SessionHandoffPayload): Promise<LastBrowsishHandoff>;
  /** Captures `tab`'s session on the host and runs `handoff()`, deduplicated by `handoffId`. */
  handoffTab(tab: TabDescriptor, handoffId?: string): Promise<LastBrowsishHandoff>;
  stop(): void;
}

async function readErrorBody(res: Response): Promise<{ error?: string; code?: string }> {
  try {
    const data = (await res.json()) as { error?: unknown; code?: unknown };
    return {
      error: typeof data?.error === "string" ? data.error : undefined,
      code: typeof data?.code === "string" ? data.code : undefined,
    };
  } catch {
    return {};
  }
}

export function createBrowsishHandoff(ctx: AgentContext): BrowsishHandoff {
  const { store, config, platform } = ctx;
  const browsishBouncer = new BouncerDeviceClient({
    clientId: config.browsishUrl,
    issuer: config.bouncerIssuer,
  });

  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let polling = false;
  let refreshInFlight: Promise<DeviceSession | null> | null = null;
  let lastHandoff: LastBrowsishHandoff | null = null;
  /** Deduplicates concurrent `onAdded` + popup fallback triggers for the same `handoffId`. */
  const handoffsById = new Map<string, Promise<LastBrowsishHandoff>>();

  const stop = () => {
    polling = false;
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const scheduleNextPoll = (delayMs: number) => {
    if (!polling) return;
    if (pollTimer !== null) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delayMs);
  };

  const startPolling = (delayMs: number) => {
    polling = true;
    scheduleNextPoll(delayMs);
  };

  const pollOnce = async (): Promise<void> => {
    if (!polling) return;
    const { pendingBrowsishLogin: pending } = await store.read();
    if (!pending) {
      stop();
      return;
    }
    if (Date.now() > pending.startedAt + pending.expiresIn * 1000) {
      await store.savePendingBrowsishLogin(null);
      ctx.lastError = "Browsish sign-in code expired. Please try again.";
      stop();
      return;
    }

    let nextDelayMs = Math.max(2, pending.interval) * 1000;
    try {
      const identity = await store.getOrCreateBrowserIdentity();
      const poll = await browsishBouncer.pollDeviceLoginOnce({
        deviceCode: pending.deviceCode,
        intervalSec: pending.interval,
        deviceKeys: buildBrowserDeviceKeys(identity),
      });
      if (poll.status === "approved") {
        await store.saveBrowsishSession(authResultToDeviceSession(poll.result));
        await store.savePendingBrowsishLogin(null);
        ctx.lastError = null;
        stop();
        return;
      }
      if (poll.intervalSec !== pending.interval) {
        await store.savePendingBrowsishLogin({ ...pending, interval: poll.intervalSec });
        nextDelayMs = Math.max(2, poll.intervalSec) * 1000;
      }
    } catch (err) {
      if (isRefusal(err)) {
        ctx.lastError = err instanceof Error ? err.message : "Browsish sign-in failed.";
        await store.savePendingBrowsishLogin(null);
        stop();
        return;
      }
      ctx.lastError = "Unable to complete Browsish sign-in. Retrying…";
    }
    scheduleNextPoll(nextDelayMs);
  };

  const refreshSession = async (force: boolean): Promise<DeviceSession | null> => {
    const { browsishSession } = await store.read();
    if (!browsishSession) return null;
    if (!force && browsishSession.expiresAt - Date.now() > SESSION_REFRESH_MARGIN_MS) {
      return browsishSession;
    }
    try {
      const identity = await store.getOrCreateBrowserIdentity();
      const refreshed = await browsishBouncer.refresh({
        refreshToken: browsishSession.refreshToken,
        deviceKeys: buildBrowserDeviceKeys(identity),
      });
      const next = authResultToDeviceSession(refreshed);
      await store.saveBrowsishSession(next);
      return next;
    } catch (err) {
      if (isRefusal(err)) {
        await store.saveBrowsishSession(null);
        return null;
      }
      throw new Error("Unable to refresh your Browsish session. Please check your connection.");
    }
  };

  const getValidSession = async (forceRefresh = false): Promise<DeviceSession> => {
    if (!forceRefresh && refreshInFlight) {
      const existing = await refreshInFlight;
      if (!existing) throw new Error("Sign in to Browsish first to hand off this tab.");
      return existing;
    }
    refreshInFlight = refreshSession(forceRefresh);
    try {
      const result = await refreshInFlight;
      if (!result) throw new Error("Sign in to Browsish first to hand off this tab.");
      return result;
    } finally {
      refreshInFlight = null;
    }
  };

  const fetchPubkey = async (accessToken: string): Promise<HandoffPubkeyResponse> => {
    const res = await fetch(`${config.browsishUrl}/api/handoff/pubkey`, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.status === 401) {
      const err = new Error("UNAUTHORIZED");
      err.name = "HandoffAuthError";
      throw err;
    }
    if (!res.ok) {
      const body = await readErrorBody(res);
      throw new Error(body.error ?? `Browsish pubkey request failed (${res.status})`);
    }
    return HandoffPubkeyResponseSchema.parse(await res.json());
  };

  const postEnvelope = async (
    accessToken: string,
    payload: SessionHandoffPayload,
    pubkey: HandoffPubkeyResponse,
  ): Promise<{ ok: true; data: HandoffSessionResponse } | { ok: false; retry: "key_mismatch" | "auth" }> => {
    const envelope = await sealSessionHandoffEnvelope({
      payload,
      serverKeyId: pubkey.keyId,
      serverPublicKey: pubkey.publicKey,
    });
    const res = await fetch(`${config.browsishUrl}/api/handoff/session`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ envelope, context: "default" }),
    });
    if (res.status === 401) {
      return { ok: false, retry: "auth" };
    }
    if (res.status === 409) {
      const body = await readErrorBody(res);
      if (body.code === "KEY_MISMATCH") {
        return { ok: false, retry: "key_mismatch" };
      }
      throw new Error(body.error ?? "Browsish handoff conflict (409)");
    }
    if (!res.ok) {
      const body = await readErrorBody(res);
      throw new Error(body.error ?? `Browsish handoff failed (${res.status})`);
    }
    const parsed = HandoffSessionResponseSchema.parse(await res.json());
    return { ok: true, data: parsed };
  };

  return {
    get lastHandoff() {
      return lastHandoff;
    },

    async startLogin() {
      const identity = await store.getOrCreateBrowserIdentity();
      const deviceKeys = buildBrowserDeviceKeys(identity);
      const res = await browsishBouncer.startDeviceLogin({
        deviceName: `${platform.browserName} (loopin)`,
        deviceKeys,
        signDeviceProof: mlDsaDeviceProofSigner("ML-DSA-87", base64UrlDecode(identity.signSecretKey)),
      });
      const pending: PendingDeviceLogin = {
        deviceCode: res.device_code,
        userCode: res.user_code,
        verificationUri: res.verification_uri,
        verificationUriComplete: res.verification_uri_complete,
        expiresIn: res.expires_in,
        interval: res.interval,
        deviceFingerprint: res.device_fingerprint ?? (await deviceKeysFingerprint(deviceKeys)),
        startedAt: Date.now(),
      };
      await store.savePendingBrowsishLogin(pending);
      ctx.lastError = null;
      await platform.tabs.create(pending.verificationUriComplete);
      startPolling(Math.max(2, pending.interval) * 1000);
    },

    async cancelLogin() {
      stop();
      await store.savePendingBrowsishLogin(null);
    },

    async resumeLoginIfPending() {
      const { pendingBrowsishLogin } = await store.read();
      if (pendingBrowsishLogin && !polling) startPolling(RESUME_POLL_DELAY_MS);
    },

    async signOut() {
      stop();
      const { browsishSession } = await store.read();
      if (browsishSession) {
        try {
          await browsishBouncer.revoke(browsishSession.refreshToken);
        } catch {
          // Best-effort remote revocation
        }
      }
      await store.saveBrowsishSession(null);
      await store.savePendingBrowsishLogin(null);
      lastHandoff = null;
    },

    async handoff(payload) {
      ctx.lastError = null;
      let session = await getValidSession(false);

      const attempt = async (accessToken: string, allowKeyRetry: boolean): Promise<HandoffSessionResponse> => {
        const pubkey = await fetchPubkey(accessToken);
        const result = await postEnvelope(accessToken, payload, pubkey);
        if (result.ok) return result.data;
        if (result.retry === "key_mismatch" && allowKeyRetry) {
          const freshPubkey = await fetchPubkey(accessToken);
          const second = await postEnvelope(accessToken, payload, freshPubkey);
          if (second.ok) return second.data;
          if (second.retry === "auth") {
            const err = new Error("UNAUTHORIZED");
            err.name = "HandoffAuthError";
            throw err;
          }
          throw new Error("Browsish rotated its encryption key twice. Please try again.");
        }
        const err = new Error("UNAUTHORIZED");
        err.name = "HandoffAuthError";
        throw err;
      };

      let response: HandoffSessionResponse;
      try {
        response = await attempt(session.accessToken, true);
      } catch (err) {
        if (err instanceof Error && err.name === "HandoffAuthError") {
          session = await getValidSession(true);
          try {
            response = await attempt(session.accessToken, true);
          } catch (retryErr) {
            if (retryErr instanceof Error && retryErr.name === "HandoffAuthError") {
              await store.saveBrowsishSession(null);
              throw new Error("Your Browsish session expired. Click Connect to sign in again.");
            }
            throw retryErr;
          }
        } else {
          throw err;
        }
      }

      lastHandoff = {
        url: payload.url,
        openUrl: response.openUrl,
        seeded: response.seeded,
        warnings: payload.warnings ?? [],
        at: Date.now(),
      };
      await platform.tabs.create(response.openUrl);
      return lastHandoff;
    },

    handoffTab(tab, handoffId) {
      if (handoffId) {
        const existing = handoffsById.get(handoffId);
        if (existing) return existing;
      }
      const run = (async () => {
        if (!platform.captureTabSession) {
          throw new Error("This browser host does not support Browsish session capture.");
        }
        const payload = await platform.captureTabSession(tab);
        return await this.handoff(payload);
      })();
      if (handoffId) {
        handoffsById.set(handoffId, run);
        // Keep the settled promise briefly so a late popup fallback sees the same outcome, then prune.
        void run.finally(() => {
          setTimeout(() => {
            if (handoffsById.get(handoffId) === run) handoffsById.delete(handoffId);
          }, 30_000);
        });
      }
      return run;
    },

    stop,
  };
}
