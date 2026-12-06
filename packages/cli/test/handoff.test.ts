// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `wait --handoff`: the agent's turn is processed exactly as a blocking wait processes it — gate,
// park or land, turn marker — and then the run returns instead of waiting for the human. For hosts
// whose agent turns are bounded and that start the next turn themselves.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { LogEventType, MemoryControlChannel, MemoryDocumentStore } from "@inplan/core/node";
import { serialize } from "@inplan/core";
import { waitCycle, type WaitBackend } from "../src/cli";
import { proposedContent } from "./helpers";

const DOC_A = "# Plan\n\nOriginal body.\n\n<!--inplan\n[]\n-->\n";
const DOC_B = "# Plan\n\nAgent-edited body.\n\n<!--inplan\n[]\n-->\n";

let home: string;
let stdout: string[];
let exit: MockInstance<typeof process.exit>;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let preSignals: Map<string, Set<(...args: unknown[]) => void>>;
beforeEach(() => {
  preSignals = new Map(SIGNALS.map((s) => [s, new Set(process.listeners(s) as never)]));
  // A gate refusal schedules a fail-fast exit; keep it from ending the test run.
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  home = mkdtempSync(join(tmpdir(), "inplan-handoff-"));
  process.env.INPLAN_HOME = home;
  stdout = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, cb?: unknown) => {
    stdout.push(String(chunk));
    if (typeof cb === "function") cb();
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((_c: unknown, cb?: unknown) => {
    if (typeof cb === "function") cb();
    return true;
  }) as typeof process.stderr.write);
});
afterEach(() => {
  delete process.env.INPLAN_HOME;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  for (const s of SIGNALS) for (const l of process.listeners(s)) if (!preSignals.get(s)!.has(l as never)) process.off(s, l);
});

async function setup(acceptance: "auto" | "review", doc = DOC_B, canonical = DOC_A) {
  const channel = new MemoryControlChannel();
  await channel.append({ actor: "user", type: LogEventType.ModeChanged, payload: { cadence: "turn", acceptance, wake: "turn-end", locksEditor: true } });
  const store = new MemoryDocumentStore(doc);
  await store.setCanonical(canonical);
  // The human's finished turn, which the host handed to the agent before this run.
  await channel.append({ actor: "user", type: LogEventType.TurnEnded });
  const backend: WaitBackend = { channel, store, history: async () => (await channel.readSince(0)).entries, logExit: () => {} };
  return { channel, store, backend };
}

const lastOutput = () => JSON.parse(stdout.join("").trim().split("\n").pop()!);

describe("waitCycle with handoff", () => {
  it("returns without any human action, after logging the turn marker", async () => {
    const { channel, backend } = await setup("auto");
    // No human action ever arrives: a blocking wait would never return here.
    await expect(waitCycle(backend, null, new Set(), "Opus 4.8", null, { handoff: true })).resolves.toBe("ok");

    const { entries } = await channel.readSince(0);
    expect(entries.at(-1)!.type).toBe(LogEventType.AgentRevised);
    const out = lastOutput();
    expect(out).toMatchObject({ status: "handed_off", humanLocked: false, closed: false, mode: "turn" });
    expect(out.agentAuthor).toContain("Opus 4.8");
    expect(out.entries).toBeUndefined();
  });

  it("lands the edit in auto mode, as a blocking wait would", async () => {
    const { store, backend } = await setup("auto");
    await waitCycle(backend, null, new Set(), undefined, null, { handoff: true });
    expect(await store.getCanonical()).toBe(DOC_B);
    expect(lastOutput().proposal).toBeUndefined();
  });

  it("parks the edit in review mode and reports the park", async () => {
    const { channel, store, backend } = await setup("review");
    await waitCycle(backend, null, new Set(), undefined, null, { handoff: true });
    expect(await store.getCanonical()).toBe(DOC_A);
    expect(await proposedContent(store)).toBe(DOC_B);
    expect(lastOutput().proposal).toMatchObject({ state: "pending_review" });
    const { entries } = await channel.readSince(0);
    expect(entries.map((x) => x.type)).toContain(LogEventType.AgentRevisionProposed);
  });

  it("moves the cursor to the turn marker, so a later wait does not re-report the answered turn", async () => {
    const { channel, backend } = await setup("auto");
    await waitCycle(backend, null, new Set(), undefined, null, { handoff: true });
    const { entries } = await channel.readSince(0);
    const marker = entries.at(-1)!;
    expect(marker.type).toBe(LogEventType.AgentRevised);
    expect(await channel.getCursor()).toBe(marker.seq);
    expect(lastOutput().cursor).toBe(marker.seq);
    const turnEnded = entries.find((x) => x.type === LogEventType.TurnEnded)!;
    expect(turnEnded.seq).toBeLessThan(await channel.getCursor());
  });

  it("a later blocking wait reports only the human's next turn, not the one already answered", async () => {
    const { channel, backend } = await setup("auto");
    await waitCycle(backend, null, new Set(), undefined, null, { handoff: true });
    await channel.append({ actor: "user", type: LogEventType.CommentCreated, payload: { id: "cmt-next01" } });
    await channel.append({ actor: "user", type: LogEventType.TurnEnded });
    stdout = [];
    await expect(waitCycle(backend, null, new Set())).resolves.toBe("ok");
    const out = lastOutput();
    expect(out.status).not.toBe("handed_off");
    // The human's entries this wait reports: the new turn only, so exactly one turn end.
    const reported = (out.entries as { actor: string; type: string }[]).filter((x) => x.actor === "user").map((x) => x.type);
    expect(reported).toEqual([LogEventType.CommentCreated, LogEventType.TurnEnded]);
  });

  it("claims no wait lock, so it never supersedes a blocking waiter", async () => {
    const { channel, backend } = await setup("auto");
    await channel.claimLock("blocking-waiter");
    await waitCycle(backend, null, new Set(), undefined, null, { handoff: true });
    expect(await channel.isSuperseded("blocking-waiter")).toBe(false);
  });

  it("leaves the cursor alone when the turn marker cannot be logged", async () => {
    const { channel, backend } = await setup("auto");
    await channel.setCursor(1);
    const append = channel.append.bind(channel);
    vi.spyOn(channel, "append").mockImplementation(async (event) => {
      if (event.type === LogEventType.AgentRevised) throw new Error("log is write-degraded");
      return append(event);
    });
    await expect(waitCycle(backend, null, new Set(), undefined, null, { handoff: true })).resolves.toBe("ok");
    expect(await channel.getCursor()).toBe(1);
    expect(lastOutput()).toMatchObject({ status: "handed_off", cursor: 1 });
  });
});

