// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../src/App";
import { setHostApi, type DocPayload } from "../src/api";
import { createMemoryApi } from "../src/memoryApi";

const DOC = '# Plan\n\nBody text.\n\n<!--inplan v1\n[' +
  '{"id":"cmt-a","anchor":"doc","text":"hello","author":"m","date":"2026-01-01T00:00:00Z","resolved":false},' +
  '{"id":"cmt-r","parentId":"cmt-a","anchor":"doc","text":"a reply","author":"m","date":"2026-01-02T00:00:00Z","resolved":false}]\n-->\n';
let written: string[];

beforeEach(() => {
  written = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (s: string) => { written.push(s); return Promise.resolve(); } } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function open(extra: Partial<DocPayload>, path = "/docs/plan.md"): Promise<{ navigate: (payload: DocPayload) => void }> {
  const session = createMemoryApi({ content: DOC, path });
  let navigated: ((payload: DocPayload) => void) | undefined;
  setHostApi({ ...session.api, load: async () => ({ ...(await session.api.load()), ...extra }), onNavigated: (cb) => { navigated = cb; return () => { navigated = undefined; }; } });
  render(<App />);
  await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
  return { navigate: (payload) => navigated?.(payload) };
}

describe("copy link to a single comment", () => {
  it("copies the clicked comment id, including a reply", async () => {
    await open({ shareLink: "https://inplan.ai/docs/plan.md", commentLinkParam: "cmt" });
    fireEvent.click(screen.getAllByTitle("More")[1]!);
    fireEvent.click(screen.getByText("Copy link to this comment"));
    expect(written).toEqual(["https://inplan.ai/docs/plan.md?cmt=cmt-r"]);
  });

  it("preserves other query parameters and replaces a stale value", async () => {
    await open({ shareLink: "https://inplan.ai/d?doc=9&cmt=old#top", commentLinkParam: "cmt" });
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    fireEvent.click(screen.getByText("Copy link to this comment"));
    expect(written).toEqual(["https://inplan.ai/d?doc=9&cmt=cmt-a#top"]);
  });

  it("does not offer a link unless the host opts in", async () => {
    await open({ shareLink: "https://inplan.ai/docs/plan.md" });
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    expect(screen.queryByText("Copy link to this comment")).toBeNull();
    expect(screen.getByText("Copy link to document")).toBeTruthy();
  });

  it.each([
    ["a local file", "/Users/me/plan.md"],
    ["a malformed URL", "http://[bad"],
  ])("does not offer a link for %s", async (_, shareLink) => {
    await open({ shareLink, commentLinkParam: "cmt" });
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    expect(screen.queryByText("Copy link to this comment")).toBeNull();
  });

  it("does not offer a link for a whitespace-only parameter", async () => {
    await open({ shareLink: "https://inplan.ai/docs/plan.md", commentLinkParam: "   " });
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    expect(screen.queryByText("Copy link to this comment")).toBeNull();
  });
  it("uses the new host link and parameter after navigation", async () => {
    const { navigate } = await open({ shareLink: "https://inplan.ai/old", commentLinkParam: "old" });
    navigate({ content: DOC, path: "/new", shareLink: "https://inplan.ai/new", commentLinkParam: "new" });
    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    fireEvent.click(screen.getByText("Copy link to this comment"));
    expect(written).toEqual(["https://inplan.ai/new?new=cmt-a"]);
  });

  it("updates and clears comment links across host navigation", async () => {
    const { navigate } = await open({ shareLink: "https://inplan.ai/old", commentLinkParam: "cmt" });
    navigate({ content: DOC, path: "/without-comments", shareLink: "https://inplan.ai/other" });
    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    expect(screen.queryByText("Copy link to this comment")).toBeNull();
    fireEvent.click(screen.getAllByTitle("More")[0]!);

    navigate({ content: DOC, path: "/new", shareLink: "https://inplan.ai/new", commentLinkParam: "new" });
    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    fireEvent.click(screen.getByText("Copy link to this comment"));
    expect(written).toEqual(["https://inplan.ai/new?new=cmt-a"]);
  });

  it("removes the comment-link action when navigation omits host opt-in", async () => {
    const { navigate } = await open({ shareLink: "https://inplan.ai/old", commentLinkParam: "cmt" });
    navigate({ content: DOC, path: "/new", shareLink: "https://inplan.ai/new" });
    await waitFor(() => expect(screen.getByText("hello")).toBeTruthy());
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    expect(screen.queryByText("Copy link to this comment")).toBeNull();
  });

  it("reports a comment-link clipboard failure", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
    await open({ shareLink: "https://inplan.ai/docs/plan.md", commentLinkParam: "cmt" });
    fireEvent.click(screen.getAllByTitle("More")[0]!);
    fireEvent.click(screen.getByText("Copy link to this comment"));
    await waitFor(() => expect(document.body.textContent).toContain("Copying the comment link failed"));
  });
  it("reports a dangling deep link", async () => {
    await open({ shareLink: "https://inplan.ai/docs/plan.md", commentLinkParam: "cmt", focusCommentId: "cmt-gone" });
    expect(await screen.findByText("The comment this link points to no longer exists.")).toBeTruthy();
  });
});
