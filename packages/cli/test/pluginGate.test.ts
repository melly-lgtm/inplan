// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importPluginCli, loadPluginGate, loadPluginGateOutcome, type PluginGateDeps } from "../src/pluginGate";
import type { PluginOutcome, ResolvedPlugin } from "@inplan/core/node";

const SESSION = "ws://127.0.0.1:51234";

/** A resolved bundle with a fake verified CLI entry. */
const bundle = (files: Record<string, string>, cli?: string): ResolvedPlugin => ({
  lease: { sub: "u1", plan: "pro", features: ["instant"], iat: 0, exp: 9_999_999_999_999 },
  version: "v1",
  files,
  entries: cli ? { cli } : {},
});

/** Resolve outcomes, mirroring what resolvePluginOutcome returns. */
const resolved = (p: ResolvedPlugin): PluginOutcome => ({ plugin: p, reason: null });
const denied: PluginOutcome = { plugin: null, reason: "unentitled" };
const offline: PluginOutcome = { plugin: null, reason: "unavailable" };

/** Build injectable deps with a stub resolve + a stub CLI entry whose gate() returns a PluginGate. */
function deps(over: Partial<PluginGateDeps> & { gate?: { readCanonical: ReturnType<typeof vi.fn>; applyRevision: ReturnType<typeof vi.fn> } } = {}): PluginGateDeps {
  const gate = over.gate ?? { readCanonical: vi.fn(async () => "live body"), applyRevision: vi.fn(async () => {}) };
  return {
    resolve: over.resolve ?? (async () => resolved(bundle({ "cli.js": "/cache/v1/cli.js" }, "cli.js"))),
    importCli: over.importCli ?? (async () => ({ gate: () => gate })),
  };
}

describe("loadPluginGate", () => {
  it("entitled + CLI entry in the bundle → the gate the plugin's gate(session) returns", async () => {
    const gateImpl = { readCanonical: vi.fn(async () => "live body"), applyRevision: vi.fn(async () => {}) };
    const gateFn = vi.fn(() => gateImpl);
    const gate = await loadPluginGate(SESSION, { token: "jwt" }, deps({ importCli: async () => ({ gate: gateFn }) }));
    expect(gate).not.toBeNull();
    expect(gateFn).toHaveBeenCalledWith(SESSION); // the opaque session is handed back to the plugin
    expect(await gate!.readCanonical()).toBe("live body");
    await gate!.applyRevision("new body");
    expect(gateImpl.applyRevision).toHaveBeenCalledWith("new body");
  });

  it("not entitled (resolve denies) → null, and never imports the CLI entry", async () => {
    const importCli = vi.fn();
    const gate = await loadPluginGate(SESSION, { token: "jwt" }, deps({ resolve: async () => denied, importCli }));
    expect(gate).toBeNull();
    expect(importCli).not.toHaveBeenCalled();
  });

  it("bundle has no cli entry (renderer-only plugin) → null, and never imports", async () => {
    const importCli = vi.fn();
    const gate = await loadPluginGate(SESSION, { token: "jwt" }, deps({ resolve: async () => resolved(bundle({ "renderer.js": "/cache/v1/renderer.js" })), importCli }));
    expect(gate).toBeNull();
    expect(importCli).not.toHaveBeenCalled();
  });

  it("fail-soft: resolve throws → null", async () => {
    const gate = await loadPluginGate(SESSION, { token: "jwt" }, deps({ resolve: async () => { throw new Error("network"); } }));
    expect(gate).toBeNull();
  });

  it("fail-soft: importing the verified CLI entry throws → null", async () => {
    const gate = await loadPluginGate(SESSION, { token: "jwt" }, deps({ importCli: async () => { throw new Error("bad module"); } }));
    expect(gate).toBeNull();
  });

  it("threads token + an explicit publicKey/cacheDir/apiBase into resolve", async () => {
    const resolve = vi.fn(async () => resolved(bundle({ "cli.js": "/cache/v1/cli.js" }, "cli.js")));
    await loadPluginGate(SESSION, { token: null, apiBase: "https://plugin.test", cacheDir: "/tmp/cache", publicKey: "PEM" }, deps({ resolve }));
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ token: null, apiBase: "https://plugin.test", cacheDir: "/tmp/cache", publicKey: "PEM" }));
  });

  // `""` means "nothing can be verified" and must REACH the resolver, which then refuses without a
  // network call. Forwarding on truthiness would drop it and silently substitute the baked-in key —
  // verifying against exactly the thing the caller disabled.
  it("forwards an explicit empty publicKey instead of falling back to the baked-in key", async () => {
    const resolve = vi.fn(async () => offline);
    await loadPluginGate(SESSION, { token: "jwt", publicKey: "" }, deps({ resolve }));
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ publicKey: "" }));
  });

  it("omits publicKey entirely when the caller gives none (resolver uses its default)", async () => {
    const resolve = vi.fn(async () => resolved(bundle({ "cli.js": "/c.js" }, "cli.js")));
    await loadPluginGate(SESSION, { token: "jwt" }, deps({ resolve }));
    expect(resolve).toHaveBeenCalledWith(expect.not.objectContaining({ publicKey: expect.anything() }));
  });
});

