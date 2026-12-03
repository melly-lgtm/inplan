// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// #131, file-backed: an agent body that LANDS while the human has unsaved text used to be kept out
// of the buffer wholesale, so the human's next save wrote the buffer over the file and the agent's
// prose was gone, unseen. The open-then-fill flow — an EMPTY document the human starts typing into
// while the agent writes its first draft — is the common shape, and an empty base is not a merge
// problem: both sides are insertions into nothing, so both are kept.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SaveOptions } from "../src/api";
import { createMemoryApi, type MemoryAgent } from "../src/memoryApi";

/** The latest onChange handed to the stubbed SourceEditor: calling it is a human keystroke. */
let emitEdit: ((body: string) => void) | null = null;
/** The body the stubbed SourceEditor was last handed — what the human is looking at. */
let shown = "";

vi.mock("../src/SourceEditor", () => ({
  SourceEditor: forwardRef(function SourceEditorStub(props: { value: string; onChange?: (body: string) => void }, ref: React.Ref<unknown>) {
    emitEdit = props.onChange ?? null;
    shown = props.value;
    useImperativeHandle(ref, () => ({ scrollToLine() {}, selectRange() {} }));
    return null;
  }),
}));

const EMPTY = "";
const MINE = "A note I am typing";
const DRAFT_BODY = "# Plan\n\nThe agent's first draft.\n";
const DRAFT = `${DRAFT_BODY}\n<!--inplan v1\n[]\n-->\n`;
const QUESTION = JSON.stringify([
  { id: "cmt-q1", author: "Agent <a@b>", date: "2026-01-01T00:00:00Z", resolved: false, anchor: "doc", text: "Which datastore should this use?" },
]);
/** The same draft, now with a question beside it: a comment-only landing after the fill. */
const DRAFT_ASKED = `${DRAFT_BODY}\n<!--inplan v1\n${QUESTION}\n-->\n`;
const BASE = "# Plan\n\nThe original body.\n\n<!--inplan v1\n[]\n-->\n";
const REWROTE = "# Plan\n\nThe agent's rewritten body.\n\n<!--inplan v1\n[]\n-->\n";

let agent: MemoryAgent;
let saved: string[];

function session(content: string) {
  const s = createMemoryApi({ content });
  const save = s.api.save.bind(s.api);
  saved = [];
  s.api.save = (c: string, o: SaveOptions) => {
    saved.push(c);
    return save(c, o);
  };
  (window as unknown as { api: unknown }).api = s.api;
  agent = s.agent;
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<div id="root"></div>';
  session(EMPTY);
});
afterEach(() => {
  cleanup();
  emitEdit = null;
  shown = "";
});

async function mountAndType(text: string) {
  const { App } = await import("../src/App");
  render(<App />);
  const source = await screen.findByRole("button", { name: /^Source$/ });
  await act(async () => {
    source.click(); // mount the stub, capture onChange
  });
  await waitFor(() => expect(emitEdit).toBeTruthy());
  await act(async () => {
    emitEdit?.(text); // typed, NOT saved
  });
  expect(document.body.textContent).toContain("unsaved");
}

async function save() {
  await act(async () => void fireEvent.keyDown(document, { key: "s", metaKey: true }));
  await waitFor(() => expect(saved.length).toBeGreaterThan(0));
  return saved[saved.length - 1]!;
}

describe("an agent draft landing on an unsaved EMPTY document (#131)", () => {
  it("keeps both: the human's text where it is, the agent's draft after it — and the save writes both", async () => {
    await mountAndType(MINE);

    await act(async () => {
      agent.externalChange(DRAFT);
    });

    expect(shown).toBe(`${MINE}\n\n# Plan\n\nThe agent's first draft.`); // on screen, not just on disk
    expect(document.body.textContent).toContain("Both are kept");
    expect(document.body.textContent).toContain("unsaved"); // still theirs to save

    const written = await save();
    expect(written).toContain(MINE);
    expect(written).toContain("The agent's first draft."); // the agent's prose survives the save
  });

  it("a comment landing after the kept draft does not append the draft a second time", async () => {
    await mountAndType(MINE);
    await act(async () => {
      agent.externalChange(DRAFT);
    });

    await act(async () => {
      agent.externalChange(DRAFT_ASKED);
    });

    expect(shown.split("The agent's first draft.").length - 1).toBe(1);
    expect(document.body.textContent).toContain("The agent left a comment");
    expect(document.body.textContent).not.toContain("changed the body"); // its body IS shown
  });

  it("an unsaved buffer whose BODY the human has not moved simply takes the agent's body", async () => {
    // Dirty from an app-level action (undoing a saved comment), not from typing: the agent's body
    // is the only body change, so there is nothing of the human's to keep but their comments.
    session(BASE);
    const { App } = await import("../src/App");
    render(<App />);
    await waitFor(() => expect(document.body.textContent).toContain("The original body."));
    await act(async () => {
      screen.getByRole("button", { name: /comment on doc/i }).click();
    });
    const ta = await screen.findByPlaceholderText(/Add a comment/i);
    await act(async () => {
      fireEvent.change(ta, { target: { value: "My own note." } });
    });
    await act(async () => {
      screen.getByRole("button", { name: /^comment$/i }).click();
    });
    await waitFor(() => expect(document.body.textContent).toContain("My own note."));
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "z", metaKey: true }); // undo it: unsaved, body untouched
    });
    await waitFor(() => expect(document.body.textContent).toContain("unsaved"));
    await act(async () => {
      screen.getByRole("button", { name: /^Source$/ }).click();
    });
    await waitFor(() => expect(emitEdit).toBeTruthy());
    saved.length = 0;

    await act(async () => {
      agent.externalChange(REWROTE);
    });

    expect(shown).toBe("# Plan\n\nThe agent's rewritten body.");
    expect(document.body.textContent).toContain("its version is shown");
    expect(document.body.textContent).toContain("unsaved"); // the undo is still theirs to save
    const written = await save();
    expect(written).toContain("The agent's rewritten body.");
    expect(written).not.toContain("My own note.");
  });

  it("a non-empty base both sides moved is still left unreconciled — no merge is attempted", async () => {
    session(BASE);
    const { App } = await import("../src/App");
    render(<App />);
    await waitFor(() => expect(document.body.textContent).toContain("The original body."));
    await act(async () => {
      screen.getByRole("button", { name: /^Source$/ }).click();
    });
    await waitFor(() => expect(emitEdit).toBeTruthy());
    await act(async () => {
      emitEdit?.("# Plan\n\nMy own rewrite.\n");
    });

    await act(async () => {
      agent.externalChange(REWROTE);
    });

    expect(shown).toBe("# Plan\n\nMy own rewrite.\n");
    expect(document.body.textContent).toContain("Save or reopen");
  });
});
