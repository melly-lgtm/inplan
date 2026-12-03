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

async function mountApp(withDurable = true) {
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
  await act(async () => {
    screen.getByRole("button", { name: /^Instant$/ }).click();
  });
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

  it("ignores an ack while newer edits are unsaved", async () => {
    await mountApp();
    vi.useFakeTimers();
    await edit("First.");
    await advance(5100);
    await edit("Second, not yet saved."); // dirty again
    await fireAck(); // covers only the earlier save
    expect(document.body.textContent).toContain("unsaved");
    expect(status()).toBe("auto-saving…");
  });

  it("does not overwrite unrelated status when no save is pending", async () => {
    await mountApp();
    await fireAck();
    expect(status()).not.toBe("saved");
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
