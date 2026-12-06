import { afterEach, describe, expect, it, vi } from "vitest";
import { logout, pollDeviceLogin, refreshSession, startDeviceLogin } from "../src/bouncer-session";

const BACKEND = "https://loopin.semistrict.com";

/** Stubs `fetch` with `responses` in order and records each request. */
function stubFetch(...responses: Response[]): Array<{ url: string; init: RequestInit }> {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    return next;
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("token-mode Bouncer session client", () => {
  it("starts device login and keeps the sealed device token", async () => {
    const start = {
      user_code: "ABCD-EFGH",
      verification_uri: "https://bouncer.semistrict.com/device",
      verification_uri_complete: "https://bouncer.semistrict.com/device?code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
      device_token: "bws1.device",
    };
    const calls = stubFetch(Response.json(start));

    expect(await startDeviceLogin()).toEqual(start);
    expect(calls[0]!.url).toBe(`${BACKEND}/auth/device/start`);
    expect(calls[0]!.init.method).toBe("POST");
  });

  it("polls in token mode and maps pending, approved, and failed", async () => {
    const calls = stubFetch(
      Response.json({ status: "pending", interval: 10, slow_down: true }),
      Response.json({ status: "approved", session: "bws1.session", refresh_at: 1_800_000_000, user: { sub: "u1" } }),
      Response.json({ status: "error", error: "access_denied", error_description: "The user denied it" }, { status: 400 }),
    );

    expect(await pollDeviceLogin("bws1.device", 5)).toEqual({ status: "pending", interval: 10 });
    expect(await pollDeviceLogin("bws1.device", 10)).toEqual({
      status: "approved",
      session: { token: "bws1.session", refreshAt: 1_800_000_000 },
    });
    expect(await pollDeviceLogin("bws1.device", 10)).toEqual({ status: "failed", message: "The user denied it" });

    expect(calls[0]!.url).toBe(`${BACKEND}/auth/device/poll`);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      device_token: "bws1.device",
      interval: 5,
      mode: "token",
    });
  });

  it("refreshes with the bearer session and reports an ended session as null", async () => {
    const calls = stubFetch(
      Response.json({ session: "bws1.next", refresh_at: 1_800_000_300, user: { sub: "u1" } }),
      Response.json({ error: "session_ended" }, { status: 401 }),
    );

    expect(await refreshSession("bws1.session")).toEqual({ token: "bws1.next", refreshAt: 1_800_000_300 });
    expect(await refreshSession("bws1.next")).toBeNull();
    expect(calls[0]!.url).toBe(`${BACKEND}/auth/refresh`);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer bws1.session");
  });

  it("throws on a refresh the backend could not serve, so the session is kept", async () => {
    stubFetch(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
    await expect(refreshSession("bws1.session")).rejects.toThrow(
      "Could not refresh the session (temporarily_unavailable)",
    );
  });

  it("logs out with the bearer session", async () => {
    const calls = stubFetch(Response.json({ logged_out: true, logout_url: "https://bouncer.semistrict.com/oauth/logout" }));
    await logout("bws1.session");
    expect(calls[0]!.url).toBe(`${BACKEND}/auth/logout`);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer bws1.session");
  });
});
