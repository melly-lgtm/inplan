// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An editor opened while the agent holds the turn (a reload, or the document reopened after Finish
// turn) opens locked, as the editor that handed the turn over is: "Agent is thinking", editing off,
// "take back control" on offer. Before, only the editor's own Finish turn locked it, so a reopen
// mid-turn put an editable page in front of the human while the agent was still writing.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryApi } from "../src/memoryApi";
import type { DocPayload } from "../src/api";

vi.mock("../src/SourceEditor", () => ({
  SourceEditor: forwardRef(function SourceEditorStub(_props: unknown, ref: React.Ref<unknown>) {
    useImperativeHandle(ref, () => ({ scrollToLine() {}, selectRange() {} }));
    return null;
  }),
}));

afterEach(() => cleanup());

const DOC = "# Plan\n\nHello world.\n\n<!--inplan v1\n[]\n-->\n";

function mount(agentTurn: boolean) {
  document.body.innerHTML = '<div id="root"></div>';
  const mem = createMemoryApi({ content: DOC });
  const load = mem.api.load.bind(mem.api);
  mem.api.load = async (): Promise<DocPayload> => ({ ...(await load()), ...(agentTurn ? { agentTurn } : {}) });
  (window as unknown as { api: unknown }).api = mem.api;
  return mem;
}

async function renderApp(): Promise<void> {
  const { App } = await import("../src/App");
  render(<App />);
  await waitFor(() => expect(document.body.textContent).toContain("Hello world."));
}

const saveBtn = () => screen.getByRole("button", { name: /save/i }) as HTMLButtonElement;
const finishBtn = () => screen.getByRole("button", { name: /finish turn/i }) as HTMLButtonElement;

describe("opening while the agent holds the turn", () => {
  it("opens locked, and unlocks when the agent answers", async () => {
    const mem = mount(true);
    await renderApp();
    await waitFor(() => expect(document.body.textContent).toMatch(/Agent is thinking/i));
    expect(saveBtn().disabled).toBe(true);
    expect(finishBtn().disabled).toBe(true);
    mem.agent.markActive(); // the agent's turn marker (`wait`, `wait --handoff`)
    await waitFor(() => expect(saveBtn().disabled).toBe(false));
    expect(document.body.textContent).not.toMatch(/Agent is thinking/i);
  });

  it("offers take back control, which unlocks and is logged", async () => {
    const mem = mount(true);
    await renderApp();
    await waitFor(() => expect(saveBtn().disabled).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: /take back control/i }));
    await waitFor(() => expect(saveBtn().disabled).toBe(false));
    expect((await mem.agent.log()).map((e) => e.type)).toContain("human_reclaimed");
  });

  it("opens editable on the human's turn", async () => {
    mount(false);
    await renderApp();
    expect(saveBtn().disabled).toBe(false);
    expect(document.body.textContent).not.toMatch(/Agent is thinking/i);
  });
});
