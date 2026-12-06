/**
 * Client for the Bouncer SDK's token-mode routes, which loopin's backend serves under `/auth`
 * (`BouncerClient.handleRequest` with `web.deviceLogin`). The extension holds only an opaque,
 * sealed session token; the backend keeps Bouncer's tokens inside it.
 */
import { z } from "zod";
import { BACKEND_URL } from "./storage";

/** A signed-in session: the sealed bearer token and when to refresh it (Unix seconds). */
export interface BouncerSession {
  token: string;
  refreshAt: number;
}

const DeviceStartSchema = z.object({
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
  device_token: z.string().min(1),
});

export type DeviceStart = z.infer<typeof DeviceStartSchema>;

const TokenSessionSchema = z.object({
  session: z.string().min(1),
  refresh_at: z.number(),
});

const DevicePollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), interval: z.number().positive(), slow_down: z.boolean() }),
  TokenSessionSchema.extend({ status: z.literal("approved") }),
  z.object({
    status: z.literal("error"),
    error: z.string(),
    error_description: z.string().optional(),
  }),
]);

export type DevicePollResult =
  | { status: "pending"; interval: number }
  | { status: "approved"; session: BouncerSession }
  /** Bouncer ended this login (denied, expired); start a new one. */
  | { status: "failed"; message: string };

function toSession(body: z.infer<typeof TokenSessionSchema>): BouncerSession {
  return { token: body.session, refreshAt: body.refresh_at };
}

async function post(path: string, init: { token?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${BACKEND_URL}/auth${path}`, {
    method: "POST",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function errorMessage(res: Response, fallback: string): Promise<string> {
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof data.error_description === "string") return data.error_description;
  if (typeof data.message === "string") return data.message;
  return `${fallback} (${typeof data.error === "string" ? data.error : res.status})`;
}

export async function startDeviceLogin(): Promise<DeviceStart> {
  const res = await post("/device/start");
  if (!res.ok) throw new Error(await errorMessage(res, "Could not start sign-in"));
  return DeviceStartSchema.parse(await res.json());
}

/** Polls once. Throws only when the backend could not be reached or answered unexpectedly. */
export async function pollDeviceLogin(deviceToken: string, interval: number): Promise<DevicePollResult> {
  const res = await post("/device/poll", { body: { device_token: deviceToken, interval, mode: "token" } });
  const parsed = DevicePollSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new Error(`Unexpected sign-in response (${res.status})`);
  const poll = parsed.data;
  if (poll.status === "error") {
    return { status: "failed", message: poll.error_description ?? `Sign-in failed (${poll.error})` };
  }
  if (poll.status === "pending") return { status: "pending", interval: poll.interval };
  return { status: "approved", session: toSession(poll) };
}

/** Rotates the session; `null` means it has ended and the user must sign in again. */
export async function refreshSession(token: string): Promise<BouncerSession | null> {
  const res = await post("/refresh", { token });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(await errorMessage(res, "Could not refresh the session"));
  return toSession(TokenSessionSchema.parse(await res.json()));
}

/** Revokes the session at Bouncer (best effort is up to the caller). */
export async function logout(token: string): Promise<void> {
  const res = await post("/logout", { token });
  if (!res.ok) throw new Error(await errorMessage(res, "Could not sign out"));
}
