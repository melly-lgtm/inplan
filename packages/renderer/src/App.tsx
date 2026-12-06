// SPDX-License-Identifier: AGPL-3.0-or-later

import { canonicalizeComment, isDocComment, isSpanComment, LogEventType, parse, serialize, type Comment, type ParsedDocument, type Question } from "@inplan/core";
import { Fragment, type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hostApi, realHostApi, setApiOverride, type Acceptance, type Api, type Cadence, type ProfileState, type SidePanelSpec } from "./api";
import { TURN_MODE, resolveMode, type ModeDescriptor } from "./mode";
import {
  setAnswer,
  addDocComment,
  addReply,
  addSpanComment,
  autoResolveSuggested,
  buildThreads,
  deleteComment,
  editCommentText,
  linkSelectionToDoc,
  moveSelectionToDoc,
  setResolved,
  spanCommentBlocker,
  spanSource,
  suggestsResolve,
  type SourceSpan,
  type Thread,
} from "./docOps";
import { orderComments, reconcileComments } from "./commentStore";
import { anchorIdsIn, remapComments, rewriteAnchors, threadsFor, type ClipboardPayload } from "./clipboard";
import { moveDocTitle, slugifyFilename } from "./newDoc";
import { NewDocModal } from "./NewDocModal";
import { renderMarkdown } from "./markdown";
import { isInternalDocLink, resolveDocPath } from "./links";
import { ComposerPopover } from "./ComposerPopover";
import { useMentionAutocomplete, resetMentionRoster } from "./mentionAutocomplete";
import { MentionDropdown } from "./MentionDropdown";
import { Switch } from "./Switch";
import { ContextMenu } from "./ContextMenu";
import { MOD_KEY } from "./platform";
import { QuestionChips } from "./QuestionChips";
import { SourceEditor, type SourceEditorHandle } from "./SourceEditor";
import { SourceToolbar } from "./SourceToolbar";
import { StatusBar } from "./StatusBar";
import { ProfileMenu } from "./ProfileMenu";
import { AgentIndicator } from "./AgentIndicator";
import { IconBack, IconForward, IconUp, IconDown, IconZoomOut, IconZoomIn, IconFind, IconComment, IconSave, IconFinishTurn, IconRevealArchive, IconComplete, IconReopen, IconPencil } from "./Icons";
import { RelativeTime } from "./RelativeTime";
import { AuthorChip } from "./Avatar";
import { QuitDialog } from "./QuitDialog";
import { CapLimitDialog } from "./CapLimitDialog";
import { EditorErrorBoundary } from "./EditorErrorBoundary";
import { Onboarding, type OnboardingSignals } from "./Onboarding";
import { ONBOARDING_SAMPLE } from "./onboardingSample";
import { createMemoryApi } from "./memoryApi";
import { useT } from "./i18n";
import { applySegments, isChange, lineSegments, wordDiff, type DiffSegment, type WordPart } from "./textdiff";
import { merge3 } from "./merge3";

const USER_AUTHOR = "You";
const EMPTY: ParsedDocument = { body: "", comments: [] };
/** A pasted/picked image's filename extension, by MIME type — an explicit map because some
 *  subtypes aren't valid extensions as-is (e.g. "image/svg+xml" → "svg", not "svg+xml"). */
const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};
/** How long the loading screen waits for a plugin binding's first sync ({@link EditorBinding.ready})
 *  before showing the editor anyway. Past it the binding fills the editor in when it does sync —
 *  the old behaviour, now the worst case instead of the only one. Never wait forever: a sync that
 *  never comes must not hold the document hostage. */
const BINDING_READY_TIMEOUT_MS = 10_000;
/** How long a canonical save on a durable-ack host may wait for the server's persistence ack
 *  before the status bar says the save is unconfirmed. Covers the server's persist debounce
 *  (up to ~10s) plus a reconnect; a late ack still settles the status to "saved". */
const DURABLE_ACK_TIMEOUT_MS = 30_000;

/** Resolves when `ready` settles or after `ms`, whichever is first: true only when `ready` itself
 *  resolved (the binding holds the real content), false for no binding, a failed sync or a timeout. */
function settleWithin(ready: Promise<void> | undefined, ms: number): Promise<boolean> {
  if (!ready) return Promise.resolve(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    ready.then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 1.8;

/** The address of ONE comment: the document's share link with the host's comment parameter set.
 *  "" when the host did not opt in, or the document has no http(s) address to extend (a desktop
 *  file path), so the menu offers nothing rather than a link nothing resolves. Any existing query
 *  and hash are kept; the parameter replaces a stale value of its own. */
function commentLinkFor(docLink: string, param: string, id: string): string {
  if (!param.trim() || !docLink) return "";
  try {
    const u = new URL(docLink);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    u.searchParams.set(param, id);
    return u.toString();
  } catch {
    return "";
  }
}

function anchoredText(body: string, id: string): string | null {
  const m = new RegExp(`\\[([^\\]]*)\\]\\(#${id}\\)`).exec(body);
  return m ? m[1]! : null;
}

/** Equality that survives a store round-trip: comments cross process boundaries where JSON key
 *  order is not preserved, so a raw JSON.stringify comparison calls a re-ordered copy a revision
 *  (re-announcing it, re-settling it) or drops the human's ownership of it. Compared in core's
 *  canonical form — the same normalization the serializer applies at projection boundaries. */
function sameComment(a: Comment, b: Comment): boolean {
  return JSON.stringify(canonicalizeComment(a)) === JSON.stringify(canonicalizeComment(b));
}

/** 0-based source line of a comment's anchor link, or null. */
function anchorLine(body: string, id: string): number | null {
  const idx = body.indexOf(`](#${id})`);
  if (idx < 0) return null;
  return body.slice(0, idx).split("\n").length - 1;
}

/** The preview block that should be treated as "active" for source `line`: the closest
 *  `[data-line]` element at or before it. `line` need not be a block's own start line — it may
 *  land mid-block (the source editor's cursor line, via onCursorLine, isn't clamped to a block
 *  boundary the way a preview click is). On a tie (a container and its first child share a
 *  source line — `<ul>`/`<li>`, `<blockquote>`/`<p>`), the LATER DOM node wins, i.e. the more
 *  specific child. */
function closestPreviewBlock(root: Element | null | undefined, line: number): Element | null {
  let best: Element | null = null;
  let bestLine = -1;
  root?.querySelectorAll("[data-line]").forEach((el) => {
    const l = Number(el.getAttribute("data-line") ?? -1);
    if (l <= line && l >= bestLine) {
      bestLine = l;
      best = el;
    }
  });
  return best;
}

const liveSelection = (): string => window.getSelection()?.toString().trim() ?? "";

/** Restart a one-shot CSS flash animation on `el` (remove → reflow → re-add) so it
 *  replays even on repeat clicks of the same comment. */
function flashEl(el: Element | null | undefined, cls: string): void {
  if (!el) return;
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth; // force reflow so the animation restarts
  el.classList.add(cls);
}

/** Does the selection range intersect an already-rendered comment anchor? Catches
 *  overlaps that the source-text search can't (a selection crossing INTO an anchor
 *  can't be located verbatim, so it'd otherwise read as "not anchorable"). Falls back
 *  to false where Range.intersectsNode isn't available (then the source-text check runs). */
function selectionOverlapsComment(range: Range | null | undefined, root: HTMLElement | null): boolean {
  if (!range || !root || typeof range.intersectsNode !== "function") return false;
  for (const a of root.querySelectorAll("[data-cmt]")) {
    try {
      if (range.intersectsNode(a)) return true;
    } catch {
      /* detached node — ignore */
    }
  }
  return false;
}

type BlockReason = "whitespace" | "overlap" | "blocks" | "table" | "rendered";

/** Classify WHY an un-anchorable selection failed, from its DOM range, so the tooltip
 *  can be specific: it crosses table cells, spans multiple blocks, or hits rendered-only
 *  text (decoded entities / stripped markers) that has no single contiguous source span. */
function anchorFailureReason(range: Range | null | undefined): "blocks" | "table" | "rendered" {
  const elOf = (n: Node | null | undefined): Element | null => (n ? (n.nodeType === 1 ? (n as Element) : n.parentElement) : null);
  const s = elOf(range?.startContainer);
  const e = elOf(range?.endContainer);
  if (s?.closest("table") || e?.closest("table")) return "table";
  const sb = s?.closest("[data-line]");
  const eb = e?.closest("[data-line]");
  if (sb && eb && sb !== eb) return "blocks";
  return "rendered";
}

/** Why the selection can't become a comment (null = it can, or no selection → doc-level).
 *  Whitespace-only and overlapping selections are blocked; otherwise an un-anchorable
 *  span is classified by anchorFailureReason. */
function commentBlockReason(raw: string, body: string, range: Range | null | undefined, root: HTMLElement | null): BlockReason | null {
  if (!raw) return null;
  if (!raw.trim()) return "whitespace";
  if (selectionOverlapsComment(range, root)) return "overlap";
  const b = spanCommentBlocker(body, raw.trim());
  if (b === "overlap") return "overlap";
  if (b === "not-found") return anchorFailureReason(range);
  return null;
}

interface OrderedThread {
  thread: Thread;
  group: 0 | 1;
  pos: number;
  orphaned: boolean;
}

interface Proposal {
  /** The proposal row's id (proposals v1) — the decision must settle THIS proposal, not
   *  whichever row happens to be pending by then. Absent only on legacy hosts. */
  id?: string;
  baseBody: string;
  next: ParsedDocument;
  /** Written against an older canonical: `next.body` is the 3-way merge of its stored base,
   *  the current body, and the proposed body — surfaced to the reviewer as a notice. */
  stale?: boolean;
  /** The exact serialized content this review was built from — a re-notification carrying the
   *  same id AND the same raw content is metadata-only (never a rebuild that would reset the
   *  reviewer's in-progress hunk state). */
  raw?: string;
  /** The proposal's stored base serialization (see Api.getProposal), kept so an external change
   *  landing mid-review can REBASE the open review against the fresh document. */
  base?: string;
}

/**
 * Everything the reviewer can change about a proposal — the per-hunk accept flags, the per-hunk
 * edits to the PROPOSED (added) text (keyed by change-block index, so a change can be refined
 * before it's applied), which hunk's inline editor is open, and the "Review next" cursor — tagged
 * with the proposal it belongs to.
 *
 * The tag is what keeps the review's initialization SYNCHRONOUS with the proposal: state carrying
 * any other key is stale and reads as the pristine default (every hunk accepted, no edits, no open
 * editor, no cursor) in the very render that first shows the review, so the bar is never on screen
 * with stale flags behind it. Initializing from an effect instead left a one-flush window in which
 * the bar was live but `accepted` was still the previous — on a first proposal, empty — array: a
 * click landing in it either no-oped mapping over that array or was overwritten when the effect
 * flushed, silently reverting a reject or a saved hunk edit to all-accepted.
 *
 * The tag is the proposal's IDENTITY, not its id: re-showing the same proposal object (parked with
 * "later", or a metadata-only re-notification — both deliberately preserve the object) keeps the
 * reviewer's in-progress state, exactly as the effect's `[changeCount, proposal]` deps did.
 */
interface ReviewState {
  key: Proposal | null;
  accepted: boolean[];
  edits: Record<number, string[]>;
  editingHunk: number | null;
  /** Index of the hunk "Review next" last stepped to, or -1 before the first step. */
  cursor: number;
}

/** The part of a review the undo/redo timeline steps through (the doc isn't mutated until Apply). */
type ReviewSnapshot = Pick<ReviewState, "accepted" | "edits">;

/** Before any proposal — also the shape a stale review reads as, via `pristineReview`. */
const NO_REVIEW: ReviewState = { key: null, accepted: [], edits: {}, editingHunk: null, cursor: -1 };

type FindMatch = { scope: "body"; from: number; to: number } | { scope: "comment"; id: string; from: number; to: number };

/** Props the onboarding wrapper (AppRoot) threads into the editor. All optional —
 *  the editor renders normally (and existing tests mount it bare) when they're absent. */
export interface EditorProps {
  /** First-run tour active: render the coach overlay + gate its comment steps. */
  onboarding?: boolean;
  /** The tour finished/skipped — AppRoot restores the real api and opens the real file. */
  onFinishOnboarding?: () => void;
  /** Wire a "Replay tutorial" item into the settings menu (real-doc phase only). */
  onReplayOnboarding?: () => void;
}

/**
 * Cloud sign-in modal overlay (desktop). A dimmed backdrop over the editor with the host-supplied
 * /cli-auth page in an iframe; clicking the backdrop (or pressing Esc) dismisses it. Email/password
 * completes in the frame; OAuth providers open in the system browser (the page's window.open is
 * routed there by the host), and the page redirects to the host's loopback when done.
 */
function CloudSignInOverlay({ url, onDismiss }: { url: string; onDismiss: () => void }): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDismiss();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onDismiss]);
  return (
    <div className="ap-signin-backdrop" onMouseDown={onDismiss} role="presentation">
      <div className="ap-signin-panel" onMouseDown={(e) => e.stopPropagation()}>
        <iframe className="ap-signin-frame" src={url} title="Sign in to inplan.ai" />
      </div>
    </div>
  );
}

/** The persisted layout prefs (localStorage "ap-layout"), parsed fresh. Read synchronously inside the
 *  layout useState initializers so the values are correct on the FIRST render — which avoids the
 *  read-then-write effect race that, under React StrictMode's double-mount (the web host), clobbered
 *  the prefs back to their defaults on reload. Returns {} on any parse/storage error. */
