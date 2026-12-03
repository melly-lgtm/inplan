// @vitest-environment happy-dom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A new controlled `value` from outside (an agent draft kept below the human's unsaved text, #131)
// must replace only what differs: a whole-document replacement throws the human's cursor to the
// top of the document while they are mid-sentence.

import { EditorView } from "@codemirror/view";
import { cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { SourceEditor, type SourceEditorHandle } from "../src/SourceEditor";

afterEach(cleanup);

function mount(value: string) {
  const ref = createRef<SourceEditorHandle>();
  const utils = render(<SourceEditor ref={ref} value={value} editable onChange={() => {}} />);
  const view = EditorView.findFromDOM(utils.container.querySelector(".cm-editor") as HTMLElement)!;
  return { ref, view, ...utils };
}

describe("SourceEditor: an outside value change", () => {
  it("keeps the cursor where the human left it when text is appended after it", () => {
    const { ref, view, rerender } = mount("A note I am typing");
    ref.current!.selectRange(7, 7); // mid-sentence
    rerender(<SourceEditor ref={ref} value={"A note I am typing\n\n# Plan\n\nThe agent's first draft."} editable onChange={() => {}} />);
    expect(view.state.doc.toString()).toBe("A note I am typing\n\n# Plan\n\nThe agent's first draft.");
    expect(view.state.selection.main.head).toBe(7);
  });

  it("maps the cursor across a change before it, and applies any change exactly", () => {
    const { ref, view, rerender } = mount("one two three");
    ref.current!.selectRange(10, 10); // inside "three"
    rerender(<SourceEditor ref={ref} value={"one 2 three"} editable onChange={() => {}} />);
    expect(view.state.doc.toString()).toBe("one 2 three");
    expect(view.state.selection.main.head).toBe(8); // still inside "three"
    rerender(<SourceEditor ref={ref} value={"aaa"} editable onChange={() => {}} />);
    expect(view.state.doc.toString()).toBe("aaa");
    rerender(<SourceEditor ref={ref} value={"aaaa"} editable onChange={() => {}} />); // overlapping prefix/suffix
    expect(view.state.doc.toString()).toBe("aaaa");
    rerender(<SourceEditor ref={ref} value={"a"} editable onChange={() => {}} />); // pure deletion
    expect(view.state.doc.toString()).toBe("a");
    rerender(<SourceEditor ref={ref} value={"a\u{1F600}b"} editable onChange={() => {}} />);
    rerender(<SourceEditor ref={ref} value={"a\u{1F600}\u{1F600}b"} editable onChange={() => {}} />); // surrogate pairs
    expect(view.state.doc.toString()).toBe("a\u{1F600}\u{1F600}b");
    rerender(<SourceEditor ref={ref} value={"a\u{1F601}\u{1F600}b"} editable onChange={() => {}} />); // differs in a low surrogate only
    expect(view.state.doc.toString()).toBe("a\u{1F601}\u{1F600}b");
  });

  it("an outside change can empty the document, and fill it again", () => {
    const { ref, view, rerender } = mount("something");
    rerender(<SourceEditor ref={ref} value={""} editable onChange={() => {}} />);
    expect(view.state.doc.toString()).toBe("");
    rerender(<SourceEditor ref={ref} value={"new"} editable onChange={() => {}} />);
    expect(view.state.doc.toString()).toBe("new");
  });
});