describe("loadPluginGateOutcome", () => {
  it("propagates `unentitled` — the one answer that justifies telling the human to upgrade", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps({ resolve: async () => denied }));
    expect(out).toEqual({ gate: null, reason: "unentitled" });
  });

  it("propagates `unavailable` for an outage, so it is never mistaken for a paywall", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps({ resolve: async () => offline }));
    expect(out).toEqual({ gate: null, reason: "unavailable" });
  });

  it("a resolve that throws is `unavailable`, never `unentitled`", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps({ resolve: async () => { throw new Error("network"); } }));
    expect(out).toEqual({ gate: null, reason: "unavailable" });
  });

  it("entitled but the bundle ships no CLI entry → `unavailable` (not a plan problem)", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps({ resolve: async () => resolved(bundle({ "renderer.js": "/r.js" })) }));
    expect(out).toEqual({ gate: null, reason: "unavailable" });
  });

  it("a failing import of the verified CLI entry is `unavailable`", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps({ importCli: async () => { throw new Error("bad module"); } }));
    expect(out).toEqual({ gate: null, reason: "unavailable" });
  });

  it("success carries the gate and no reason", async () => {
    const out = await loadPluginGateOutcome(SESSION, { token: "jwt" }, deps());
    expect(out.reason).toBeNull();
    expect(await out.gate!.readCanonical()).toBe("live body");
  });
});

// #119: the plugin is imported from the plugin cache (no node_modules), so it can't resolve `yjs`;
// a bundled second copy breaks Yjs's instanceof checks across the boundary. The CLI publishes its
// own Yjs BEFORE the import, and a plugin reading it at module load gets this process's instance.
describe("importPluginCli shares the CLI's Yjs", () => {
  const g = globalThis as { __inplanYjs?: unknown };
  let saved: { had: boolean; value: unknown };
  let dir = "";
  beforeEach(() => {
    saved = { had: "__inplanYjs" in g, value: g.__inplanYjs };
    expect(saved.had).toBe(false); // surface a leak from elsewhere instead of hiding it
    dir = mkdtempSync(join(tmpdir(), "inplan-plugin-yjs-"));
  });
  afterEach(() => {
    if (saved.had) g.__inplanYjs = saved.value;
    else delete g.__inplanYjs;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A plugin CLI entry that reads the global at MODULE LOAD, as the bundle's shim does. Unique
   *  per call: ESM caches modules by URL. */
  const pluginEntry = (name: string): string => {
    const entry = join(dir, `${name}.js`);
    writeFileSync(entry, `const Y = globalThis.__inplanYjs;\nexport const doc = Y ? new Y.Doc() : null;\nexport function gate() { return { doc, readCanonical: async () => "", applyRevision: async () => {} }; }\n`);
    return entry;
  };

  it("publishes Yjs before the plugin module evaluates", async () => {
    const Y = await import("yjs");
    const mod = (await importPluginCli(pluginEntry("direct"))) as unknown as { doc: unknown };
    expect(mod.doc).toBeInstanceOf(Y.Doc);
  });

  it("is what loadPluginGateOutcome imports with by default", async () => {
    const Y = await import("yjs");
    const entry = pluginEntry("default-deps");
    const resolve = vi.fn(async () => ({ plugin: { entries: { cli: "cli.js" }, files: { "cli.js": entry } }, reason: null }) as unknown as PluginOutcome);
    // No importCli dep: the production default must be the one that shares Yjs.
    const { gate } = await loadPluginGateOutcome("session", { token: null, cacheDir: dir }, { resolve });
    expect((gate as unknown as { doc: unknown }).doc).toBeInstanceOf(Y.Doc);
  });
});
