// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Durable-save status for hosts that confirm server persistence (`Api.onDurable`): a canonical
// save shows "auto-saving…" until the host acknowledges it, then "saved"; an ack never claims newer
// unsaved work is safe or overwrites unrelated status; a missing ack surfaces an unconfirmed-save
// message instead of leaving "saving" up forever. Hosts without the channel keep the old copy.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryApi } from "../src/memoryApi";
import { INSTANT_TEST_MODE } from "./testModes";

let emitEdit: ((body: string) => void) | null = null;

vi.mock("../src/SourceEditor", () => ({
  SourceEditor: forwardRef(function SourceEditorStub(props: { onChange?: (body: string) => void }, ref: React.Ref<unknown>) {
    emitEdit = props.onChange ?? null;
    useImperativeHandle(ref, () => ({ scrollToLine() {}, selectRange() {} }));
    return null;
  }),
}));

const DOC = "# Plan\n\nOriginal body.\n\n<!--inplan v1\n[]\n-->\n";
const body = (s: string) => `# Plan\n\n${s}\n\n<!--inplan v1\n[]\n-->\n`;
const UNCONFIRMED = "Couldn't confirm your changes are saved";

let ack: (() => void) | null = null;
let unsubscribed = 0;

async function mountApp(withDurable = true, instant = true) {
  localStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  const session = createMemoryApi({ content: DOC });
  session.api.extraModes = [INSTANT_TEST_MODE];
  if (withDurable) {
    session.api.onDurable = (cb) => {
      ack = cb;
      return () => {
        unsubscribed++;
        ack = null;
      };
    };
  }
  (window as unknown as { api: unknown }).api = session.api;
  const { App } = await import("../src/App");
  const view = render(<App />);
  await waitFor(() => expect(document.body.textContent).toContain("Original body."));
  await act(async () => {
    screen.getByRole("button", { name: /^Source$/ }).click();
  });
  await waitFor(() => expect(emitEdit).toBeTruthy());
  if (instant) {
    await act(async () => {
      screen.getByRole("button", { name: /^Instant$/ }).click();
    });
  }
  return view;
}

async function edit(s: string) {
  await act(async () => {
    emitEdit?.(body(s));
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function clickSave() {
  await act(async () => {
    screen.getByRole("button", { name: /^Save/ }).click();
  });
}

async function fireAck() {
  await act(async () => {
    ack?.();
  });
}

const status = () => document.querySelector(".ap-status-msg")?.textContent ?? "";

afterEach(() => {
  cleanup();
  emitEdit = null;
  ack = null;
  unsubscribed = 0;
  vi.useRealTimers();
});

describe("durable save acknowledgement", () => {
  it("shows saving until the host acknowledges persistence, then saved", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("Edited.");
    await advance(5100); // past the instant autosave debounce
    expect(status()).toContain("auto-saving…");
    await fireAck();
    expect(status()).toBe("saved");
  });

  // The fake host models the real contract: it fires only when storage covers the editor's
  // CURRENT state. So an ack fired after an edit means that edit was stored.
  it("ignores an ack while newer edits are unsaved, without settling the earlier save", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("First.");
    await advance(5100); // canonical autosave of First → waiting
    await edit("Second, not yet saved."); // dirty again
    await fireAck();
    expect(document.body.textContent).toContain("unsaved");
    expect(status()).toBe("auto-saving…"); // the First save is not claimed by an ack of other content
  });

  it("a stale ack (for earlier content) never settles a later save", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("First.");
    await fireAck(); // storage covers First
    await edit("Second.");
    await advance(5100); // autosave of Second
    expect(status()).toBe("auto-saving…"); // the First ack does not cover Second
    await fireAck(); // storage now covers Second
    expect(status()).toBe("saved");
  });

  it("does not overwrite unrelated status when no save is pending", async () => {
    await mountApp();
    const before = status();
    await fireAck();
    expect(status()).toBe(before);
  });

  it("an ack that arrives before the autosave settles it immediately", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("Persisted before autosave.");
    await fireAck(); // the server persisted the live edit before the debounced autosave ran
    await advance(5100);
    expect(status()).toBe("saved");
  });

  it("surfaces an unconfirmed save when no ack arrives, and recovers on a late ack", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("Never acknowledged.");
    await advance(5100);
    expect(status()).toBe("auto-saving…");
    await advance(30_000);
    expect(status()).toContain(UNCONFIRMED);
    await fireAck();
    expect(status()).toBe("saved");
  });

  it("manual Save on a durable host waits for the ack, then shows saved", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("Saved by hand.");
    await clickSave();
    expect(status()).toBe("auto-saving…");
    await fireAck();
    expect(status()).toBe("saved");
  });

  it("manual Save on a host without the ack channel shows saved at once", async () => {
    await mountApp(false);
    await edit("Saved by hand.");
    await clickSave();
    expect(status()).toBe("saved");
  });

  it("a checkpoint (backup) Save shows checkpoint saved, and an ack leaves it alone", async () => {
    await mountApp(true, false); // Turn mode: Save writes a backup checkpoint
    await edit("Checkpointed.");
    await clickSave();
    expect(status()).toBe("checkpoint saved");
    await fireAck();
    expect(status()).toBe("checkpoint saved");
  });

  it("unsubscribes on unmount", async () => {
    const view = await mountApp();
    expect(ack).toBeTruthy();
    view.unmount();
    expect(unsubscribed).toBe(1);
  });

  it("hosts without the ack channel keep the plain autosave status", async () => {
    await mountApp(false);
    vi.useFakeTimers();
    await edit("No durable host.");
    await advance(5100);
    expect(status()).toBe("auto-saving…");
    await advance(30_000);
    expect(status()).toBe("auto-saving…");
  });
});
