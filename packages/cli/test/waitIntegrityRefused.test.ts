// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #118: an integrity refusal is the turn's terminal status. A backend whose document is a disposable
// copy (live collab) gets to replace that copy first and add where things went to the output, so the
// refusal is not self-sustaining. Its failure must never swallow the refusal itself.

import { LogEventType, MemoryControlChannel, MemoryDocumentStore, type LogEntry } from "@inplan/core/node";
import { serialize } from "@inplan/core";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { waitCycle, type WaitBackend } from "../src/cli";

const comment = { id: "cmt-abc123", author: "a", date: "2026-01-01T00:00:00Z", resolved: false, text: "?" };
const CLEAN = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment] });
const DOUBLED = serialize({ body: "Use [Postgres](#cmt-abc123) and [again](#cmt-abc123).", comments: [comment] });

let out = "";
let exit: MockInstance<typeof process.exit>;
let restore: () => void;
const SIGNALS = ["SIGINT", "SIGTERM"] as const;
beforeEach(() => {
  out = "";
  const pre = new Map(SIGNALS.map((sig) => [sig, new Set(process.listeners(sig))]));
  const so = vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown, cb?: unknown) => {
    out += String(c);
    if (typeof cb === "function") (cb as () => void)();
    return true;
  }) as never);
  const se = vi.spyOn(process.stderr, "write").mockImplementation(((_c: unknown, cb?: unknown) => {
    if (typeof cb === "function") (cb as () => void)();
    return true;
  }) as never);
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  restore = () => {
    so.mockRestore();
    se.mockRestore();
    exit.mockRestore();
    for (const sig of SIGNALS) for (const l of process.listeners(sig)) if (!pre.get(sig)!.has(l)) process.off(sig, l);
  };
});
afterEach(() => restore());

async function refuse(extra: Partial<WaitBackend>, doc = DOUBLED, canonical = CLEAN) {
  const channel = new MemoryControlChannel();
  const store = new MemoryDocumentStore(doc);
  await store.setCanonical(canonical);
  const backend: WaitBackend = { channel, store, history: async () => (await channel.readSince(0)).entries as LogEntry[], logExit: () => {}, ...extra };
  const outcome = await waitCycle(backend, null, new Set());
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  return { outcome, result };
}

describe("waitCycle integrity refusal", () => {
  it("lets the backend replace the refused copy and reports where it went", async () => {
    const hook = vi.fn(async () => ({ refusedCopy: "/w.plan.md.refused.md", message: "refreshed" }));
    const { outcome, result } = await refuse({ onIntegrityRefused: hook });
    expect(outcome).toBe("exiting");
    expect(hook).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "integrity_error", refusedCopy: "/w.plan.md.refused.md", message: "refreshed" });
    expect(result.errors.map((e: { code: string }) => e.code)).toEqual(["span_duplicate_link"]);
    expect(exit).toHaveBeenCalledWith(2);
  });

  it("still reports the refusal, intact, when the replacement fails (hub unreachable)", async () => {
    const hook = vi.fn(async () => Promise.reject(new Error("hub down")));
    const { result } = await refuse({ onIntegrityRefused: hook });
    expect(hook).toHaveBeenCalledOnce();
    expect(result.status).toBe("integrity_error");
    expect(result.errors.map((e: { code: string }) => e.code)).toEqual(["span_duplicate_link"]);
    expect(result.refusedCopy).toBeUndefined();
    expect(result.message).toBeUndefined();
    expect(exit).toHaveBeenCalledWith(2);
  });

  it("a file the human owns has no hook and is refused as before", async () => {
    const { result } = await refuse({});
    expect(Object.keys(result).sort()).toEqual(["errors", "status"]);
  });

  it("corruption the canonical already carries does not refuse, so the hook never runs", async () => {
    const hook = vi.fn(async () => ({}));
    const channel = new MemoryControlChannel();
    const store = new MemoryDocumentStore(DOUBLED);
    await store.setCanonical(DOUBLED);
    const backend: WaitBackend = { channel, store, history: async () => (await channel.readSince(0)).entries as LogEntry[], logExit: () => {}, onIntegrityRefused: hook };
    const run = waitCycle(backend, null, new Set());
    await channel.append({ actor: "user", type: LogEventType.TurnEnded }); // the human hands back
    await expect(run).resolves.toBe("ok"); // the agent attached and got its turn
    expect(out).not.toContain("integrity_error");
    expect(hook).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalledWith(2);
  });
});