function readLayout(): { panes?: unknown; rightTab?: unknown; zoom?: unknown; showResolvedOrphaned?: unknown; cadence?: unknown; srcW?: unknown; cmtW?: unknown } {
  try {
    // localStorage is user-controlled: JSON.parse("null"/"42"/"[]") all succeed but aren't usable
    // here, and a later `.cadence`/`.panes` access on a non-object would throw on first render.
    const parsed = JSON.parse(localStorage.getItem("ap-layout") ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function App(props: EditorProps = {}): JSX.Element {
  const t = useT();
  const [loaded, setLoaded] = useState(false);
  /** Bumped each time the editor adopts an external change, so a load still waiting can tell that
   *  something newer than the file it read has already landed. */
  const externalAdoptedRef = useRef(0);
  const [doc, setDoc] = useState<ParsedDocument>(EMPTY);
  // Host-declared read-only doc (e.g. the cloud archived it over the active-doc cap): editing +
  // turn handoff are blocked; the doc stays viewable + downloadable. Set from the load/navigate
  // payload (per-doc, so it follows in-window navigation).
  const [readOnly, setReadOnly] = useState(false);
  // Available modes: the built-in TURN plus any a plugin advertises via extraModes. The active
  // mode's descriptor drives lock/autosave/apply/Finish-turn behaviour. (Declared before `cadence`
  // so the persisted-cadence initializer can validate against the modes actually available.)
  const modes = useMemo(() => [TURN_MODE, ...(hostApi().extraModes ?? [])], []);
  const [cadence, setCadence] = useState<Cadence>(() => {
    const c = readLayout().cadence;
    return typeof c === "string" && modes.some((m) => m.id === c) ? (c as Cadence) : "turn";
  });
  const mode = resolveMode(cadence, modes);
  const [acceptance, setAcceptance] = useState<Acceptance>("review"); // first-run default: agent parks edits for review
  const [autoResolve, setAutoResolve] = useState(false); // first-run default: leave threads for the human to resolve
  const [agentMode, setAgentMode] = useState<"planning" | "implementation">("planning"); // default: planning loop
  const [telemetry, setTelemetry] = useState(false); // opt-in anonymous usage analytics — default OFF
  const [panes, setPanes] = useState<1 | 2 | 3>(() => {
    const p = readLayout().panes;
    return p === 1 || p === 2 || p === 3 ? p : 2;
  });
  // Counts source-pane edits during the first-run tour (gates its "edit the source" step). Only
  // bumped while `props.onboarding` is set, so normal editing pays nothing for it.
  const [onboardSourceEdits, setOnboardSourceEdits] = useState(0);
  const [commentOverlay, setCommentOverlay] = useState(false);
  const [rightTab, setRightTab] = useState<"comments" | "source">(() => (readLayout().rightTab === "source" ? "source" : "comments"));
  const [srcW, setSrcW] = useState(() => { const w = readLayout().srcW; return typeof w === "number" ? Math.min(900, Math.max(220, w)) : 380; }); // source pane width (px) — drag-resizable
  const [cmtW, setCmtW] = useState(() => { const w = readLayout().cmtW; return typeof w === "number" ? Math.min(900, Math.max(220, w)) : 380; }); // comments pane width (px) — drag-resizable
  const [zoom, setZoom] = useState(() => { const z = readLayout().zoom; return typeof z === "number" ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z)) : 1; });
  const [dirty, setDirty] = useState(false);
  // Read inside subscription callbacks, which capture state at mount. Deliberately the EXISTING
  // dirty flag rather than a fresh `savedRef` comparison: a binding-backed (collab) host stops
  // advancing savedRef once the binding owns the text, so comparing against it reads as
  // permanently unsaved there — which would mark clean documents dirty and arm the autosave
  // beside the CRDT. `dirty` stays false on that host, which is correct: the text is persisted.
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const [status, setStatus] = useState("");
  const [agentThinking, setAgentThinking] = useState(false);
  const [agentDone, setAgentDone] = useState(false);
  /** The model an agent named when it created this document, while its first draft is still to
   *  come — shown as a dismissible banner so the empty page doesn't read as a broken load. Null once
   *  dismissed, or once the body has anything in it (the human started typing, or the draft landed). */
  const [draftPendingModel, setDraftPendingModel] = useState<string | null>(null);
  // Once the body has anything in it — the human typed, or the draft landed — the banner has said
  // all it had to: drop it for good, so clearing the page again doesn't bring it back.
  const bodyEmpty = doc.body.trim() === "";
  useEffect(() => {
    if (!bodyEmpty) setDraftPendingModel(null);
  }, [bodyEmpty]);
  const [agentMessages, setAgentMessages] = useState<{ text: string; ts: string }[]>([]);
  const [navState, setNavState] = useState<{ canBack: boolean; canForward: boolean }>({ canBack: false, canForward: false });
  const [reloadReady, setReloadReady] = useState(false); // agent signalled a new build is ready to load
  const [reloadIn, setReloadIn] = useState<number | null>(null); // seconds until auto-close (null = not counting)
  const [update, setUpdate] = useState<{ current: string; latest: string } | null>(null); // newer npm version
  const [signInUrl, setSignInUrl] = useState<string | null>(null); // cloud sign-in overlay target (desktop)
  // The human's resolved identity authors their comments ("Name <email>"); falls back
  // to "You" until a profile resolves (cloud/git/manual). A ref keeps callbacks fresh.
  const profile = useProfile();
  const userAuthor = profile?.user ? (profile.user.email ? `${profile.user.name} <${profile.user.email}>` : profile.user.name) : USER_AUTHOR;
  const userAuthorRef = useRef(userAuthor);
  userAuthorRef.current = userAuthor;
  const [updating, setUpdating] = useState<"idle" | "running" | "done" | "failed">("idle");
  const [restartState, setRestartState] = useState<"idle" | "running" | "failed">("idle");
  const [showResolvedOrphaned, setShowResolvedOrphaned] = useState(() => readLayout().showResolvedOrphaned === true);
  const [selectionText, setSelectionText] = useState("");
  const [composer, setComposer] = useState<{ target: string | null; pos: { x: number; y: number }; span?: SourceSpan | null } | null>(null);
  const [newDocReq, setNewDocReq] = useState<{ mode: "create" | "move"; selected: string; span: SourceSpan | null; existing?: string } | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; hasSel: boolean; hasRawSel: boolean; block: BlockReason | null } | null>(null);
  const [findSeed, setFindSeed] = useState(""); // pre-fills the find box (e.g. from the preview "Find text" menu item)
  const [focused, setFocused] = useState<string | null>(null);
  const [activePreviewLine, setActivePreviewLine] = useState<number | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false); // is the review panel visible (vs. parked behind a banner)
  const [settling, setSettling] = useState(false); // a decision's settle is in flight — Apply is disabled (no double-apply)
  // The queue length lives OUTSIDE the Proposal identity: a count-only change (another proposer
  // parked behind the open head) must never re-key the review state — reviewSegs / accepted /
  // edits all derive from `proposal`, and a new object identity would reset the reviewer's
  // in-progress hunk decisions.
  const [queueCount, setQueueCount] = useState<number | undefined>(undefined);
  const [findOpen, setFindOpen] = useState(false);
  const [findOpts, setFindOpts] = useState<{ query: string; ci: boolean; inPreview: boolean; inEditor: boolean; inComments: boolean }>({ query: "", ci: false, inPreview: true, inEditor: false, inComments: false });
  const [openPanel, setOpenPanel] = useState<string | null>(null); // id of the open host-injected side panel (e.g. the cloud TOC), or null
  const panelHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null); // auto-hide the side panel shortly after the cursor leaves it
  const [closingPanel, setClosingPanel] = useState<SidePanelSpec | null>(null); // the panel mid fold-out (kept mounted for the exit animation)
  const lastOpenPanelRef = useRef<SidePanelSpec | null>(null);

  const docRef = useRef(doc);
  const proposalRef = useRef(proposal);
  proposalRef.current = proposal;
  const queueCountRef = useRef(queueCount);
  queueCountRef.current = queueCount;
  const reviewOpenRef = useRef(reviewOpen);
  reviewOpenRef.current = reviewOpen;
  const settlingRef = useRef(settling);
  settlingRef.current = settling;
  /** A host-initiated navigation that arrived mid-settle, held until the settle completes. */
  const pendingNavRef = useRef<{ content: string; path: string; readOnly?: boolean; focusCommentId?: string } | null>(null);
  const processNavigatedRef = useRef<((p: { content: string; path: string; readOnly?: boolean; focusCommentId?: string }) => void) | null>(null);
  /** Every renderer-initiated document navigation funnels through here: while a decision's
   *  settle+save is in flight, navigation is refused — after a WON settle the accepted content
   *  persists through the CURRENT session only, so navigating away could leave a terminal row
   *  whose content never landed anywhere. The window is one settle+save round trip. */
  /** Hold an exit-class action (quit / close / reload / restart) until an in-flight settle and
   *  its publish finish — the accepted content exists only in that continuation until then, and
   *  the host's quit-save persists the PRE-Apply document (dirty is not yet set), so closing
   *  mid-settle would strand a terminal row's content forever. Bounded: a hung settle must not
   *  hold the window hostage — after ~10s the action proceeds (the pre-existing exposure). */
  const awaitSettled = useCallback(async () => {
    for (let i = 0; i < 100 && settlingRef.current; i++) await new Promise((r) => setTimeout(r, 100));
  }, []);
  const navigateGuarded = useCallback((go: () => void) => {
    if (settlingRef.current) {
      setStatus(t("msg.navWhileSettling"));
      return;
    }
    go();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setStatus stable; t stale-tolerated as elsewhere
  }, []);
  // Navigation generation: bumped whenever the mounted DOCUMENT changes (load, in-window
  // navigation). Async proposal reads/continuations capture it and drop their results when it
  // moved — a response that started against one document must never touch another.
  const docGenRef = useRef(0);
  docRef.current = doc;
  const previewRef = useRef<HTMLElement>(null);
  const ctxBlockRef = useRef<HTMLElement | null>(null); // block under the last right-click (for "Select line")
  const ctxSelTextRef = useRef(""); // selection text captured at right-click (the menu acts on this, not a re-read)
  const tryAddCommentRef = useRef<() => void>(() => {}); // latest ⌘/Ctrl+/ handler (the keydown effect calls via this)
  const commentRangeRef = useRef<Range | null>(null); // the selection range being commented on (kept highlighted while composing)
  const docPathRef = useRef<string>(""); // current doc's locator path, for resolving relative links
  const docLinkRef = useRef<string>(""); // shareable address for this doc (host-supplied, else the path)
  const commentLinkParamRef = useRef<string>(""); // query param the host resolves to a comment ("" = no per-comment links)
  const railRef = useRef<HTMLElement>(null);
  const overlayComments = panes === 1 && commentOverlay;
  useEffect(() => {
    if (panes !== 1) setCommentOverlay(false);
    if (!overlayComments) return;
    const dismiss = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || railRef.current?.contains(target) || (target instanceof Element && target.closest(".ap-rendered [data-cmt]"))) return;
      setCommentOverlay(false);
    };
    document.addEventListener("click", dismiss, true);
    return () => document.removeEventListener("click", dismiss, true);
  }, [panes, overlayComments]);
  useEffect(() => {
    if (!overlayComments || !focused) return;
    railRef.current?.querySelector(`[data-cmt-card="${CSS.escape(focused)}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [overlayComments, focused]);
  const editorRef = useRef<SourceEditorHandle>(null);
  // A load()/onNavigated-supplied deep-link comment id, focused once the destination doc + rail
  // have committed. State (not a ref): setting it must itself trigger the focus effect below, so
  // an in-window navigation (which doesn't flip `loaded`) still re-fires it.
  const [pendingFocusCommentId, setPendingFocusCommentId] = useState<string | null>(null);
  const missingFocusCommentId = useRef<string | null>(null);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Durable-save tracking for hosts that confirm server persistence (`onDurable`). Both refs hold
  // CONTENT, not flags, so an ack can only ever settle a save of exactly what it covered:
  // - durableAckedRef: the editor content when the host last acknowledged durable storage. Kept
  //   even while dirty — the server persists live edits on its own (shorter) debounce, so its ack
  //   usually lands BEFORE the editor's autosave of that same content, and dropping it would
  //   strand that save on "saving" until the timeout.
  // - durablePendingRef: the content a canonical save is waiting to see acknowledged.
  // The timer surfaces an unconfirmed save instead of leaving "saving" up forever.
  const durableAckedRef = useRef<string | null>(null);
  const durablePendingRef = useRef<string | null>(null);
  const durableTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** After a canonical save of `content` on a durable-ack host, show "saving" until an ack covers
   *  that content (or "saved" at once if one already did); after DURABLE_ACK_TIMEOUT_MS without
   *  one, say the save is unconfirmed. Returns false when the host has no ack channel. */
  const awaitDurable = useCallback((content: string): boolean => {
    if (!hostApi().onDurable) return false;
    if (durableTimer.current) clearTimeout(durableTimer.current);
    if (durableAckedRef.current === content) {
      durablePendingRef.current = null;
      setStatus(t("msg.saved"));
      return true;
    }
    durablePendingRef.current = content;
    setStatus(t("msg.autosaving"));
    durableTimer.current = setTimeout(() => {
      if (durablePendingRef.current === content) setStatus(t("msg.saveUnconfirmed"));
    }, DURABLE_ACK_TIMEOUT_MS);
    return true;
  }, []);
  const history = useRef<ParsedDocument[]>([]); // undo stack of doc snapshots
  const future = useRef<ParsedDocument[]>([]); // redo stack
  // Comments the human has themselves changed on this document (created, edited, resolved,
  // deleted) — their version wins over an agent's later revision of the same comment.
  const humanTouchedComments = useRef<Set<string>>(new Set());
  // Per-doc undo/redo, kept across in-window navigation: leaving a doc stashes its stacks here,
  // returning restores them — so back/forward (or re-following a link) doesn't lose history.
  const historyByDoc = useRef<Map<string, { undo: ParsedDocument[]; redo: ParsedDocument[]; touched: Set<string> }>>(new Map());
  const savedRef = useRef<string>(""); // last canonical-saved serialized content (for the dirty dot)
  // The agent body an unsaved buffer has already taken in since the last save (see the unsaved
  // branch of onExternalChange): the body both sides last agreed on, so a later landing is compared
  // against it rather than the save. Valid only while `saved` is still the saved baseline of `path`
  // — any save or load moves savedRef, which retires it without every save path having to know.
  // `prefix` + `inserted` is the buffer body that taking produced (`prefix` is the human's text
  // and separator when both were kept, "" when the agent's body was taken outright), so a later
  // revision of the same draft can replace what was inserted while the buffer is still exactly that.
  const landedBodyRef = useRef<{ path: string; saved: string; body: string; prefix: string; inserted: string } | null>(null);
  // Last content written to ANY store (canonical or backup). State, not a ref, so the Save button
  // and status bar re-render when a save resolves — a turn-mode Save writes a backup, which clears
  // the unsaved indicator even though the canonical file (the `dirty` baseline) hasn't changed.
  const [checkpoint, setCheckpoint] = useState("");
  const skipPreviewScroll = useRef(false); // set when the active line came from a click in the preview itself
  const autoResolvedRef = useRef<Set<string>>(new Set()); // thread ids already auto-resolved (so undo can't re-trigger)
  const saveNowRef = useRef<() => void>(() => {}); // latest saveNow (the ⌘/Ctrl+S handler calls via this)

  // --- persisted layout ---
  // The values are hydrated from localStorage in their useState initializers above (readLayout),
  // so there's no read effect to race the write below — the first render already holds the saved
  // prefs. This effect only persists subsequent changes.
  useEffect(() => {
    localStorage.setItem("ap-layout", JSON.stringify({ panes, rightTab, zoom, showResolvedOrphaned, cadence, srcW, cmtW }));
  }, [panes, rightTab, zoom, showResolvedOrphaned, cadence, srcW, cmtW]);

  // Global, cross-session user settings (they shape agent behavior), loaded from
  // ~/.inplan/settings.json on launch — not localStorage. Acceptance lives here too now, so the
  // editor's toggle and the CLI gate read the same source of truth (default "review").
  useEffect(() => {
    void hostApi().getSettings().then((s) => {
      setAutoResolve(s.autoResolve);
      setAgentMode(s.agentMode ?? "planning");
      setTelemetry(s.telemetry === true);
      setAcceptance(s.acceptance === "auto" ? "auto" : "review");
    });
  }, []);

  // The agent's version is parked as a proposal row; review it against the current (canonical)
  // body. The working doc stays unchanged until Apply. A STALE proposal — written against an
  // older canonical (its stored base no longer matches) — is reviewed as the 3-way merge of
  // base → current → proposal, so the reviewer sees the proposal's own edits as hunks against
  // today's document; the same path covers accepting several queued proposals in sequence.
  // Component-level (not inside the mount effect): the post-decision queue advance calls it too.
  const showProposal = useCallback((content: string, id?: string, baseContent?: string, pending?: number, openPanel = true) => {
    setDraftPendingModel(null); // the draft arrived — parked for review rather than landed
    const next = parse(content);
    const baseBody = docRef.current.body;
    const baseParsed = baseContent !== undefined ? parse(baseContent).body : undefined;
    const stale = baseParsed !== undefined && baseParsed !== baseBody;
    setProposal({
      ...(id ? { id } : {}),
      baseBody,
      next: stale ? { ...next, body: merge3(baseParsed, baseBody, next.body) } : next,
      ...(stale ? { stale } : {}),
      raw: content,
      ...(baseContent !== undefined ? { base: baseContent } : {}),
    });
    setQueueCount(pending);
    // The rebase path preserves the reviewer's explicit park-behind-the-banner choice: only a
    // genuinely new/updated review opens the panel unbidden.
    if (openPanel) setReviewOpen(true);
    setAgentThinking(false);
    setStatus(t("msg.proposedReview"));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setters/refs are stable; t matches the mount effect's stale-t tolerance
  }, []);

  // --- load + agent signals ---
  useEffect(() => {

    const commentStore = hostApi().commentStore ?? null;

    const loadGen = docGenRef.current; // navigation before load resolves must win over the older result
    // An unmounted editor's load (a plugin re-activation remounts it) must not touch anything.
    let cancelled = false;
    // An external change the editor adopted while this load was still waiting (the binding's sync can
    // take seconds) is NEWER than the file `load()` read at the start: the load must not put the
    // older text back over it.
    const adoptedAtStart = externalAdoptedRef.current;
    // A plugin binding owns the body (and its store the comments) but is created before its first
    // sync, so until then both answer for an empty document. Keep the loading screen up until it
    // has synced — bounded — rather than mounting the editor on a blank page that fills in later.
    const bindingReady = settleWithin(hostApi().binding?.ready, BINDING_READY_TIMEOUT_MS);
    Promise.all([hostApi().load(), bindingReady])
      .then(([{ content, path, readOnly: ro, focusCommentId, shareLink, commentLinkParam, draftPending, agentTurn }, synced]) => {
        if (cancelled || docGenRef.current !== loadGen) return; // unmounted, or a navigation already installed a newer document
        docPathRef.current = path;
        humanTouchedComments.current = new Set(); // ownership of comments is per document
        // Host-supplied address if there is one, else the path — which on desktop IS the file.
        // Blank counts as absent: a normalized-empty column must not hide a usable path.
        docLinkRef.current = shareLink?.trim() ? shareLink : path;
        commentLinkParamRef.current = commentLinkParam?.trim() ?? "";
        setReadOnly(!!ro);
        setPendingFocusCommentId(focusCommentId ?? null);
        if (externalAdoptedRef.current === adoptedAtStart) {
          // A synced binding IS the document now (the file `content` was read before the wait, and
          // the plugin may have moved on since); without one — or past the timeout — the file is.
          const binding = synced ? hostApi().binding : null;
          const parsed = binding ? (commentStore ? { body: binding.getText(), comments: [] } : parse(binding.getText())) : parse(content);
          // With an external comment store (plugin) comments are owned by the store, not the
          // serialized body — source them from the store; its observer keeps them in sync.
          const d = commentStore ? { ...parsed, comments: commentStore.list() } : parsed;
          setDoc(d);
          // Sync the ref NOW (it normally follows on render): the re-show below runs in this same
          // microtask chain and must diff/merge against the doc just loaded, not the initial state.
          docRef.current = d;
          savedRef.current = serialize(d);
        }
        // The banner is load metadata: raised even when a newer update was adopted meanwhile — if that
        // update has content, the banner's own rule drops it at once.
        setDraftPendingModel(draftPending?.model ?? null);
        // Opened while the agent holds the turn (a reload or a reopen after Finish turn): the same
        // lock Finish turn sets, cleared the same way — the agent's answer, or "take back control".
        // Only ever raised here: an agent that answered while this load was in flight already
        // cleared it, and a lock this editor raised itself must not be dropped by a stale read.
        if (agentTurn) setAgentThinking(true);
        setLoaded(true);
        // Durable re-show: if a proposal was parked (e.g. the app was closed
        // mid-review), surface it again rather than silently accepting it. Generation-guarded:
        // a slow read must not surface against a document navigated to since.
        const gen = ++docGenRef.current;
        void hostApi()
          .getProposal()
          .then((parked) => docGenRef.current === gen && parked != null && showProposal(parked.content, parked.id, parked.baseContent, parked.pending))
          .catch(() => {
            /* best-effort — the proposal re-surfaces on the next park event or launch */
          });
      })
      .catch(() => setLoaded(true));

    // Auto-accept (and review-mode comment-only changes) arrive as a file rewrite.
    // Navigation processing, extracted so the subscription can DEFER it: host-initiated
    // navigation bypasses navigateGuarded, and processing it while a decision's settle+save is
    // in flight would let the generation guard drop a WON settlement's accepted content (the
    // row is already terminal; it would never resurface). The flush effect below runs it once
    // the settle completes.
    const processNavigated = ({ content, path, readOnly: ro, focusCommentId, shareLink, commentLinkParam, draftPending, agentTurn }: { content: string; path: string; readOnly?: boolean; focusCommentId?: string; shareLink?: string; commentLinkParam?: string; draftPending?: { model: string }; agentTurn?: boolean }): void => {
      // Undo/redo is per-doc: stash the leaving doc's stacks so returning restores them, and load
      // the destination's own (empty on first visit). Per-doc still holds — an undo can never pull
      // another doc's content — but the history now survives navigation instead of being dropped.
      if (docPathRef.current) historyByDoc.current.set(docPathRef.current, { undo: history.current, redo: future.current, touched: humanTouchedComments.current });
      docPathRef.current = path;
      // The link belongs to the document that just arrived, not the one this mount loaded first:
      // leaving the old value here copied the PREVIOUS document's address after every navigation.
      docLinkRef.current = shareLink?.trim() ? shareLink : path;
      commentLinkParamRef.current = commentLinkParam?.trim() ?? "";
      // A navigation installs a document, so the loading screen comes down for it. This mount's
      // own load may have been overtaken by it (and then returns without doing so), or may never
      // come back at all.
      setLoaded(true);
      setReadOnly(!!ro); // the destination doc may have its own read-only state
      // The @-mention roster is cached per-doc-open — the doc we're navigating to may belong to
      // a different org, so the previous doc's cached roster must not leak into this one.
      resetMentionRoster();
      // Overwrite (not merge) even when absent: any stale pending focus from the doc we just
      // left must not carry over and fire against the wrong document.
      setPendingFocusCommentId(focusCommentId ?? null);
      const parsed = parse(content);
      const d = commentStore ? { ...parsed, comments: commentStore.list() } : parsed;
      setDoc(d);
      docRef.current = d; // sync now — the re-show below must see the navigated doc (as above)
      const gen = ++docGenRef.current; // a new document: in-flight proposal reads are now stale
      savedRef.current = serialize(d);
      setDirty(false);
      const restored = historyByDoc.current.get(path);
      history.current = restored?.undo ?? [];
      future.current = restored?.redo ?? [];
      humanTouchedComments.current = restored?.touched ?? new Set(); // ownership travels with the stacks it guards
      setProposal(null);
      setReviewOpen(false);
      setAgentThinking(agentTurn === true); // the turn belongs to the destination document
      setAgentDone(false);
      setAgentMessages([]); // notes belong to the doc we just left — don't carry them over
      setDraftPendingModel(draftPending?.model ?? null); // the banner belongs to the document it was raised for
      setCommentOverlay(false);
      setActivePreviewLine(null); // a synced line belongs to the doc we just left, not this one
      setStatus(`opened ${path.split("/").pop() ?? path}`);
      void hostApi()
        .getProposal()
        .then((parked) => docGenRef.current === gen && parked != null && showProposal(parked.content, parked.id, parked.baseContent, parked.pending))
        .catch(() => {
          /* best-effort — the proposal re-surfaces on the next park event or launch */
        });
    };
    processNavigatedRef.current = processNavigated;

    let warnedForeignChange = false;
    /** Comments SETTLED from outside the editor — new arrivals, and the revisions that replace
     *  them — are not the human's work, so undo must not be able to remove or rewind them: they
     *  are written into every undo/redo snapshot, replacing any older version there. `removed` is
     *  the inverse — ids the outside deleted — which must LEAVE the snapshots, or undo resurrects
     *  them into the shared store. Without this, undoing one's own comment erased the agent's
     *  just-landed question (and undoing past a taken correction rewound it to the superseded
     *  text), and the next save persisted the erasure — the stall this handler's unsaved branch
     *  exists to prevent, reopened through the undo stack. */
    const settleExternal = (settled: Comment[], removed: Set<string> = new Set()): void => {
      if (settled.length === 0 && removed.size === 0) return;
      for (const stack of [history.current, future.current]) {
        for (let i = 0; i < stack.length; i++) {
          const snap = stack[i]!;
          const kept = snap.comments.filter((c) => !removed.has(c.id));
          // What lands in a snapshot must be anchored in THAT snapshot's body: a snapshot's body
          // predates the landing, so a span whose link exists only in the landed body would sit
          // there anchorless — hidden by the rail, and persisted as invalid by an undo's
          // autosave. Demote against the snapshot's own body, exactly as the live paths demote
          // against the buffer's.
          const settledHere = settled.map((c) => (!c.parentId && c.anchor !== "doc" && !snap.body.includes(`](#${c.id})`) ? { ...c, anchor: "doc" as const } : c));
          const replaced = kept.map((c) => {
            const inc = settledHere.find((x) => x.id === c.id);
            return inc && !sameComment(inc, c) ? inc : c;
          });
          const missing = settledHere.filter((x) => !removed.has(x.id) && !replaced.some((c) => c.id === x.id));
          if (kept.length !== snap.comments.length || replaced.some((c, i2) => c !== kept[i2]) || missing.length > 0) {
            // Canonical order: a patched snapshot that serializes in a different comment order
            // than the file reads back as changed when it is not, flagging dirty and churning
            // the block on autosave.
            stack[i] = { ...snap, comments: orderComments([...replaced, ...missing]) };
          }
        }
      }
    };

    // Collect every host subscription's disposer so a remount (e.g. Replay tutorial)
    // can't stack ipcRenderer listeners and double-handle events.
    const subs: Array<(() => void) | void> = [
      hostApi().onExternalChange(({ content, viaPlugin, path }) => {
        // A late event from a document we've navigated away from must not land here: main swaps
        // its session (and starts watching the new document) before this editor has been handed
        // the new document or re-bound, so without this an edit to the NEXT document was adopted
        // into — and pushed through the binding of — the one still on screen.
        if (path !== undefined && docPathRef.current !== "" && path !== docPathRef.current) {
          // Dropped silently this is undiagnosable for a host whose paths merely differ in spelling
          // (a realpath, a trailing slash): the editor would just never update. Say so, once.
          if (!warnedForeignChange) console.warn(`[inplan] ignored an external change for ${path}: this editor is on ${docPathRef.current}`);
          warnedForeignChange = true;
          return;
        }
        const prevDoc = docRef.current;
        // Where is this edit? An edit that went out THROUGH the plugin is in the shared document,
        // and we are looking at that document through our binding — so when we hold one, the
        // binding is the copy to read, not `content`. The host read `content` from disk, and a
        // live plugin overwrites that file with its own projection on its own schedule: it can be
        // pre-revision text, and adopting it below would push that into the binding, over the
        // revision that just landed. Reading the binding also refreshes the preview in layouts
        // where no source pane is mounted to do it (nothing else observes the binding there).
        //
        // Every other case reads `content` exactly as before: no binding (it is the only copy we
        // have, even if the plugin delivered the edit elsewhere), or an edit that did NOT go
        // through the plugin (the host sends the text the gate landed, which then has to be
        // pushed into the binding to reach the shared document at all).
        const binding = (viaPlugin === true && hostApi().binding) || null; // null: read `content`
        let next: ParsedDocument;
        // What ARRIVED, as written: `next` with its comments still the incoming ones, before a
        // comment store's own list replaces them. The unsaved-buffer branch below reads the
        // agent's comments and body from this.
        let incoming: ParsedDocument;
        if (binding) {
          try {
            // Unified: the binding holds the bare body and the store owns comments. Legacy collab:
            // the binding holds the whole serialized document.
            next = commentStore ? { body: binding.getText(), comments: commentStore.list() } : parse(binding.getText());
            incoming = next;
          } catch {
            // A legacy document caught mid-edit: nothing was read, so nothing is adopted. Falling
            // through with the old document would still reset the saved baseline, clear dirty,
            // rebuild an open review (dropping its hunk selections) and announce an update that
            // was never seen.
            setAgentThinking(false);
            return;
          }
        } else {
          const parsed = parse(content);
          incoming = parsed;
          // Store-backed (plugin): comments are owned by the external store, not the rewritten
          // body — keep them from the store so an agent/body refresh can't blank/stale the rail.
          next = commentStore ? { ...parsed, comments: commentStore.list() } : parsed;
        }
        setAgentThinking(false);
        // The human may be mid-sentence. Replacing the buffer deletes keystrokes that exist in no
        // other copy, so it is not on the table — but keeping the buffer wholesale drops what the
        // agent just wrote, and the agent writes QUESTIONS. A comment landing here is the agent
        // asking something; lost at the human's next save, the loop then waits forever on an
        // answer to something nobody read, with no error anywhere.
        //
        // Comments cannot conflict with prose: they are a keyed set beside the body. So take them
        // and leave the body alone — the question reaches the rail immediately, the human's
        // sentence is untouched, and nothing is merged behind anyone's back. The BODY difference
        // stays unreconciled and is #131; the editor says so rather than pretending otherwise.
        // What this landing SETTLED from the outside — additions, revisions, deletions — read
        // the way undo will see it: ONE delta between the comments the landing speaks for (the
        // store's list where a host owns one, the incoming document otherwise) and the newest
        // undo snapshot, by id AND content — the same shape reconcileComments works in. The live
        // buffer cannot serve as the base: on a store host the store's observer may have flushed
        // the landing into it before this event ran, and on any host the buffer carries local
        // state the file never saw. The newest snapshot changes only by the human's own actions
        // and by these landings themselves (after everything has been undone, the redo stack's
        // top is that snapshot). A comment the human owns (created, edited, resolved, deleted
        // here) is never part of the delta: the snapshot a human action pushed predates that
        // action, so the comparison would see the human's own work as external.
        const storeList = commentStore ? commentStore.list() : null;
        const landingComments = storeList ?? incoming.comments;
        const base = history.current[history.current.length - 1]?.comments ?? future.current[future.current.length - 1]?.comments ?? prevDoc.comments;
        const baseById = new Map(base.map((c) => [c.id, c] as const));
        const landingById = new Map(landingComments.map((c) => [c.id, c] as const));
        const settledDelta = landingComments.filter((c) => {
          if (humanTouchedComments.current.has(c.id)) return false;
          const b = baseById.get(c.id);
          return !b || !sameComment(b, c); // arrived, or revised
        });
        const settledRemovals = new Set(
          [...baseById.keys()].filter((id) => !landingById.has(id) && !humanTouchedComments.current.has(id)), // deleted out there
        );
        // Reachable only where typing can leave unsaved edits — hosts with no `binding.setText`
        // (the file-backed editor; a comment-store-only host whose plugin entry failed to load).
        // A bound editor never marks itself dirty from typing, so there this is dead except the
        // brief window after applying a proposal, before persistence confirms.
        if (dirtyRef.current) {
          const mine = new Set(prevDoc.comments.map((c) => c.id));
          // A REVISION of a comment already in the buffer (the agent correcting its own earlier
          // question) is taken too — unless the human has changed that comment themselves, in
          // which case their version wins. Dropping it silently let the next save overwrite the
          // correction on disk, unseen by anyone.
          const revised = prevDoc.comments.map((c) => {
            const inc = incoming.comments.find((i) => i.id === c.id);
            if (!inc || humanTouchedComments.current.has(c.id)) return c;
            // The copy THIS buffer would hold: a span whose anchor link lives only in the
            // incoming body would be hidden by the rail, so it is demoted like any arrival —
            // the corrected question must not arrive invisible.
            const asHere = !inc.parentId && inc.anchor !== "doc" && !prevDoc.body.includes(`](#${inc.id})`) ? { ...inc, anchor: "doc" as const } : inc;
            const b = baseById.get(c.id);
            if (b && sameComment(b, asHere)) return c; // the outside said nothing new: a re-delivery must not revert local state (a resolve that rode unsaved, or this buffer's own earlier demotion)
            return asHere;
          });
          // Reference inequality is exact here: the map returns either the same object or a
          // freshly built one, so this counts exactly the takes. Content-identical re-deliveries
          // are refused above — including a re-delivered span, compared as this buffer holds it.
          const takenRevisions = revised.filter((c, i) => c !== prevDoc.comments[i]);
          // An incoming SPAN comment anchors into the incoming body, which we are not taking — so
          // its link may not exist here. Demote rather than carry a dangling anchor (the rail
          // hides an unanchored span), the same rule the proposal-apply path uses. A link inside
          // a code sample COUNTS as an anchor here, as in the rail itself: a comment anchoring a
          // fenced block is a supported feature, not a documentation example. An id the human
          // has deleted is not re-taken — a re-delivered turn must not resurrect it.
          const arriving = incoming.comments
            .filter((c) => !mine.has(c.id) && !humanTouchedComments.current.has(c.id))
            .map((c) => (!c.parentId && c.anchor !== "doc" && !prevDoc.body.includes(`](#${c.id})`) ? { ...c, anchor: "doc" as const } : c));
          // A store-backed host owns comments outside the body; its observer keeps the rail
          // current, so there is nothing for us to merge there.
          // Canonical comment order here too: the snapshots are canonicalized, and a buffer in
          // insertion order serializes differently — saving then undoing would flag dirty on an
          // order-only difference and autosave would churn the comment block for a no-op turn.
          // The BODY (#131, file-backed: a bound host never reaches this branch from typing). Kept
          // wholesale, the agent's landed prose is silently dropped by the human's next save. Two
          // shapes lose nothing without a merge, and both are taken here:
          //  - the human has not moved the body off the base: the agent's body is the only change,
          //    so it is taken outright (their unsaved edits live elsewhere, e.g. in comments);
          //  - the base is EMPTY (open-then-fill, the common case): both sides are insertions into
          //    nothing, so both are kept — the human's text where it is, the agent's draft after
          //    it. Not fed to merge3, which hands an empty base wholesale to one side.
          // Anything else (both moved a non-empty base) stays unreconciled and says so.
          // The base is the agent body this buffer already took since the last save, if any —
          // otherwise a comment landing after a kept draft would read as a second draft.
          const held = landedBodyRef.current;
          const heldBody = held && held.path === docPathRef.current && held.saved === savedRef.current ? held.body : null;
          let savedBody: string | null = null;
          try {
            savedBody = savedRef.current === "" ? "" : parse(savedRef.current).body;
          } catch {
            /* unparseable baseline: no base, so the body is left alone */
          }
          const bodyBase = heldBody ?? savedBody;
          const blank = (s: string) => s.trim() === "";
          let body = prevDoc.body;
          let bodyTake: "none" | "taken" | "both" | "revised" = "none";
          let prefix = "";
          let inserted = incoming.body;
          // Only where this editor's buffer is what a save writes: a host whose binding persists
          // the body has the agent's text in the shared document already, and does not advance
          // savedRef, so neither comparison means anything there.
          if (!hostApi().binding?.setText && bodyBase !== null && !(blank(bodyBase) ? blank(incoming.body) : incoming.body === bodyBase)) {
            if (heldBody !== null && held!.prefix !== "" && prevDoc.body === held!.prefix + held!.inserted) {
              // The agent revised a draft kept below the human's text, and nobody has touched the
              // buffer since: swap the old draft for the new one, keeping the human's text above.
              prefix = held!.prefix;
              inserted = incoming.body.replace(/^\s+/, "");
              body = prefix + inserted;
              bodyTake = "revised";
            } else if (prevDoc.body === bodyBase || (blank(bodyBase) && blank(prevDoc.body))) {
              body = incoming.body;
              bodyTake = "taken";
            } else if (blank(bodyBase) && heldBody === null) {
              prefix = prevDoc.body + (prevDoc.body.endsWith("\n\n") ? "" : prevDoc.body.endsWith("\n") ? "\n" : "\n\n");
              inserted = incoming.body.replace(/^\s+/, "");
              body = prefix + inserted;
              bodyTake = "both";
            }
            if (bodyTake !== "none") landedBodyRef.current = { path: docPathRef.current, saved: savedRef.current, body: incoming.body, prefix, inserted };
          }
          const withComments = commentStore ? { ...prevDoc, body, comments: storeList! } : { ...prevDoc, body, comments: orderComments([...revised, ...arriving]) };
          // What settled is not the human's work: undo must not be able to remove or rewind it
          // (the derivation above).
          // One entry per id, the delta's copy first: settleExternal demotes per snapshot body,
          // so a raw and a buffer-demoted copy yield the same anchored result — but WHICH copy
          // is offered must not rest on a spread-order coincidence with orderComments' dedup.
          const settleList: Comment[] = [];
          for (const c of [...settledDelta, ...arriving, ...takenRevisions]) {
            if (!settleList.some((x) => x.id === c.id)) settleList.push(c);
          }
          settleExternal(commentStore ? settledDelta : settleList, settledRemovals);
          setDoc(withComments);
          docRef.current = withComments;
          externalAdoptedRef.current++;
          // Did the AGENT move the body, or is this comments only? Against the human's buffer every
          // landing looks like a body change — they are the ones who changed it. The honest
          // comparison is the last saved baseline, which is what both sides diverged from.
          // No saved baseline yet (a brand-new document, never saved): no version of the body
          // is being withheld, so call it moved only if the landing carries one at all. An
          // unparseable baseline says the more cautious thing.
          const bodyMoved = bodyBase === null ? true : savedRef.current === "" && heldBody === null ? incoming.body.trim() !== "" : incoming.body !== bodyBase;
          if (bodyTake !== "none") {
            // The body is in the buffer now, so it is not withheld: say what happened to it.
            setStatus(t(bodyTake === "both" ? "msg.agentDraftKeptBoth" : bodyTake === "revised" ? "msg.agentDraftRevised" : "msg.agentUpdatedKept"));
            return;
          }
          // Announce what the RAIL gained: on a store host the rail shows the store's list, and
          // during the projection race the file's own comment block can lag it — counting the
          // file's comments could stay silent about a question that is already visible, or claim
          // one that isn't there yet.
          const gained = commentStore ? settledDelta.length : arriving.length + takenRevisions.length;
          setStatus(t(gained > 0 ? (bodyMoved ? "msg.agentCommentedAndChanged" : "msg.agentCommented") : "msg.agentUpdatedUnsaved"));
          return;
        }
        setDoc(next);
        externalAdoptedRef.current++; // newer than any load still waiting (see the load effect)
        // Undo must not be able to remove or rewind these either — the same delta the dirty
        // branch settles, and this clean path is a bound store host's common case (it is never
        // dirty from typing, so the observer-flushed race lives here).
        settleExternal(settledDelta, settledRemovals);
        // A wholesale take discards the human's buffer, so their ownership markers reference
        // versions just thrown away — but only where the landing actually replaced them: a
        // comment it carried through unchanged still IS their version.
        humanTouchedComments.current = new Set(
          [...humanTouchedComments.current].filter((id) => {
            const inc = next.comments.find((c) => c.id === id);
            const buf = prevDoc.comments.find((c) => c.id === id);
            return !!inc && !!buf && sameComment(inc, buf);
          }),
        );
        savedRef.current = serialize(next);
        setDirty(false);
        // Collab: the binding owns the SOURCE pane (the controlled value is ignored once a binding is
        // present), so an external/agent body change must also be pushed to the binding — otherwise it
        // updates only the preview and the source stays stale (and a server edit that didn't broadcast,
        // e.g. a version-history restore, reverts on reload). Idempotent: a no-op when a provider
        // broadcast already delivered the body (normal auto-accept turns). File-backed editors have no
        // binding and keep using the controlled value. (Skipped when `next` was READ from the
        // binding: there is nothing to push back, and nothing here came from the file.)
        if (!binding) syncExternalDoc(next, prevDoc.comments, prevDoc.body);
        // Sync the ref for EVERY replacement (it normally follows on render): any pending
        // proposal read resolving after this must build its review against the fresh text, or
        // applying it could overwrite this very change.
        docRef.current = next;
        // A review OPEN over the old canonical is now built on sand: its frozen diff base would
        // make Apply overwrite this very change. Rebase it — re-show the same proposal against
        // the fresh document (the stored base drives the 3-way merge; hunk selections reset,
        // which is honest: the ground they were chosen on moved).
        const open = proposalRef.current;
        if (open?.raw !== undefined && open.base !== undefined) {
          // Only a base-carrying review can actually rebase. A legacy base-less proposal would
          // gain nothing (no merge without a base) and lose everything — the new object identity
          // resets the reviewer's in-progress hunk selections — so it is left untouched.
          showProposal(open.raw, open.id, open.base, queueCountRef.current, reviewOpenRef.current);
        }
        setStatus(t("msg.agentUpdated"));
      }),
      // Review-mode body changes arrive parked, as a proposal to accept/reject.
      hostApi().onProposal(({ content, id, baseContent, pending, path }) => {
        // A late event from a document we've navigated away from must not surface here (the
        // desktop stamps its payloads with the session's doc path; hosts without multi-doc
        // sessions omit it).
        if (path !== undefined && docPathRef.current !== "" && path !== docPathRef.current) return;
        // A re-notification about the proposal ALREADY under review (same id, same content —
        // e.g. another proposer parked behind it and the head's count changed) updates the queue
        // metadata only: rebuilding would reset the reviewer's in-progress hunk selections.
        const cur = proposalRef.current;
        if (cur && cur.id !== undefined && cur.id === id && cur.raw === content && cur.base === baseContent) {
          if (pending !== undefined) setQueueCount(pending); // count only — review state untouched
          return;
        }
        showProposal(content, id, baseContent, pending);
      }),
      hostApi().onAgentDone(() => setAgentDone(true)),
      hostApi().onReload(() => {
        setReloadReady(true);
        setReloadIn(30); // start the auto-close countdown
      }),
      hostApi().onAgentActive(() => {
        setAgentThinking(false);
        setStatus(t("msg.agentTook"));
      }),
      // Human-facing notes the agent relays (via `inplan message`) — kept as a session
      // history, surfaced (latest first) in the status bar's click-to-open popup.
      hostApi().onAgentMessage?.((msg) => setAgentMessages((prev) => [...prev, msg])),
      // Desktop only: the window followed a link to another doc — reset to it (a fresh
      // load), clearing any in-flight proposal/turn state, then re-show a parked proposal.
      hostApi().onNavigated?.((payload) => {
        if (settlingRef.current) {
          pendingNavRef.current = payload; // deferred — flushed by the settle-completion effect
          return;
        }
        processNavigated(payload);
      }),
      hostApi().onNavState?.((s) => setNavState(s)),
      // Desktop only: a newer npm version is available.
      hostApi().onUpdateAvailable?.((info) => setUpdate(info)),
      // Desktop only: show / tear down the cloud sign-in modal overlay on the host's request.
      hostApi().cloudSignIn?.onOpen((url) => setSignInUrl(url)),
      hostApi().cloudSignIn?.onClose(() => setSignInUrl(null)),
      // Comment store (plugin): adopt the external store's comments whenever it (or this editor)
      // changes them. Body stays driven by the editor/binding; only `comments` is synced.
      commentStore?.observe(() => setDoc((d) => ({ ...d, comments: commentStore.list() }))),
      // The binding owns the body. Follow it whether or not a source pane is mounted to report it:
      // otherwise the editor's copy goes stale whenever the shared text changes from elsewhere, and
      // every programmatic edit built from that copy writes the change away. Body only, functional
      // and idempotent: this editor's own setText echoes back here, and must neither re-render nor
      // touch dirty tracking (a bound editor doesn't track it).
      hostApi().binding?.observe?.(() => {
        const binding = hostApi().binding;
        if (!binding) return;
        const text = binding.getText();
        let body: string;
        if (commentStore) body = text; // unified: the binding holds the bare body
        else {
          try {
            body = parse(text).body; // whole-document shape: comments still come from the document
          } catch {
            return; // a document caught mid-edit — the next change will parse
          }
        }
        setDoc((d) => (d.body === body ? d : { ...d, body }));
      }),
    ];

    // Store the RAW selection (untrimmed) so a whitespace-only selection is distinguishable
    // from no selection at all (the former blocks commenting; the latter → doc-level).
    const onSel = () => setSelectionText(window.getSelection()?.toString() ?? "");
    document.addEventListener("selectionchange", onSel);
    return () => {
      cancelled = true;
      document.removeEventListener("selectionchange", onSel);
      for (const dispose of subs) dispose?.();
    };
  }, []);

  // Flush a navigation deferred during a settle: once the settle (and its publish/save) is done,
  // the held navigation proceeds exactly as if it had just arrived.
  useEffect(() => {
    if (!settling && pendingNavRef.current && processNavigatedRef.current) {
      const payload = pendingNavRef.current;
      pendingNavRef.current = null;
      processNavigatedRef.current(payload);
    }
  }, [settling]);

  // Reload countdown: once a new build is signalled, tick down and auto-close the
  // window at zero (the agent relaunches) — unless the user cancels first.
  useEffect(() => {
    if (reloadIn === null) return;
    if (reloadIn <= 0) {
      void awaitSettled().then(() => hostApi().closeWindow());
      return;
    }
    const timer = setTimeout(() => setReloadIn((s) => (s === null ? null : s - 1)), 1000);
    return () => clearTimeout(timer);
  }, [reloadIn]);

  // Push a doc state to the collaborative owners — comments → the store, body → the binding (a
  // shared text buffer) — so undo/redo (and programmatic edits) reach the shared doc, not just React
  // state the binding would overwrite. `prevComments`/`prevBody` are what's being replaced (the
  // delta base). Returns true ONLY when the change was fully handed off to an external owner; the
  // caller then clears dirty + skips save(). If the BODY changed but no binding can write it
  // (no `setText`), we return false so the caller falls back to the file-backed save/dirty path —
  // never silently dropping the edit. No-op + false for the file-backed editor (no store/binding).
  const syncExternalDoc = useCallback((d: ParsedDocument, prevComments: Comment[], prevBody: string) => {
    const store = hostApi().commentStore;
    const binding = hostApi().binding;
    if (!store && !binding) return false;
    const bodyChanged = d.body !== prevBody;
    if (store) {
      reconcileComments(store, prevComments, d.comments); // unified: comments owned by the store
      if (!bodyChanged) return true;
      if (!binding?.setText) return false; // body changed but no writer → caller handles it
      binding.setText(d.body); // unified: the binding owns the bare body
      return true;
    }
    // Legacy collab: the binding owns the whole serialized doc (body + comment block).
    if (!binding?.setText) return false;
    binding.setText(serialize(d));
    return true;
  }, []);
  const undo = useCallback(() => {
    const prev = history.current.pop();
    if (!prev) {
      setStatus(t("msg.nothingUndo"));
      return;
    }
    const cur = docRef.current;
    future.current.push(cur);
    setDoc(prev);
    if (syncExternalDoc(prev, cur.comments, cur.body)) setDirty(false);
    else setDirty(serialize(prev) !== savedRef.current);
    setStatus(t("msg.undid"));
  }, [syncExternalDoc]);
  const redo = useCallback(() => {
    const next = future.current.pop();
    if (!next) {
      setStatus(t("msg.nothingRedo"));
      return;
    }
    const cur = docRef.current;
    history.current.push(cur);
    setDoc(next);
    if (syncExternalDoc(next, cur.comments, cur.body)) setDirty(false);
    else setDirty(serialize(next) !== savedRef.current);
    setStatus(t("msg.redid"));
  }, [syncExternalDoc]);

  // Review undo/redo are defined later (with the review state); the keyboard handler reaches them
  // through refs so it doesn't depend on their declaration order.
  const reviewUndoRef = useRef<() => void>(() => {});
  const reviewRedoRef = useRef<() => void>(() => {});

  // --- keyboard ergonomics ---
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A read-only (deactivated) doc can't be edited or commented on — block the mutating shortcuts
      // (undo/redo, add-comment, save) that would otherwise bypass the disabled buttons. Find (⌘F) and
      // Escape still work so the doc stays viewable/searchable.
      if (readOnly && (e.metaKey || e.ctrlKey) && !e.altKey && ["z", "Z", "/", "s", "S"].includes(e.key)) {
        e.preventDefault();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === "z" || e.key === "Z")) {
        // While the source editor OR the inline proposal-edit textarea is focused, let the native
        // field handle typing undo.
        const active = document.activeElement as HTMLElement | null;
        if (active?.closest(".ap-source") || active?.closest(".ap-ihunk-edit-ta")) return;
        e.preventDefault();
        // While a review is open the doc isn't mutated yet — undo/redo step through the review's own
        // timeline (accept/reject toggles + hunk edits), not the document history.
        if (proposal && reviewOpen) {
          if (e.shiftKey) reviewRedoRef.current();
          else reviewUndoRef.current();
        } else if (e.shiftKey) redo();
        else undo();
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "f" || e.key === "F")) {
        // ⌘F opens the find bar and focuses its input (even if already open).
        // (Inside the source editor, CodeMirror's own ⌘F is overridden in
        // SourceEditor to call this instead of its search panel.)
        e.preventDefault();
        setFindOpen(true);
        // Focus the find input AND select its current text, so re-pressing ⌘/Ctrl+F lets
        // you type over the previous query instead of appending to it.
        requestAnimationFrame(() => {
          const el = document.getElementById("ap-find-input") as HTMLInputElement | null;
          el?.focus();
          el?.select();
        });
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "s" || e.key === "S")) {
        // ⌘/Ctrl+S — save (canonical in Instant, a checkpoint backup in Turn), from anywhere.
        e.preventDefault();
        saveNowRef.current();
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === "/") {
        // ⌘/Ctrl+/ — add a comment on the selection (devs' "toggle comment" muscle memory).
        e.preventDefault();
        tryAddCommentRef.current();
      } else if (e.key === "Escape") {
        if (composer) setComposer(null);
        else if (findOpen) setFindOpen(false);
        else if (proposal && reviewOpen) setReviewOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [composer, findOpen, proposal, reviewOpen, undo, redo, readOnly]);

  // The agent holds the turn — this is the lock that offers "take back control".
  //
  // Gated on the OUTSTANDING TURN, not on the current cadence. `agentThinking` is set only by Finish
  // turn, which only renders in a locking mode, so it means exactly "we handed the turn over and the
  // agent hasn't reported back". Reading `mode.locksEditor` here instead let a Turn→Instant switch
  // mid-turn drop the lock and reopen the document for editing while the agent was still writing its
  // revision. Switching cadence expresses a preference for the NEXT turn; it must not retroactively
  // cancel the hand-off that is already in flight. (A stuck agent is still escapable via "take back
  // control", which clears `agentThinking` directly.)
  const agentLocked = agentThinking;
  // Any reason editing is blocked: the agent's turn, OR a host-declared read-only doc. Used to gate
  // all mutation (body edits, comments, accept/apply, finish turn). Read-only is NOT agent-turn, so
  // it must not surface the take-back affordance (see canTakeBack below).
  const editingLocked = agentLocked || readOnly;

  // Stuck-lock escape: while the editor is locked (the agent holds the turn), the
  // status bar reveals a "take back control" button on hover over "Agent is
  // thinking…", so a crashed or unresponsive agent can't strand the human in a
  // permanently locked editor. (Hover-gated so it doesn't clutter or jitter.)
  const takeBackControl = useCallback(() => {
    setAgentThinking(false);
    setStatus(t("msg.tookBack"));
    void hostApi().logAction(LogEventType.HumanReclaimed);
  }, []);

  // --- autosave ---
  useEffect(() => {
    if (!dirty || !loaded) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    const delay = mode.autosaveDelayMs;
    autosaveTimer.current = setTimeout(() => {
      const content = serialize(docRef.current);
      // Mark the content checkpointed only AFTER the save resolves — if it fails (disk /
      // IPC error) the status bar must keep showing the work as unsaved, not safe.
      void hostApi().save(content, { kind: mode.autosaveKind, cadence }).then(() => setCheckpoint(content));
      if (mode.autosaveKind === "canonical") {
        // A canonical autosave is a real save (it wakes the agent) — clear dirty.
        savedRef.current = content;
        setDirty(false);
        if (!awaitDurable(content)) setStatus(t("msg.autosaving"));
      } else {
        // A backup is silent and does NOT end the turn — keep showing work as in-progress.
        setStatus(t("msg.autosaved"));
      }
    }, delay);
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    };
  }, [doc, dirty, loaded, cadence]);

  // A collaboration update is only "saved" after the host confirms the server stored it. The
  // provider's unsynced counter ends at websocket delivery, which is not durable storage. The
  // subscription is taken once per mount: AppRoot remounts <App> (by key) whenever the onboarding
  // api override is installed or cleared, so the resolved host never changes under a mount.
  useEffect(() => {
    const onDurable = hostApi().onDurable;
    if (!loaded || !onDurable) return;
    const off = onDurable(() => {
      // The host fires only when storage covers its CURRENT shared state, i.e. this content.
      const acked = serialize(docRef.current);
      durableAckedRef.current = acked;
      // Settle only the save waiting on exactly this content, and never while newer edits are
      // unsaved — so an ack can't overwrite unrelated messages or claim newer work is safe.
      if (durablePendingRef.current !== acked || dirtyRef.current) return;
      durablePendingRef.current = null;
      if (durableTimer.current) clearTimeout(durableTimer.current);
      setStatus(t("msg.saved"));
    });
    return () => {
      off();
      if (durableTimer.current) clearTimeout(durableTimer.current);
    };
  }, [loaded]);

  // Keep main informed of unsaved state so window-close can prompt Save/Don't Save.
  useEffect(() => {
    if (loaded) void hostApi().reportState(dirty, serialize(docRef.current));
  }, [dirty, doc, loaded]);

  // --- preview current-line highlight + scroll ---
  useEffect(() => {
    const root = previewRef.current;
    if (!root) return;
    root.querySelectorAll(".ap-active-line").forEach((el) => el.classList.remove("ap-active-line"));
    if (activePreviewLine == null) return;
    const best = closestPreviewBlock(root, activePreviewLine);
    if (best) {
      best.classList.add("ap-active-line");
      // Don't scroll the preview when the click originated here — only re-center
      // when the active line was driven from another pane (the source editor).
      if (!skipPreviewScroll.current) best.scrollIntoView({ block: "center" });
    }
    skipPreviewScroll.current = false;
  }, [activePreviewLine, doc.body]);

  // The comment anchored on the active line (if any) — used only to *highlight*
  // the corresponding rail card. We intentionally do NOT scroll the rail here:
  // plain preview clicks / cursor moves must not move the rail. The rail scrolls
  // only on an explicit comment-anchor click (see focusComment).
  const syncedCommentId = useMemo(() => {
    if (activePreviewLine == null) return null;
    for (const c of doc.comments) {
      if (c.parentId || c.anchor === "doc") continue;
      if (anchorLine(doc.body, c.id) === activePreviewLine) return c.id;
    }
    return null;
  }, [activePreviewLine, doc.body, doc.comments]);

  // --- mutate helpers ---
  const apply = useCallback(
    (next: ParsedDocument, action?: { type: string; payload?: unknown }) => {
      history.current.push(docRef.current); // snapshot for undo
      if (history.current.length > 200) history.current.shift();
      future.current = [];
      const prevDoc = docRef.current;
      const commentOnly = next.body === prevDoc.body; // body unchanged ⇒ a comment-thread change
      const prevComments = prevDoc.comments;
      // The editor's own automatic actions (auto-resolve) are not the human's: they neither own a
      // comment (a thread auto-resolved must still take the agent's later correction) nor earn
      // the immediate-persist right below.
      const auto = (action?.payload as { auto?: boolean } | undefined)?.auto === true;
      // Which comments THIS action changed: the human owns those now, and a later agent revision
      // of one (landing while the buffer is unsaved) must not overwrite their version.
      if (!auto) {
        for (const c of next.comments) {
          const before = prevComments.find((q) => q.id === c.id);
          if (!before || !sameComment(before, c)) humanTouchedComments.current.add(c.id);
        }
        for (const c of prevComments) {
          if (!next.comments.some((q) => q.id === c.id)) humanTouchedComments.current.add(c.id); // a deletion is owned too: a re-delivered turn must not resurrect it
        }
      }
      setDoc(next);
      if (action) void hostApi().logAction(action.type, action.payload);
      // Collaborative: push to the external owners — comments → store, body → binding. A SPAN
      // comment changes the body (its `[text](#cmt-id)` anchor link) AND the comments, so it must
      // hit both owners; the controlled editor value is ignored once a binding owns the body
      // (SourceEditor), and persistence is the shared doc's (no save() second-writer — #71).
      if (syncExternalDoc(next, prevComments, prevDoc.body)) {
        setDirty(false);
      } else if (commentOnly) {
        if (auto && dirtyRef.current) {
          // An automatic comment change (auto-resolve) while the human is mid-sentence must not
          // take the immediate-persist path: that saves the WHOLE document — the half-typed body
          // included — and clears the unsaved marker. The resolve rides in the buffer and
          // persists with their save.
          return;
        }
        // File-backed single-writer. Comment-thread changes are "always applied" — persist them
        // immediately (silent in Turn/Review; canonical in Instant) so they survive reloads/proposals.
        const s = serialize(next);
        savedRef.current = s;
        setDirty(false);
        // A canonical/apply save also advances the checkpoint (canonical IS a store), so keep them
        // in sync — otherwise checkpoint goes stale and the Save dot can mis-clear later.
        void hostApi().save(s, { kind: mode.applyKind, cadence }).then(() => setCheckpoint(s));
      } else {
        setDirty(serialize(next) !== savedRef.current); // body edit → the normal autosave flow
      }
    },
    [cadence, syncExternalDoc],
  );

  // --- clipboard: carry span-comment threads through copy/cut/paste (see clipboard.ts) ---
  // The source editor's selection offsets are body offsets (CodeMirror's content is the bare
  // body — file-backed, or the collaboration binding's shared text), so all three route through the
  // same apply() the span-comment flow uses: body change → binding/file, comments → store.
  const commentsForCopy = useCallback((text: string): Comment[] => {
    const ids = anchorIdsIn(text);
    return ids.length ? threadsFor(ids, docRef.current.comments) : [];
  }, []);
  const onCutComments = useCallback(
    (_text: string, from: number, to: number) => {
      const cur = docRef.current;
      const carried = new Set(threadsFor(anchorIdsIn(cur.body.slice(from, to)), cur.comments).map((c) => c.id));
      const body = cur.body.slice(0, from) + cur.body.slice(to);
      apply({ body, comments: cur.comments.filter((c) => !carried.has(c.id)) }, { type: "comment_deleted", payload: { count: carried.size } });
    },
    [apply],
  );
  const onPasteComments = useCallback(
    (text: string, payload: ClipboardPayload, from: number, to: number) => {
      const cur = docRef.current;
      const taken = new Set(cur.comments.map((c) => c.id));
      const { comments: pasted, idMap } = remapComments(payload.comments, taken);
      const body = cur.body.slice(0, from) + rewriteAnchors(text, idMap) + cur.body.slice(to);
      apply({ body, comments: [...cur.comments, ...pasted] }, { type: "comment_created", payload: { count: pasted.length } });
    },
    [apply],
  );

  // An image picked via the Source toolbar's file dialog OR pasted from the clipboard: hand its
  // raw bytes to the host, which writes them next to the open doc (e.g.
  // `<docname>.assets/image-...png`) and returns the relative link to embed. Absent `saveAsset`
  // (a host with nowhere to write a sibling file, e.g. a cloud doc) ⇒ no-op.
  const onPickImage = useCallback(
    async (bytes: ArrayBuffer, mime: string): Promise<string | null> => {
      const saveAsset = hostApi().saveAsset;
      if (!saveAsset) return null;
      // Not just `mime.split("/")[1]`: some subtypes aren't valid filename extensions on their own
      // (e.g. "svg+xml"), and the host's asset:save rejects anything that doesn't look like one —
      // silently falling back to ".png" on an SVG's actual bytes, breaking the image.
      const ext = IMAGE_EXT_BY_MIME[mime] ?? "png";
      const saved = await saveAsset(bytes, ext);
      // `saveAsset` resolving to null is a real failure (e.g. the cloud upload rejected, or the
      // local write threw) — every caller (source-paste, preview-paste, toolbar file picker)
      // routes through here, so surfacing it once in this shared spot covers all three, instead
      // of it disappearing into main-process stderr with nothing visible in the editor.
      if (!saved) setStatus(t("msg.imagePasteFailed"));
      return saved?.relPath ?? null;
    },
    [t],
  );

  // Pasting an image directly into the (read-only) preview: insert the link on a new line
  // right after the active (blue-highlighted) block — its data-end-line, not just data-line, so
  // a paste into a multi-line paragraph lands after the WHOLE paragraph rather than splitting
  // it. No active block (nothing clicked/synced yet) ⇒ append at the end of the document.
  const onPreviewPasteImage = useCallback(
    async (e: React.ClipboardEvent<HTMLDivElement>) => {
      if (editingLocked) return;
      const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
      if (!file) return; // no image on the clipboard — leave native paste (a no-op here) alone
      e.preventDefault();
      const pasteDocPath = docPathRef.current; // so we can detect a navigation mid-save, below
      let relPath: string | null;
      try {
        const bytes = await file.arrayBuffer();
        relPath = await onPickImage(bytes, file.type);
      } catch {
        // arrayBuffer()/onPickImage() rejected (e.g. the host write failed) — preventDefault()
        // already ran, so silence here would drop the paste with no feedback at all.
        setStatus(t("msg.imagePasteFailed"));
        return;
      }
      // If the user navigated to a different doc while the write was in flight, docRef.current
      // now belongs to THAT doc — inserting into it would drop the image into the wrong document.
      if (!relPath || docPathRef.current !== pasteDocPath) return;
      const cur = docRef.current;
      const lines = cur.body.split("\n");
      let insertAfter = lines.length - 1;
      // activePreviewLine/docRef are both read fresh here, after the awaits above — a concurrent
      // edit (same doc) during the (host-write) round trip can still land the insert a line off
      // (rare, and clamped below to stay in-bounds either way), but never crashes.
      if (activePreviewLine != null) {
        // Same lookup as the active-line highlight effect, so this always targets the block
        // that's actually highlighted — including when activePreviewLine lands mid-block (the
        // source editor's cursor line need not be a block's own start line).
        const blockEl = closestPreviewBlock(previewRef.current, activePreviewLine);
        const endLine = blockEl?.getAttribute("data-end-line");
        insertAfter = endLine != null ? Number(endLine) : activePreviewLine;
      }
      insertAfter = Math.min(Math.max(insertAfter, 0), lines.length - 1);
      // Angle-bracket destination, not bare `![](relPath)`: relPath is `<docname>.assets/…`, and
      // a doc name with a space/paren (e.g. "Product Plan.md") makes that a path markdown-it's
      // bare destination syntax can't parse as a link at all.
      lines.splice(insertAfter + 1, 0, "", `![](<${relPath}>)`);
      apply({ ...cur, body: lines.join("\n") }, { type: "image_pasted", payload: {} });
    },
    [editingLocked, onPickImage, activePreviewLine, apply],
  );

  // Auto-resolve: when the setting is on, resolve threads the agent suggested (its `may_resolve`
  // on the thread's last comment). Runs on load + when the setting flips on. We remember which
  // threads we've auto-resolved (`autoResolvedRef`) and skip them on later passes, so undoing an
  // auto-resolution doesn't immediately re-resolve it (which would clear the redo stack).
  useEffect(() => {
    if (!autoResolve || !loaded) return;
    const next = autoResolveSuggested(docRef.current, autoResolvedRef.current);
    if (!next) return;
    for (const t of buildThreads(docRef.current.comments)) {
      if (suggestsResolve(t)) autoResolvedRef.current.add(t.root.id);
    }
    apply(next, { type: "comment_resolved", payload: { auto: true } });
  }, [doc, autoResolve, loaded, apply]);

  const onModeChange = useCallback(
    (c: Cadence, a: Acceptance) => {
      setCadence(c);
      setAcceptance(a);
      // Record the mode's gate policy so the (mode-agnostic) CLI honours it.
      const m = resolveMode(c, modes);
      void hostApi().setMode(c, a, { wake: m.wake, locksEditor: m.locksEditor });
    },
    [modes],
  );

  // Global agent-behavior settings: persist the whole object (the host overwrites the
  // file), so always send every field — refs keep the callbacks fresh without re-creating.
  const settingsRef = useRef({ autoResolve, agentMode, telemetry, acceptance });
  settingsRef.current = { autoResolve, agentMode, telemetry, acceptance };
  const onAutoResolve = useCallback((v: boolean) => {
    setAutoResolve(v);
    void hostApi().setSettings({ ...settingsRef.current, autoResolve: v });
  }, []);
  const onAgentMode = useCallback((m: "planning" | "implementation") => {
    setAgentMode(m);
    void hostApi().setSettings({ ...settingsRef.current, agentMode: m });
  }, []);
  const onTelemetry = useCallback((v: boolean) => {
    setTelemetry(v);
    void hostApi().setSettings({ ...settingsRef.current, telemetry: v });
  }, []);
  // Acceptance is a global setting now (so the CLI gate reads the same value on launch) — persist
  // via setSettings, not the per-doc mode_changed that the cadence toggle still uses.
  const onAcceptanceChange = useCallback((a: Acceptance) => {
    setAcceptance(a);
    void hostApi().setSettings({ ...settingsRef.current, acceptance: a });
  }, []);

  const onZoom = useCallback((dir: -1 | 0 | 1) => {
    setZoom((z) => (dir === 0 ? 1 : Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, +(z + dir * 0.1).toFixed(2)))));
  }, []);

  const saveNow = useCallback(() => {
    if (readOnly) return; // archived (read-only) docs are view/download-only — block every save path
    const content = serialize(docRef.current);
    const kind = mode.autosaveKind;
    // Checkpoint only once the save resolves, so a failed write can't be reported as saved.
    void hostApi().save(content, { kind, cadence }).then(() => setCheckpoint(content));
    if (kind === "canonical") {
      savedRef.current = content;
      setDirty(false);
      if (!awaitDurable(content)) setStatus(t("msg.saved"));
    } else {
      setStatus(t("msg.checkpointSaved"));
    }
  }, [cadence, mode, readOnly]);
  saveNowRef.current = saveNow; // keep the ⌘/Ctrl+S handler pointed at the current saveNow

  // Question threads whose picker holds an UNSAVED answer (reported by QuestionChips), and which of
  // those we've already nudged this turn — so the Send guard interrupts at most once per question.
  const pendingAnswersRef = useRef<Set<string>>(new Set());
  const nudgedAnswersRef = useRef<Set<string>>(new Set());
  const setQuestionPending = useCallback((id: string, pending: boolean) => {
    if (pending) pendingAnswersRef.current.add(id);
    else pendingAnswersRef.current.delete(id);
  }, []);

  const finishTurn = useCallback(() => {
    // Before sending: if a question still has an unsaved answer, focus it and ask the human to click
    // "Answer" — once per question. Each Send nudges the next un-nudged one and stops; once all are
    // nudged, Send goes through (the human chose to leave them). Cleared on a successful send.
    const next = [...pendingAnswersRef.current].find((id) => !nudgedAnswersRef.current.has(id));
    if (next) {
      nudgedAnswersRef.current.add(next);
      const card = railRef.current?.querySelector(`[data-cmt-card="${next}"]`) as HTMLElement | null;
      card?.scrollIntoView({ block: "center" });
      (card?.querySelector(".ap-chip input, .ap-other") as HTMLElement | null)?.focus();
      setFocused(next);
      setStatus(t("msg.unsavedAnswer"));
      return;
    }
    nudgedAnswersRef.current.clear();
    // The tour runs over a throwaway sample with no agent behind it, and the tour's own step list
    // says so: the Finish-turn step is informational, "spotlight + explain … rather than force the
    // action". Handing the turn over here would set `agentThinking` with nothing on the other side
    // to clear it, locking the composer, the comment actions and the source editor — so every
    // gated step after it becomes unsatisfiable and the tour cannot be completed, only skipped.
    // The spotlight still points at the button; pressing it simply has nothing to hand over to.
    if (props.onboarding) {
      setStatus(t("msg.onboardingFinishTurn"));
      return;
    }
    const content = serialize(docRef.current);
    // Canonical save → advance both baselines (savedRef and the any-store checkpoint).
    void hostApi().save(content, { kind: "canonical", cadence: "turn" }).then(() => setCheckpoint(content));
    savedRef.current = content;
    setDirty(false);
    setAgentThinking(true);
    hostApi().telemetry?.("turn_finished"); // activation funnel (opt-in, gated by the host)
    setStatus(t("msg.turnFinished"));
  }, [setQuestionPending, props.onboarding, t]);

  const [quitOpen, setQuitOpen] = useState(false);
  // At the host's active-doc cap, create() returns {status:"limit"}; we ask the user to deactivate the
  // least-recently-used doc to make room. A promise-resolving confirm: the dialog's buttons settle it.
  const [capConfirm, setCapConfirm] = useState<{ limit: number; lruTitle: string; resolve: (ok: boolean) => void } | null>(null);
  const askEvictLru = useCallback(
    (limit: number, lruTitle: string) => new Promise<boolean>((resolve) => setCapConfirm({ limit, lruTitle, resolve })),
    [],
  );
  const [forceSettingsOpen, setForceSettingsOpen] = useState(false); // onboarding opens the ⚙ menu on its settings step
  // Confirmed quit: the host always saves the latest content, signals the agent (if build mode),
  // then leaves.
  const confirmQuit = useCallback((opts: { startBuild: boolean }) => {
    // Deferred past an in-flight settle: once it publishes, docRef holds the applied document
    // and the quit's own save persists it.
    void awaitSettled().then(() => realHostApi().exit?.quit(serialize(docRef.current), opts));
    setQuitOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- awaitSettled is stable
  }, []);
  // The desktop window-close intercept is a HOST concern, so subscribe on the REAL host
  // (the onboarding sample has no onRequest). During the tour, closing just quits the
  // throwaway sample; otherwise it raises the quit-confirmation dialog. The returned
  // disposer prevents the listener from stacking across the onboarding → real remount.
  useEffect(() => {
    const real = realHostApi();
    return real?.exit?.onRequest?.(() => {
      if (props.onboarding) real.exit?.quit("", { startBuild: false });
      else setQuitOpen(true);
    });
  }, [props.onboarding]);

  // --- comment actions ---
  const addComment = useCallback(
    (text: string, target: string | null, span?: SourceSpan | null, question?: Question, talkToAgent = true, mentions: string[] = []) => {
      // `talkToAgent === false` → a memo the agent ignores: the comment carries `agent:false`, and the
      // control event payload echoes it so the cloud agent can skip the wake (it never reacts to a memo).
      const agent = talkToAgent ? undefined : false;
      const memoPayload = talkToAgent ? {} : { agent: false };
      if (target) {
        // Guard against an un-anchorable or OVERLAPPING span (nested links would
        // corrupt the doc) even if the UI's disabled state was bypassed. `span` (the
        // selection's source line range) pins the anchor to the clicked spot.
        const blocker = spanCommentBlocker(docRef.current.body, target, span ?? undefined);
        if (blocker) {
          setStatus(blocker === "overlap" ? t("topbar.cantOverlap") : t("msg.cantAnchor"));
          return;
        }
        const res = addSpanComment(docRef.current, target, { text, author: userAuthorRef.current, question, agent, mentions }, span ?? undefined);
        if (!res) {
          setStatus(t("msg.cantAnchor"));
          return;
        }
        apply(res.doc, { type: "comment_created", payload: { id: res.id, ...memoPayload } });
        hostApi().telemetry?.("comment_created", { kind: "span" }); // activation funnel; never the text
        setFocused(res.id);
      } else {
        const res = addDocComment(docRef.current, { text, author: userAuthorRef.current, question, agent, mentions });
        apply(res.doc, { type: "comment_created", payload: { id: res.id, anchor: "doc", ...memoPayload } });
        hostApi().telemetry?.("comment_created", { kind: "doc" });
        setFocused(res.id);
      }
    },
    [apply],
  );

  const reportFind = useCallback((o: { query: string; ci: boolean; inPreview: boolean; inEditor: boolean; inComments: boolean }) => setFindOpts(o), []);

  // The source line range (0-based, inclusive) the preview selection sits in, read from the
  // enclosing blocks' `data-line` attributes. Passed to addSpanComment so the anchor maps to
  // the clicked spot — not a same-looking phrase elsewhere in the doc (markup-aware, scoped).
  const selectionSourceSpan = useCallback((range: Range | null): SourceSpan | null => {
    if (!range) return null;
    const blockOf = (n: Node | null): HTMLElement | null => {
      const el = n && n.nodeType === Node.TEXT_NODE ? n.parentElement : (n as Element | null);
      return (el?.closest?.("[data-line]") as HTMLElement | null) ?? null;
    };
    const startBlock = blockOf(range.startContainer);
    if (!startBlock) return null;
    const startLine = Number(startBlock.getAttribute("data-line"));
    // A source line must be a non-negative integer; anything else (negative, fractional,
    // NaN) is a bogus attribute we won't anchor to.
    if (!Number.isInteger(startLine) || startLine < 0) return null;
    const endBlock = blockOf(range.endContainer) ?? startBlock;
    // The selection's block(s) can span several source lines (a multi-line paragraph), so
    // extend to just before the NEXT preview block (or the document's end).
    const blocks = Array.from(previewRef.current?.querySelectorAll("[data-line]") ?? []);
    const endIdx = blocks.indexOf(endBlock);
    const nextLine = endIdx >= 0 && endIdx + 1 < blocks.length ? Number(blocks[endIdx + 1]!.getAttribute("data-line")) : NaN;
    const endLine = Number.isFinite(nextLine) ? Math.max(startLine, nextLine - 1) : docRef.current.body.split("\n").length - 1;
    return { startLine, endLine };
  }, []);

  const openComposer = useCallback(() => {
    const sel = window.getSelection();
    const txt = sel?.toString().trim() ?? "";
    if (txt && sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      commentRangeRef.current = range.cloneRange(); // keep the span highlighted while composing (item 4)
      const r = range.getBoundingClientRect();
      setComposer({ target: txt, span: selectionSourceSpan(range), pos: { x: Math.max(8, Math.min(r.left, window.innerWidth - 360)), y: Math.max(48, Math.min(r.bottom + 6, window.innerHeight - 220)) } });
    } else {
      commentRangeRef.current = null;
      previewRef.current?.scrollTo({ top: 0 });
      setComposer({ target: null, pos: { x: 24, y: 56 } });
    }
  }, [selectionSourceSpan]);

  // Open the composer from the selection captured at right-click time (not a live
  // re-read) — clicking a menu item can collapse the page selection in some browsers,
  // so the right-click handler stashes the text + range and we use those here.
  const openComposerFromCapture = useCallback(() => {
    const target = ctxSelTextRef.current;
    if (target && commentRangeRef.current) {
      const r = commentRangeRef.current.getBoundingClientRect();
      setComposer({ target, span: selectionSourceSpan(commentRangeRef.current), pos: { x: Math.max(8, Math.min(r.left, window.innerWidth - 360)), y: Math.max(48, Math.min(r.bottom + 6, window.innerHeight - 220)) } });
    } else {
      commentRangeRef.current = null;
      previewRef.current?.scrollTo({ top: 0 });
      setComposer({ target: null, pos: { x: 24, y: 56 } });
    }
  }, [selectionSourceSpan]);

  // Open the Create Doc / Move Text to New Doc modal from the right-click selection (captured
  // text + range, like openComposerFromCapture — a menu click can collapse the live selection).
  const openNewDoc = useCallback(
    (mode: "create" | "move") => {
      const selected = ctxSelTextRef.current;
      if (!selected) return;
      setNewDocReq({ mode, selected, span: selectionSourceSpan(commentRangeRef.current) });
    },
    [selectionSourceSpan],
  );

  // Confirm the modal: the host creates the file (it owns where + returns the relative link), then
  // we rewrite the selection — Create links the text in place; Move replaces it with [title](link)
  // and the body moves to the new doc.
  const createNewDoc = useCallback(
    async (title: string, path: string, opts: { append: boolean; draftPrompt?: string }) => {
      const req = newDocReq;
      const api = hostApi();
      if (!req || !api.newDoc) {
        setNewDocReq(null);
        return;
      }
      // Resolve the link target: create a NEW file, or — when a prior submit found the path already
      // on disk (req.existing) — link/append to that existing doc instead of silently failing.
      let linkTarget: string;
      if (!req.existing) {
        // First submit: build the new doc's content (confirming the move/link is even possible, so a
        // failed splice can't orphan a file) and try to create it.
        let content: string;
        if (req.mode === "move") {
          const pre = moveSelectionToDoc(docRef.current, req.selected, req.span ?? undefined, title, path);
          if (!pre) {
            setStatus(t("newdoc.cantMove")); // unanchorable, crosses formatting, or a comment straddles the edge
            return;
          }
          content = serialize({ body: `${pre.movedBody}\n`, comments: pre.movedComments });
        } else {
          if (spanSource(docRef.current.body, req.selected, req.span ?? undefined) === null) {
            setStatus(t("msg.cantAnchor"));
            return;
          }
          content = `# ${title}\n`;
        }
        // A draft prompt (create mode, host-offered) asks the host to agent-draft the new doc from
        // the prompt instead of just the title; the selection still links to it. Pass the 3rd arg
        // only when drafting, so the plain create call stays a 2-arg call.
        const draftOpts = req.mode === "create" && opts.draftPrompt ? { draftPrompt: opts.draftPrompt } : undefined;
        let res = draftOpts ? await api.newDoc.create(path, content, draftOpts) : await api.newDoc.create(path, content);
        // At the host's active-doc cap the create is a NO-OP: nothing was created and nothing
        // deactivated — it only reports the limit + the least-recently-used doc. Ask to deactivate the
        // LRU to make room. ONLY on confirm do we re-call with evictLru (which deactivates the LRU then
        // creates); cancelling leaves everything untouched (no deactivation, no creation).
        if (res && res.status === "limit") {
          const ok = await askEvictLru(res.limit, res.lruTitle);
          if (!ok) {
            setStatus(t("newdoc.limitCancelled"));
            return;
          }
          res = await api.newDoc.create(path, content, { ...(draftOpts ?? {}), evictLru: true });
        }
        if (!res) {
          setStatus(t("newdoc.failed"));
          return; // keep the modal open so the user can retry / pick another path
        }
        if (res.status === "limit") {
          // Guard: never read linkTarget off a limit result (shouldn't recur after evictLru).
          setStatus(t("newdoc.failed"));
          return;
        }
        if (res.status === "exists") {
          // Don't clobber it — surface the link/append options and wait for the user to re-confirm.
          setNewDocReq({ ...req, existing: res.linkTarget });
          setStatus(t("newdoc.exists"));
          return;
        }
        linkTarget = res.linkTarget;
      } else {
        // Confirm against the existing file: Move + Append carries the blocks into it; otherwise we
        // just link (Create links in place; Move-without-Append drops the local blocks).
        linkTarget = req.existing;
        if (req.mode === "move" && opts.append) {
          const pre = moveSelectionToDoc(docRef.current, req.selected, req.span ?? undefined, title, linkTarget);
          if (!pre) {
            setStatus(t("newdoc.cantMove"));
            return;
          }
          const res = await api.newDoc.append?.(path, pre.movedBody, pre.movedComments);
          if (!res) {
            setStatus(t("newdoc.failed"));
            return;
          }
          linkTarget = res.linkTarget;
        }
      }
      // Re-run AFTER the await against the CURRENT doc — the agent may have rewritten it while
      // create()/append() was in flight. Splice against the fresh state so we never clobber a newer
      // version; if it no longer maps cleanly, abort (the file exists, but a stale overwrite is worse).
      let next: ParsedDocument | null;
      if (req.mode === "move") {
        next = moveSelectionToDoc(docRef.current, req.selected, req.span ?? undefined, title, linkTarget)?.remaining ?? null;
      } else {
        const body = linkSelectionToDoc(docRef.current.body, req.selected, req.span ?? undefined, linkTarget);
        next = body === null ? null : { ...docRef.current, body };
      }
      if (next === null) {
        setStatus(t("msg.cantAnchor")); // the doc changed under us during create() — don't overwrite it
        return;
      }
      setNewDocReq(null); // success only — close the modal now
      apply(next, { type: req.mode === "move" ? "text_moved" : "doc_created", payload: { path: linkTarget } });
      // Persist the original immediately (silent, like accepting a change): the new file already
      // exists on disk pointing back here, so the link/comment edit must be durable right away —
      // otherwise it lingers unsaved and a navigation round-trip can drop it.
      const saved = serialize(next);
      savedRef.current = saved;
      setDirty(false);
      void hostApi().save(saved, { kind: mode.applyKind, cadence }).then(() => setCheckpoint(saved));
    },
    [newDocReq, apply, t, cadence],
  );

  // Select a DOM node's text contents (used by the preview context menu's
  // "Select line" / "Select all"). Replaces the current selection.
  const selectNodeContents = useCallback((node: Node | null) => {
    if (!node) return;
    const sel = window.getSelection();
    if (!sel) return;
    const r = document.createRange();
    r.selectNodeContents(node);
    sel.removeAllRanges();
    sel.addRange(r);
  }, []);

  // Keep the commented span visibly highlighted while the composer is open — focusing
  // the composer textarea collapses the DOM selection, so paint a persistent CSS Custom
  // Highlight over the captured range instead (item 4). No-op where the API is absent
  // (happy-dom tests / older engines).
  useEffect(() => {
    const cssApi = CSS as unknown as { highlights?: Map<string, unknown> };
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!cssApi.highlights || !HighlightCtor) return;
    cssApi.highlights.delete("ap-comment-target");
    if (composer && commentRangeRef.current) {
      try {
        cssApi.highlights.set("ap-comment-target", new HighlightCtor(commentRangeRef.current) as unknown);
      } catch {
        /* range detached (doc changed) — nothing to paint */
      }
    }
    return () => void cssApi.highlights?.delete("ap-comment-target");
  }, [composer]);

  // Clear the find seed once the bar closes, so a later ⌘/Ctrl+F opens empty (the seed
  // only pre-fills a fresh open from the preview "Find text" menu item).
  useEffect(() => {
    if (!findOpen) setFindSeed("");
  }, [findOpen]);

  // --- cross-pane sync ---
  const syncToLine = useCallback((line: number) => {
    skipPreviewScroll.current = true; // the user clicked in the preview; don't re-scroll it
    setActivePreviewLine(line);
    editorRef.current?.scrollToLine(line);
  }, []);

  // Scroll BOTH panes to a 0-based source line. Unlike syncToLine (a preview click, which leaves the
  // preview put), this is for triggers that originate in neither pane — host side panels like the
  // TOC — so the preview scrolls (as if clicked from the source) AND the source scrolls (as if
  // clicked from the preview). This is the `scrollToLine` the SidePanelContext documents.
  const scrollBothToLine = useCallback((line: number) => {
    skipPreviewScroll.current = false; // let the activePreviewLine effect re-center the preview
    setActivePreviewLine(line);
    editorRef.current?.scrollToLine(line);
  }, []);

  // Keep a side panel mounted through its fold-out animation: when it closes (openPanel → null),
  // render the last panel briefly with the exit animation, then drop it — so closing matches the
  // open animation's duration instead of snapping shut.
  useEffect(() => {
    if (openPanel) {
      lastOpenPanelRef.current = (hostApi().sidePanels ?? []).find((p) => p.id === openPanel) ?? null;
      setClosingPanel(null); // (re)opened — cancel any in-flight close
      return;
    }
    if (!lastOpenPanelRef.current) return;
    setClosingPanel(lastOpenPanelRef.current);
    lastOpenPanelRef.current = null;
    const t = setTimeout(() => setClosingPanel(null), 540);
    return () => clearTimeout(t);
  }, [openPanel]);

  const focusComment = useCallback(
    (id: string, fromPreview = false, fromRail = false) => {
      setFocused(id);
      const line = anchorLine(docRef.current.body, id);
      if (line != null) editorRef.current?.scrollToLine(line);
      const c = docRef.current.comments.find((x) => x.id === id);
      const rootId = c?.parentId ?? id; // the anchor + rail card live on the thread root
      const isDoc = docRef.current.comments.find((x) => x.id === rootId)?.anchor === "doc";
      // Re-center the anchor in the preview only when focus came from another pane (the
      // rail). If the user clicked the anchor in the preview itself, don't yank the pane.
      if (!fromPreview && !isDoc) previewRef.current?.querySelector(`[data-cmt="${rootId}"]`)?.scrollIntoView({ block: "center" });
      // Flash the target to draw the eye after the scroll: the anchored span pulses
      // (darker → normal), or the whole document washes the comment tint for doc-level.
      if (isDoc) flashEl(previewRef.current?.querySelector(".ap-rendered"), "ap-flash-doc");
      else flashEl(previewRef.current?.querySelector(`[data-cmt="${rootId}"]`), "ap-flash-anchor");
      // Reveal the thread in the rail ONLY when focus came from elsewhere (a preview
      // anchor or a find match). When the user clicked the card in the rail itself, never
      // scroll the rail — they're already looking at it (a long comment would otherwise jump).
      if (fromRail) return;
      const card = railRef.current?.querySelector(`[data-cmt-card="${rootId}"]`);
      if (card) {
        const parts = card.querySelectorAll(".ap-comment, .ap-reply");
        (parts[parts.length - 1] ?? card).scrollIntoView({ block: "nearest" });
      }
    },
    [],
  );

  // Jump to a find match: body matches select in the source editor (revealing it)
  // and scroll the preview; comment matches focus the comment thread.
  const navigateMatch = useCallback(
    (m: FindMatch) => {
      if (m.scope === "comment") {
        focusComment(m.id);
        return;
      }
      const line = docRef.current.body.slice(0, m.from).split("\n").length - 1;
      setActivePreviewLine(line);
      if (findOpts.inEditor) {
        // Editor scope: select + center the match in the source pane.
        if (panes === 2) setRightTab("source");
        editorRef.current?.selectRange(m.from, m.to);
      } else {
        // Preview scope: scroll the rendered block to center — directly, every
        // navigation (don't rely on the active-line effect, which only fires when
        // the line *changes*, so same-line matches wouldn't scroll).
        const root = previewRef.current;
        if (root) {
          let best: Element | null = null;
          let bl = -1;
          root.querySelectorAll("[data-line]").forEach((el) => {
            const l = Number(el.getAttribute("data-line") ?? -1);
            if (l <= line && l >= bl) {
              bl = l;
              best = el;
            }
          });
          (best as Element | null)?.scrollIntoView({ block: "center" });
        }
      }
    },
    [panes, focusComment, findOpts.inEditor],
  );

  // --- review apply ---
  const applyProposal = useCallback(
    (segs: DiffSegment[], accepted: boolean[]) => {
      if (!proposal || editingLocked) return; // can't apply while the agent holds the turn
      const body = applySegments(segs, accepted);
      const prevDoc = docRef.current;
      // Merge comments rather than overwrite with the proposal's stale snapshot:
      // keep everything in the live doc (incl. comments the human added during
      // review) and append any agent-proposed comments not already present, so
      // accepting a proposal never discards review-time comments.
      const live = prevDoc.comments;
      const have = new Set(live.map((c) => c.id));
      const merged = [...live, ...proposal.next.comments.filter((c) => !have.has(c.id))];
      // Safety net: a span comment whose anchor link didn't survive into the
      // accepted body (e.g. added during review) would make the doc invalid —
      // demote it to a doc-level comment instead of corrupting the document.
      const comments = merged.map((c) => (!c.parentId && c.anchor !== "doc" && !body.includes(`](#${c.id})`) ? { ...c, anchor: "doc" as const } : c));
      let finalDoc: ParsedDocument = { body, comments };
      let serialized = serialize(finalDoc);
      const acceptedCount = accepted.filter(Boolean).length;
      // Decision made → push the accepted doc to the collaborative owners (comments → store, body →
      // the binding that owns the SOURCE pane + the shared/persisted doc). WITHOUT this, a collab
      // accept updated only the React preview: the binding-owned source stayed stale and the change
      // reverted on reload, because save({apply}) is a no-op in the unified-Yjs model (the server is
      // the sole writer of documents.body, from the binding). File-backed editors have no binding, so
      // they fall back to a silent canonical save (accepting a proposal must not end the turn).
      // SETTLE BEFORE PUBLISHING: clearProposal's atomic transition answer is the RESERVATION —
      // the accepted content becomes visible (and therefore saveable by autosave / Save / quit)
      // ONLY after this call verifiably moved the row pending → terminal. Publishing first left a
      // window where a save could persist content whose settlement then LOST — a losing reviewer
      // writing an unaccepted proposal into canonical. Apply is disabled while the settle is in
      // flight (`settling`), so the reviewer cannot double-apply either. The remaining failure
      // mode divides cleanly:
      //  • settle LOST (another reviewer decided mid-Apply): nothing was published — the document
      //    is untouched by construction; say so and refresh the queue (their decision stands).
      //  • settle WON but the save then fails: the decision is fact (the row is terminal) and the
      //    content is NOT lost — it stays applied in the editor as dirty/unsaved work, protected
      //    by the close-prompt and quit-save, and persists on the next save.
      // The decision event logs only after the settle — it records a settlement THIS call made;
      // logging stays best-effort (the row is the durable truth). All continuations are
      // generation-guarded: a result landing after a navigation must not touch the new document.
      const gen = docGenRef.current;
      const advance = (attempt = 0): Promise<void> =>
        hostApi()
          .getProposal()
          .then((queued) => {
            if (docGenRef.current !== gen) return;
            if (queued != null) showProposal(queued.content, queued.id, queued.baseContent, queued.pending);
          })
          .catch(() => {
            if (docGenRef.current !== gen) return;
            // One short retry: a transient head-read failure would otherwise strand the next
            // queued proposal undisplayed until a reload or a new park. If the retry fails too,
            // say so — silence here reads as "queue empty".
            if (attempt < 1) return new Promise<void>((res) => setTimeout(res, 2_000)).then(() => advance(attempt + 1));
            setStatus(t("msg.queueRefreshFailed"));
          });
      setSettling(true);
      hostApi()
        .clearProposal(acceptedCount === accepted.length ? "accepted" : acceptedCount === 0 ? "rejected" : "partially_accepted", proposal.id)
        .then(
          () => {
            if (docGenRef.current !== gen) return; // navigated away mid-settle — the row is settled; the doc here is another document
            // An external rewrite may have landed WHILE the settle was in flight: publishing the
            // captured snapshot would overwrite it. Both sides diverged from the same prevDoc, so
            // rebase — replay the accepted changes onto the fresh document with the same 3-way
            // merge (and the same comment-union rules) the stale-review path uses.
            const current = docRef.current;
            if (current !== prevDoc) {
              // Argument order matters: merge3's conflict policy hands contested regions to
              // `theirs`. In the REVIEW path the proposal may win — a human judges the hunk —
              // but this result publishes unreviewed, so the concurrent EXTERNAL edit must win:
              // it rides as `theirs`, the accepted changes as `ours`.
              const rebasedBody = merge3(prevDoc.body, finalDoc.body, current.body);
              const currentIds = new Set(current.comments.map((c) => c.id));
              const rebasedComments = [...current.comments, ...finalDoc.comments.filter((c) => !currentIds.has(c.id))].map((c) =>
                !c.parentId && c.anchor !== "doc" && !rebasedBody.includes(`](#${c.id})`) ? { ...c, anchor: "doc" as const } : c,
              );
              finalDoc = { body: rebasedBody, comments: rebasedComments };
              serialized = serialize(finalDoc);
            }
            setDoc(finalDoc);
            docRef.current = finalDoc; // sync now — continuations below compare against it pre-render
            setDirty(true); // unsaved until persistence confirms; close-prompt protects it
            setProposal(null);
            setReviewOpen(false);
            void hostApi()
              .logAction(acceptedCount === accepted.length ? "revision_accepted_all" : acceptedCount === 0 ? "revision_rejected_all" : "revision_hunk_accepted", {
                accepted: acceptedCount,
                total: accepted.length,
                ...(proposal.id ? { proposal_id: proposal.id } : {}),
              })
              .catch(() => {
                /* the row's state is the durable truth; a lost event only delays the editor refresh */
              });
            const persisted = syncExternalDoc(finalDoc, current.comments, current.body)
              ? Promise.resolve()
              : hostApi().save(serialized, { kind: "apply", cadence });
            return persisted.then(
              () => {
                if (docGenRef.current !== gen) return;
                // The baseline moves only while the doc still equals the applied snapshot: an
                // external rewrite (or user edit) that landed mid-save has already established
                // its own baseline/dirty state, and stamping the older snapshot over it would
                // misjudge the next unsaved-close comparison.
                if (docRef.current === finalDoc) {
                  savedRef.current = serialized;
                  setDirty(false);
                  setCheckpoint(serialized);
                } else {
                  // An EXTERNAL rewrite landed while this save was in flight: the doc believes
                  // itself saved (its handler set the baseline), but the file now holds our
                  // STALE write. Converge disk to the newest state. User edits (dirty) are left
                  // to their own save flow — an unsolicited canonical save is not ours to make.
                  const cur = serialize(docRef.current);
                  if (savedRef.current === cur) {
                    void hostApi()
                      .save(cur, { kind: "apply", cadence })
                      .catch(() => {
                        /* best-effort — the next external change or explicit save converges it */
                      });
                  }
                }
                // Status AFTER the advance — the next review's own status must not bury it.
                return advance().then(() => docGenRef.current === gen && setStatus(t("msg.appliedRevision", { accepted: acceptedCount, total: accepted.length })));
              },
              () => {
                if (docGenRef.current !== gen) return;
                // The row is terminal either way — without advancing, the rest of the queue
                // would stall (a settled row never resurfaces to trigger the next review). The
                // failure status is set AFTER the advance so the next review's own status
                // cannot bury it.
                return advance().then(() => docGenRef.current === gen && setStatus(t("msg.decisionSaveFailed")));
              },
            );
          },
          () => {
            if (docGenRef.current !== gen) return;
            // Nothing was published either way — but "settle failed" covers two very different
            // worlds: the row was decided elsewhere (rejection from the atomic transition), or a
            // TRANSIENT transport/storage error. A follow-up head lookup separates them: the same
            // row still heading the queue means still-pending — keep the review and invite a
            // retry; anything else means the row is gone — their decision stands.
            return hostApi()
              .getProposal()
              .then((head) => {
                if (docGenRef.current !== gen) return;
                const sameRow =
                  head != null &&
                  head.content === proposal.raw &&
                  head.baseContent === proposal.base &&
                  (proposal.id !== undefined ? head.id === proposal.id : head.id === undefined);
                if (sameRow) {
                  // Still pending (id match — or, for an id-less legacy proposal, content match):
                  // keep the review and its hunk selections; the reviewer just retries Apply.
                  setStatus(t("msg.decisionFailedRetry"));
                  return;
                }
                setProposal(null);
                setReviewOpen(false);
                if (head != null) showProposal(head.content, head.id, head.baseContent, head.pending);
                setStatus(t("msg.decidedElsewhere"));
              })
              .catch(() => {
                // The follow-up lookup itself failed: pending-vs-decided is UNKNOWABLE right
                // now. Directing a retry could push the reviewer into a guaranteed-failing loop
                // (if the row was in fact decided elsewhere) — report the ambiguity instead.
                if (docGenRef.current === gen) setStatus(t("msg.decisionUnconfirmed"));
              });
          },
        )
        .finally(() => setSettling(false));
    },
    [proposal, cadence, editingLocked, syncExternalDoc, showProposal],
  );

  // --- inline review state (shared by the preview + source panes and the bar) ---
  // The diff hunks and per-hunk accept flags live here, so both panes render the
  // same review and the preview alone is a complete review surface in 1-pane mode.
  const reviewSegs = useMemo(() => (proposal ? lineSegments(proposal.baseBody, proposal.next.body) : []), [proposal]);
  const changeCount = useMemo(() => reviewSegs.filter(isChange).length, [reviewSegs]);
  // The reviewer's state (see ReviewState) is READ THROUGH its proposal tag rather than reset by an
  // effect: `pristineReview` is what a proposal starts as, and it is what every read sees until an
  // interaction stores a deviation against that same proposal. So the first commit that renders the
  // review bar already carries the right flags — there is no window in which a click no-ops on a
  // stale array or gets overwritten by a late initialization.
  const [reviewState, setReviewState] = useState<ReviewState>(NO_REVIEW);
  const pristineReview = useMemo<ReviewState>(
    () => ({ ...NO_REVIEW, key: proposal, accepted: new Array(changeCount).fill(true) }),
    [proposal, changeCount],
  );
  const { accepted, edits, editingHunk, cursor: reviewCursor } = reviewState.key === proposal ? reviewState : pristineReview;
  /** Store part of the review. Re-bases onto `pristineReview` when what's stored belongs to an
   *  older proposal, so the first interaction on a new review can't inherit the previous one's. */
  const patchReview = useCallback(
    (patch: Partial<Omit<ReviewState, "key">>) =>
      setReviewState((cur) => ({ ...(cur.key === proposal ? cur : pristineReview), ...patch, key: proposal })),
    [proposal, pristineReview],
  );
  // `editedSegs` overlays the per-hunk edits onto the diff so both panes + Apply use the edited
  // text. Empty by default (the agent's proposal verbatim).
  const editedSegs = useMemo(() => {
    let ci = -1;
    return reviewSegs.map((s) => {
      if (!isChange(s)) return s;
      ci++;
      return edits[ci] ? { ...s, added: edits[ci]! } : s;
    });
  }, [reviewSegs, edits]);
  // Review is its own little undo/redo timeline (the doc isn't mutated until Apply): toggling a
  // switch, Accept/Reject all, and editing a hunk all snapshot {accepted, edits} so ⌘Z/⌘⇧Z step
  // through them while the review is open. The stacks carry the same proposal tag as the state and
  // are cleared on first use after a new proposal — clearing them from an effect would leave a
  // window of its own, one in which ⌘Z could step back into the PREVIOUS review's snapshots.
  const reviewHist = useRef<{ key: Proposal | null; past: ReviewSnapshot[]; future: ReviewSnapshot[] }>({ key: null, past: [], future: [] });
  const reviewTimeline = useCallback(() => {
    const h = reviewHist.current;
    if (h.key !== proposal) {
      h.key = proposal;
      h.past = [];
      h.future = [];
    }
    return h;
  }, [proposal]);
  const [editDraft, setEditDraft] = useState("");
  // Commit a review change through the undo timeline. `nextEditingHunk` defaults to leaving the
  // inline editor as it stands (toggling a switch doesn't close it); saving an edit passes null to
  // close it in the same commit as the edit it saves.
  const commitReview = useCallback(
    (nextAccepted: boolean[], nextEdits: Record<number, string[]>, nextEditingHunk: number | null = editingHunk) => {
      const h = reviewTimeline();
      h.past.push({ accepted, edits });
      if (h.past.length > 200) h.past.shift();
      h.future = [];
      patchReview({ accepted: nextAccepted, edits: nextEdits, editingHunk: nextEditingHunk });
    },
    [accepted, edits, editingHunk, patchReview, reviewTimeline],
  );
  const toggleHunk = useCallback((idx: number, val: boolean) => commitReview(accepted.map((v, k) => (k === idx ? val : v)), edits), [commitReview, accepted, edits]);
  const setAllAccepted = useCallback((val: boolean) => commitReview(new Array(changeCount).fill(val), edits), [commitReview, changeCount, edits]);
  const reviewUndo = useCallback(() => {
    const h = reviewTimeline();
    const prev = h.past.pop();
    if (!prev) return;
    h.future.push({ accepted, edits });
    patchReview({ ...prev, editingHunk: null });
    setStatus(t("msg.undid"));
  }, [accepted, edits, patchReview, reviewTimeline]);
  const reviewRedo = useCallback(() => {
    const h = reviewTimeline();
    const next = h.future.pop();
    if (!next) return;
    h.past.push({ accepted, edits });
    patchReview({ ...next, editingHunk: null });
    setStatus(t("msg.redid"));
  }, [accepted, edits, patchReview, reviewTimeline]);
  reviewUndoRef.current = reviewUndo;
  reviewRedoRef.current = reviewRedo;
  // Open the inline editor for a hunk (seed it with that hunk's current proposed text).
  const startEditHunk = useCallback(
    (idx: number) => {
      const blocks = editedSegs.filter(isChange);
      setEditDraft((blocks[idx]?.added ?? []).join("\n"));
      patchReview({ editingHunk: idx });
    },
    [editedSegs, patchReview],
  );
  const saveEditHunk = useCallback(() => {
    if (editingHunk == null) return;
    commitReview(accepted, { ...edits, [editingHunk]: editDraft.split("\n") }, null);
  }, [editingHunk, editDraft, commitReview, accepted, edits]);
  const cancelEditHunk = useCallback(() => patchReview({ editingHunk: null }), [patchReview]);
  const applyReview = useCallback(() => applyProposal(editedSegs, accepted), [applyProposal, editedSegs, accepted]);

  // "Review next": step through change hunks, scrolling each into view (in both
  // the preview and, when shown, the source diff) and highlighting it. The cursor rides in the
  // review state, so a new proposal starts it back at -1 in the same render that shows the review
  // (an effect-driven reset could still be overwriting a step taken in that first commit).
  const reviewNext = useCallback(() => {
    if (!changeCount) return;
    const n = (reviewCursor + 1) % changeCount;
    patchReview({ cursor: n });
    // Surface the source diff too (2-pane shows one side) so the SAME change is
    // visible in both panes, then center the hunk in each.
    if (panes === 2 && rightTab !== "source") setRightTab("source");
    // Top-align the hunk in BOTH panes (block:"start"): a hunk taller than the
    // pane would, with block:"center", scroll its middle to the centre and push
    // its top off-screen — so the change appears not to have scrolled into view.
    // Aligning the top to the pane top shows the start of the diff in each pane.
    requestAnimationFrame(() => {
      previewRef.current?.querySelector(`[data-hunk="${n}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
      document.querySelector(`.ap-diffsource [data-hunk="${n}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }, [changeCount, reviewCursor, patchReview, panes, rightTab]);

  const threads = useMemo(() => buildThreads(doc.comments), [doc.comments]);
  const ordered = useMemo<OrderedThread[]>(() => {
    const annotate = (thread: Thread): OrderedThread => {
      if (thread.root.anchor === "doc") return { thread, group: 0, pos: 0, orphaned: false };
      const idx = doc.body.indexOf(`](#${thread.root.id})`);
      return { thread, group: 1, pos: idx < 0 ? Number.MAX_SAFE_INTEGER : idx, orphaned: idx < 0 };
    };
    return threads.map(annotate).sort((a, b) => a.group - b.group || a.pos - b.pos);
  }, [threads, doc.body]);
  const visible = ordered.filter((o) => showResolvedOrphaned || (!o.thread.root.resolved && !o.orphaned));
  const resolvedCount = ordered.filter((o) => o.thread.root.resolved).length;
  const orphanedCount = ordered.filter((o) => o.orphaned).length;

  // A load()/onNavigated-supplied deep-link comment id (e.g. from a mention-digest email): focus
  // it once the doc + rail have actually mounted, not inside load().then()/onNavigated themselves
  // (the rail card doesn't exist yet at that point). If the target thread is resolved/orphaned and
  // currently hidden by the reveal toggle, reveal it first — otherwise there'd be no rail card to
  // scroll to at all. The rAF is cancelled in the cleanup so a second deep-link arriving before the
  // first one's frame fires can't run focusComment against a doc that's since moved on.
  useEffect(() => {
    if (!loaded || !pendingFocusCommentId) return;
    const id = pendingFocusCommentId;
    const c = doc.comments.find((x) => x.id === id);
    if (!c) {
      if (missingFocusCommentId.current !== id) {
        missingFocusCommentId.current = id;
        setStatus(t("msg.commentLinkGone"));
      }
      // Keep the id pending: comments can arrive shortly after the document body (for example
      // through a collab hydration/update). The effect will retry when doc.comments changes.
      return;
    }
    missingFocusCommentId.current = null;
    const rootId = c.parentId ?? id;
    if (!visible.some((o) => o.thread.root.id === rootId)) setShowResolvedOrphaned(true);
    setStatus("");
    if (panes === 1) setCommentOverlay(true);
    if (panes === 2 && rightTab !== "comments") setRightTab("comments");
    const raf = requestAnimationFrame(() => {
      focusComment(id);
      setPendingFocusCommentId(null);
    });
    return () => cancelAnimationFrame(raf);
  }, [loaded, pendingFocusCommentId, focusComment, doc.comments, visible, panes, rightTab, t]);
  // Reveal-toggle tooltip: only name the categories that actually have hidden comments
  // (the button itself is hidden when both counts are 0 — nothing to reveal).
  const revealTip =
    resolvedCount > 0 && orphanedCount > 0
      ? t("rail.showResolved", { resolved: resolvedCount, orphaned: orphanedCount })
      : resolvedCount > 0
        ? t("rail.showResolvedOnly", { resolved: resolvedCount })
        : t("rail.showOrphanedOnly", { orphaned: orphanedCount });
  // Why the current selection can't be commented on (null = it can, or no selection).
  const selBlocker = useMemo<BlockReason | null>(() => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    return commentBlockReason(selectionText, doc.body, range, previewRef.current);
  }, [doc.body, selectionText]);
  // Map a block reason to its tooltip / status message.
  const blockerTip = useCallback(
    (r: BlockReason | null): string | null => {
      switch (r) {
        case "whitespace": return t("topbar.cantWhitespace");
        case "overlap": return t("topbar.cantOverlap");
        case "blocks": return t("topbar.cantSpanBlocks");
        case "table": return t("topbar.cantSpanTable");
        case "rendered": return t("topbar.cantRendered");
        default: return null;
      }
    },
    [t],
  );
  // ⌘/Ctrl+/ entry point: open the composer unless the selection is blocked (then explain).
  const tryAddComment = useCallback(() => {
    const sel = window.getSelection();
    const raw = sel?.toString() ?? "";
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const reason = commentBlockReason(raw, docRef.current.body, range, previewRef.current);
    if (reason) {
      setStatus(blockerTip(reason) ?? "");
      return;
    }
    openComposer();
  }, [blockerTip, openComposer]);
  tryAddCommentRef.current = tryAddComment; // keep the keydown handler pointing at the latest

  const resolvedIds = useMemo(() => new Set(doc.comments.filter((c) => c.resolved).map((c) => c.id)), [doc.comments]);
  // docPathRef.current isn't a dep: it's a ref (mutating it doesn't trigger a re-render), and
  // every navigation that changes it also changes `doc.body` in the same update — that's
  // already a listed dep, so this still recomputes exactly when the doc path does.
  const previewHtml = useMemo(
    () => renderMarkdown(doc.body, (id) => showResolvedOrphaned || !resolvedIds.has(id), docPathRef.current),
    [doc.body, resolvedIds, showResolvedOrphaned],
  );

  // Highlight find matches via the CSS Custom Highlight API (non-destructive
  // Ranges — no DOM mutation, so anchors stay intact). Preview when the body
  // scope is on; comment text in the rail when the comments scope is on.
  useEffect(() => {
    const cssApi = CSS as unknown as { highlights?: Map<string, unknown> };
    const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    if (!cssApi.highlights || !HighlightCtor) return;
    cssApi.highlights.delete("ap-find");
    if (!findOpen || !findOpts.query) return;
    const needle = findOpts.ci ? findOpts.query.toLowerCase() : findOpts.query;
    const ranges: Range[] = [];
    const collect = (root: Node) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue ?? "";
        const hay = findOpts.ci ? text.toLowerCase() : text;
        let i = hay.indexOf(needle);
        while (i !== -1) {
          const r = document.createRange();
          r.setStart(node, i);
          r.setEnd(node, i + needle.length);
          ranges.push(r);
          i = hay.indexOf(needle, i + needle.length);
        }
      }
    };
    // Preview + comments highlight here (CSS Custom Highlight); the Editor scope
    // highlights inside CodeMirror via the SourceEditor `find` prop instead.
    if (findOpts.inPreview && previewRef.current) collect(previewRef.current);
    if (findOpts.inComments && railRef.current) railRef.current.querySelectorAll(".ap-text").forEach((el) => collect(el));
    if (ranges.length) cssApi.highlights.set("ap-find", new HighlightCtor(...ranges));
  }, [findOpts, findOpen, previewHtml, doc.comments]);

  // Counts the first-run tour watches to know when a step's action has been done.
  // (Declared before the early return below so the hook order stays stable.)
  const onboardingSignals = useMemo<OnboardingSignals>(
    () => ({
      inline: doc.comments.filter(isSpanComment).length,
      doc: doc.comments.filter(isDocComment).length,
      answered: doc.comments.filter((c) => c.selected !== undefined).length,
      panes,
      sourceEdits: onboardSourceEdits,
    }),
    [doc.comments, panes, onboardSourceEdits],
  );

  if (!loaded)
    return (
      <div className="ap-loading" role="status">
        <span className="ap-spinner" aria-hidden="true" />
        {t("app.loading")}
      </div>
    );

  // 1 pane = preview only; 2 panes = preview + one of {source, comments} (tabbed);
  // 3 panes = preview + source + comments.
  const showSource = panes === 3 || (panes === 2 && rightTab === "source");
  const showComments = overlayComments || panes === 3 || (panes === 2 && rightTab === "comments");

  // Prev/Next-thread navigation in the comments rail head: step focus through the
  // visible threads in order, disabling at the first/last. `focused` may hold a reply
  // id (e.g. a find-in-comments match), so resolve it to its thread root before matching.
  const focusedRootId = (() => {
    // Walk the whole parentId chain to the top-level root — a reply-to-reply must
    // still resolve to its thread root (a single hop would land on an intermediate
    // reply that never matches o.thread.root.id). Guard against cyclic parentIds.
    const byId = new Map(doc.comments.map((x) => [x.id, x]));
    let id = focused;
    const seen = new Set<string>();
    let c = id ? byId.get(id) : undefined;
    while (c?.parentId && !seen.has(c.parentId)) {
      seen.add(c.parentId);
      id = c.parentId;
      c = byId.get(id);
    }
    return id;
  })();
  const focusedIdx = visible.findIndex((o) => o.thread.root.id === focusedRootId);
  const gotoThread = (dir: -1 | 1) => {
    if (visible.length === 0) return;
    const ni = (focusedIdx < 0 ? (dir === 1 ? -1 : visible.length) : focusedIdx) + dir;
    if (ni >= 0 && ni < visible.length) focusComment(visible[ni]!.thread.root.id);
  };

  // Host-injected side panels (e.g. the cloud table of contents); none on the base path.
  const sidePanels = hostApi().sidePanels ?? [];
  const activePanel = sidePanels.find((p) => p.id === openPanel) ?? null;

  return (
    <div className="ap-app">
      <TopBar
        cadence={cadence}
        modes={modes}
        acceptance={acceptance}
        autoResolve={autoResolve}
        agentMode={agentMode}
        telemetry={telemetry}
        panes={panes}
        zoom={zoom}
        hasSelection={selectionText.length > 0}
        commentBlockTip={blockerTip(selBlocker)}
        onMode={onModeChange}
        onAcceptance={onAcceptanceChange}
        onAutoResolve={onAutoResolve}
        onAgentMode={onAgentMode}
        onTelemetry={onTelemetry}
        onPanes={setPanes}
        onZoom={onZoom}
        onAddComment={openComposer}
        onToggleFind={() => setFindOpen((v) => !v)}
        dirty={dirty && serialize(doc) !== checkpoint}
        onSave={saveNow}
        onFinishTurn={finishTurn}
        onBack={hostApi().exit?.showBackButton ? () => setQuitOpen(true) : undefined}
        onReplayTutorial={
          props.onReplayOnboarding
            ? () => {
                // Replaying remounts the editor (discarding in-memory state); persist any
                // unsaved edits first — a silent canonical write (no agent wake) so the
                // post-tour reload restores them.
                if (dirty) void hostApi().save(serialize(docRef.current), { kind: "apply", cadence });
                props.onReplayOnboarding!();
              }
            : undefined
        }
        forceSettingsOpen={forceSettingsOpen}
        locked={editingLocked}
        agentThinking={agentThinking}
        nav={
          typeof hostApi().navigate === "function"
            ? { canBack: navState.canBack, canForward: navState.canForward, onBack: () => navigateGuarded(() => void hostApi().navigate?.("back")), onForward: () => navigateGuarded(() => void hostApi().navigate?.("forward")) }
            : undefined
        }
      />

      {findOpen && (
        <FindReplaceBar
          doc={doc}
          seed={findSeed}
          onApply={apply}
          onClose={() => setFindOpen(false)}
          onNavigate={navigateMatch}
          onQuery={reportFind}
        />
      )}

      {draftPendingModel !== null && bodyEmpty && (
        <div className="ap-banner" role="status">
          <span className="ap-spinner-sm" aria-hidden="true" />
          {t("banner.draftPending", { model: draftPendingModel })}{" "}
          <button className="ap-link" onClick={() => setDraftPendingModel(null)}>
            {t("banner.dismiss")}
          </button>
        </div>
      )}

      {agentDone && (
        <div className="ap-banner">
          {t("banner.agentReady")}{" "}
          <button className="ap-link" onClick={() => setAgentDone(false)}>
            {t("banner.dismiss")}
          </button>
        </div>
      )}

      {reloadReady && (
        <div className="ap-banner ap-banner-reload">
          {t("banner.newBuild")} <strong>{t("banner.reloadingIn", { n: reloadIn ?? 0 })}</strong>{" "}
          <span className="ap-spacer" />
          <button className="ap-primary" onClick={() => void awaitSettled().then(() => hostApi().closeWindow())}>
            {t("banner.reloadNow")}
          </button>
          <button
            className="ap-link"
            onClick={() => {
              setReloadIn(null); // cancel the countdown
              setReloadReady(false);
            }}
          >
            {t("banner.cancel")}
          </button>
        </div>
      )}

      {update && (
        <div className="ap-banner">
          {updating === "done" ? (
            <>
              {t("banner.updated")} <strong>v{update.latest}</strong> {t("banner.restartToApply")}
              {restartState === "failed" && <span role="alert" className="ap-update-err">{t("banner.restartFailed")}</span>}
              <span className="ap-spacer" />
              <button
                className="ap-primary ap-restart"
                disabled={restartState === "running"}
                aria-busy={restartState === "running"}
                onClick={async () => {
                  setRestartState("running");
                  try {
                    await awaitSettled();
                    const current = serialize(docRef.current);
                    if (current !== savedRef.current) await hostApi().save(current, { kind: "apply", cadence });
                    if ((await hostApi().restartApp?.())?.ok) return;
                  } catch {
                    // Keep the editor open if saving or launching the replacement fails.
                  }
                  setRestartState("failed");
                }}
              >
                {restartState === "running" ? (
                  <>
                    <span className="ap-spinner-sm" aria-hidden="true" />
                    {t("banner.restarting")}
                  </>
                ) : (
                  t("banner.restart")
                )}
              </button>
            </>
          ) : (
            <>
              {t("banner.newVersion")} (<strong>v{update.current} → v{update.latest}</strong>).
              {updating === "failed" && <span className="ap-update-err"> {t("banner.updateFailed")}</span>}
              <span className="ap-spacer" />
              <button
                className="ap-primary"
                disabled={updating === "running"}
                onClick={async () => {
                  setUpdating("running");
                  const r = await hostApi().applyUpdate?.();
                  setUpdating(r?.ok ? "done" : "failed");
                }}
              >
                {updating === "running" ? t("banner.updating") : t("banner.updateNow")}
              </button>
              <button className="ap-link" onClick={() => setUpdate(null)}>
                {t("banner.later")}
              </button>
            </>
          )}
        </div>
      )}

      {readOnly && (
        <div className="ap-banner ap-banner--readonly" role="status">
          {t("banner.readOnly")}
        </div>
      )}

      {proposal && !reviewOpen && (
        <div className="ap-banner">
          {(queueCount ?? 1) > 1 ? t("banner.proposalQueue", { n: queueCount! }) : t("banner.proposalPending")}{" "}
          <button onClick={() => setReviewOpen(true)}>{t("banner.review")}</button>
        </div>
      )}

      {proposal && reviewOpen && (
        <div className="ap-review-bar">
          <strong>{t("banner.proposedChanges")}</strong>{" "}
          {(queueCount ?? 1) > 1 && <span className="ap-muted">{t("banner.queuePosition", { n: queueCount! })} </span>}
          {proposal.stale && <span className="ap-muted" title={t("banner.staleTitle")}>{t("banner.stale")} </span>}
          {t(changeCount === 1 ? "banner.changesShown" : "banner.changesShownPlural", { n: changeCount })}
          <span className="ap-spacer" />
          <button onClick={reviewNext} disabled={!changeCount} title={t("banner.scrollToNext")}>
            {t("banner.reviewNext")}
            {reviewCursor >= 0 ? ` (${reviewCursor + 1}/${changeCount})` : ""}
          </button>
          <TriSwitch
            state={changeCount > 0 && accepted.slice(0, changeCount).every(Boolean) ? "accept" : changeCount > 0 && accepted.slice(0, changeCount).every((v) => !v) ? "reject" : "mixed"}
            onCycle={(v) => setAllAccepted(v)}
            disabled={editingLocked || !changeCount}
          />
          <button className="ap-primary" disabled={editingLocked || settling} onClick={applyReview}>
            {t("banner.apply")}
          </button>
          <button className="ap-link" onClick={() => setReviewOpen(false)}>
            {t("banner.laterLower")}
          </button>
          {editingLocked && <span className="ap-muted">{t("banner.locked")}</span>}
        </div>
      )}

      {composer && (
        <ComposerPopover
          target={composer.target}
          pos={composer.pos}
          disabled={editingLocked}
          onSubmit={(text, talkToAgent, mentions) => {
            addComment(text, composer.target, composer.span, undefined, talkToAgent, mentions);
            setComposer(null);
          }}
          onClose={() => setComposer(null)}
        />
      )}

      {quitOpen && (
        <QuitDialog onQuit={confirmQuit} onCancel={() => setQuitOpen(false)} />
      )}

      {/* Active-doc cap reached → ask to deactivate the least-recently-used doc. Either choice settles
          the create()'s pending promise; cancel/Escape/backdrop resolve false → no eviction, no create. */}
      {capConfirm && (
        <CapLimitDialog
          limit={capConfirm.limit}
          lruTitle={capConfirm.lruTitle}
          onConfirm={() => {
            capConfirm.resolve(true);
            setCapConfirm(null);
          }}
          onCancel={() => {
            capConfirm.resolve(false);
            setCapConfirm(null);
          }}
        />
      )}

      {newDocReq && (
        <NewDocModal
          mode={newDocReq.mode}
          initialTitle={newDocReq.mode === "move" ? moveDocTitle(newDocReq.selected) : newDocReq.selected.replace(/\s+/g, " ").trim()}
          initialPath={slugifyFilename(newDocReq.mode === "move" ? moveDocTitle(newDocReq.selected) : newDocReq.selected)}
          exists={!!newDocReq.existing}
          onPick={hostApi().newDoc?.pickPath ? (name) => hostApi().newDoc!.pickPath!(name) : null}
          draftOption={hostApi().newDoc?.draftOption ?? null}
          onSubmit={createNewDoc}
          onCancel={() => setNewDocReq(null)}
        />
      )}

      {props.onboarding && props.onFinishOnboarding && (
        <Onboarding
          signals={onboardingSignals}
          onFinish={props.onFinishOnboarding}
          onActiveStep={(id) => {
            setForceSettingsOpen(id === "settings");
            if (id === "source") setPanes(3); // reveal the source pane so the user can edit it
          }}
        />
      )}

      {signInUrl && (
        <CloudSignInOverlay
          url={signInUrl}
          onDismiss={() => {
            setSignInUrl(null);
            hostApi().cloudSignIn?.cancel();
          }}
        />
      )}

      {ctxMenu && (
        <ContextMenu
          pos={{ x: ctxMenu.x, y: ctxMenu.y }}
          onClose={() => setCtxMenu(null)}
          items={[
            {
              // A (raw) selection ⇒ "Add Comment" (matching the top bar — a whitespace-only
              // selection is a blocked *selection*, shown disabled with its reason, not doc-level).
              // No selection at all ⇒ this posts a document-level comment, so name it as such.
              label: ctxMenu.hasRawSel ? t("topbar.addComment") : t("topbar.addDocComment"),
              disabled: editingLocked || ctxMenu.block !== null,
              ...(ctxMenu.block ? { title: blockerTip(ctxMenu.block) ?? "" } : {}),
              onSelect: openComposerFromCapture,
            },
            // New-doc actions: only when there's a selection AND the host can create docs.
            // Create wraps the selection in a link in place, so it's blocked on any anchor overlap
            // (a nested link would corrupt). Move *takes the text out*, carrying its comment threads
            // along, so it allows an enclosed anchor — only "not-found" (un-mappable selection)
            // disables it (a boundary-straddling anchor is caught at submit with a clear message).
            ...(ctxMenu.hasRawSel && hostApi().newDoc
              ? [
                  {
                    label: t("ctx.createDoc"),
                    disabled: editingLocked || ctxMenu.block !== null,
                    ...(ctxMenu.block ? { title: blockerTip(ctxMenu.block) ?? "" } : {}),
                    onSelect: () => openNewDoc("create"),
                  },
                  {
                    label: t("ctx.moveToDoc"),
                    // Far less restrictive than commenting: Move extracts whole blocks (by line span)
                    // and carries any enclosed comment threads, so multi-block / table / whitespace /
                    // anchor-overlapping selections are all fine. Only the turn-lock disables it; a
                    // genuinely un-locatable selection fails at submit with a clear message.
                    disabled: editingLocked,
                    onSelect: () => openNewDoc("move"),
                  },
                ]
              : []),
            { label: t("menu.findText"), disabled: !ctxMenu.hasSel, onSelect: () => { setFindSeed(ctxSelTextRef.current); setFindOpen(true); } },
            { label: t("menu.copy"), disabled: !ctxMenu.hasSel, onSelect: () => void navigator.clipboard?.writeText?.(ctxSelTextRef.current) },
            { label: t("menu.selectLine"), disabled: !ctxBlockRef.current, onSelect: () => selectNodeContents(ctxBlockRef.current) },
            { label: t("menu.selectAll"), onSelect: () => selectNodeContents(previewRef.current) },
          ]}
        />
      )}

      <div className="ap-main" style={{ zoom }}>
        {/* Host-injected side panels (e.g. the cloud TOC + version History): folded by default — a
            stack of small "bump" handles on the preview's top-left, one per panel; clicking one
            reveals that panel. The open panel auto-hides ~0.5s after the cursor leaves it. */}
        {sidePanels.length > 0 && !activePanel && !closingPanel && (
          <div className="ap-sidepanel-bumps">
            {sidePanels.map((p) => (
              <button key={p.id} className="ap-sidepanel-bump" title={p.title} aria-label={p.title} onClick={() => setOpenPanel(p.id)}>
                {p.icon ?? <span className="ap-iconbtn-fallback">{p.title.slice(0, 1)}</span>}
              </button>
            ))}
          </div>
        )}
        {(activePanel || closingPanel) && (
          <aside
            className={`ap-sidepanel${!activePanel && closingPanel ? " ap-sidepanel--closing" : ""}`}
            data-panel={(activePanel ?? closingPanel)!.id}
            onMouseEnter={
              activePanel
                ? () => {
                    if (panelHideTimer.current) {
                      clearTimeout(panelHideTimer.current);
                      panelHideTimer.current = null;
                    }
                  }
                : undefined
            }
            onMouseLeave={
              activePanel
                ? () => {
                    if (panelHideTimer.current) clearTimeout(panelHideTimer.current);
                    panelHideTimer.current = setTimeout(() => setOpenPanel(null), 500);
                  }
                : undefined
            }
          >
            {(activePanel ?? closingPanel)!.render({ body: doc.body, activeLine: activePreviewLine, scrollToLine: scrollBothToLine, close: () => setOpenPanel(null) })}
          </aside>
        )}
        <section
          className="ap-preview"
          ref={previewRef}
          data-onboard="preview"
          onContextMenu={(e) => {
            if (proposal && reviewOpen) return; // reviewing a diff — no comment menu
            e.preventDefault();
            // Capture the selection (text + range) and the block under the cursor NOW — clicking a
            // menu item can collapse the selection in some browsers, so the menu acts on what was
            // captured here. A click in the empty ("white") area below the text has no [data-line]
            // block and usually no selection → it opens the document-level comment item.
            ctxBlockRef.current = (e.target as HTMLElement).closest("[data-line]") as HTMLElement | null;
            const sel = window.getSelection();
            const raw = sel?.toString() ?? "";
            const trimmed = raw.trim();
            const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
            ctxSelTextRef.current = trimmed; // find/copy/anchor act on the trimmed text
            commentRangeRef.current = trimmed && range ? range.cloneRange() : null;
            const block = commentBlockReason(raw, docRef.current.body, range, previewRef.current);
            setCtxMenu({ x: Math.max(8, Math.min(e.clientX, window.innerWidth - 200)), y: Math.max(8, Math.min(e.clientY, window.innerHeight - 220)), hasSel: trimmed.length > 0, hasRawSel: raw.length > 0, block });
          }}
        >
          {proposal && reviewOpen ? (
            <DiffPreview segs={editedSegs} accepted={accepted} focused={reviewCursor} onToggle={toggleHunk} onEdit={startEditHunk} editingHunk={editingHunk} editDraft={editDraft} onEditDraft={setEditDraft} onEditSave={saveEditHunk} onEditCancel={cancelEditHunk} />
          ) : (
          <div
            className="ap-rendered"
            tabIndex={-1}
            dangerouslySetInnerHTML={{ __html: previewHtml }}
            onPaste={onPreviewPasteImage}
            onClick={(e) => {
              const target = e.target as HTMLElement;
              // A comment anchor is resolved by its data-cmt attribute, not by tag: a PARAGRAPH
              // anchor is a real markdown link (an <a>), but a FENCED one can't be — fence
              // content is literal text, so markdown.ts marks the spanned code with a <span
              // data-cmt> instead. Both must be click-to-focus, and looking for the attribute
              // covers both (it's also how the rail and the overlap check already find them).
              const anchor = target.closest("[data-cmt]");
              if (anchor) {
                e.preventDefault();
                if (panes === 1) setCommentOverlay(true);
                focusComment(anchor.getAttribute("data-cmt")!, true); // clicked in the preview — don't re-scroll the preview
                return;
              }
              const a = target.closest("a");
              if (a) {
                e.preventDefault();
                const href = a.getAttribute("href") ?? "";
                if (isInternalDocLink(href)) {
                  navigateGuarded(() => void hostApi().openDoc(resolveDocPath(docPathRef.current, href)));
                  return;
                }
                if (/^https?:/.test(href)) window.open(href, "_blank");
                return;
              }
              const block = target.closest("[data-line]");
              if (block) syncToLine(Number(block.getAttribute("data-line")));
            }}
          />
          )}
        </section>

        {showSource && (
          <>
            <VSplitter width={srcW} setWidth={setSrcW} />
          <section className="ap-pane" style={{ width: srcW }} data-onboard="source">
            {panes === 2 && <PaneTabs tab={rightTab} onTab={setRightTab} />}
            {proposal && reviewOpen ? (
              <DiffSource segs={editedSegs} accepted={accepted} focused={reviewCursor} onToggle={toggleHunk} />
            ) : (
              <EditorErrorBoundary label="The source editor">
              <SourceToolbar editorRef={editorRef} body={doc.body} activeLine={activePreviewLine} disabled={editingLocked} onPickImage={hostApi().saveAsset ? onPickImage : undefined} />
              <SourceEditor
                ref={editorRef}
                binding={hostApi().binding ?? null}
                value={doc.body}
                editable={!editingLocked}
                onChange={(body) => {
                  // Typing has its own (CodeMirror) undo; don't push app-level history per keystroke.
                  // Use a FUNCTIONAL update so we only ever change `body` and merge into the LATEST
                  // state — never `{...docRef.current, body}`, whose ref can lag behind rapid setDoc()s
                  // and clobber `comments`. (In collab a programmatic body edit fires this via the
                  // binding → ytext → CodeMirror, racing the comment the same action just added; the
                  // stale-ref form dropped that comment from the rail until the next store re-read.)
                  setDoc((d) => ({ ...d, body }));
                  if (props.onboarding) setOnboardSourceEdits((n) => n + 1); // satisfies the tour's "edit the source" step
                  // Dirty tracks the file-backed editor's unsaved state against savedRef. Skip it ONLY
                  // when the BODY is externally owned — i.e. a binding with setText persists it (then
                  // savedRef isn't advanced, so recomputing here would re-flag "unsaved" on every
                  // binding→CodeMirror round-trip right after syncExternalDoc cleared it). A
                  // commentStore-only host (no setText) still persists typed body edits via the
                  // file-backed save path, so it MUST keep tracking dirty — gating on commentStore here
                  // would silently drop those edits.
                  if (!hostApi().binding?.setText) setDirty(serialize({ ...docRef.current, body }) !== savedRef.current);
                }}
                onCursorLine={(line) => setActivePreviewLine(line)}
                onFind={() => setFindOpen(true)}
                find={findOpen && findOpts.inEditor && findOpts.query ? { query: findOpts.query, ci: findOpts.ci } : null}
                commentsForCopy={commentsForCopy}
                onCutComments={editingLocked ? undefined : onCutComments}
                onPasteComments={editingLocked ? undefined : onPasteComments}
                onPasteImage={editingLocked || !hostApi().saveAsset ? undefined : onPickImage}
              />
              </EditorErrorBoundary>
            )}
          </section>
          </>
        )}

        {showComments && (
          <>
            {!overlayComments && <VSplitter width={cmtW} setWidth={setCmtW} />}
          <section className={`ap-pane ap-rail${overlayComments ? " ap-rail--overlay" : ""}`} ref={railRef} style={{ width: cmtW }} data-onboard="comments">
            {panes === 2 && <PaneTabs tab={rightTab} onTab={setRightTab} />}
            <div className="ap-rail-scroll">
            <div className="ap-rail-head">
              <strong>{t("rail.comments")}</strong>
              <div className="ap-rail-tools">
                {visible.length > 0 && (
                  <div className="ap-seg" role="group" aria-label="comment threads">
                    <button type="button" title={t("rail.prevThread")} aria-label={t("rail.prevThread")} disabled={focusedIdx === 0} onClick={() => gotoThread(-1)}>
                      <IconUp />
                    </button>
                    <button type="button" title={t("rail.nextThread")} aria-label={t("rail.nextThread")} disabled={focusedIdx === visible.length - 1} onClick={() => gotoThread(1)}>
                      <IconDown />
                    </button>
                  </div>
                )}
                {(resolvedCount > 0 || orphanedCount > 0) && (
                  <button
                    type="button"
                    className={`ap-iconbtn ap-reveal${showResolvedOrphaned ? " on" : ""}`}
                    aria-pressed={showResolvedOrphaned}
                    title={revealTip}
                    aria-label={revealTip}
                    onClick={() => setShowResolvedOrphaned((v) => !v)}
                  >
                    <IconRevealArchive />
                  </button>
                )}
              </div>
            </div>
            {visible.map((o, i) => (
              <Fragment key={o.thread.root.id}>
                {(i === 0 || visible[i - 1]!.group !== o.group) && (
                  <div className="ap-section-title">{o.group === 0 ? "Document" : "Anchored"}</div>
                )}
                <ThreadCard
                  thread={o.thread}
                  body={doc.body}
                  orphaned={o.orphaned}
                  suggested={!autoResolve && suggestsResolve(o.thread)}
                  focused={focused === o.thread.root.id}
                  synced={syncedCommentId === o.thread.root.id}
                  disabled={editingLocked}
                  onFocus={() => focusComment(o.thread.root.id, false, true)}
                  onReply={(text, mentions) => apply(addReply(docRef.current, o.thread.root.id, text, userAuthorRef.current, mentions).doc, { type: "comment_created", payload: { parentId: o.thread.root.id } })}
                  onAnswer={(selected, text) => apply(setAnswer(docRef.current, o.thread.root.id, selected, text, userAuthorRef.current).doc, { type: "comment_answered", payload: { parentId: o.thread.root.id, selected } })}
                  onAnswerPending={(p) => setQuestionPending(o.thread.root.id, p)}
                  onResolve={(r) => apply(setResolved(docRef.current, o.thread.root.id, r), { type: "comment_resolved", payload: { id: o.thread.root.id, resolved: r } })}
                  onEdit={(id, text) => apply(editCommentText(docRef.current, id, text), { type: "comment_modified", payload: { id } })}
                  onDelete={(id) => apply(deleteComment(docRef.current, id), { type: "comment_deleted", payload: { id } })}
                  docLink={() => docLinkRef.current}
                  commentLink={(id) => commentLinkFor(docLinkRef.current, commentLinkParamRef.current, id)}
                  onCopyOutcome={(ok) => setStatus(t(ok ? "msg.copyDocLinkDone" : "msg.copyDocLinkFailed"))}
                  onCopyCommentOutcome={(ok) => setStatus(t(ok ? "msg.copyCommentLinkDone" : "msg.copyCommentLinkFailed"))}
                />
              </Fragment>
            ))}
            {visible.length === 0 && <div className="ap-empty">{t("rail.emptyHint", { action: t("topbar.addComment") })}</div>}
            </div>
          </section>
          </>
        )}
      </div>

      <StatusBar
        modeLabelKey={mode.labelKey}
        status={status}
        dirty={dirty && serialize(doc) !== checkpoint}
        agentThinking={agentThinking}
        messages={agentMessages}
        canTakeBack={agentLocked}
        onTakeBack={takeBackControl}
      />
    </div>
  );
}

const ONBOARDED_KEY = "ap-onboarded";

/** Host entry point. On first run it swaps `hostApi()` for a throwaway in-memory
 *  sample and runs the guided tour, so practice edits never touch the real document;
 *  on finish it restores the host api and remounts the editor on the real file. Both
 *  the desktop and web hosts mount THIS (not the bare editor). */
export function AppRoot(): JSX.Element {
  const installedRef = useRef(false); // guards the override install against StrictMode's double-invoke
  const [phase, setPhase] = useState<"onboarding" | "real">(() => {
    // Prefer the host's durable flag (desktop: ~/.inplan, survives across launches);
    // fall back to localStorage on hosts that don't manage it (web).
    const ra = realHostApi();
    if (typeof ra.onboarded === "boolean") return ra.onboarded ? "real" : "onboarding";
    try {
      return localStorage.getItem(ONBOARDED_KEY) ? "real" : "onboarding";
    } catch {
      return "real"; // storage blocked (private mode) → skip the tour rather than loop it
    }
  });
  const [apiReady, setApiReady] = useState(phase === "real");

  const installSample = useCallback(() => {
    const sample = createMemoryApi({ content: ONBOARDING_SAMPLE, settings: { autoResolve: false } }).api;
    const real = (window as unknown as { api?: Api }).api;
    sample.i18n = real?.i18n; // keep the user's locale during the tour
    // Surface the host's extra modes (e.g. the cloud's instant mode) during the tour too, so the
    // mode switch the user will see in the real editor isn't mysteriously absent in the tutorial.
    sample.extraModes = real?.extraModes;
    // Show the user's REAL login status (+ live agent presence) in the tour's profile menu — the
    // sample only overrides the *document* api, so identity should still come from the installed
    // host. The web host merges its profile controller via setHostApi, so read it through
    // realHostApi() (which prefers the installed base) rather than window.api.
    sample.profile = realHostApi().profile;
    setApiOverride(sample);
  }, []);

  // First-run: install the sample override before the editor mounts (so its load reads the sample).
  useEffect(() => {
    if (phase !== "onboarding" || installedRef.current) return;
    installedRef.current = true;
    installSample();
    setApiReady(true);
  }, [phase, installSample]);

  const finish = useCallback(() => {
    // Persist "tour shown" durably via the host (desktop: ~/.inplan); localStorage on web.
    const ra = realHostApi();
    if (ra.setOnboarded) {
      void ra.setOnboarded();
    } else {
      try {
        localStorage.setItem(ONBOARDED_KEY, "1");
      } catch {
        /* private mode — the tour will show again next launch, which is acceptable */
      }
    }
    setApiOverride(null); // back to the real host
    setPhase("real");
    setApiReady(true);
  }, []);

  const replay = useCallback(() => {
    installSample(); // install synchronously — this is a user action, not a double-invoked effect
    setPhase("onboarding");
    setApiReady(true);
  }, [installSample]);

  if (!apiReady) return <div className="ap-app" />; // one tick while the sample override is installed

  return phase === "onboarding" ? <App key="onboarding" onboarding onFinishOnboarding={finish} /> : <App key="real" onReplayOnboarding={replay} />;
}

function PaneIcon({ n }: { n: 1 | 2 | 3 }): JSX.Element {
  return (
    <span className="ap-pane-ic" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => (
        <i key={i} />
      ))}
    </span>
  );
}

