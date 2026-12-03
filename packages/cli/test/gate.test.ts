// SPDX-License-Identifier: AGPL-3.0-or-later

import { checkIntegrity, parse, serialize } from "@inplan/core";
import { describe, expect, it } from "vitest";
import { evaluateAgentEdit } from "../src/gate";

const comment = { id: "cmt-abc123", author: "a", date: "d", resolved: false, text: "?" };
const canonicalText = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment] });
const lostText = serialize({ body: "Use SQLite now.", comments: [comment] });
const danglingText = serialize({ body: "Use [x](#cmt-zzzzzz).", comments: [] });

describe("evaluateAgentEdit", () => {
  it("accepts an unchanged document", () => {
    const ev = evaluateAgentEdit(canonicalText, canonicalText, new Set());
    expect(ev.changed).toBe(false);
    expect(ev.lost).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("flags an unconfirmed lost comment without erroring on integrity", () => {
    const ev = evaluateAgentEdit(canonicalText, lostText, new Set());
    expect(ev.lost.map((c) => c.id)).toEqual(["cmt-abc123"]);
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-abc123"]);
    expect(ev.removedIds).toEqual([]);
    expect(ev.integrityOk).toBe(true); // span_missing_link is handled by the gate, not a hard error
  });

  it("removes a confirmed lost comment from the accepted document", () => {
    const ev = evaluateAgentEdit(canonicalText, lostText, new Set(["cmt-abc123"]));
    expect(ev.unconfirmed).toEqual([]);
    expect(ev.removedIds).toEqual(["cmt-abc123"]);
    expect(parse(ev.acceptedText).comments).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("reports structural corruption as a hard integrity error", () => {
    const ev = evaluateAgentEdit(canonicalText, danglingText, new Set());
    expect(ev.integrityOk).toBe(false);
    expect(ev.integrityErrors.map((e) => e.code)).toContain("dangling_link");
  });

  // #118: corruption the canonical already carries must not lock the agent out of the document.
  describe("inherited corruption", () => {
    const doubled = serialize({ body: "Use [Postgres](#cmt-abc123) and [again](#cmt-abc123).", comments: [comment] });

    it("accepts an unchanged document whose canonical is already corrupt", () => {
      const ev = evaluateAgentEdit(doubled, doubled, new Set());
      expect(ev.integrityErrors).toEqual([]);
      expect(ev.integrityOk).toBe(true);
    });

    it("accepts an unrelated edit to an already-corrupt canonical", () => {
      const edited = doubled.replace("Use ", "We use ");
      const ev = evaluateAgentEdit(doubled, edited, new Set());
      expect(ev.changed).toBe(true);
      expect(ev.integrityOk).toBe(true);
    });

    it("still refuses corruption the edit introduces", () => {
      const ev = evaluateAgentEdit(canonicalText, doubled, new Set());
      expect(ev.integrityOk).toBe(false);
      expect(ev.integrityErrors.map((e) => e.code)).toEqual(["span_duplicate_link"]);
    });

    it("refuses an edit that makes an inherited error worse (a third link to a doubled span)", () => {
      const tripled = doubled.replace("Use ", "Use [more](#cmt-abc123) ");
      const ev = evaluateAgentEdit(doubled, tripled, new Set());
      expect(ev.integrityOk).toBe(false);
      expect(ev.integrityErrors).toEqual([expect.objectContaining({ code: "span_duplicate_link", commentId: "cmt-abc123", message: expect.stringContaining("3 anchor links") })]);
    });

    it("accepts the edit that repairs the inherited error", () => {
      const ev = evaluateAgentEdit(doubled, canonicalText, new Set());
      expect(ev.integrityOk).toBe(true);
    });

    it("an inherited missing_parent does not interfere with confirming a removal and its replies", () => {
      const orphan = { id: "cmt-orp111", parentId: "cmt-gone11", author: "a", date: "d", resolved: false, text: "orphan" };
      const reply = { id: "cmt-rep111", parentId: "cmt-abc123", author: "a", date: "d", resolved: false, text: "reply" };
      const base = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment, reply, orphan] });
      const edited = serialize({ body: "Use SQLite.", comments: [comment, reply, orphan] });
      expect(checkIntegrity(parse(base)).errors).toContainEqual(expect.objectContaining({ code: "missing_parent", commentId: "cmt-orp111" })); // really inherited

      // Confirming the span AND its reply removes both; the orphan's inherited error is not the edit's.
      const all = evaluateAgentEdit(base, edited, new Set(["cmt-abc123", "cmt-rep111"]));
      expect(all.removedIds.sort()).toEqual(["cmt-abc123", "cmt-rep111"]);
      expect(all.unconfirmed).toEqual([]);
      expect(all.integrityOk).toBe(true);

      // Confirming only the span still names the reply for confirmation — the inherited orphan
      // neither hides it nor turns into a hard error.
      const partial = evaluateAgentEdit(base, edited, new Set(["cmt-abc123"]));
      expect(partial.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep111"]);
      expect(partial.integrityOk).toBe(true);
    });

    it("refuses new corruption alongside inherited corruption, reporting only the new", () => {
      const both = doubled.replace("Use ", "Use [x](#cmt-zzzzzz) ");
      const ev = evaluateAgentEdit(doubled, both, new Set());
      expect(ev.integrityOk).toBe(false);
      expect(ev.integrityErrors.map((e) => e.code)).toEqual(["dangling_link"]);
    });
  });
});

describe("evaluateAgentEdit — descendant confirmation", () => {
  const reply = { id: "cmt-rep111", parentId: "cmt-abc123", author: "a", date: "d", resolved: false, text: "reply" };
  const grandchild = { id: "cmt-rep222", parentId: "cmt-rep111", author: "a", date: "d", resolved: false, text: "reply-of-reply" };
  const canonicalWithReply = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment, reply] });
  const lostWithReply = serialize({ body: "Use SQLite now.", comments: [comment, reply] });
  const canonicalWithGrandchild = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [comment, reply, grandchild] });
  const lostWithGrandchild = serialize({ body: "Use SQLite now.", comments: [comment, reply, grandchild] });

  it("surfaces an unconfirmed dangling reply as `unconfirmed`, naming exactly what to confirm next — rather than a bare missing_parent error", () => {
    const ev = evaluateAgentEdit(canonicalWithReply, lostWithReply, new Set(["cmt-abc123"]));
    expect(ev.removedIds).toEqual(["cmt-abc123"]);
    expect(parse(ev.acceptedText).comments.map((c) => c.id)).toEqual(["cmt-rep111"]);
    // The reply isn't silently dropped OR left to fail as a generic integrity error — it's named
    // in `unconfirmed`, same signal as a newly-orphaned root, so `wait`'s confirm_required response
    // tells the caller exactly which id to add next time instead of them inferring it from an error.
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep111"]);
    expect(ev.integrityOk).toBe(true);
  });

  it("removes a confirmed reply along with its confirmed orphaned parent", () => {
    const ev = evaluateAgentEdit(canonicalWithReply, lostWithReply, new Set(["cmt-abc123", "cmt-rep111"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123", "cmt-rep111"]));
    expect(parse(ev.acceptedText).comments).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("cascades transitively through a reply-of-reply when the whole chain is confirmed", () => {
    const ev = evaluateAgentEdit(canonicalWithGrandchild, lostWithGrandchild, new Set(["cmt-abc123", "cmt-rep111", "cmt-rep222"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123", "cmt-rep111", "cmt-rep222"]));
    expect(parse(ev.acceptedText).comments).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("does not skip ahead past an unconfirmed middle reply, even if the grandchild is confirmed", () => {
    const ev = evaluateAgentEdit(canonicalWithGrandchild, lostWithGrandchild, new Set(["cmt-abc123", "cmt-rep222"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123"]));
    expect(parse(ev.acceptedText).comments.map((c) => c.id).sort()).toEqual(["cmt-rep111", "cmt-rep222"]);
    // Only the middle reply dangles (its parent was removed); the grandchild's own parent — the
    // middle reply — is still present in the accepted doc, so it isn't itself flagged.
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep111"]);
    expect(ev.integrityOk).toBe(true);
  });

  it("cascades regardless of array order — a descendant listed before its ancestor still gets pulled in", () => {
    // Reversed order: grandchild, then reply, then root. A single non-repeating pass over the
    // array (in this order) would reach the grandchild before its parent (the reply) has been
    // added to the removal set, and never revisit it — so it would wrongly leave the grandchild
    // dangling. The fixpoint loop (repeat until nothing new is added) doesn't depend on order.
    const reversedCanonical = serialize({ body: "Use [Postgres](#cmt-abc123).", comments: [grandchild, reply, comment] });
    const reversedLost = serialize({ body: "Use SQLite now.", comments: [grandchild, reply, comment] });
    const ev = evaluateAgentEdit(reversedCanonical, reversedLost, new Set(["cmt-abc123", "cmt-rep111", "cmt-rep222"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123", "cmt-rep111", "cmt-rep222"]));
    expect(parse(ev.acceptedText).comments).toEqual([]);
    expect(ev.unconfirmed).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("requires confirmation for a reply deleted outright from current, not just left dangling", () => {
    // This edit didn't just orphan the root and leave the reply in place — it removed the reply
    // object entirely, so it's present in canonical but absent from current altogether. Nothing in
    // current alone can reveal that a reply ever existed there, let alone that its removal was never
    // confirmed — the descendant scan has to fall back to canonical to still catch it.
    const currentWithoutReply = serialize({ body: "Use SQLite now.", comments: [comment] });
    const ev = evaluateAgentEdit(canonicalWithReply, currentWithoutReply, new Set(["cmt-abc123"]));
    expect(ev.removedIds).toEqual(["cmt-abc123"]);
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep111"]);
    expect(ev.integrityOk).toBe(true); // gated via `unconfirmed`, same as any other dangling descendant
  });

  it("requires confirmation for a grandchild deleted outright, even with its parent reply confirmed and intact", () => {
    const currentWithoutGrandchild = serialize({ body: "Use SQLite now.", comments: [comment, reply] });
    const ev = evaluateAgentEdit(canonicalWithGrandchild, currentWithoutGrandchild, new Set(["cmt-abc123", "cmt-rep111"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123", "cmt-rep111"]));
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep222"]);
    expect(ev.integrityOk).toBe(true);
  });

  it("accepts an outright-deleted descendant once it's also confirmed", () => {
    const currentWithoutReply = serialize({ body: "Use SQLite now.", comments: [comment] });
    const ev = evaluateAgentEdit(canonicalWithReply, currentWithoutReply, new Set(["cmt-abc123", "cmt-rep111"]));
    expect(new Set(ev.removedIds)).toEqual(new Set(["cmt-abc123", "cmt-rep111"]));
    expect(ev.unconfirmed).toEqual([]);
    expect(ev.integrityOk).toBe(true);
  });

  it("uses canonical parentage to catch a descendant current reparented away, not current's relabeled shape", () => {
    // The reply's *current* object no longer claims any relation to cmt-abc123 at all — its
    // parentId is gone and it's now `anchor: "doc"`, as if it had always been an independent
    // top-level comment. If the graph trusted current's shape for ancestry, this would silently
    // succeed with the reply detached and never named. Canonical still records it as a reply to
    // the parent being removed, so it must still be confirmed.
    const reparented = { id: "cmt-rep111", anchor: "doc" as const, author: "a", date: "d", resolved: false, text: "reply" };
    const currentReparented = serialize({ body: "Use SQLite now.", comments: [comment, reparented] });
    const ev = evaluateAgentEdit(canonicalWithReply, currentReparented, new Set(["cmt-abc123"]));
    expect(ev.removedIds).toEqual(["cmt-abc123"]);
    expect(ev.unconfirmed.map((c) => c.id)).toEqual(["cmt-rep111"]);
  });
});
