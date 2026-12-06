// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentTurnFrom, appendLog, LogEventType, parseLog, readLog, readLogSince, serializeLogEntry } from "../src/node";

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ap-log-"));
  logPath = join(dir, "doc.log.jsonl");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("control log", () => {
  it("assigns increasing seq numbers and persists entries", () => {
    const a = appendLog(logPath, { actor: "agent", type: LogEventType.EditorPid, payload: { pid: 123 } });
    const b = appendLog(logPath, { actor: "user", type: LogEventType.CommentCreated, payload: { id: "cmt-abc123" } });
    expect(a.seq).toBe(1);
    expect(b.seq).toBe(2);

    const all = readLog(logPath);
    expect(all).toHaveLength(2);
    expect(all[1]!.type).toBe(LogEventType.CommentCreated);
    expect(all[0]!.ts).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("reads only entries past the cursor and reports the new cursor", () => {
    appendLog(logPath, { actor: "user", type: LogEventType.CommentCreated });
    appendLog(logPath, { actor: "user", type: LogEventType.TurnEnded });
    const since = readLogSince(logPath, 1);
    expect(since.entries.map((e) => e.seq)).toEqual([2]);
    expect(since.cursor).toBe(2);
  });

  it("returns empty for a missing log file", () => {
    expect(readLog(join(dir, "nope.jsonl"))).toEqual([]);
    expect(readLogSince(join(dir, "nope.jsonl"), 0)).toEqual({ entries: [], cursor: 0 });
  });

  it("serializes and parses round-trip", () => {
    const entry = { seq: 7, ts: "2026-05-29T00:00:00Z", actor: "agent" as const, type: "x", payload: { a: 1 } };
    expect(parseLog(serializeLogEntry(entry))).toEqual([entry]);
  });
});

describe("agentTurnFrom", () => {
  let seq = 0;
  const e = (actor: "user" | "agent", type: string) => ({ seq: ++seq, ts: "2026-01-01T00:00:00.000Z", actor, type });

  it("is the agent's turn from the human's Finish turn until the agent answers", () => {
    expect(agentTurnFrom([])).toBe(false);
    expect(agentTurnFrom([e("agent", LogEventType.AgentRevised), e("user", LogEventType.TurnEnded)])).toBe(true);
    // Messages, comments and the editor's bookkeeping are not an answer: the agent is mid-turn.
    expect(
      agentTurnFrom([
        e("user", LogEventType.TurnEnded),
        e("agent", LogEventType.AgentMessage),
        e("agent", LogEventType.CommentCreated),
        e("agent", LogEventType.EditorPid),
        e("user", LogEventType.SettingsChanged),
      ]),
    ).toBe(true);
  });

  it.each([
    ["the turn marker every wait logs (handoff included)", "agent", LogEventType.AgentRevised],
    ["a landed edit", "agent", LogEventType.DocumentEdited],
    ["a parked proposal", "agent", LogEventType.AgentRevisionProposed],
    ["the human taking back control", "user", LogEventType.HumanReclaimed],
  ] as const)("ends with %s", (_, actor, type) => {
    expect(agentTurnFrom([e("user", LogEventType.TurnEnded), e(actor, type)])).toBe(false);
  });

  it("is not ended by the window closing, nor by the human's own saves; a later Finish turn starts another", () => {
    expect(agentTurnFrom([e("user", LogEventType.TurnEnded), e("user", LogEventType.SessionClosed)])).toBe(true);
    expect(agentTurnFrom([e("user", LogEventType.DocumentEdited)])).toBe(false); // Instant mode: no turn to hold
    expect(agentTurnFrom([e("user", LogEventType.TurnEnded), e("agent", LogEventType.AgentRevised), e("user", LogEventType.TurnEnded)])).toBe(true);
  });
});