// Draggable vertical splitter sitting on a side pane's left edge. Dragging left
// widens the pane to its right (the flexible preview absorbs the rest).
function VSplitter({ width, setWidth }: { width: number; setWidth: (w: number) => void }): JSX.Element {
  const t = useT();
  const onDown = (e: ReactMouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: MouseEvent) => setWidth(Math.max(220, Math.min(900, startW + (startX - ev.clientX))));
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
  };
  return <div className="ap-vsplit" onMouseDown={onDown} title={t("splitter.resize")} role="separator" aria-orientation="vertical" />;
}

function PaneTabs({ tab, onTab }: { tab: "comments" | "source"; onTab: (t: "comments" | "source") => void }): JSX.Element {
  const t = useT();
  return (
    <div className="ap-tabs">
      <button className={tab === "comments" ? "active" : ""} onClick={() => onTab("comments")}>
        {t("tabs.comments")}
      </button>
      <button className={tab === "source" ? "active" : ""} onClick={() => onTab("source")}>
        {t("tabs.source")}
      </button>
    </div>
  );
}


/** Subscribe to the host's profile controller (identity + live agent presence).
 *  Returns null when the host wires no profile (tests / single-writer desktop).
 *  Uses state-push rather than `useSyncExternalStore` because a host may proxy the
 *  controller across a contextBridge (Electron), where `get()` need not return a
 *  referentially stable snapshot. */