// The handoff returns only after the gate: an edit the gate refuses ends the turn with the refusal,
// logs no turn marker (the editor stays locked for the agent's fix) and leaves the cursor alone.
describe("waitCycle with handoff — the gate still runs first", () => {
  const comment = { id: "cmt-abc123", author: "a", date: "2026-01-01T00:00:00Z", resolved: false, text: "Why Postgres?" };
  const ANCHORED = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment] });
  const ANCHOR_DROPPED = serialize({ body: "Use SQLite now.", comments: [comment] });
  const DOUBLED = serialize({ body: "Use [Postgres](#cmt-abc123) and [again](#cmt-abc123).", comments: [comment] });

  async function refusal(doc: string, confirmed: Set<string> = new Set()) {
    const { channel, store, backend } = await setup("auto", doc, ANCHORED);
    const cursorBefore = await channel.getCursor();
    const outcome = await waitCycle(backend, null, confirmed, undefined, null, { handoff: true });
    const types = (await channel.readSince(0)).entries.map((x) => x.type);
    return { channel, store, outcome, out: lastOutput(), types, cursorBefore };
  }

  it("an edit that drops an anchored comment returns confirm_required, not handed_off", async () => {
    const { channel, store, outcome, out, types, cursorBefore } = await refusal(ANCHOR_DROPPED);
    expect(outcome).toBe("exiting");
    expect(out).toMatchObject({ status: "confirm_required", lost: [{ id: "cmt-abc123" }] });
    expect(types).not.toContain(LogEventType.AgentRevised);
    expect(await channel.getCursor()).toBe(cursorBefore);
    expect(await store.getCanonical()).toBe(ANCHORED);
    expect(exit).toHaveBeenCalledWith(3);
  });

  it("a corrupt document returns integrity_error, not handed_off", async () => {
    const { channel, outcome, out, types, cursorBefore } = await refusal(DOUBLED);
    expect(outcome).toBe("exiting");
    expect(out.status).toBe("integrity_error");
    expect(types).not.toContain(LogEventType.AgentRevised);
    expect(await channel.getCursor()).toBe(cursorBefore);
    expect(exit).toHaveBeenCalledWith(2);
  });

  it("the same edit hands off once the deletion is confirmed", async () => {
    const { store, outcome, out, types } = await refusal(ANCHOR_DROPPED, new Set(["cmt-abc123"]));
    expect(outcome).toBe("ok");
    expect(out.status).toBe("handed_off");
    expect(types.at(-1)).toBe(LogEventType.AgentRevised);
    expect(await store.getCanonical()).not.toContain("cmt-abc123");
    expect(exit).not.toHaveBeenCalled();
  });
});
