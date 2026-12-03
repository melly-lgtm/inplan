// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authPath, clearAuth, loadAuth, revokeAndClearAuth, saveAuth } from "../src/cliAuth";

const signOut = vi.fn<() => Promise<{ error: unknown }>>(async () => ({ error: null }));
const setSession = vi.fn(async ({ access_token, refresh_token }: { access_token: string; refresh_token: string }) => ({
  data: { session: { access_token, refresh_token, expires_at: Math.floor(Date.now() / 1000) + 3600 } },
  error: null,
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({ auth: { signOut, setSession } })),
}));

let home: string;

beforeEach(() => {
  signOut.mockReset();
  signOut.mockResolvedValue({ error: null });
  setSession.mockReset();
  setSession.mockImplementation(async ({ access_token, refresh_token }: { access_token: string; refresh_token: string }) => ({
    data: { session: { access_token, refresh_token, expires_at: Math.floor(Date.now() / 1000) + 3600 } },
    error: null,
  }));
  home = mkdtempSync(join(tmpdir(), "inplan-auth-"));
  process.env.INPLAN_HOME = home;
});

afterEach(() => {
  delete process.env.INPLAN_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe("cliAuth", () => {
  it("authPath honors INPLAN_HOME", () => {
    expect(authPath()).toBe(join(home, "auth.json"));
  });

  it("round-trips credentials and writes them owner-only", () => {
    const auth = { url: "https://x.supabase.co", anonKey: "anon-123", refreshToken: "refresh-abc" };
    saveAuth(auth);
    expect(loadAuth()).toEqual(auth);
    // 0o600 — the file holds a session token, so it must not be group/world readable.
    expect(statSync(authPath()).mode & 0o077).toBe(0);
  });

  it("round-trips the optional email label", () => {
    const auth = { url: "https://x.supabase.co", anonKey: "anon-123", refreshToken: "r", email: "diane@example.com" };
    saveAuth(auth);
    expect(loadAuth()).toEqual(auth);
  });

  it("revokes the bound cached session before clearing credentials", async () => {
    saveAuth({ url: "https://x.supabase.co", anonKey: "anon", refreshToken: "refresh", accessToken: "access", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    await expect(revokeAndClearAuth()).resolves.toEqual({ revoked: true });
    expect(setSession).toHaveBeenCalledWith({ access_token: "access", refresh_token: "refresh" });
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(setSession.mock.invocationCallOrder[0]!).toBeLessThan(signOut.mock.invocationCallOrder[0]!);
    expect(loadAuth()).toBeNull();
  });

  it("reports a resolved server error while still clearing credentials", async () => {
    signOut.mockResolvedValueOnce({ error: { status: 500, message: "boom" } });
    saveAuth({ url: "https://x.supabase.co", anonKey: "anon", refreshToken: "refresh", accessToken: "access", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    await expect(revokeAndClearAuth()).resolves.toEqual({ revoked: false });
    expect(existsSync(authPath())).toBe(false);
  });

  it("clears credentials when server revocation is inconclusive", async () => {
    signOut.mockRejectedValueOnce(new Error("offline"));
    saveAuth({ url: "https://x.supabase.co", anonKey: "anon", refreshToken: "refresh" });
    await expect(revokeAndClearAuth()).resolves.toEqual({ revoked: false });
    expect(loadAuth()).toBeNull();
  });

  it("does not call the server when already logged out", async () => {
    await expect(revokeAndClearAuth()).resolves.toEqual({ revoked: false });
    expect(signOut).not.toHaveBeenCalled();
  });

  it("clearAuth signs out (removes the file)", () => {
    saveAuth({ url: "https://x.supabase.co", anonKey: "a", refreshToken: "r" });
    expect(loadAuth()).not.toBeNull();
    clearAuth();
    expect(existsSync(authPath())).toBe(false);
    expect(loadAuth()).toBeNull();
    clearAuth(); // idempotent — no throw when already signed out
  });

  it("returns null when not logged in", () => {
    expect(loadAuth()).toBeNull();
  });

  it("returns null on corrupt or incomplete credentials", () => {
    writeFileSync(authPath(), "{ not json");
    expect(loadAuth()).toBeNull();
    writeFileSync(authPath(), JSON.stringify({ url: "https://x.supabase.co" })); // missing keys
    expect(loadAuth()).toBeNull();
  });
});