function useProfile(): ProfileState | null {
  const controller = hostApi().profile;
  const [state, setState] = useState<ProfileState | null>(() => controller?.get() ?? null);
  useEffect(() => {
    if (!controller) return;
    setState(controller.get());
    return controller.subscribe(setState);
  }, [controller]);
  return state;
}

function TopBar(props: {
  cadence: Cadence;
  modes: ModeDescriptor[];
  acceptance: Acceptance;
  autoResolve: boolean;
  agentMode: "planning" | "implementation";
  telemetry: boolean;
  panes: 1 | 2 | 3;
  zoom: number;
  hasSelection: boolean;
  commentBlockTip: string | null; // why Add Comment is disabled (tooltip text), or null if allowed
  onMode: (c: Cadence, a: Acceptance) => void;
  onAcceptance: (a: Acceptance) => void;
  onAutoResolve: (v: boolean) => void;
  onAgentMode: (m: "planning" | "implementation") => void;
  onTelemetry: (v: boolean) => void;
  onPanes: (p: 1 | 2 | 3) => void;
  onZoom: (dir: -1 | 0 | 1) => void;
  onAddComment: () => void;
  onToggleFind: () => void;
  dirty: boolean;
  onSave: () => void;
  onFinishTurn: () => void;
  onBack?: () => void; // web: return to the plan list (desktop quits via the OS window close)
  onReplayTutorial?: () => void; // settings menu: re-run the first-run tour
  forceSettingsOpen?: boolean; // onboarding: hold the ⚙ menu open on the settings step
  locked: boolean;
  /** The agent holds the turn (we handed it over and it hasn't reported back). */
  agentThinking?: boolean;
  nav?: { canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void };
}): JSX.Element {
  const { cadence, acceptance, panes, onMode } = props;
  const profile = useProfile();
  const t = useT();
  // In a presence-aware host (web/cloud), Instant + Finish-turn need an agent to hand the turn to.
  // The managed cloud agent is event-driven (not a presence peer), so "available" means: the host
  // flagged `agentAvailable` (entitled + auto policy), OR an agent is connected (`agentLocation`, e.g.
  // a local CLI). Only when neither holds is there genuinely no agent. The desktop's local agent is
  // implicit (not presence-aware), so these stay enabled there.
  //
  // A turn-based local agent is NOT a persistent peer either: its CLI exits between turns, so
  // `agentLocation` goes null for exactly as long as the agent is busy working. Treat "we handed it
  // the turn and it hasn't answered" as an attached agent, or Finish-turn greys out mid-handoff and
  // the human is stranded by the very act of handing over.
  const noAgent = profile?.presenceAware === true && profile.agentAvailable !== true && profile.agentLocation == null && props.agentThinking !== true;
  const noAgentTitle = noAgent ? t("topbar.noAgent") : undefined;
  return (
    <header className="ap-topbar">
      {props.onBack && (
        <button className="ap-iconbtn ap-iconbtn--primary" onClick={props.onBack} title={t("topbar.back")} aria-label={t("topbar.back")}>
          <IconBack />
          {t("topbar.back")}
        </button>
      )}
      {/* Cadence toggle — only when the host advertises more than the built-in TURN mode (e.g.
          the cloud's instant mode). Non-turn modes disable when a presence-aware host has no agent. */}
      {props.modes.length > 1 && (
        <div className="ap-seg" role="group" aria-label="cadence">
          {props.modes.map((m) => (
            <button
              key={m.id}
              className={cadence === m.id ? "active" : ""}
              disabled={m.id !== "turn" && noAgent}
              title={m.id !== "turn" ? noAgentTitle : undefined}
              onClick={() => onMode(m.id, acceptance)}
            >
              {t(m.labelKey)}
            </button>
          ))}
        </div>
      )}
      <div className="ap-seg" role="group" aria-label="panes" data-onboard="panes">
        {([1, 2, 3] as const).map((n) => (
          <button
            key={n}
            className={panes === n ? "active" : ""}
            title={t(n > 1 ? "topbar.panesPlural" : "topbar.panes", { n })}
            onClick={() => props.onPanes(n)}
          >
            <PaneIcon n={n} />
          </button>
        ))}
      </div>
      <div className="ap-seg" role="group" aria-label="zoom">
        <button title={t("topbar.zoomOut")} aria-label={t("topbar.zoomOut")} onClick={() => props.onZoom(-1)}>
          <IconZoomOut />
        </button>
        <button className="ap-zoom-val" title={t("topbar.resetZoom")} aria-label={t("topbar.resetZoom")} onClick={() => props.onZoom(0)}>
          {Math.round(props.zoom * 100)}%
        </button>
        <button title={t("topbar.zoomIn")} aria-label={t("topbar.zoomIn")} onClick={() => props.onZoom(1)}>
          <IconZoomIn />
        </button>
      </div>
      {/* Host-injected side panels (e.g. the cloud table of contents) aren't toggled from the top
          bar — a "bump" handle on the preview's top-left reveals them (see ap-sidepanel-bump). */}
      <div className="ap-spacer" />
      {/* Cross-document back/forward (following in-doc links). Rarely used, so it only
          appears once a link history exists, sits centered, and disables at the ends. */}
      {props.nav && (props.nav.canBack || props.nav.canForward) && (
        <div className="ap-seg ap-nav-seg" role="group" aria-label="navigation">
          <button title={t("topbar.prevDoc")} aria-label={t("topbar.prevDoc")} disabled={!props.nav.canBack} onClick={props.nav.onBack}>
            <IconBack />
          </button>
          <button title={t("topbar.nextDoc")} aria-label={t("topbar.nextDoc")} disabled={!props.nav.canForward} onClick={props.nav.onForward}>
            <IconForward />
          </button>
        </div>
      )}
      <div className="ap-spacer" />
      <div className="ap-iconrow" role="group" aria-label="document tools">
        <button className="ap-iconbtn" onClick={props.onToggleFind} title={`${t("topbar.find")}  (${MOD_KEY}+F)`} aria-label={t("topbar.find")}>
          <IconFind />
        </button>
        <button
          className="ap-iconbtn"
          onClick={props.onAddComment}
          disabled={props.locked || (props.hasSelection && props.commentBlockTip !== null)}
          title={
            props.hasSelection && props.commentBlockTip
              ? props.commentBlockTip
              : props.hasSelection
                ? t("topbar.addCommentTitle")
                : t("topbar.addDocCommentTitle")
          }
          aria-label={props.hasSelection ? t("topbar.addComment") : t("topbar.addDocComment")}
        >
          <IconComment />
        </button>
      </div>
      <div className="ap-iconrow" role="group" aria-label="save and turn">
        <button className="ap-iconbtn" onClick={props.onSave} disabled={props.locked} title={props.dirty ? t("topbar.saveUnsaved") : t("topbar.save")} aria-label={t("topbar.save")}>
          <IconSave />
          {props.dirty && <span className="ap-dirty" aria-hidden="true" />}
        </button>
        {resolveMode(cadence, props.modes).showFinishTurn && (
          <button
            className="ap-iconbtn"
            data-onboard="finishturn"
            onClick={props.onFinishTurn}
            disabled={props.locked || noAgent}
            title={noAgentTitle ?? t("topbar.finishTurnTitle")}
            aria-label={t("topbar.finishTurn")}
          >
            <IconFinishTurn />
          </button>
        )}
      </div>
      {profile?.presenceAware && (
        <AgentIndicator
          location={profile.agentLocation}
          working={props.agentThinking === true}
          model={profile.agentModel}
          quota={profile.agentQuota}
          byoKey={profile.agentByoKey}
          policy={profile.agentPolicy}
          onSetPolicy={profile.onSetAgentPolicy}
          localEntitled={profile.agentLocalEntitled}
          onUpgrade={profile.onUpgrade}
          localCommand={hostApi().localAgentCommand}
        />
      )}
      <ProfileMenu
        user={profile?.user ?? null}
        actions={profile?.actions ?? []}
        identitySource={profile?.identitySource ?? null}
        onEditProfile={hostApi().profile?.setIdentity ? (name, email) => hostApi().profile!.setIdentity!(name, email) : undefined}
        acceptance={acceptance}
        autoResolve={props.autoResolve}
        agentMode={props.agentMode}
        telemetry={props.telemetry}
        onAcceptance={props.onAcceptance}
        onAutoResolve={props.onAutoResolve}
        onAgentMode={props.onAgentMode}
        onTelemetry={props.onTelemetry}
        onReplayTutorial={props.onReplayTutorial}
        forceOpen={props.forceSettingsOpen}
      />
    </header>
  );
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function FindReplaceBar({
  doc,
  seed,
  onApply,
  onClose,
  onNavigate,
  onQuery,
}: {
  doc: ParsedDocument;
  seed?: string;
  onApply: (next: ParsedDocument, action?: { type: string; payload?: unknown }) => void;
  onClose: () => void;
  onNavigate: (m: FindMatch) => void;
  onQuery: (opts: { query: string; ci: boolean; inPreview: boolean; inEditor: boolean; inComments: boolean }) => void;
}): JSX.Element {
  const t = useT();
  const [find, setFind] = useState(seed ?? ""); // pre-filled from the preview "Find text" menu item
  const [replace, setReplace] = useState("");
  const [replaceMode, setReplaceMode] = useState(false);
  const [inPreview, setInPreview] = useState(true); // search the rendered preview pane
  const [inEditor, setInEditor] = useState(false); // search the source pane (mutually exclusive with preview)
  const [inComments, setInComments] = useState(false);
  const [ci, setCi] = useState(false);
  const [idx, setIdx] = useState(0);
  const navAfterReplace = useRef(false);

  // Report the query + scope up so the preview/rail can highlight matches; clear on unmount.
  useEffect(() => {
    onQuery({ query: find, ci, inPreview, inEditor, inComments });
  }, [find, ci, inPreview, inEditor, inComments, onQuery]);
  useEffect(() => () => onQuery({ query: "", ci: false, inPreview: true, inEditor: false, inComments: false }), [onQuery]);

  const matches = useMemo<FindMatch[]>(() => {
    if (!find) return [];
    const flags = "g" + (ci ? "i" : "");
    const out: FindMatch[] = [];
    const scan = (text: string, make: (from: number, to: number) => FindMatch) => {
      const re = new RegExp(escapeRegExp(find), flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        out.push(make(m.index, m.index + m[0].length));
        if (m[0].length === 0) re.lastIndex++;
      }
    };
    if (inPreview || inEditor) scan(doc.body, (from, to) => ({ scope: "body", from, to }));
    if (inComments) for (const c of doc.comments) scan(c.text, (from, to) => ({ scope: "comment", id: c.id, from, to }));
    return out;
  }, [find, doc, inPreview, inEditor, inComments, ci]);

  const n = matches.length;
  useEffect(() => {
    if (idx >= n) setIdx(n ? n - 1 : 0);
  }, [n, idx]);
  // After a single replace, re-render brings fresh matches — jump to the next one.
  useEffect(() => {
    if (navAfterReplace.current && n) onNavigate(matches[Math.min(idx, n - 1)]!);
    navAfterReplace.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches]);

  const go = (to: number) => {
    if (!n) return;
    const i = ((to % n) + n) % n;
    setIdx(i);
    onNavigate(matches[i]!);
  };

  const replaceOne = (m: FindMatch): ParsedDocument =>
    m.scope === "body"
      ? { ...doc, body: doc.body.slice(0, m.from) + replace + doc.body.slice(m.to) }
      : { ...doc, comments: doc.comments.map((c) => (c.id === m.id ? { ...c, text: c.text.slice(0, m.from) + replace + c.text.slice(m.to) } : c)) };

  const replaceCurrent = (dir: 1 | -1) => {
    if (!n) return;
    const m = matches[idx]!;
    navAfterReplace.current = true;
    if (dir === -1) setIdx(Math.max(0, idx - 1));
    onApply(replaceOne(m), { type: "document_edited", payload: { findReplace: "one" } });
  };

  const replaceAll = () => {
    if (!find) return;
    const flags = "g" + (ci ? "i" : "");
    const body = inPreview || inEditor ? doc.body.replace(new RegExp(escapeRegExp(find), flags), replace) : doc.body;
    const comments = inComments ? doc.comments.map((c) => ({ ...c, text: c.text.replace(new RegExp(escapeRegExp(find), flags), replace) })) : doc.comments;
    onApply({ body, comments }, { type: "document_edited", payload: { findReplace: "all" } });
  };

  return (
    <div className="ap-find">
      <label className="ap-find-mode" title={t("find.toggleReplace")}>
        <input type="checkbox" checked={replaceMode} onChange={(e) => setReplaceMode(e.target.checked)} /> {t("find.replace")}
      </label>
      <input
        id="ap-find-input"
        placeholder={t("find.findPlaceholder")}
        value={find}
        onChange={(e) => {
          setFind(e.target.value);
          setIdx(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            go(e.shiftKey ? idx - 1 : idx + 1);
          }
        }}
        autoFocus
      />
      {replaceMode && <input placeholder={t("find.replacePlaceholder")} value={replace} onChange={(e) => setReplace(e.target.value)} />}
      <span className="ap-find-scope">
        <label title={t("find.searchPreview")}>
          <input
            type="checkbox"
            checked={inPreview}
            onChange={(e) => {
              setInPreview(e.target.checked);
              if (e.target.checked) setInEditor(false); // preview ⊕ editor
            }}
          />{" "}
          {t("find.preview")}
        </label>
        <label title={t("find.searchEditor")}>
          <input
            type="checkbox"
            checked={inEditor}
            onChange={(e) => {
              setInEditor(e.target.checked);
              if (e.target.checked) setInPreview(false); // preview ⊕ editor
            }}
          />{" "}
          {t("find.editor")}
        </label>
        <label>
          <input type="checkbox" checked={inComments} onChange={(e) => setInComments(e.target.checked)} /> {t("find.comments")}
        </label>
        <label title={t("find.caseInsensitive")}>
          <input type="checkbox" checked={ci} onChange={(e) => setCi(e.target.checked)} /> Aa
        </label>
      </span>
      <span className="ap-muted">{n ? `${Math.min(idx + 1, n)}/${n}` : "0/0"}</span>
      {replaceMode ? (
        <>
          <button onClick={() => replaceCurrent(-1)} disabled={!n}>
            {t("find.replacePrev")}
          </button>
          <button onClick={() => replaceCurrent(1)} disabled={!n}>
            {t("find.replaceNext")}
          </button>
          <button onClick={replaceAll} disabled={!n}>
            {t("find.replaceAll")}
          </button>
        </>
      ) : (
        <>
          <button onClick={() => go(idx - 1)} disabled={!n}>
            {t("find.findPrev")}
          </button>
          <button onClick={() => go(idx + 1)} disabled={!n}>
            {t("find.findNext")}
          </button>
        </>
      )}
      <button className="ap-link" onClick={onClose}>
        {t("find.close")}
      </button>
    </div>
  );
}

/** Tri-state accept/reject-all control — a single click-to-cycle toggle that mirrors the
 *  per-hunk accept switch exactly (same track/thumb, accept = thumb-right/green/✓, reject =
 *  thumb-left/red/✗). The thumb sits right (all accepted), centre (mixed), or left (all
 *  rejected); the position is derived from the hunks. Clicking cycles accept→reject,
 *  reject→accept, and mixed→accept (i.e. any non-accepted state resolves to accept-all). */
function TriSwitch({ state, onCycle, disabled }: { state: "accept" | "mixed" | "reject"; onCycle: (accepted: boolean) => void; disabled?: boolean }): JSX.Element {
  const t = useT();
  // accept → reject (false); reject/mixed → accept (true).
  const next = state !== "accept";
  const title = state === "accept" ? t("banner.allAccepted") : state === "reject" ? t("banner.allRejected") : t("banner.allMixed");
  return (
    <button
      type="button"
      className={`ap-tri ap-tri--${state}${disabled ? " disabled" : ""}`}
      // A tri-state control (accept / mixed / reject): role="checkbox" is the ARIA role that permits
      // aria-checked="mixed" — role="switch" is binary and would mis-announce the mixed state.
      role="checkbox"
      aria-checked={state === "mixed" ? "mixed" : state === "accept"}
      aria-label={t("banner.allChanges")}
      title={title}
      disabled={disabled}
      onClick={() => onCycle(next)}
    >
      <span className="ap-switch-track" aria-hidden="true">
        <span className="ap-sw-yes">✓</span>
        <span className="ap-sw-no">✗</span>
        <span className="ap-switch-thumb" />
      </span>
    </button>
  );
}

/** The per-hunk control bar shared by both diff panes: an optional pencil (edit the
 *  proposal, only when the hunk is accepted), a "will be accepted/rejected" status to
 *  the left, and the accept switch on the right. */
function HunkBar({ idx, on, onToggle, onEdit, editing }: { idx: number; on: boolean; onToggle: (i: number, v: boolean) => void; onEdit?: (i: number) => void; editing?: boolean }): JSX.Element {
  return (
    <div className="ap-hunk-bar">
      <span className="ap-hunk-n">change {idx + 1}</span>
      <span className="ap-spacer" />
      {on && onEdit && (
        <button type="button" className={`ap-hunk-edit${editing ? " active" : ""}`} aria-label={`edit change ${idx + 1}`} title="Edit this change" onClick={() => onEdit(idx)}>
          <IconPencil />
        </button>
      )}
      <span className="ap-willbe">{on ? "will be accepted" : "will be rejected"}</span>
      <Switch checked={on} onChange={(v) => onToggle(idx, v)} ariaLabel={`accept change ${idx + 1}`} intent="accept" />
    </div>
  );
}

/** Inline diff rendered in the PREVIEW pane: changed blocks shown in place as
 *  rendered Markdown, with a per-hunk accept/reject toggle. This is the complete
 *  review surface in 1-pane mode (where the source pane isn't visible). */
function DiffPreview({
  segs,
  accepted,
  focused,
  onToggle,
  onEdit,
  editingHunk,
  editDraft,
  onEditDraft,
  onEditSave,
  onEditCancel,
}: {
  segs: DiffSegment[];
  accepted: boolean[];
  focused: number;
  onToggle: (i: number, v: boolean) => void;
  onEdit: (i: number) => void;
  editingHunk: number | null;
  editDraft: string;
  onEditDraft: (v: string) => void;
  onEditSave: () => void;
  onEditCancel: () => void;
}): JSX.Element {
  let ci = -1;
  return (
    <div className="ap-rendered ap-diffview">
      {segs.map((s, i) => {
        if (s.same) {
          return <div key={i} className="ap-ctx" dangerouslySetInnerHTML={{ __html: renderMarkdown(s.same.join("\n"), () => false) }} />;
        }
        ci++;
        const idx = ci;
        const on = accepted[idx] ?? true;
        const editing = editingHunk === idx;
        return (
          <div key={i} data-hunk={idx} className={`ap-ihunk${on ? " accepted" : " rejected"}${focused === idx ? " focused" : ""}`}>
            <HunkBar idx={idx} on={on} onToggle={onToggle} onEdit={onEdit} editing={editing} />
            {s.removed && s.removed.length > 0 && (
              <div className="ap-ihunk-del" dangerouslySetInnerHTML={{ __html: renderMarkdown(s.removed.join("\n"), () => false) }} />
            )}
            {editing ? (
              <div className="ap-ihunk-edit">
                <textarea
                  className="ap-ihunk-edit-ta"
                  value={editDraft}
                  autoFocus
                  rows={Math.min(12, Math.max(2, editDraft.split("\n").length))}
                  aria-label={`edit change ${idx + 1}`}
                  onChange={(e) => onEditDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      onEditCancel();
                    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      onEditSave();
                    }
                  }}
                />
                <div className="ap-ihunk-edit-actions">
                  <button className="ap-link" aria-label={`cancel edit of change ${idx + 1}`} onClick={onEditCancel}>
                    Cancel
                  </button>
                  <button className="ap-primary" aria-label={`save edit of change ${idx + 1}`} onClick={onEditSave}>
                    Save
                  </button>
                </div>
              </div>
            ) : (
              s.added && s.added.length > 0 && <div className="ap-ihunk-add" dangerouslySetInnerHTML={{ __html: renderMarkdown(s.added.join("\n"), () => false) }} />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Inline diff rendered in the SOURCE pane: a monospaced unified diff with the
 *  same per-hunk accept/reject toggles, bound to the same accept state. */
function DiffSource({ segs, accepted, focused, onToggle }: { segs: DiffSegment[]; accepted: boolean[]; focused: number; onToggle: (i: number, v: boolean) => void }): JSX.Element {
  let ci = -1;
  return (
    <div className="ap-source ap-diffsource">
      {segs.map((s, i) => {
        if (s.same) {
          return (
            <pre key={i} className="ap-diff-same">
              {s.same.slice(Math.max(0, s.same.length - 3)).join("\n")}
            </pre>
          );
        }
        ci++;
        const idx = ci;
        const on = accepted[idx] ?? true;
        return (
          <div key={i} data-hunk={idx} className={`ap-hunk${on ? " accepted" : " rejected"}${focused === idx ? " focused" : ""}`}>
            <HunkBar idx={idx} on={on} onToggle={onToggle} />
            <HunkLines removed={s.removed ?? []} added={s.added ?? []} />
          </div>
        );
      })}
    </div>
  );
}

function WordLine({ wd, side }: { wd: WordPart[]; side: "del" | "add" }): JSX.Element {
  const skip = side === "del" ? "add" : "del";
  const mark = side === "del" ? "del" : "add";
  return (
    <pre className={side === "del" ? "ap-diff-del" : "ap-diff-add"}>
      {side === "del" ? "− " : "+ "}
      {wd
        .filter((p) => p.kind !== skip)
        .map((p, i) => (p.kind === mark ? <span key={i} className="w">{p.text}</span> : <span key={i}>{p.text}</span>))}
    </pre>
  );
}

function HunkLines({ removed, added }: { removed: string[]; added: string[] }): JSX.Element {
  const pairs = Math.min(removed.length, added.length);
  const rows: JSX.Element[] = [];
  for (let k = 0; k < pairs; k++) {
    const wd = wordDiff(removed[k]!, added[k]!);
    rows.push(<WordLine key={`r${k}`} wd={wd} side="del" />);
    rows.push(<WordLine key={`a${k}`} wd={wd} side="add" />);
  }
  for (let k = pairs; k < removed.length; k++) {
    rows.push(
      <pre key={`re${k}`} className="ap-diff-del">
        − {removed[k]}
      </pre>,
    );
  }
  for (let k = pairs; k < added.length; k++) {
    rows.push(
      <pre key={`ae${k}`} className="ap-diff-add">
        + {added[k]}
      </pre>,
    );
  }
  return <>{rows}</>;
}


function ThreadCard(props: {
  thread: Thread;
  body: string;
  orphaned: boolean;
  /** The agent flagged this thread's last comment `may_resolve` (auto-resolve off) → show a badge. */
  suggested: boolean;
  focused: boolean;
  synced: boolean;
  disabled: boolean;
  onFocus: () => void;
  onReply: (text: string, mentions: string[]) => void;
  onAnswer: (selected: string[], text: string) => void;
  onAnswerPending?: (pending: boolean) => void;
  onResolve: (resolved: boolean) => void;
  onEdit: (id: string, text: string) => void;
  onDelete: (id: string) => void;
  /** Read at click time, not render time: the link lives in a ref that navigation mutates, so a
   *  captured value could belong to the document the reader just left. */
  docLink: () => string;
  /** The link to one comment ("" when the host offers none), read at click time like `docLink`. */
  commentLink: (id: string) => string;
  /** Report the copy's outcome on the status line (the menu closes on click, so its own label
   *  cannot carry the result). */
  onCopyOutcome: (ok: boolean) => void;
  onCopyCommentOutcome: (ok: boolean) => void;
}): JSX.Element {
  const { thread, body, disabled, orphaned } = props;
  const t = useT();
  const root = thread.root;
  const isDoc = root.anchor === "doc";
  // Doc comments carry no anchor, so skip the anchor/quote line entirely.
  const quote = isDoc ? null : orphaned ? t("thread.orphaned") : (anchoredText(body, root.id) ?? t("thread.anchorMissing"));
  // The persisted answer (latest reply carrying a selection) — keeps the choice chips
  // checked across reloads instead of resetting the picker to empty.
  const answeredSelection = useMemo<string[] | null>(() => {
    for (let i = thread.replies.length - 1; i >= 0; i--) {
      const sel = thread.replies[i]!.selected;
      if (sel !== undefined) return sel;
    }
    return null;
  }, [thread.replies]);
  const [replyText, setReplyText] = useState("");
  const [replying, setReplying] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const replyTa = useRef<HTMLTextAreaElement>(null);
  const replyMention = useMentionAutocomplete(replyTa, replyText, setReplyText);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null); // which comment's ⋯ menu is open

  // Close the ⋯ menu on any outside click (its own clicks stopPropagation).
  useEffect(() => {
    if (!menuOpenId) return;
    const onDoc = () => setMenuOpenId(null);
    document.addEventListener("click", onDoc);
    return () => document.removeEventListener("click", onDoc);
  }, [menuOpenId]);

  // One comment (the root or a reply): its text, with a per-comment ⋯ (Modify/Delete) menu.
  const renderComment = (c: Comment, isReply: boolean): JSX.Element => (
    <div className={isReply ? "ap-reply" : "ap-comment"} key={c.id}>
      <div className="ap-meta">
        <span className="ap-meta-who">
          {isReply ? "↳ " : ""}
          <AuthorChip author={c.author} />
          <span className="ap-meta-time"> · <RelativeTime iso={c.date} /></span>
        </span>
        {/* Thread-level Resolve (icon) + the per-comment ⋯ menu, top-right on the meta line.
            Both wrappers are divs (not spans) so the block-level ⋯ popover nests validly. */}
        <div className="ap-meta-actions">
          {!isReply && (
            <button
              className="ap-resolve-btn"
              disabled={disabled}
              title={c.resolved ? t("rail.reopenThread") : t("rail.resolveThread")}
              aria-label={c.resolved ? t("rail.reopenThread") : t("rail.resolveThread")}
              onClick={(e) => {
                e.stopPropagation();
                props.onResolve(!c.resolved);
              }}
            >
              {c.resolved ? <IconReopen /> : <IconComplete />}
            </button>
          )}
          {!disabled && editingId !== c.id && (
            <div className="ap-cmenu">
              <button
                className="ap-cmenu-btn"
                title={t("thread.more")}
                onClick={(e) => {
                  e.stopPropagation();
                  setMenuOpenId((id) => (id === c.id ? null : c.id));
                }}
              >
                ⋯
              </button>
              {menuOpenId === c.id && (
                <div className="ap-cmenu-pop" onClick={(e) => e.stopPropagation()}>
                  {props.docLink() !== "" && (
                    <button
                      onClick={() => {
                        // The write can FAIL (no clipboard-write permission, no document focus),
                        // and `void`ing the promise made the menu close looking successful while
                        // the clipboard was untouched — the user pasted whatever was there before.
                        // Both outcomes are said on the status line, which outlives the menu.
                        const write = navigator.clipboard?.writeText?.(props.docLink());
                        if (write) void write.then(() => props.onCopyOutcome(true), () => props.onCopyOutcome(false));
                        else props.onCopyOutcome(false);
                        setMenuOpenId(null);
                      }}
                    >
                      {t("thread.copyDocLink")}
                    </button>
                  )}
                  {props.commentLink(c.id) !== "" && (
                    <button
                      onClick={() => {
                        const write = navigator.clipboard?.writeText?.(props.commentLink(c.id));
                        if (write) void write.then(() => props.onCopyCommentOutcome(true), () => props.onCopyCommentOutcome(false));
                        else props.onCopyCommentOutcome(false);
                        setMenuOpenId(null);
                      }}
                    >
                      {t("thread.copyCommentLink")}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      setEditingId(c.id);
                      setEditText(c.text);
                      setMenuOpenId(null);
                    }}
                  >
                    {t("thread.modify")}
                  </button>
                  <button
                    className="ap-danger"
                    onClick={() => {
                      props.onDelete(c.id);
                      setMenuOpenId(null);
                    }}
                  >
                    {t("thread.delete")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {c.selected && c.selected.length > 0 && <div className="ap-selected">▶ {c.selected.join(", ")}</div>}
      {editingId === c.id ? (
        <div className="ap-edit">
          <textarea
            className="ap-grow"
            value={editText}
            autoFocus
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                props.onEdit(c.id, editText);
                setEditingId(null);
              }
            }}
          />
          <div className="ap-row">
            <button
              onClick={() => {
                props.onEdit(c.id, editText);
                setEditingId(null);
              }}
            >
              {t("thread.save")}
            </button>
            <button className="ap-link" onClick={() => setEditingId(null)}>
              {t("thread.cancel")}
            </button>
          </div>
        </div>
      ) : (
        c.text && <div className="ap-text">{c.text}</div>
      )}
    </div>
  );

  return (
    <article
      data-cmt-card={root.id}
      className={`ap-thread${props.focused ? " focused" : ""}${props.synced ? " synced" : ""}${root.resolved ? " resolved" : ""}${orphaned ? " orphaned" : ""}`}
      onClick={props.onFocus}
    >
      {quote && <div className="ap-thread-quote">{quote}</div>}
      {props.suggested && <div className="ap-suggested-badge">✓ {t("rail.agentSuggestedResolve")}</div>}
      {renderComment(root, false)}
      {root.question && <QuestionChips question={root.question} disabled={disabled} answered={answeredSelection} onAnswer={props.onAnswer} onPending={props.onAnswerPending} />}
      {thread.replies.map((r) => renderComment(r, true))}

      {/* Resolve moved to the meta line (icon, top-right). Reply opens a box with Comment / Cancel. */}
      {!replying && (
        <div className="ap-row ap-thread-actions">
          <button className="ap-link" disabled={disabled} onClick={() => setReplying(true)}>
            {t("rail.reply")}
          </button>
        </div>
      )}
      {replying && (
        <div className="ap-reply-box">
          <div style={{ position: "relative" }}>
            <textarea
              ref={replyTa}
              className="ap-grow"
              placeholder={t("thread.replyPlaceholder")}
              value={replyText}
              disabled={disabled}
              autoFocus
              role="combobox"
              aria-expanded={replyMention.isOpen}
              aria-controls={replyMention.isOpen ? replyMention.listboxId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={replyMention.activeDescendantId}
              onChange={(e) => {
                setReplyText(e.target.value);
                replyMention.sync();
              }}
              // Re-derive dropdown state on caret movement alone too (arrow keys, a click), not
              // just on text change — otherwise moving off a trigger word leaves stale suggestions.
              onSelect={() => replyMention.sync()}
              onKeyDown={(e) => {
                if (replyMention.onKeyDown(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && replyText.trim()) {
                  props.onReply(replyText.trim(), replyMention.activeMentions(replyText));
                  setReplyText("");
                  replyMention.reset();
                  setReplying(false);
                }
              }}
            />
            <MentionDropdown
              candidates={replyMention.candidates}
              activeIndex={replyMention.activeIndex}
              onPick={replyMention.pick}
              onHover={replyMention.setActiveIndex}
              listboxId={replyMention.listboxId}
              optionId={replyMention.optionId}
            />
          </div>
          <div className="ap-row">
            <button
              disabled={disabled || !replyText.trim()}
              onClick={() => {
                props.onReply(replyText.trim(), replyMention.activeMentions(replyText));
                setReplyText("");
                replyMention.reset();
                setReplying(false);
              }}
            >
              {t("thread.comment")}
            </button>
            <button
              className="ap-link"
              onClick={() => {
                setReplyText("");
                replyMention.reset();
                setReplying(false);
              }}
            >
              {t("thread.cancel")}
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

