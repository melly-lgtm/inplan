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
/** The agent's second pass at the same draft. */
const DRAFT2_BODY = "# Plan\n\nThe agent's revised draft.\n";
const DRAFT2 = `${DRAFT2_BODY}\n<!--inplan v1\n[]\n-->\n`;
const BLANK_LANDING = "\n\n<!--inplan v1\n[]\n-->\n";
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

async function addDocComment(text: string) {
  const rail = screen.queryByRole("button", { name: /^Comments$/ });
  if (rail) await act(async () => rail.click()); // the composer lives in the comments rail
  await act(async () => {
    screen.getByRole("button", { name: /comment on doc/i }).click();
  });
  const ta = await screen.findByPlaceholderText(/Add a comment/i);
  await act(async () => {
    fireEvent.change(ta, { target: { value: text } });
  });
  await act(async () => {
    screen.getByRole("button", { name: /^comment$/i }).click();
  });
  await waitFor(() => expect(document.body.textContent).toContain(text));
  const source = screen.queryByRole("button", { name: /^Source$/ });
  if (rail && source) await act(async () => source.click());
}

/** Mount BASE, then make it dirty with the body untouched: add a comment (persisted at once) and
 *  undo it. Leaves the Source pane mounted. */
async function dirtyByUndoneComment() {
  const { App } = await import("../src/App");
  render(<App />);
  await waitFor(() => expect(document.body.textContent).toContain("The original body."));
  await addDocComment("My own note.");
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "z", metaKey: true }); // undo it: unsaved, body untouched
  });
  await waitFor(() => expect(document.body.textContent).toContain("unsaved"));
  await act(async () => {
    screen.getByRole("button", { name: /^Source$/ }).click();
  });
  await waitFor(() => expect(emitEdit).toBeTruthy());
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

  it.each([
    ["no trailing newline", MINE],
    ["one trailing newline", `${MINE}\n`],
    ["a blank line already", `${MINE}\n\n`],
  ])("separates the draft from the human's text by exactly one blank line (%s)", async (_, typed) => {
    await mountAndType(typed);
    await act(async () => {
      agent.externalChange(DRAFT);
    });
    expect(shown).toBe(`${MINE}\n\n# Plan\n\nThe agent's first draft.`);
  });

  it("whitespace typed into the empty document is not text to keep: the draft is taken outright", async () => {
    // Whitespace serializes away, so the buffer may not even read as dirty: either way the draft
    // must be what is shown, alone, and not spliced below a blank "text of the human's".
    const { App } = await import("../src/App");
    render(<App />);
    const source = await screen.findByRole("button", { name: /^Source$/ });
    await act(async () => {
      source.click();
    });
    await waitFor(() => expect(emitEdit).toBeTruthy());
    await act(async () => {
      emitEdit?.("  \n");
    });
    await act(async () => {
      agent.externalChange(DRAFT);
    });
    expect(shown).toBe("# Plan\n\nThe agent's first draft.");
    expect(document.body.textContent).not.toContain("Both are kept");
  });

  it("a blank agent landing on the empty base leaves the human's text alone", async () => {
    await mountAndType(MINE);
    await act(async () => {
      agent.externalChange(BLANK_LANDING);
    });
    expect(shown).toBe(MINE);
    expect(document.body.textContent).not.toContain("Both are kept");
    expect(document.body.textContent).not.toContain("its version is shown");
  });

  it("the agent revising its kept draft replaces the draft below the human's text, once", async () => {
    await mountAndType(MINE);
    await act(async () => {
      agent.externalChange(DRAFT);
    });

    await act(async () => {
      agent.externalChange(DRAFT2);
    });

    expect(shown).toBe(`${MINE}\n\n# Plan\n\nThe agent's revised draft.`);
    expect(document.body.textContent).toContain("revised its draft");
    const written = await save();
    expect(written).toContain(MINE);
    expect(written).toContain("The agent's revised draft."); // the revision survives the save
    expect(written).not.toContain("The agent's first draft.");
  });

  it("once the human edits after a kept draft, a revision is left unreconciled rather than guessed at", async () => {
    await mountAndType(MINE);
    await act(async () => {
      agent.externalChange(DRAFT);
    });
    const edited = `${shown}\n\nMy reply to the draft.`;
    await act(async () => {
      emitEdit?.(edited);
    });

    await act(async () => {
      agent.externalChange(DRAFT2);
    });

    expect(shown).toBe(edited);
    expect(shown.split("The agent's first draft.").length - 1).toBe(1);
    expect(shown).not.toContain("The agent's revised draft.");
    expect(document.body.textContent).toContain("Save or reopen");
  });

  it("a save retires the kept draft as the baseline: the next landing is judged against what was saved", async () => {
    await mountAndType(MINE);
    await act(async () => {
      agent.externalChange(DRAFT);
    });
    // A human comment persists the WHOLE document at once (file-backed single writer): the file now
    // holds MINE + the draft, and that is the new saved baseline.
    await addDocComment("My own note.");
    await waitFor(() => expect(document.body.textContent).not.toContain("unsaved"));
    await act(async () => {
      emitEdit?.(`${shown}\n\nMore of mine.`);
    });

    // The draft again, now with a question — but without the human's saved text. Against the held
    // draft this would read as comment-only; against the save it is the agent changing the body.
    await act(async () => {
      agent.externalChange(DRAFT_ASKED);
    });

    expect(shown).toContain("More of mine.");
    expect(document.body.textContent).toContain("changed the body");
  });

  it("an unsaved buffer whose BODY the human has not moved simply takes the agent's body", async () => {
    // Dirty from an app-level action (undoing a saved comment), not from typing: the agent's body
    // is the only body change, so there is nothing of the human's to keep but their comments.
    session(BASE);
    await dirtyByUndoneComment();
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
