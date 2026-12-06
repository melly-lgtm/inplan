// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `wait --handoff`: the agent's turn is processed exactly as a blocking wait processes it — gate,
// park or land, turn marker — and then the run returns instead of waiting for the human. For hosts
// whose agent turns are bounded and that start the next turn themselves.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogEventType, MemoryControlChannel, MemoryDocumentStore } from "@inplan/core/node";
import { waitCycle, type WaitBackend } from "../src/cli";
import { proposedContent } from "./helpers";

const DOC_A = "# Plan\n\nOriginal body.\n\n<!--inplan\n[]\n-->\n";
const DOC_B = "# Plan\n\nAgent-edited body.\n\n<!--inplan\n[]\n-->\n";

let home: string;
let stdout: string[];
beforeEach(() => {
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
});

async function setup(acceptance: "auto" | "review") {
  const channel = new MemoryControlChannel();
  await channel.append({ actor: "user", type: LogEventType.ModeChanged, payload: { cadence: "turn", acceptance, wake: "turn-end", locksEditor: true } });
  const store = new MemoryDocumentStore(DOC_B);
  await store.setCanonical(DOC_A);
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
