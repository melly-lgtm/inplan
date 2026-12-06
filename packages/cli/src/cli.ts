#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  type ControlChannel,
  CONTROL_LOG_VERSION,
  type DocStatus,
  type DocumentStore,
  FsControlChannel,
  FsDocumentStore,
  hashBody,
  type LogEntry,
  LogEventType,
  parse,
  readGlobalSettings,
  readLog,
  readStatus,
  serialize,
  settingsFromEntries,
  stampImpossibleDates,
  stripAnchors,
  widenConnectAttemptBudget,
  writeStatus,
} from "@inplan/core/node";
import { agentAuthorFor } from "./agentAuthor";
import { gitProvenance } from "./provenance";
import { authedSession, authPath, clearAuth, currentUser, liveRemoteBackend, loadAuth, remoteBackend, revokeAndClearAuth, saveAuth, verifyCachedAccessToken, type AuthFile } from "./cliAuth";
import { BrowserDidNotOpenError, LoginSessionExpiredError, clearPendingLogin, createLoginSession, loadPendingLogin, openInBrowser, pollLoginSession, rendezvousLogin, type PendingLogin } from "./cliLogin";
import { resolveIdentity, setManualProfile, writeLocalProfile } from "./cliProfile";
import { checkForUpdate, selfUpdate, UPDATE_PKG, warnIfOutdated } from "./update";
import { runningEditorPid } from "./editorProcess";
import { applyGatedEdit, emptyBody, shouldQuarantine } from "./applyEdit";
import { evaluateAgentEdit } from "./gate";
import { addComment, AddCommentError } from "./commentAdd";
import { docPaths, sidecarRoot, type DocPaths } from "./paths";
import { loadPluginGate, loadPluginGateOutcome, resolveHubUrl, type PluginAbsenceReason, type PluginGate } from "./pluginGate";
import { demoteSource, recoverRefusedCopy, shouldHydrateWorkFile, pendingRequiresReplay, postTurnAction, trackGateDegradations, type WaitOutcome } from "./liveSync";
import { RemoteDocState, isDecidedProposalCorpse, utf8Bytes } from "./remoteDocState";
import { announcePresence, presenceTokenResolver } from "./presence";
import { awaitReopen, onceAtATime, wakePredicate, waitForActions } from "./wait";
import { versionFromModule } from "./version";
import { toolActivityText } from "./relayActivity";
import { ensureDocFile } from "./ensureDoc";
import { trackCli } from "./telemetry";
import { electronInstallTimeoutMs, electronBinaryOnDisk, resolveElectronBinary, runElectronInstaller } from "./electronRuntime";

// Version is read from the adjacent package.json (see ./version) so a release bumps one place.
const VERSION = versionFromModule(import.meta.url);

function output(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

/**
 * Schedule an exit that waits for stdout to drain.
 *
 * Node's stdout is ASYNCHRONOUS when piped — the normal case, since the CLI runs as a coding agent's
 * subprocess — and `process.exit()` discards whatever is still buffered. An `output(...)` immediately
 * followed by `process.exit(n)` therefore delivers the exit code with no payload: exactly the
 * machine-readable status these coded exits exist to carry. Stream writes are ordered, so this
 * zero-length write's callback runs only once everything queued before it has been flushed.
 *
 * BOTH streams are drained. stderr is buffered when piped too, so draining stdout alone could still
 * drop the human-facing explanation — on the deny paths that message is the *only* thing telling
 * someone how to fix their situation.
 *
 * Callers MUST `return` straight after: this SCHEDULES the exit, it does not perform it.
 */
export function exitAfterFlush(
  code: number,
  out: Pick<NodeJS.WriteStream, "write"> = process.stdout,
  exit: (c: number) => void = process.exit,
  err: Pick<NodeJS.WriteStream, "write"> = process.stderr,
): void {
  out.write("", () => err.write("", () => exit(code)));
}

function getFlag(args: string[], name: string): string | undefined {
  const withEq = args.find((a) => a.startsWith(`--${name}=`));
  if (withEq) return withEq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < args.length && !args[idx + 1]!.startsWith("--")) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

/**
 * Result of locating the Electron editor bundled alongside this CLI in the published
 * `inplan` package (layout: `bin/cli.js` + `app/main/index.cjs`, with `electron` as a
 * dependency): ready-to-launch, no-bundled-app (source/dev), or app-present-but-no-runtime
 * (e.g. electron's binary never downloaded). spawnApp turns each into the right action/message.
 */
type BundledApp =
  | { electron: string; appMain: string } // ready to launch
  | { appMain: null } // no bundled app (running from source/dev)
  | { appMain: string; error: string }; // app present, but its Electron runtime is unavailable

/** The installed `electron` package's directory, or null when it isn't installed at all. Resolves
 *  only its package.json: requiring the package itself can print to stdout (see electronRuntime). */
function electronPkgDir(reqUrl: string): string | null {
  try {
    return dirname(createRequire(reqUrl).resolve("electron/package.json"));
  } catch {
    return null;
  }
}

/** @electron/get's default download cache dir (env-paths' "electron" app cache — verified against
 *  this dependency's actual behavior, not guessed). Keyed by a content-hash subdirectory, not the
 *  version, so the zip has to be searched for by filename rather than addressed directly. */
function electronCacheDir(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "electron", "Cache");
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "electron");
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "electron");
}

/** The most-recently-modified cached zip matching this version/platform/arch, if any. install.js
 *  already downloaded + checksum-verified it via `@electron/get` even on a run where extraction
 *  ultimately left no binary behind — so re-extracting it costs no network round-trip. */
function cachedElectronZip(version: string, platform: NodeJS.Platform, arch: string): string | null {
  const root = electronCacheDir();
  const want = `electron-v${version}-${platform}-${arch}.zip`;
  try {
    let best: { file: string; mtime: number } | null = null;
    for (const sub of readdirSync(root)) {
      const f = join(root, sub, want);
      if (!existsSync(f)) continue;
      const mtime = statSync(f).mtimeMs;
      if (!best || mtime > best.mtime) best = { file: f, mtime };
    }
    return best?.file ?? null;
  } catch {
    return null;
  }
}

/** Windows-only fallback extraction: PowerShell's `Expand-Archive` instead of electron's own
 *  extract-zip. Observed on a real machine: extract-zip's streamed per-entry writes reliably left
 *  every file in the zip on disk EXCEPT electron.exe (the one actual executable — every DLL,
 *  locale, and data file extracted fine), while Expand-Archive (a different, .NET-based extraction
 *  path) left it intact every time. The exact interceptor was never confirmed (Defender's own
 *  detection log had no record of it on that machine), but the extractor swap is independently
 *  reproducible, so it's used as a fallback rather than a replacement.
 *  Paths are passed via env vars, not interpolated into the -Command string, so a literal
 *  apostrophe in a path (e.g. `C:\Users\O'Neil\...`) can't break it. (PowerShell's `$args` isn't
 *  an option here: unlike `-File script.ps1 arg1 arg2`, trailing argv after an inline `-Command
 *  "..."` doesn't bind to `$args` — confirmed by a direct repro, not assumed.) */
function expandArchiveWindows(zipPath: string, destDir: string): boolean {
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive -LiteralPath $env:INPLAN_ZIP_PATH -DestinationPath $env:INPLAN_DEST_DIR -Force"],
    { stdio: "ignore", env: { ...process.env, INPLAN_ZIP_PATH: zipPath, INPLAN_DEST_DIR: destDir } },
  );
  return r.status === 0;
}

/** When electron's binary is missing — its postinstall download was interrupted somehow, so
 *  `dist/electron(.exe)` + path.txt never got written — re-run electron's OWN installer
 *  (`install.js`) to retry the download, then (Windows only) re-extract it a different way if the
 *  binary still didn't land. This automates the manual "rebuild electron" fix.
 *
 *  Deliberately does NOT default to a third-party mirror: an explicit `ELECTRON_MIRROR` (the user's
 *  own choice) is honored via the inherited env, but nothing here silently substitutes one. A real
 *  Windows repro confirmed the actual failure isn't GitHub being unreachable — the download
 *  completes and passes electron's own checksum check either way — so retrying the SAME (default)
 *  host plus the extractor swap below is enough on its own; a mirror would only help the separate,
 *  unconfirmed case of GitHub genuinely being blocked, which isn't worth the implicit trust shift.
 *
 *  Best-effort: returns true only if the binary is present afterward; any failure returns false so
 *  the caller falls back to headless. Skipped when INPLAN_NO_ELECTRON_DOWNLOAD=1 (air-gapped/CI —
 *  the attempt would just be slow). */
function autoInstallElectron(reqUrl: string): boolean {
  if (process.env.INPLAN_NO_ELECTRON_DOWNLOAD === "1") return false;
  try {
    const pkgDir = electronPkgDir(reqUrl);
    if (!pkgDir || !existsSync(join(pkgDir, "install.js"))) return false;
    process.stderr.write("[inplan] downloading the editor runtime …\n");
    runElectronInstaller(pkgDir);
    if (electronBinaryOnDisk(pkgDir) !== null) return true;
    // The download succeeded (electron's own checksum check would have thrown otherwise) but its
    // extractor left no binary behind — re-extract the same already-verified zip a different way.
    if (process.platform === "win32") {
      const { version } = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string };
      const zip = cachedElectronZip(version, "win32", process.env.npm_config_arch || process.arch);
      if (zip && expandArchiveWindows(zip, join(pkgDir, "dist"))) {
        writeFileSync(join(pkgDir, "path.txt"), "electron.exe");
      }
    }
    return electronBinaryOnDisk(pkgDir) !== null;
  } catch {
    return false;
  }
}

function resolveBundledApp(): BundledApp {
  const here = dirname(fileURLToPath(import.meta.url));
  const appMain = join(here, "..", "app", "main", "index.cjs");
  if (!existsSync(appMain)) return { appMain: null }; // source/dev — no sibling app/
  // Never require("electron") here: since Electron 44 that downloads a missing binary and announces
  // it on stdout, corrupting the JSON this command prints. Probe the disk instead; a missing binary
  // is downloaded by autoInstallElectron, with its output on stderr.
  const pkgDir = electronPkgDir(import.meta.url);
  const onDisk = pkgDir ? resolveElectronBinary(pkgDir) : null;
  if (onDisk) return { electron: onDisk, appMain };
  return { appMain, error: pkgDir ? "Electron's binary isn't downloaded yet, or its download was blocked (proxy/AV)" : "the electron package isn't installed" };
}

function spawnApp(file: string): number | null {
  // Never hand the editor ELECTRON_RUN_AS_NODE: the desktop app runs this CLI with it set (so its own
  // Electron binary acts as Node), and an editor inheriting it starts as plain Node and exits at once
  // — no window. That is exactly the path the app's Restart takes (launch-editor, below).
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env;
  // INPLAN_NODE: the real Node that runs this CLI, so the editor's Restart can re-run the CLI without
  // relying on `node` being on a GUI-launched app's PATH (Electron itself can't be that Node).
  const env = { ...inherited, INPLAN_CLI: process.argv[1] ?? "", ...(process.versions.electron ? {} : { INPLAN_NODE: process.execPath }) };
  // Prefer an explicit override (dev: points at electron-vite or a chosen Electron).
  const override = process.env.INPLAN_APP_CMD;
  if (override) {
    const child = spawn(override, [file], { detached: true, stdio: "ignore", shell: true, env });
    child.unref();
    return child.pid ?? null;
  }
  // Otherwise launch the editor bundled in the published package via its electron dependency.
  const bundled = resolveBundledApp();
  if ("electron" in bundled) {
    // Pass our own entry path so the editor can shell back to the CLI for the cloud
    // actions (whoami / upload / logout / token) it surfaces in the profile menu.
    const child = spawn(bundled.electron, [bundled.appMain, file], { detached: true, stdio: "ignore", env });
    child.unref();
    return child.pid ?? null;
  }
  // App present but its Electron runtime is missing (the download was blocked). Try electron's own
  // installer once via a mirror, then re-resolve — turning the manual "set ELECTRON_MIRROR + rebuild"
  // fix into an automatic one. Any failure falls through to the headless guidance below.
  if (bundled.appMain !== null && "error" in bundled && autoInstallElectron(import.meta.url)) {
    const retry = resolveBundledApp();
    if ("electron" in retry) {
      const child = spawn(retry.electron, [retry.appMain, file], { detached: true, stdio: "ignore", env });
      child.unref();
      return child.pid ?? null;
    }
  }
  // No editor — surface WHY (not just "no editor"), so the failure is actionable. Also report it
  // (opt-in, anonymous): the app never starts here, so this is the only place the launch failure
  // is observable — a high-value install-health signal (proxy/AV blocking the Electron download).
  const telemetryOn = readGlobalSettings().telemetry === true;
  if (bundled.appMain === null) {
    trackCli("editor_launch_failed", telemetryOn, { reason: "no_bundled_editor" });
    process.stderr.write("[inplan] no bundled editor (running from source?) — set INPLAN_APP_CMD to your editor; running headless\n");
  } else {
    trackCli("editor_launch_failed", telemetryOn, { reason: "electron_unavailable" });
    // The literal install dir (not a shell expansion like $(npm root -g), which doesn't
    // exist on Windows cmd) so the fix command is copy-pasteable on any OS.
    const root = resolve(dirname(bundled.appMain), "..", "..");
    process.stderr.write(
      `[inplan] the bundled editor's Electron runtime is unavailable: ${bundled.error}\n` +
        `  → re-download the binary:  npm rebuild electron --prefix "${root}"\n` +
        `     If a proxy/firewall blocks the download, set a mirror first, e.g.\n` +
        `       ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/   (macOS/Linux)\n` +
        `       set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/   (Windows cmd)\n` +
        `     Or point INPLAN_APP_CMD at an Electron that launches the app, e.g.\n` +
        `       INPLAN_APP_CMD="electron '${bundled.appMain}'"\n` +
        `  Running headless for now.\n`,
    );
  }
  return null;
}

/** What a stored text becomes after stamping, without the report — for comparing, not repairing. */
function stampQuietly(text: string): string {
  const doc = parse(text);
  const { comments } = stampImpossibleDates(doc.comments);
  return serialize({ ...doc, comments });
}

/** Apply {@link stampImpossibleDates} to a serialized document, preserving it byte-for-byte when
 *  nothing needed repair (so an untouched file never looks like an edit). Reports on stderr: a
 *  silent rewrite of someone's timestamp would be worse than the bug it fixes. */
function stampAgentDates(text: string): string {
  const doc = parse(text);
  const { comments, repaired } = stampImpossibleDates(doc.comments);
  if (repaired.length === 0) return text;
  process.stderr.write(
    `inplan: ${repaired.length} comment date(s) were absent or in the future and have been stamped from this machine's clock (${repaired.join(", ")}) — ` +
      "a date in the future sorts a reply after the replies that answered it.\n",
  );
  return serialize({ ...doc, comments });
}

/** The doc's current collaboration mode from the protocol history. The CLI is mode-agnostic: it
 *  reads the gate policy (wake/lock) the editor recorded into the latest mode_changed, never a
 *  specific mode by name. Defaults to the turn-taking policy (the open-core built-in). */
function modeFrom(entries: LogEntry[]): { cadence: string; wake: "turn-end" | "any-action"; locksEditor: boolean } {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === LogEventType.ModeChanged) {
      const p = entries[i]!.payload as { cadence?: string; wake?: string; locksEditor?: boolean } | undefined;
      const wake = p?.wake === "any-action" ? "any-action" : "turn-end";
      return {
        cadence: typeof p?.cadence === "string" ? p.cadence : "turn",
        wake,
        // Fall back from the wake policy when an older event lacks locksEditor: turn-end locks.
        locksEditor: typeof p?.locksEditor === "boolean" ? p.locksEditor : wake === "turn-end",
      };
    }
  }
  return { cadence: "turn", wake: "turn-end", locksEditor: true };
}

/** Agent-change acceptance. Per-doc intent wins (#94): the LATEST protocol event that carries an
 *  acceptance — the editor's mode picker records it into `mode_changed`, the settings surface into
 *  `settings_changed` — decides, newest first regardless of type; only with no such event in the
 *  doc's history does the machine-global settings.json (default "review") apply. Previously the
 *  `mode_changed` payload's acceptance was dropped, so a doc the human set to review in the mode
 *  picker was silently bypassed by a machine-global "auto" (a direct canonical write, no review). */
export function acceptanceFrom(entries: LogEntry[]): "auto" | "review" {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== LogEventType.ModeChanged && e.type !== LogEventType.SettingsChanged) continue;
    const a = (e.payload as { acceptance?: unknown } | undefined)?.acceptance;
    if (a === "auto" || a === "review") return a; // events without a usable acceptance are skipped
  }
  return settingsFromEntries([]).acceptance === "auto" ? "auto" : "review"; // = the global file
}

/** The highest seq in the protocol history (0 if empty). */
function maxSeqFrom(entries: LogEntry[]): number {
  return entries.length ? entries[entries.length - 1]!.seq : 0;
}

/**
 * A document's control channel + store, plus storage-agnostic providers for the
 * protocol history and exit logging. The desktop edition backs this with sidecar
 * files; the cloud edition backs it with Supabase — `waitCycle` runs unchanged
 * over either, since it consumes only the {@link ControlChannel}/{@link DocumentStore}
 * interfaces.
 */
export interface WaitBackend {
  channel: ControlChannel;
  store: DocumentStore;
  /** Full protocol history, for deriving cadence/acceptance/settings/start cursor. */
  history(): Promise<LogEntry[]>;
  /** Record why a waiter exited (sidecar file on the desktop; no-op for cloud). */
  logExit(reason: string): void;
  /** Handle a `save_locally_requested` directive (cloud→local handoff). When set
   *  and that event wakes the wait, this runs instead of the normal status output
   *  and is responsible for emitting its own result — including the turn's landing
   *  signal, passed through `info`, so the handoff can't hide a parked proposal. */
  onSaveLocally?: (info: { proposal?: { state: "pending_review" | "park_failed"; id?: string; bytes: number; hash: string } }) => Promise<void>;
  /** The still-pending prior proposal's id, from LOCAL state only — read when a park fails, to
   *  name the proposal that remains live in the `park_failed` output. Must never touch the
   *  network: the park just failed, so a remote read here would stall the failure report on the
   *  very outage it is reporting. Unset (or undefined) simply omits the id. */
  localPendingProposalId?: () => string | undefined;
  /** Called when the gate refuses the edit on integrity. A backend whose document is a disposable
   *  COPY of a canonical held elsewhere (the live-collab working file) sets the refused text aside
   *  and refreshes the copy, so a stale or broken copy cannot block every later attach (#118); the
   *  returned fields join the integrity_error output. Unset for a file the human owns — that file
   *  IS the document and is never replaced. */
  onIntegrityRefused?: () => Promise<Record<string, unknown>>;
}

/** Local sidecar-file backend for a document on disk. */
function fsBackend(file: string): WaitBackend {
  const p = docPaths(file);
  mkdirSync(p.controlDir, { recursive: true });
  return {
    channel: new FsControlChannel(p),
    store: new FsDocumentStore(p),
    history: async () => readLog(p.logPath),
    logExit: (reason) => logWaitExit(p, reason),
  };
}

/** Record why a waiter exited (normal status / superseded / OS signal), for debugging
 *  the "waiter vanished" reports — a reaped process leaves a `signal:*` line here. */
function logWaitExit(p: DocPaths, reason: string): void {
  try {
    appendFileSync(p.waitDebugPath, `${new Date().toISOString()} pid=${process.pid} ${reason}\n`);
  } catch {
    /* best-effort */
  }
}

/**
 * Evaluate the agent's edit (gate), accept it as canonical, then block for user
 * actions. The cursor is self-managed: an explicit override, else the persisted
 * cursor, else "start from now" (current max). It is persisted on return so the
 * agent never hand-manages it and turns can't be skipped.
 */
/** Which of the three statuses this wait ended in, and why. Pure so the precedence is testable on
 *  its own — the interesting cases are combinations of signals, not whole wait cycles.
 *
 *  Precedence, strongest evidence first:
 *   1. A LOGGED close — the editor said it was leaving, and said why.
 *   2. A handoff — actionable entries mean the human did something the agent is waiting for. This
 *      outranks an unlogged disappearance: the human accepting a proposal and then closing the tab
 *      produced both at once, and letting the departure win reported `closed / crashed_or_killed`
 *      while the same payload carried `revision_accepted_all` + `comment_resolved` (#110). The
 *      agent acts on the handoff — and `editorGone` comes back with it, because the departure must
 *      not simply be dropped: a fresh `wait` starts with `sawEditorAlive` false, so an editor that
 *      is ALREADY gone never flips it and that wait would block rather than report the closure.
 *      Outranking the departure is right; forgetting it would strand the next turn.
 *   3. An unlogged disappearance — presence went away with no close logged, and stayed away long
 *      enough to be believed (see PRESENCE_GONE_GRACE_MS). `crashed_or_killed` claims only that:
 *      the editor vanished without saying goodbye. */
export function resolveWaitStatus(input: { closeReason: string | null; editorGone: boolean; hasActionable: boolean; locksEditor: boolean }): { status: string; reason?: string; editorGone?: true } {
  if (input.closeReason !== null) return { status: "closed", reason: input.closeReason };
  if (input.editorGone && !input.hasActionable) return { status: "closed", reason: "crashed_or_killed" };
  // A handoff won, but the editor really is gone — carry that fact out with the status.
  if (input.editorGone) return { status: input.locksEditor ? "your_turn" : "activity", editorGone: true };
  // A locking mode means the human's editor is locked waiting for the agent (your_turn);
  // a non-locking (live) mode means they keep editing (activity).
  return { status: input.locksEditor ? "your_turn" : "activity" };
}

/** The landing signal for a Review-mode park, carried on every terminal wait output (see #88). */
type ProposalOut = { proposal?: { state: "pending_review" | "park_failed"; id?: string; bytes: number; hash: string } };

export async function waitCycle(
  backend: WaitBackend,
  explicitCursor: number | null,
  confirmed: Set<string>,
  model?: string,
  gate: PluginGate | null = null,
  opts: { liveFill?: boolean; handoff?: boolean } = {},
): Promise<WaitOutcome> {
  const { channel, store } = backend;
  const history = await backend.history();

  // Cursor: explicit override, else the persisted cursor, else "start from now".
  // getCursor() returns 0 when unset, so `|| maxSeqFrom` means begin at the latest seq.
  const cursor = explicitCursor ?? ((await channel.getCursor()) || maxSeqFrom(history));

  // Repair comment dates that cannot be true BEFORE anything reads this text. `date` is whatever
  // the author wrote, and agents hand-write it on cloud docs because `inplan comment` refuses them
  // — round-hour guesses in the future are the result. orderComments sorts by (date, id) at every
  // projection, so one fabricated future date strands that reply at the end of its thread forever,
  // after the replies that answered it. Stamping here means the stored value is already sane; the
  // repair cannot live in orderComments, which has to stay byte-identical across peers.
  const rawDoc = await store.loadDoc();
  const current = stampAgentDates(rawDoc);

  // The gate's canonical base: the plugin's projection when an entitled plugin is active (the editor
  // published a session for this doc — the plugin owns it, so we apply through it, never writing the
  // .md). A plugin read failure (editor closed / unreachable) falls back to the file model. Without
  // a plugin it's the persisted canonical (seeded from the file on first run).
  const resolveCanonical = async (text: string): Promise<{ canonicalText: string; usePlugin: boolean; gateFailed?: true }> => {
    if (gate) {
      try {
        return { canonicalText: await gate.readCanonical(), usePlugin: true };
      } catch {
        // `?? text` makes the agent's OWN text the base when nothing was ever persisted locally
        // (the plugin path never seeds a local canonical) — "no change", which is the right answer
        // for a turn that must emit a status regardless, and the wrong one for a live fill that can
        // simply try again. gateFailed lets the live path tell those two apart.
        return { canonicalText: (await store.getCanonical()) ?? text, usePlugin: false, gateFailed: true };
      }
    }
    const persisted = await store.getCanonical();
    if (persisted !== null) return { canonicalText: persisted, usePlugin: false };
    await store.setCanonical(text); // first run on this doc: seed the base from the file
    return { canonicalText: text, usePlugin: false };
  };
  const { canonicalText, usePlugin } = await resolveCanonical(current);

  // The repair must LAND, or every wait re-repairs against a fresh now — a phantom agent edit
  // per turn and an ever-drifting canonical, on the incident's own document class (local files).
  // On the file model the stamped text is persisted to the working file quietly, with NO
  // document_edited event: the agent did not edit anything, and the editor's own file watch
  // shows the change. The canonical advances only when stamping it reproduces the file exactly —
  // any other difference is real work this turn still has to evaluate. Through a live plugin the
  // .md is the plugin's projection and is never written; the shared document's dates are
  // repaired at its own write boundary (the renderer clamps display order meanwhile).
  if (current !== rawDoc && !usePlugin) {
    await store.saveDoc(current);
    const persistedBase = await store.getCanonical();
    if (persistedBase !== null && stampQuietly(persistedBase) === current) await store.setCanonical(current);
  }

  const ev = evaluateAgentEdit(canonicalText, current, confirmed);
  if (ev.unconfirmed.length > 0) {
    output({
      status: "confirm_required",
      message: "Edit removes anchored comment(s). Re-run wait with --confirmed-comment-deletion=<ids> to proceed.",
      lost: ev.unconfirmed.map((c) => ({ id: c.id, text: c.text, author: c.author })),
    });
    exitAfterFlush(3);
    return "exiting";
  }
  if (!ev.integrityOk) {
    const recovery = backend.onIntegrityRefused ? await backend.onIntegrityRefused().catch(() => ({})) : {};
    output({ status: "integrity_error", errors: ev.integrityErrors, ...recovery });
    exitAfterFlush(2);
    return "exiting";
  }
  // In Review mode an agent **body** change is quarantined as a proposal rather
  // than applied: the working file + canonical stay put, the agent's version is
  // parked in `.proposed.md`, and `agent_revision_proposed` is logged. The human
  // accepts/rejects in the editor (which then writes canonical). This makes the
  // file the source of truth WITHOUT auto-applying — killing the app before a
  // decision leaves the proposal pending, never silently accepted.
  // An EMPTY base is the one thing that waives review — there is nothing of the human's to
  // overwrite. On the plugin path that base is whatever an opaque hub read returned, and a document
  // whose shared state has not loaded yet reads empty too, so the waiver could push a body revision
  // into a document that was never empty.
  //
  // But refusing the waiver on every empty hub read would cost plugin users the thing this whole
  // change is for — the first fill of a genuinely new document landing where the human can see it.
  // So it takes EVIDENCE, not suspicion: only when we locally remember the document having content
  // is an empty hub read treated as a doc that hasn't loaded. No local memory, or a local memory
  // that is also empty, and the empty base is taken at its word.
  const suspectEmptyBase = async (viaPlugin: boolean, base: string): Promise<boolean> => {
    if (!viaPlugin || !emptyBody(base)) return false;
    const remembered = await store.getCanonical().catch(() => null);
    return remembered !== null && !emptyBody(remembered);
  };
  const quarantine = (await suspectEmptyBase(usePlugin, canonicalText)) || shouldQuarantine(acceptanceFrom(history), canonicalText, current);
  // `usePlugin ? gate : null` — only route through the plugin when its read succeeded.
  const applied = await applyGatedEdit(store, channel, ev, { current, canonicalText, quarantine, gate: usePlugin ? gate : null });
  // A parked proposal must be unmistakable in the moment (#88): the canonical is unchanged BY
  // DESIGN, and an agent that reads silence as loss may destroy its own work. Say so on stderr
  // now, and carry the fact in the wait output below (the durable record is the gate path's job).
  //
  // Shared with the live-fill watcher below, which runs the SAME pipeline for an edit that lands
  // mid-wait: a park is a park whether the agent wrote the file before the turn or during it, and
  // the agent must hear about it the same way either way.
  const UNANNOUNCED =
    "inplan: your edit WAS applied, but its notification event could not be logged (the control log is write-degraded) — the human's editor may not show it until they reload. The document itself is fine.\n";
  const reportApplied = (a: Awaited<ReturnType<typeof applyGatedEdit>>, text: string): ProposalOut => {
    // A landing nobody could announce: the canonical moved, the editor is driven by the log, so
    // without this line neither party learns that the two have diverged.
    if (!a.proposed && a.eventLogged === false) process.stderr.write(UNANNOUNCED);
    if (a.proposed) {
      // One coherent line per outcome — the with-event and without-event messages must not
      // contradict each other about whether agent_revision_proposed was logged.
      process.stderr.write(
        a.eventLogged === false
          ? "inplan: review mode — your edit was parked as a proposal, but its notification event could NOT be logged: the proposal is safely stored, and the human's editor may not show it until they reload. Not a sync failure.\n"
          : "inplan: review mode — your edit was parked as a proposal (agent_revision_proposed); the canonical body is unchanged until the human accepts. This is normal, not a sync failure.\n",
      );
    }
    if (a.parkFailed) {
      process.stderr.write("inplan: pushing your edit as a review proposal FAILED — the edit is kept in the working copy and will be re-pushed on the next run.\n");
    }
    // Rides every terminal output below, so the agent sees the park no matter how the wait ends —
    // including wait_failed and superseded, where mistaking a parked edit for a failed sync is
    // exactly the misread this field exists to prevent. A FAILED park is machine-readable too
    // (state "park_failed"): an agent parsing only the JSON must never read a failed push as a
    // no-change turn — stderr alone is not a signal contract. The id makes the later audit a
    // lookup (getProposal / the .proposed.json record share it); a failed park has no confirmed
    // identity of its own, so it carries the STILL-PENDING prior proposal's id when one exists
    // (the failed re-push left that proposal live) and omits the field otherwise. The id comes
    // from LOCAL state only (backend.localPendingProposalId) — never a remote read, which would
    // stall the park_failed report on the very outage it is reporting.
    const parkFailedId = a.parkFailed ? backend.localPendingProposalId?.() : undefined;
    return a.proposed
      ? { proposal: { state: "pending_review", ...(a.proposalId ? { id: a.proposalId } : {}), bytes: utf8Bytes(text), hash: hashBody(text) } }
      : a.parkFailed
        ? { proposal: { state: "park_failed", ...(parkFailedId ? { id: parkFailedId } : {}), bytes: utf8Bytes(text), hash: hashBody(text) } }
        : {};
  };
  // `let`: a mid-wait fill can park a proposal of its own, and the status this wait finally prints
  // has to carry THAT park, not the (absent) one from the turn's opening evaluation.
  let proposalOut = reportApplied(applied, current);

  // Signal the agent has (re)engaged this round so the editor can clear its
  // "Agent is thinking…" indicator even when the agent made no body change. Guarded: with the
  // control log write-degraded (the same outage that just swallowed a park event), an unguarded
  // append here crashed the whole wait with NO status — the one exit that must never happen once
  // proposalOut is carrying the landing signal. The wait itself may still work (reads can be
  // healthy while writes fail), and if it doesn't, wait_failed reports with proposalOut attached.
  let turnMarker: LogEntry | null = null;
  try {
    turnMarker = await channel.append({ actor: "agent", type: LogEventType.AgentRevised });
  } catch {
    process.stderr.write("inplan: could not log the turn marker (control log write failed) — the editor may keep showing 'Agent is thinking' until it reloads.\n");
  }

  // ── Handoff: end the agent's turn here instead of blocking for the human's. ──────────────────
  //
  // For hosts whose agent turns are bounded (a hosted chat whose sandbox lives for one turn, a CI
  // job): the agent cannot sit in a wait for as long as the human takes, so the HOST watches the
  // control log and starts the agent's next turn when the human finishes theirs. Everything above
  // — the gate, the park, the turn marker — ran exactly as for a blocking wait, so the human's
  // editor sees the same events either way.
  //
  // The cursor moves to the turn marker: whatever the human logged before it is the turn the agent
  // just answered (the host handed it over), so a later blocking `wait` must not report it again.
  // No lock is claimed — this process never waits, so it has nothing to supersede or step down
  // from. A failed marker append leaves the cursor where it was, which re-reports rather than
  // skips: the safe direction when the log is write-degraded.
  if (opts.handoff) {
    if (turnMarker) {
      try {
        await channel.setCursor(turnMarker.seq);
      } catch {
        process.stderr.write("inplan: could not persist the wait cursor — the next wait may report entries this turn already answered.\n");
      }
    }
    backend.logExit("status:handed_off");
    output({
      status: "handed_off",
      mode: modeFrom(history).cadence,
      humanLocked: false,
      settings: settingsFromEntries(history),
      agentAuthor: agentAuthorFor(model),
      ...proposalOut,
      cursor: turnMarker ? turnMarker.seq : cursor,
      closed: false,
    });
    return "ok";
  }

  // ── Everything below only READS, WAITS, and REPORTS. ──────────────────────────────────────────
  //
  // The turn processing above ran exactly once; the wait below may cycle through any number of
  // editor reloads without coming back up here. A reopen-resume is a `continue`, not a recursive
  // call — and that STRUCTURE, not a guard, is what enforces the reopen invariants that were being
  // patched one review round at a time:
  //   • a resume cannot re-run the edit pipeline. Under recursion every reload re-appended
  //     agent_revised, and on the PLUGIN path — where quarantine does not revert the working copy
  //     to canonical — a pending Review proposal was re-parked and agent_revision_proposed
  //     re-appended, duplicating agent events the editor renders;
  //   • a resume cannot re-claim or re-mint the lock, so a stale waiter returning from a grace can
  //     only DISCOVER it lost — waitForActions polls isSuperseded(lockToken) every tick — never
  //     overwrite the newer waiter's token, and it mutates nothing on the way to finding out;
  //   • the signal handlers are registered once, so repeated reloads cannot leak listeners.

  // Single-waiter lock: claim the doc so any older waiter steps down (no racing double-waiters).
  // Last writer wins — any older waiter sees the token change and steps down. Log the exit reason —
  // including OS signals — so a reaped waiter is diagnosable instead of "vanishing" silently.
  const lockToken = `${process.pid}-${Date.now()}`;
  try {
    await channel.claimLock(lockToken);
  } catch (e) {
    // A write-dead control backend must not crash the wait into a no-status exit — the landing
    // signal above (proposalOut) is promised on every terminal output, this one included.
    backend.logExit("claim_lock_failed");
    process.stderr.write(`inplan: could not claim the wait lock (${String(e)}).\n  If your session expired, run \`inplan login\` and re-attach.\n`);
    output({ status: "wait_failed", message: `could not claim the wait lock: ${String(e)}`, ...proposalOut });
    exitAfterFlush(EXIT_WAIT_FAILED);
    return "exiting";
  }
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
    process.on(sig, () => {
      backend.logExit(`signal:${sig}`);
      process.exit(0);
    });
  }

  const debounceMs = Number(process.env.INPLAN_DEBOUNCE_MS ?? 3000);
  const pollMs = Number(process.env.INPLAN_POLL_MS ?? 200);
  // Test knob, same family as the two above: how long a continuous poll-failure streak runs
  // before the wait gives up (waitForActions' errorGraceMs; default 5 min in wait.ts). Validated:
  // a NaN or negative value would make the grace comparison never fire and the wait poll forever,
  // so anything unparseable falls back to the default instead of being passed through.
  const errorGraceParsed = Number(process.env.INPLAN_ERROR_GRACE_MS);
  const errorGraceMs = process.env.INPLAN_ERROR_GRACE_MS && Number.isFinite(errorGraceParsed) && errorGraceParsed >= 0 ? errorGraceParsed : undefined;

  // ── Live fill: the agent's edits DURING the wait ──────────────────────────────────────────────
  //
  // The turn pipeline above runs once, at the top of the wait. In the documented open-then-fill
  // flow that is BEFORE the agent has written anything: `inplan open <new path>` creates an empty
  // doc, launches the editor and blocks here, and the agent fills the file in afterwards. The
  // editor is driven by the control log (Session.watch — deliberately not a raw file watch, so it
  // never adopts a body write before the gate has decided), so with nothing gated there is nothing
  // logged, and the human sits in front of the empty document the editor was launched on while the
  // agent waits for a human action that has no reason to come.
  //
  // So keep gating while we wait — but only as far as LANDING an edit. A park is a write of its
  // own: it reverts the working copy to the base. At a turn boundary that is safe, because the
  // agent has stopped editing and will re-read before it writes again. Mid-turn it is not: the
  // agent is still working, and its tools read-modify-write the file (`inplan comment` is a
  // readFileSync/writeFileSync pair), so it would compose its next write from a file we reverted
  // under it — losing its own body revision, and then LANDING that comment-only write, which
  // withdraws the parked proposal. The revision would exist nowhere: not on disk, not as a
  // proposal, never seen by the human.
  //
  // So an edit that would be quarantined is DEFERRED, not parked: it stays in the working copy
  // exactly as the agent wrote it, and the next `wait` — by which time the turn has ended and the
  // agent has stopped — parks it the way it always did. Nothing regresses relative to not having
  // this watcher at all; what we add is the edits that can land, which is every first fill of an
  // empty document and every comment the agent writes while the human is reading.
  //
  // Two states count as "already gated", and a read matching EITHER is not a new agent edit:
  //  • gatedText — the text the pipeline last evaluated (landed, deferred or declined);
  //  • gatedDisk — what that decision was expected to leave on disk. The TURN's park reverts the
  //    working copy to the base, which is the gate's own write, not an edit; and when that revert
  //    fails (applyGatedEdit swallows it, by design) the file still holds gatedText, which is also
  //    already gated — so neither outcome is re-gated on a loop.
  // Neither is ever adopted from a post-apply re-read: that would silently swallow a write another
  // process slipped in after the decision, leaving text no one evaluated skipped for the whole wait.
  let gatedText = current;
  // What the TURN left on disk: canonical if it parked and reverted; the ACCEPTED text if it landed
  // confirmed comment deletions (applyGatedEdit writes `ev.acceptedText`, the orphaned comment
  // objects dropped — not what the agent wrote); else what the agent wrote. Getting this wrong only
  // costs a wasted pipeline pass over the gate's own write, but it is the same mistake the live
  // path's own markGated exists to avoid.
  let gatedDisk = applied.proposed && !usePlugin ? canonicalText : ev.removedIds.length > 0 && !usePlugin ? ev.acceptedText : current;
  let settling: string | null = null; // a changed read awaiting a second, identical one
  // The last decline said, not a bare "have we spoken yet": a boolean latch kept the FIRST reason
  // and swallowed every later one, so an agent told its revision was safely held then corrupted the
  // comment block and heard nothing — the exact silence the parse guard below exists to end.
  let lastDecline: string | null = null;
  // A store that rejects an apply may take the same edit a moment later, so a failure never gates
  // the text — it just spaces out the retries, rather than hammering a store that is evidently
  // struggling once per poll.
  let applyFailures = 0;
  let retryNotBefore = 0;
  /** Mark `text` as gated and move on. `disk` is what the decision left on disk (the same text
   *  whenever we wrote nothing). */
  const markGated = (text: string, disk = text): void => {
    gatedText = text;
    gatedDisk = disk;
  };
  const liveFill = onceAtATime(async (): Promise<void> => {
    let text: string;
    try {
      text = await store.loadDoc();
    } catch {
      return; // mid-write or transiently unreadable — the next tick re-reads
    }
    if (text === gatedText || text === gatedDisk) {
      settling = null;
      return;
    }
    if (Date.now() < retryNotBefore) return; // backing off after a failed apply
    // Never gate a half-written file: a write we catch between truncate and flush would be landed
    // as a truncated document. Two identical reads a poll apart means it settled.
    if (settling !== text) {
      settling = text;
      return;
    }
    settling = null;
    // Read the base only AFTER the settle, never from the same instant as the file read. The
    // editor's own save writes the file and then the canonical, and sampling between those two
    // writes would read the HUMAN's save as an agent edit. A poll's worth of delay puts that
    // microsecond window firmly in the past.
    const { canonicalText: base, usePlugin: viaPlugin, gateFailed } = await resolveCanonical(text);
    // The plugin's projection IS the base on that path, so a hub blip leaves us with no base to
    // judge against. A turn has to emit a status and takes the local fallback; a live fill can just
    // try again — and must NOT mark the text gated, or a momentary outage would hide the agent's
    // edit for the rest of the wait, long after the hub came back.
    if (gateFailed) return;
    let liveEv: ReturnType<typeof evaluateAgentEdit>;
    try {
      liveEv = evaluateAgentEdit(base, text, confirmed);
    } catch (e) {
      // `parse` THROWS on a comment block that isn't valid JSON (an unterminated block, a half-
      // written array), so a malformed document never reaches the integrity branch below. Without
      // this, onPoll's catch swallowed it and the agent got no signal at all for the whole wait.
      declined(`inplan: your edit's comment block could not be parsed, so it was NOT applied (${(e as Error).message}) — fix the document; the next wait reports it.\n`, text);
      return;
    }
    // An edit needing the AGENT's decision — unconfirmed comment deletions, a broken comment block —
    // is reported as a status with a non-zero exit, and this wait is holding the human's turn: it
    // cannot report one without ending their turn for them. Leave the file untouched; the agent's
    // next `wait` evaluates the same text and reports it properly.
    if (liveEv.unconfirmed.length > 0 || !liveEv.integrityOk) {
      declined(
        liveEv.unconfirmed.length > 0
          ? "inplan: your edit removes anchored comment(s), so it was NOT applied while the human's turn is open — re-run wait with --confirmed-comment-deletion=<ids>.\n"
          : "inplan: your edit breaks the comment grammar, so it was NOT applied — fix the document; the next wait reports the errors.\n",
        text,
      );
      return;
    }
    // A confirmed comment deletion is the ONE landing that writes the working FILE (applyGatedEdit
    // persists `ev.acceptedText` over it, the orphaned comment objects dropped). Everything else
    // the live path can land touches only the canonical. That file write is also the one thing
    // here that can destroy the human's work: the re-read below narrows the window between
    // deciding and writing, but a window it remains, and a save that lands inside it is simply
    // overwritten. So the live path does not take that branch at all — it defers, like any other
    // edit it will not apply, and the turn boundary (where the agent has stopped and the human is
    // not mid-save) handles it as it always did. With this, nothing the live path does writes the
    // working copy, so there is no window left to lose a save in.
    if (liveEv.removedIds.length > 0) {
      declined(
        "inplan: your edit removes anchored comment(s) you confirmed, so it was NOT applied mid-turn — it stays in the working copy, and the next wait applies it.\n",
        text,
      );
      return;
    }
    // A body change that review mode would park: defer it to the turn boundary (see above). The
    // working copy keeps the agent's text — this path writes NOTHING — so the agent's next edit
    // builds on its own work, and the next `wait` parks the result for the human.
    if ((await suspectEmptyBase(viaPlugin, base)) || shouldQuarantine(acceptanceFrom(await backend.history()), base, text)) {
      declined(
        "inplan: your body revision is held for review, so it was NOT applied — it stays in the working copy exactly as you wrote it, and the NEXT `wait` you run (after this turn ends) proposes it to the human. Not a sync failure.\n",
        text,
      );
      return;
    }
    lastDecline = null; // a clean edit ends the run; the same reason may be worth saying again later
    // Last check before we write: a newer waiter may have claimed the doc since the settle, and a
    // stale waiter that advanced the canonical after stepping down would be writing to a document
    // it no longer speaks for. Lock unreadable ⇒ assume it is still ours — the wait's own poll
    // steps down on the next tick either way.
    //
    // NOT atomic with the write, and it cannot be here: the wait-lock lives on the ControlChannel
    // and the write goes through the DocumentStore, so a claim can still land in between. The
    // residual window is convergent rather than conflicting: landing is idempotent (the same text
    // over the same canonical), and it is the same decision the new waiter reaches from the same
    // working copy.
    try {
      if (await channel.isSuperseded(lockToken)) return;
    } catch {
      /* unknown — proceed, exactly as the wait's own supersede probe does */
    }
    // Everything between the settle and here is awaits — the base read, the history read, the lock
    // probe — and the human can save in any of them. Our evaluation would then be of a document
    // that is no longer on disk, and applying it writes a snapshot older than their save: the
    // confirmed-deletion path writes the FILE, so it would overwrite their text outright. Re-read
    // last thing; a change means the next poll settles on what is actually there.
    try {
      if ((await store.loadDoc()) !== text) return;
    } catch {
      return;
    }
    let liveApplied: Awaited<ReturnType<typeof applyGatedEdit>>;
    try {
      // `onlyIfUnmoved`: this decision was made against a snapshot while the human may be saving,
      // so the write re-checks the document first and skips if it moved. The turn path never asks
      // for it — there the human has handed the turn over and is not writing.
      liveApplied = await applyGatedEdit(store, channel, liveEv, { current: text, canonicalText: base, quarantine: false, gate: viaPlugin ? gate : null, onlyIfUnmoved: true });
    } catch (e) {
      // The hook's rejection is DISCARDED by the poll that calls it — by design, so a hook can
      // never kill a wait — which means anything thrown here is silence unless we say it. The
      // working copy still holds the edit either way; the agent's next `wait` evaluates it afresh.
      // NOT `declined`: gating this text would leave the human looking at the document the editor
      // was launched on for the rest of the wait — the very failure this watcher exists to end —
      // even once the store recovers. Say it once, back off, and come back to it.
      applyFailures += 1;
      retryNotBefore = Date.now() + Math.min(30_000, 500 * 2 ** (applyFailures - 1));
      sayOnce(`inplan: your edit could not be applied (${(e as Error).message}) — it stays in the working copy and will be retried.\n`);
      return;
    }
    applyFailures = 0;
    retryNotBefore = 0;
    if (liveApplied.stale) return; // the document moved under us; the next poll settles on what is there now
    if (liveApplied.eventLogged === false) process.stderr.write(UNANNOUNCED);
    // The landing signal (#88) belongs to the proposal the TURN parked, and a live fill never parks
    // one of its own — so the ONLY thing that may change it here is a retraction. applyGatedEdit
    // reports that explicitly rather than us inferring it from "something landed": a comment-only
    // landing now leaves the parked revision standing, and clearing the signal for it would tell
    // the agent its work was gone while the human still has it in review.
    if (liveApplied.withdrew) proposalOut = {};
    markGated(text); // the live path writes no file, so the disk still holds exactly what we read
  });
  /** Say why an edit was not applied — once per REASON, so a repeated decline is quiet but a new
   *  one is never swallowed. */
  function sayOnce(message: string): void {
    if (lastDecline === message) return;
    lastDecline = message;
    process.stderr.write(message);
  }
  /** A decision NOT to apply this text: say why, and mark it gated so the agent's next write (the
   *  fix, or the next revision) is evaluated afresh rather than re-reported every poll. Nothing was
   *  written, so the working copy still holds `text`. Only for decisions that re-reading cannot
   *  change — a FAILURE must stay eligible for a retry instead (see the apply's catch). */
  function declined(message: string, text: string): void {
    sayOnce(message);
    markGated(text);
  }

  let waitCursor = cursor;
  let historyForMode = history;
  for (;;) {
    // Mode-aware wake from the recorded policy: a turn-end mode wakes only on turn-end /
    // session-close; an any-action mode wakes on any user action. Re-derived each iteration
    // (history is re-read on resume), so a mode switched just before the reload is honoured.
    const mode = modeFrom(historyForMode);
    const isActionable = wakePredicate(mode.wake);
    const result = await waitForActions({
      channel,
      cursor: waitCursor,
      debounceMs,
      pollMs,
      isActionable,
      token: lockToken,
      ...(errorGraceMs !== undefined ? { errorGraceMs } : {}),
      ...(opts.liveFill ? { onPoll: liveFill } : {}),
    });

    // The wait gave up after a streak of failed polls — an expired session is the common cause.
    // Report it as a status the agent can act on and exit non-zero. It used to reach here as an
    // unhandled rejection that killed the process mid-poll: a stack trace on stderr, nothing on stdout.
    if (result.failed) {
      backend.logExit("poll_failed");
      process.stderr.write(`inplan: lost contact with the document (${result.failed.message}).\n  If your session expired, run \`inplan login\` and re-attach.\n`);
      output({ status: "wait_failed", message: result.failed.message, ...proposalOut });
      exitAfterFlush(EXIT_WAIT_FAILED);
      return "exiting";
    }

    // Superseded: a newer waiter owns the doc now. Step down quietly without
    // advancing the cursor (the live waiter handles it).
    if (result.superseded) {
      backend.logExit("superseded");
      output({ status: "superseded", ...proposalOut });
      return "ok";
    }

    // Cloud→local handoff: a human on the web asked us to bring the doc back to disk.
    // The backend's handler downloads + relocates + flips status and emits its own
    // result, so we hand off instead of printing the normal turn status. Do this BEFORE advancing
    // the cursor: if the handler throws (e.g. the gate path's hub read fails), the
    // SaveLocallyRequested event stays unconsumed so the next run retries — otherwise the handoff
    // would be lost. On success the doc becomes local, so the cloud cursor is moot.
    if (backend.onSaveLocally && result.entries.some((e) => e.type === LogEventType.SaveLocallyRequested)) {
      backend.logExit("save_locally");
      await backend.onSaveLocally(proposalOut);
      return "ok";
    }

    await channel.setCursor(result.cursor); // advance the persisted cursor so the next call continues here

    // In-window navigation: the editor followed a link to a sibling doc and parked a
    // `navigated_to {path}`. Step down here and report the new path so the agent loop
    // re-attaches there (`wait <path>`), following the human across docs.
    const navEntry = result.entries.find((e) => e.type === LogEventType.NavigatedTo);
    if (navEntry) {
      const path = (navEntry.payload as { path?: string } | undefined)?.path;
      backend.logExit("navigated");
      output({ status: "navigated", ...(path ? { path } : {}), ...proposalOut, cursor: result.cursor, closed: false });
      return "ok";
    }

    // The editor logs WHY it closed (completed / window_closed); a crash logs nothing. The LAST
    // close is the terminal one: a batch may hold window_closed (a reload) followed by completed
    // (the human came back and did the build handoff) — grace must key on the final word, not
    // delay an explicit handoff by three minutes.
    const closeEntry = [...result.entries].reverse().find((e) => e.type === LogEventType.SessionClosed);
    // A `window_closed` is routinely just a page RELOAD — the web editor tears down (logging the
    // close) and is back seconds later — or a stray second surface (an old desktop window) closing
    // while the live session goes on. Exiting on that signal alone strands the returning human
    // with no agent attached, and nothing restarts the wait. So: linger, and if the human shows
    // signs of being back within the grace (a new user action, or the editor presence heartbeat
    // returning), loop back to waiting as if the close never happened. An explicit `completed`
    // (the build handoff) still ends the session immediately, and a NEWER waiter supersedes this
    // one mid-grace exactly as it would mid-wait.
    if (closeEntry && ((closeEntry.payload as { reason?: string } | undefined)?.reason ?? "completed") === "window_closed") {
      // The editor may already be demonstrably back: a debounced batch can carry the close AND the
      // user actions that followed it. Waiting out the grace in that case reports a live editor as
      // closed minutes later, on evidence we are holding. Resume from the CLOSE, not from
      // `result.cursor` — the cursor is this batch's max seq, so the very actions that proved the
      // editor is back sit at or below it and would be skipped, silently dropping the user's work.
      if (result.entries.some((e) => e.seq > closeEntry.seq && e.actor === "user" && e.type !== LogEventType.SessionClosed)) {
        process.stderr.write("inplan: the editor closed and is already active again — resuming the wait.\n");
        waitCursor = closeEntry.seq;
        historyForMode = await backend.history();
        continue;
      }
      process.stderr.write("inplan: the editor closed — often just a page reload. Watching for it to come back…\n");
      const reopen = await awaitReopen(channel, result.cursor, { token: lockToken });
      if (reopen.kind === "superseded") {
        backend.logExit("superseded");
        output({ status: "superseded", ...proposalOut });
        return "ok";
      }
      if (reopen.kind === "completed") {
        // An explicit build handoff arrived mid-grace: end now, with ITS reason, not window_closed.
        // Persist the GRACE read's cursor and report its entries — the cursor was advanced before
        // the grace began, so reporting the pre-grace one would leave the terminating SessionClosed
        // unrecorded and the next wait would re-read and re-report the completed session.
        await channel.setCursor(reopen.cursor);
        backend.logExit(reopen.reason);
        output({ status: "closed", reason: reopen.reason, ...proposalOut, cursor: reopen.cursor, closed: true, entries: [...result.entries, ...reopen.entries] });
        return "ok";
      }
      // A grace reopen deliberately resumes from the PRE-grace cursor: the user entries that proved
      // the return are then re-read by the next iteration and handled as the actionable wake they are.
      if (reopen.kind === "reopened") {
        process.stderr.write("inplan: the editor is back — resuming the wait.\n");
        waitCursor = result.cursor;
        historyForMode = await backend.history();
        continue;
      }
      process.stderr.write("inplan: the editor did not come back — treating the session as closed.\n");
    }

    // One status per situation:
    //   your_turn — Turn mode: human finished their turn and is LOCKED; revise, then
    //               call wait to hand control back.
    //   activity  — Instant mode: human is editing LIVE and is NOT blocked.
    //   closed    — the session ended; stop. `reason` says how: completed / window_closed
    //               / crashed_or_killed.
    const { status, reason, editorGone } = resolveWaitStatus({
      closeReason: closeEntry ? ((closeEntry.payload as { reason?: string } | undefined)?.reason ?? "completed") : null,
      editorGone: result.editorGone === true,
      hasActionable: result.entries.some(isActionable),
      locksEditor: mode.locksEditor,
    });
    backend.logExit(`status:${status}${reason ? `/${reason}` : ""}`);
    output({
      status,
      mode: mode.cadence,
      humanLocked: status === "your_turn",
      // Materialized current settings (global file + this session's settings_changed),
      // so the agent always has them without scanning the log history.
      settings: settingsFromEntries(historyForMode),
      // The canonical name the agent should author comments under (model-qualified
      // when --model was passed), so presence + authorship stay consistent.
      agentAuthor: agentAuthorFor(model),
      ...(reason ? { reason } : {}),
      // The human handed the turn back and THEN left. Surfaced because the handoff status
      // deliberately outranks the departure, and dropping the departure entirely would strand the
      // agent: a fresh `wait` starts with `sawEditorAlive` false, so an editor that is already gone
      // never flips it and that wait would block instead of reporting the closure. Act on the
      // handoff, then stop — do not wait again.
      ...(editorGone ? { editorGone: true } : {}),
      // The landing signal for a parked Review-mode edit (#88): pending_review means the push
      // REACHED the store and awaits the human — the canonical is unchanged by design. Absent
      // when the turn applied directly (or made no body change).
      ...proposalOut,
      cursor: result.cursor,
      closed: status === "closed",
      entries: result.entries,
    });
    return "ok";
  }
}

/**
 * Sign in to the cloud. Two paths:
 *  - Interactive (default): `inplan login` runs the cloud-rendezvous handoff (cliLogin.ts) —
 *    open /cli-auth?session=…#pub=…, the page seals the credentials to our ephemeral key and
 *    posts them to the session, we poll and decrypt. Non-interactive callers get a pending
 *    sidecar + EXIT_LOGIN_PENDING instead, and the next invocation resumes it.
 *  - Non-interactive: when `--url`/`--anon`/`--refresh` (or the matching env vars) are all
 *    supplied, store them directly — for scripts and the desktop app, which already hold a
 *    session. Flags win over env so a shell can pre-seed the deployment and pass only `--refresh`.
 *    The refresh token can come via `INPLAN_REFRESH_TOKEN` to keep it out of argv (where `ps`
 *    would expose it).
 */
async function doLogin(args: string[]): Promise<void> {
  // `--help` prints usage and exits BEFORE any rendezvous/sidecar work — asking how to sign in must
  // never mint a login session or touch the ~/.inplan lock.
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "inplan login — sign in to the cloud\n" +
        "  inplan login                                              browser rendezvous handoff (interactive)\n" +
        "  inplan login --url <URL> --anon <KEY> --refresh <TOKEN> [--email <EMAIL>]\n" +
        "                                                           store credentials directly (scripts / desktop)\n" +
        "  env equivalents: INPLAN_SUPABASE_URL, INPLAN_SUPABASE_ANON_KEY, INPLAN_REFRESH_TOKEN\n",
    );
    return;
  }
  const url = getFlag(args, "url") ?? process.env.INPLAN_SUPABASE_URL;
  const anonKey = getFlag(args, "anon") ?? process.env.INPLAN_SUPABASE_ANON_KEY;
  const refreshToken = getFlag(args, "refresh") ?? process.env.INPLAN_REFRESH_TOKEN;
  const email = getFlag(args, "email");

  if (url && anonKey && refreshToken) {
    // Non-interactive: all credentials supplied → store them as-is.
    saveAuth({ url, anonKey, refreshToken, ...(email ? { email } : {}) });
    // Capture the cloud account's identity locally so comments are authored as the
    // signed-in user (overrides any earlier git/manual profile on explicit login).
    await persistCloudIdentity();
    output({ status: "logged_in", url, ...(email ? { email } : {}) });
    return;
  }

  // Browser handoff (cloud rendezvous). No partial-credential mode: anything short of the full
  // non-interactive set above falls through here, which is the intended UX.
  //
  // Explicit opt-outs first — BEFORE resuming or minting any session: an unattended run must use
  // the non-interactive credential path above, never wait on a human (even on a stale sidecar),
  // and never leave a dangling rendezvous session nobody will complete.
  if (loginOptOut(args)) {
    process.stderr.write("inplan login: non-interactive environment — pass --url/--anon/--refresh (or the matching INPLAN_* env vars).\n");
    process.exit(1);
  }
  // Non-interactive callers (coding agents, pipes): resume a pending session a previous
  // invocation minted — the agent loop's second half — or mint one and exit pending.
  // A human at a TTY who set INPLAN_NO_BROWSER is still INTERACTIVE — they just don't want a
  // popup. Route them to the inline flow with the auto-open disabled (URL printed, poll inline)
  // instead of the agent's pending-exit, which would block on a stale sidecar or exit 7 with
  // nothing polling.
  const noBrowserHuman =
    !canInteractiveLogin(args) &&
    Boolean(process.env.INPLAN_NO_BROWSER) &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
    !process.env.CI &&
    !isKnownAgentEnv();
  if ((!canInteractiveLogin(args) && !noBrowserHuman) || isKnownAgentEnv()) {
    const pending = await loadPendingLogin();
    if (pending) {
      try {
        process.stderr.write(`inplan: waiting for the pending browser sign-in to finish…\n  ${pending.url}\n`);
        const auth = await pollLoginSession(pending, { onNudge: printLoginNudge });
        saveAuth(auth);
        await primeSessionOrFail();
        await persistCloudIdentity();
        output({ status: "logged_in", url: auth.url, ...(auth.email ? { email: auth.email } : {}) });
        return;
      } catch (e) {
        if (!(e instanceof LoginSessionExpiredError)) {
          process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
          process.exit(1);
        }
        /* expired → fall through to a fresh pending session */
      }
    }
    // Try the browser FIRST when this environment plausibly has an opener. Detection of a coding
    // agent decides where to fall BACK to, not whether to attempt a launch at all: plenty of agent
    // shells (this one included) can open a browser, and doing so saves the human two round-trips
    // of copy-pasting a URL. Two signals make the attempt verifiable: the opener reporting its own
    // failure (definite, caught in one poll) and the page's `opened` ack (the backstop, OPEN_ACK_MS).
    if (canAttemptBrowserLaunch()) {
      let minted: PendingLogin | undefined;
      try {
        minted = await createLoginSession();
        // Watch the launch, don't just fire it: the opener's own error/exit code is a definite "no
        // browser here", so the poll below can bail on that instead of inferring it from silence.
        const launch = new AbortController();
        // Abort the wait only on a CERTAIN failure — no opener process at all. An opener that ran and
        // exited non-zero is a hint, not a verdict (some sandboxed configs return non-zero having
        // launched anyway), and because the opener exits in milliseconds while the ack takes seconds
        // it would always win that race: acting on it would turn a working browser into an immediate
        // "did not open". Let the ack window arbitrate that case instead — that is what it is for.
        openInBrowser(minted.url, (kind) => {
          if (kind === "no-opener") launch.abort();
        });
        const auth = await pollLoginSession(minted, {
          openAckMs: OPEN_ACK_MS,
          launchSignal: launch.signal,
          onNudge: printLoginNudge,
        });
        saveAuth(auth);
        await primeSessionOrFail();
        await persistCloudIdentity();
        output({ status: "logged_in", url: auth.url, ...(auth.email ? { email: auth.email } : {}) });
        return;
      } catch (e) {
        // No ack: hand the SAME session to the human via the printed-URL flow.
        if (e instanceof BrowserDidNotOpenError) {
          await pendingLoginExit(minted);
          process.exit(1);
        }
        // Anything else (expired link, unreadable handoff, a rejected credential from
        // primeSessionOrFail's exit) is a real failure — don't silently retry a different way.
        if (e instanceof LoginSessionExpiredError) {
          await pendingLoginExit();
          process.exit(1);
        }
        process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exit(1);
      }
    }
    await pendingLoginExit();
    // pendingLoginExit only returns when the session could not be minted (offline / hub down):
    // no credentials were stored, so this login FAILED — exit 1 like every other failure path
    // (returning here would exit 0 and a script branching on the code would think it signed in).
    process.exit(1);
  }
  // An interactive human explicitly running `inplan login` means "sign me in NOW": don't block
  // for minutes on a leftover-but-still-valid pending session from an aborted agent flow they may
  // never have seen — drop it and mint fresh. (Auto-login's ensureLoggedIn still resumes first,
  // which is the right default for the agent loop's re-run.)
  clearPendingLogin();
  try {
    const auth = noBrowserHuman
      ? await rendezvousLogin({
          onUrl: (u) => process.stderr.write(`Open this URL in your browser to sign in:\n  ${u}\n`),
          onNudge: printLoginNudge,
          open: () => {}, // INPLAN_NO_BROWSER: never launch one — the printed URL is the flow
        })
      : await defaultRendezvousLogin();
    saveAuth(auth);
    await primeSessionOrFail();
    await persistCloudIdentity();
    output({ status: "logged_in", url: auth.url, ...(auth.email ? { email: auth.email } : {}) });
  } catch (e) {
    process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}

/** How long to wait for the page's `opened` ack before deciding the browser never launched.
 *
 *  Generous on purpose, and it used to be 6s — about three polls. A cold Chrome/Safari start plus
 *  the page's own load routinely exceeds that, so the short window's most likely victim was a
 *  machine where the browser DID open: it would report failure on the success path, which is the
 *  very class of misleading status this command exists to stop doing. The window is only a backstop
 *  now — `openInBrowser` reports a failed launch directly (missing opener, non-zero exit), which is
 *  the case that actually needed to be fast, and it is caught in one poll rather than by timeout. */
const OPEN_ACK_MS = 20_000;

/** May we *attempt* to launch a browser? Distinct from {@link canInteractiveLogin}, which asks
 *  whether we may BLOCK on one: an attempt is cheap and self-verifying (the page acks `opened`),
 *  so it is worth trying wherever an opener could plausibly exist. CI has no display, and
 *  INPLAN_NO_BROWSER is an explicit "never". */
function canAttemptBrowserLaunch(): boolean {
  return !process.env.CI && !process.env.INPLAN_NO_BROWSER;
}

/**
 * Validate the credential we just stored, before `login` claims it worked.
 *
 * The old flow printed `logged_in` for a credential nobody had checked: the handoff carried a
 * refresh token, Supabase refresh tokens are single-use, and if the sign-in page's own client had
 * already rotated the session the token arrived spent. The only code that would have noticed was
 * `persistCloudIdentity`, whose `catch {}` swallows exactly that — so the failure resurfaced later
 * as a baffling "not logged in" on an unrelated command.
 *
 * Two routes, and which one runs matters:
 *
 *  1. The handoff sealed a live ACCESS token ⇒ validate NON-DESTRUCTIVELY. One authenticated
 *     round-trip proves the session works, and the single-use refresh token stays unspent. This is
 *     the whole point of the page sealing that token: forcing a refresh here would re-run the very
 *     race the sealed token exists to avoid, and would make the page's half buy nothing.
 *
 *  2. No usable access token (an older page, or one already near expiry) ⇒ force the refresh, which
 *     is then the only proof available. A spent token must fail HERE, with the browser still open
 *     and an actionable message, rather than an hour later mid-`wait` with nothing to recover with.
 *
 * Be clear about the limit of route 1: it proves the session authenticates NOW. It deliberately
 * does NOT prove the refresh token is still live, because the only way to test that is to spend it.
 * So a long `wait` can still meet a dead refresh token when the access token expires. That
 * residual was inherent to credentials that copied the browser's session; the page now mints the
 * CLI its own family at the rendezvous, server-side, so it applies only to credentials from pages
 * older than that change — and a re-login retires those.
 */
export async function primeSessionOrFail(retryDelayMs = 750): Promise<void> {
  // A verdict is only worth acting on when we know which kind it is. authedSession collapses every
  // failure to null — a spent token, a dropped connection, a 5xx, a 429, losing the refresh lock to
  // a live `wait` — and deleting the user's credential is defensible for exactly one of those.
  const refused = (what: string): never => {
    clearAuth();
    process.stderr.write(
      `inplan login: signed in, but the server rejected the credential the browser handed over — ${what}\n` +
        "  Sign in again. If this repeats, the browser session is rotating the token before the CLI\n" +
        "  can claim it, and the sign-in page needs to hand over an unused token (or an access token).\n",
    );
    process.exit(1);
  };
  // KEEP the credential: it may well be fine, and a blip must not cost the whole browser handoff.
  // Still exit non-zero — not claiming an unverified success is this command's entire purpose.
  const unproven = (): never => {
    process.stderr.write(
      "inplan login: signed in, but the credential could not be verified — the check did not get an\n" +
        "  answer from the server (network, an outage, or another `inplan` holding the refresh lock).\n" +
        "  The credential is KEPT, not discarded: run the command again, or `inplan whoami` to check.\n",
    );
    process.exit(1);
  };
  /** Run `check` once, and once more after a pause if it was merely unanswered. */
  const withOneRetry = async <T extends string>(check: () => Promise<T | "inconclusive">): Promise<T | "inconclusive"> => {
    const first = await check();
    if (first !== "inconclusive") return first;
    await new Promise((r) => setTimeout(r, retryDelayMs));
    return check();
  };

  // Route 1 — the cheap, non-destructive proof.
  const cached = await withOneRetry(verifyCachedAccessToken);
  if (cached === "ok") return;
  if (cached === "rejected") refused("its access token was not accepted.");
  if (cached === "inconclusive") unproven();

  // Route 2 — no usable access token, so spend the rotation. A skew wider than any token's lifetime
  // makes reuseCached decline the cache, so the refresh actually runs.
  const FORCE_REFRESH_SKEW_S = 10 * 365 * 24 * 3600;
  // The cause rides in the RESULT rather than a closure variable the compiler cannot see written:
  // narrowing would otherwise pin it to its initial value and reject the comparisons below.
  const forceRefresh = async (): Promise<"ok" | "inconclusive" | "rejected-spent" | "rejected-other"> => {
    const before = loadAuth()?.refreshToken;
    let refusal: "inconclusive" | "rejected-spent" | "rejected-other" = "inconclusive";
    const session = await authedSession(FORCE_REFRESH_SKEW_S, (reason, cause) => {
      refusal =
        reason === "inconclusive" ? "inconclusive" : cause === "refresh-token-spent" ? "rejected-spent" : "rejected-other";
    });
    if (!session) return refusal;
    // A session is NOT proof the refresh happened. When authedSession cannot get the refresh lock it
    // falls back to any not-yet-expired cached token (skew 0) — deliberately, so a long `wait`
    // survives lock churn — and that fallback would let a handoff with a spent refresh token report
    // `logged_in` having redeemed nothing. The ROTATION is the proof: only a live refresh token
    // yields a new one, and cliAuth persists it before returning.
    return loadAuth()?.refreshToken !== before ? "ok" : "inconclusive";
  };
  const refreshed = await withOneRetry(forceRefresh);
  if (refreshed === "ok") return;
  // Name the spent-token case ONLY when GoTrue actually named it. `rejected` covers 400/401/403,
  // which also includes a bad anon key or a revoked user — printing "its refresh token had already
  // been spent" for those is a confident falsehood, the same mistake one level down as reporting a
  // network blip as a refusal.
  if (refreshed === "rejected-spent") refused("its refresh token had already been spent, so it could never have been used.");
  if (refreshed === "rejected-other") {
    refused("the server refused it — the token may be invalid or revoked, or this deployment's anon key may no longer match.");
  }
  unproven();
}

/** Best-effort: write the signed-in cloud account's name/email to the local profile. */
async function persistCloudIdentity(): Promise<void> {
  try {
    const user = await currentUser();
    const name = (user?.name && user.name.trim()) || (user?.email && user.email.trim());
    if (name) writeLocalProfile({ name, ...(user?.email ? { email: user.email } : {}), source: "cloud" });
  } catch {
    /* offline / session not yet usable — resolveIdentity will fill it in later */
  }
}

/**
 * May we open a browser to sign in on the user's behalf? Auto-login is a foreground
 * convenience for a human at a terminal — never for a background agent hook, a CI job,
 * or a piped/headless invocation, where popping a browser would hang or surprise. Gate
 * on a real TTY on both ends, honour `CI`/`INPLAN_NO_BROWSER`, and an explicit `--no-login`.
 */
export function canInteractiveLogin(args: string[]): boolean {
  if (hasFlag(args, "no-login")) return false;
  if (process.env.CI || process.env.INPLAN_NO_BROWSER) return false;
  // A human at a terminal has BOTH stdin and stdout as TTYs. Gate on stdout (not stderr): piping
  // stdout — `inplan wait --remote DOC | tool` — is programmatic use and must never open a browser,
  // yet stderr often stays a TTY there, so an stderr check would wrongly allow it.
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Ensure a cloud session exists before a foreground cloud command runs. When there are
 * no stored credentials:
 *  - a pending rendezvous a previous invocation started is RESUMED (blocks until the human
 *    finishes signing in — the second half of the coding-agent loop);
 *  - an interactive human gets the inline browser login (so the connect instruction is just
 *    `inplan wait --remote <doc>` — no separate `inplan login`);
 *  - a non-interactive caller (a coding agent, a pipe) gets a fresh session + the URL and
 *    resume command, and this process EXITS with EXIT_LOGIN_PENDING — agents only read our
 *    output once we exit, so blocking here would hide the URL until the login had already
 *    timed out. `--no-login` and CI keep the old contract: return false, caller errors.
 *
 * Scoped to the *missing credentials* case (loadAuth === null) on purpose: an expired
 * session still falls through to the existing refresh path + its message, so we never
 * pop a browser on every routine expiry. `login` is injectable for tests.
 */
export async function ensureLoggedIn(
  args: string[],
  login: () => Promise<AuthFile> = defaultRendezvousLogin,
  pendingExit: () => Promise<void> = pendingLoginExit,
  pollPending: (p: PendingLogin) => Promise<AuthFile> = (p) => pollLoginSession(p, { onNudge: printLoginNudge }),
): Promise<boolean> {
  if (loadAuth()) return true; // credentials present → remoteBackend refreshes (expiry handled there)

  // Explicit opt-outs FIRST — before resuming a sidecar or minting a session: both flags mean
  // "never wait on a human", and a stale login-pending.json (e.g. a cached CI home dir) must not
  // stall an unattended run for the whole poll window.
  if (loginOptOut(args)) return false;

  const pending = await loadPendingLogin();
  if (pending) {
    try {
      process.stderr.write(`inplan: waiting for the pending browser sign-in to finish…\n  ${pending.url}\n`);
      saveAuth(await pollPending(pending));
      await persistCloudIdentity();
      return true;
    } catch (e) {
      if (!(e instanceof LoginSessionExpiredError)) {
        // Foreground timeout / transport failure — the sidecar survives, the next run resumes.
        process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
        return false;
      }
      /* the session expired → fall through and start a fresh flow */
    }
  }

  if (canInteractiveLogin(args) && !isKnownAgentEnv()) {
    try {
      process.stderr.write("inplan: not signed in — opening your browser to sign in…\n");
      saveAuth(await login());
      await persistCloudIdentity();
      return true;
    } catch (e) {
      process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
      return false;
    }
  }

  await pendingExit();
  return false; // pendingLoginExit never returns in prod; injected test doubles do
}

/** The shared login opt-out — "never block on a human, never mint a session nobody will claim" —
 *  applied identically by BOTH entry points (`inplan login` and auto-login) before any path that
 *  resumes or creates a rendezvous session. */
function loginOptOut(args: string[]): boolean {
  return hasFlag(args, "no-login") || Boolean(process.env.CI);
}

/** The real browser handoff used by auto-login and `inplan login` (interactive-human path). */
function defaultRendezvousLogin(): Promise<AuthFile> {
  return rendezvousLogin({
    onUrl: (u) => process.stderr.write(`Opening your browser to sign in:\n  ${u}\nIf it didn't open, paste that URL into your browser.\n`),
    onNudge: printLoginNudge,
  });
}

/** The page never acked `opened` — the browser likely didn't launch (open() is fire-and-forget
 *  and a spawn "success" proves nothing); the human has to open the printed URL by hand. */
function printLoginNudge(): void {
  process.stderr.write("inplan: still waiting — the browser may not have opened. Open the sign-in URL above manually to continue.\n");
}

/**
 * Rung 2 of the login detection ladder (docs: cli-login-rendezvous plan): env markers that exist
 * ONLY inside a coding agent's tool shell, never in a human's terminal. Deliberately narrow —
 * e.g. Cursor sets CURSOR_* in its integrated terminal where a real human types, so it does NOT
 * belong here. A match routes login to the pending/exit path even on a PTY (some agent harnesses
 * allocate one for streaming); misdetection is safe either way because both paths converge on the
 * same resumable session.
 */
/** THE list of agent markers, so detection and scrubbing can never drift apart. Exact names, plus
 *  prefixes for families (Claude Code sets a whole CLAUDE_CODE_* family). */
export const AGENT_ENV_VARS = ["CLAUDECODE", "CODEX_SANDBOX", "PI_CODING_AGENT", "INPLAN_AGENT"] as const;
export const AGENT_ENV_PREFIXES = ["CLAUDE_CODE_"] as const;

export function isKnownAgentEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  // Claude Code: CLAUDECODE=1 + a CLAUDE_CODE_* family. Codex CLI: CODEX_SANDBOX for the sandboxed
  // run (Codex filters CODEX_* out of the inherited shell env, so it can't leak from a human's
  // config). Pi: PI_CODING_AGENT=true, set expressly for self-identification. INPLAN_AGENT: the
  // explicit opt-in for any other harness, never present in a human's terminal.
  return (
    AGENT_ENV_VARS.some((k) => Boolean(env[k])) || Object.keys(env).some((k) => AGENT_ENV_PREFIXES.some((p) => k.startsWith(p)))
  );
}

/**
 * A copy of `env` with every marker {@link isKnownAgentEnv} recognises removed.
 *
 * Tests that spawn the CLI and assert the NON-interactive path need this: a marker inherited from
 * whichever agent shell runs the suite routes the subprocess to the rendezvous pending-exit
 * instead. Sharing one list with the detector is the point — scrubbing a hand-written subset is
 * how the tests came to cover Claude's markers only, and would silently rot again the next time a
 * harness is added to the detector.
 */
export function scrubAgentEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if ((AGENT_ENV_VARS as readonly string[]).includes(k) || AGENT_ENV_PREFIXES.some((p) => k.startsWith(p))) delete out[k];
  }
  return out;
}

/**
 * Start a rendezvous session for a NON-interactive caller and exit. The printed block is written
 * FOR the coding agent reading it: the URL to relay, plus the exact command to re-run — which is
 * simply the command that just ran, because ensureLoggedIn resumes the pending sidecar. The JSON
 * line carries the same fields for parsers, and the distinct exit code lets wrappers branch.
 */
async function pendingLoginExit(existing?: PendingLogin): Promise<void> {
  let url: string;
  let expiresInSec: number;
  try {
    // Reuse a session the caller already minted (the try-the-browser-first path below) instead of
    // minting a second one: the human is about to be handed THIS url, and the resume must claim
    // the same rendezvous row.
    const pending = existing ?? (await createLoginSession());
    url = pending.url;
    expiresInSec = Math.max(0, Math.floor((pending.expiresAt - Date.now()) / 1000));
  } catch (e) {
    // Couldn't even mint a session (offline / server down) — fall back to the old guidance.
    process.stderr.write(`inplan login: ${e instanceof Error ? e.message : String(e)}\n`);
    return;
  }
  // Quote arguments that need it FOR THE ACTIVE SHELL: the skill tells the agent to re-run
  // `resume` VERBATIM, so an argument carrying a space or metacharacter must survive re-parsing
  // as ONE argument. POSIX single-quoting is wrong on Windows (cmd/PowerShell treat ' as data) —
  // there, wrap in double quotes with embedded quotes doubled, which both shells accept.
  const quoted = (a: string): string => {
    if (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(a)) return a;
    return process.platform === "win32" ? `"${a.replaceAll('"', '""')}"` : shellQuote(a);
  };
  // Credential-bearing flags must NOT round-trip through stdout/agent logs: a partial
  // `--refresh <token>` login that fell through to the browser path would otherwise serialize a
  // bearer credential into the printed resume line. The browser sign-in replaces them anyway.
  const argsSansCredentials: string[] = [];
  const skipValueOf = new Set(["--refresh", "--anon", "--url"]);
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (skipValueOf.has(a)) {
      // Drop the flag AND its value — but only when the next token IS a value. Options in this
      // CLI are `--`-prefixed (getFlag's boundary), so a token starting with a SINGLE hyphen is
      // a legitimate credential value (tokens can begin with '-') and must be dropped with its
      // flag; only another `--option` means the flag was valueless (empty $TOKEN expansion) and
      // that option must survive.
      if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) i++;
      continue;
    }
    if ([...skipValueOf].some((f) => a.startsWith(`${f}=`))) continue;
    argsSansCredentials.push(a);
  }
  // The executable half must also be re-runnable from THIS environment: a bare `inplan` only
  // exists for global installs. When the entry script was invoked under another name (npx cache,
  // a repo checkout's dist/cli.js), rebuild the invocation from the running node + entry script.
  const entry = process.argv[1] ?? "";
  const invokedAsInplan = entry.split(/[\\/]/).pop()?.replace(/\.(cmd|ps1)$/i, "") === "inplan";
  const argv0 = invokedAsInplan ? ["inplan"] : [quoted(process.execPath), quoted(entry)];
  const resume = [...argv0, ...argsSansCredentials.map(quoted)].join(" ");
  process.stderr.write(
    "inplan: sign-in required.\n" +
      `  ACTION (human): open this URL in a browser and sign in:\n    ${url}\n` +
      "  NEXT STEP (coding agent): show that URL to the human, then immediately RE-RUN the\n" +
      `  command you just ran (\`${resume}\`) — it waits for the sign-in to finish, then continues.\n` +
      `  The link expires in ${Math.max(1, Math.round(expiresInSec / 60))} minutes.\n`,
  );
  output({ status: "login_required", url, resume, expiresInSec });
  exitAfterFlush(EXIT_LOGIN_PENDING);
  // exitAfterFlush resolves asynchronously (stdout drain) — park forever so no caller code runs.
  await new Promise<never>(() => {});
}

/** Where the staleness check parks its verdict, so it costs one registry hit per TTL, not per turn. */
function stalenessCache(): { readCache: () => string | null; writeCache: (v: string) => void } {
  const path = join(sidecarRoot(), ".update-check.json");
  return {
    readCache: () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    writeCache: (v) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, v);
    },
  };
}

/** `wait --remote` on a plan that doesn't include the local agent. Distinct from the generic 1 so a
 *  wrapper can tell "buy something" from "retry later" without scraping stderr. */
export const EXIT_UPGRADE_REQUIRED = 4;
/** `wait --remote` when we couldn't get a verified answer (offline / server error / bad bundle). */
export const EXIT_PLUGIN_UNAVAILABLE = 5;
/** A wait that gave up after repeated poll failures (usually an expired session). */
export const EXIT_WAIT_FAILED = 6;
/** Sign-in required but this caller is non-interactive: a rendezvous session was created and its
 *  URL printed (text + a `login_required` JSON line). Relay the URL to the human and RE-RUN the
 *  same command — it resumes the pending session and blocks until the sign-in completes. */
export const EXIT_LOGIN_PENDING = 7;

/**
 * Explain, to a human and to the coding agent reading our JSON, why we can't serve this cloud doc.
 *
 * The two reasons need different words: `unentitled` is a plan limit the human can act on, while
 * `unavailable` is a transient failure they should just retry. Telling a paying customer to upgrade
 * because a server hiccuped is the worst outcome here, which is why the reason is only ever
 * `unentitled` on an explicit server denial (see {@link resolvePluginOutcome}).
 */
/** POSIX single-quoting for a path we print inside a copy-pasteable command. An unquoted path with a
 *  space produces a command that silently targets the wrong file, and one containing `$(…)`, backticks
 *  or `;` would execute on paste. Single quotes suppress every expansion; the only character needing
 *  care is `'` itself, closed and re-opened around an escaped one. */
export function shellQuote(path: string): string {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

export function explainNoGate(reason: PluginAbsenceReason, localFile?: string): void {
  if (reason === "unentitled") {
    process.stderr.write(
      "inplan: this plan doesn't include the local agent on cloud documents.\n" +
        "  Open the document in your browser and click the agent indicator to upgrade.\n" +
        (localFile ? `  Or keep working offline for free: \`inplan demote ${shellQuote(localFile)}\` brings it back to disk.\n` : ""),
    );
    output({ status: "upgrade_required", reason, ...(localFile ? { localFile } : {}) });
    return;
  }
  process.stderr.write(
    "inplan: couldn't verify your plan for this cloud document (offline, or the service is down).\n" +
      "  This is not a plan limit — retry in a moment.\n" +
      (localFile ? `  To work offline meanwhile: \`inplan demote ${shellQuote(localFile)}\`.\n` : ""),
  );
  output({ status: "plugin_unavailable", reason, ...(localFile ? { localFile } : {}) });
}

/**
 * Drive a *cloud* document as the logged-in agent. There is no local editor to
 * spawn (a cloud doc opens in the browser), so `open`/`wait` both attach + wait
 * over the Supabase backend, and `signal` appends the agent's protocol events.
 *
 * `localFile` is set only when we reached the cloud by *following a promoted local
 * file's status* — it enables the Save-locally handoff (download the doc back to
 * its original path on disk). The bare `--remote <docId>` case has no local file.
 */
async function runRemote(cmd: string, docId: string, explicitCursor: number | null, confirmed: Set<string>, rest: string[], localFile?: string, model?: string): Promise<void> {
  // Self-heal a fresh machine: with no stored credentials, sign in inline (interactive
  // only) so `inplan wait --remote <doc>` works without a preceding `inplan login`.
  if (!(await ensureLoggedIn(rest))) {
    process.stderr.write("inplan: not logged in (or session expired) — run `inplan login`\n");
    process.exit(1);
  }
  const backend = await remoteBackend(docId, "cli-agent");
  if (!backend) {
    process.stderr.write("inplan: not logged in (or session expired) — run `inplan login`\n");
    process.exit(1);
  }


  if (cmd === "signal") {
    if (hasFlag(rest, "done")) {
      await backend.channel.append({ actor: "agent", type: LogEventType.AgentDoneSuggested });
    }
    if (hasFlag(rest, "reload")) {
      await backend.channel.append({ actor: "agent", type: LogEventType.ReloadSuggested });
    }
    output({ status: "signaled" });
    return;
  }

  // Relay a human-facing note to the cloud editor's status bar (informational; not a
  // wake signal). Mirrors the local `message` path so a cloud-promoted doc doesn't fall
  // through to waitCycle and block.
  if (cmd === "message") {
    // The text is the last positional arg — correct for both the promoted-local form
    // (`message <file> "text"`) and the remote form (`message --remote <id> "text"`),
    // where `rest` still carries `--remote` + the doc id. Strip flags and their values.
    const VALUE_FLAGS = new Set(["remote", "model", "cursor"]);
    const positional = rest.filter((a, i) => {
      if (a.startsWith("--")) return false; // the flag token itself
      const prev = rest[i - 1];
      return !(prev?.startsWith("--") && VALUE_FLAGS.has(prev.slice(2))); // a value-flag's value
    });
    const text = (positional[positional.length - 1] ?? "").trim();
    if (!text) {
      process.stderr.write('inplan message: usage: inplan message <file|--remote DOC_ID> "your message"\n');
      process.exit(1);
    }
    await backend.channel.append({ actor: "agent", type: LogEventType.AgentMessage, payload: { text } });
    output({ status: "messaged" });
    return;
  }

  // Cloud docs are the one place an out-of-date CLI fails *silently* — it attaches and looks fine
  // while missing the code path the document needs. Deliberately BELOW the `signal`/`message` early
  // returns: those run once per turn and must stay snappy, and a registry lookup only writes its
  // cache on success — so on a degraded network every short op would re-pay the full timeout. Only
  // the attaching path, which is the one that can silently misbehave, is worth the check.
  await warnIfOutdated(UPDATE_PKG, VERSION, stalenessCache());

  // A `wait` can block for longer than the ~1h access-token lifetime (the human idles before taking
  // their turn). Poll through a self-refreshing backend so the token is re-minted — via the
  // lock-coordinated authedSession() path, never an off-lock auto-refresh — before it expires,
  // instead of silently 401ing mid-wait. Short ops above (signal/message) used the one-shot `backend`.
  const live = liveRemoteBackend(docId, "cli-agent");

  // Live collaboration (paid perk): if the user is entitled, load the signature-verified collab
  // plugin and drive the agent's edits through the Yjs hub instead of a blind store overwrite. The
  // agent's working surface is a local `.md` materialized from the hub's canonical on first attach
  // (kept across turns so its edits survive); edits sync back via the gate.
  //
  // Resolved BEFORE announcing presence: an agent that is about to exit must never light up the
  // web's "agent · your machine" badge, and `process.exit` below would skip any `finally` teardown.
  const hubUrl = resolveHubUrl();
  const hubSession = JSON.stringify({ url: hubUrl, docName: docId, token: backend.token });
  const { gate, reason } = await loadPluginGateOutcome(hubSession, { token: backend.token });
  // No gate ⇒ STOP. The turn-based `live.store` path exists for the managed cloud agent, which holds
  // the body in memory; an out-of-process local agent needs a file, and the gate is what materializes
  // one. Falling through would attach, consume the human's turns, and silently never be able to read
  // or edit the document — so say why and exit non-zero instead.
  if (!gate) {
    explainNoGate(reason, localFile);
    exitAfterFlush(reason === "unentitled" ? EXIT_UPGRADE_REQUIRED : EXIT_PLUGIN_UNAVAILABLE);
    return;
  }

  // the web badge shows "agent · your machine"; clear it on exit.
  // (Presence is a cosmetic websocket; the correctness-critical DB polling rides `live` above.)
  // Its connection is LONG-lived — a wait can span hours and hub restarts — so hand it a token
  // RESOLVER, not a string frozen at attach: the provider re-resolves on every reconnect, where a
  // stale ~1h JWT would otherwise fail auth (see presenceTokenResolver for the transient-vs-signed-
  // out split — a definitively-gone session must not re-send a stale token).
  const presence = announcePresence(
    docId,
    presenceTokenResolver(backend.token, async () => {
      const fresh = await remoteBackend(docId, "cli-agent");
      if (fresh) return fresh;
      // remoteBackend's null conflates "signed out" with "refresh failed". Only a MISSING auth file
      // is definitive sign-out (a pure existence check — loadAuth() also nulls on a transiently
      // unreadable or corrupt file, which must NOT read as logout); anything still on disk means a
      // transient failure, which takes the resolver's last-good-token fallback (itself bounded by
      // the token's expiry) rather than killing the badge for a recoverable outage.
      if (!existsSync(authPath())) return null;
      throw new Error("transient token refresh failure");
    }),
    model,
  );
  try {
    const workFile = join(sidecarRoot(), "remote", `${docId}.plan.md`);
    // All per-doc sidecar state (working copy hash, replay marker, proposal record) lives behind
    // one tested owner (#88) — same files on disk as before, plus the durable proposal record.
    const rds = new RemoteDocState(workFile, docId);
    rds.ensureDir();

    // Probe the hub on EVERY run. A failure here means we cannot materialize the working copy, so
    // there is nothing for an out-of-process agent to read or edit — the same dead end the
    // missing-gate branch above rejects, reached one step later. Falling back to the turn-based
    // `live.store` path would just reinstate it silently, so stop and say so instead.
    let canonical = "";
    try {
      canonical = await gate.readCanonical();
    } catch (e) {
      process.stderr.write(`inplan: live-collab hub unreachable (${String(e)})\n`);
      explainNoGate("unavailable", localFile);
      exitAfterFlush(EXIT_PLUGIN_UNAVAILABLE);
      return; // the `finally` below tears presence down on the way out
    }
    // A proposal parked on an EARLIER run resolves here (#88 → proposals v1): the local record's
    // id IS the cloud row's id, so "did my edit land?" is a lookup, never an inference. My own
    // pending ROW is the authoritative live side — a record this machine lost (a crash between
    // the confirmed push and the record publish) is rebuilt from it; a pending record whose row
    // has gone terminal mirrors the row's actual outcome verbatim. A transient read failure
    // skips reconciliation — the record stays pending and the next attach retries.
    // Whether THIS attach transitioned a record pending → terminal. The corpse restore below is
    // gated on it: only a just-decided proposal's leftover text is a corpse — on any later attach
    // an identical working copy is a deliberate re-edit (an agent may legitimately re-propose
    // byte-identical content after a rejection), and overwriting it would destroy real work.
    let justFinalized = false;
    const myRow = await live.store.myPendingProposal().catch(() => undefined); // undefined = unreadable this run
    if (myRow !== undefined) {
      try {
        const pending = rds.pendingProposal();
        if (myRow && pending?.id !== myRow.id) {
          // The cloud holds a pending proposal of mine this machine has no live record of. A
          // DIFFERENT local pending record settles from ITS OWN row first — the human may have
          // decided it before this newer proposal displaced it, and the row names which. Only a
          // DEFINITIVE lookup may finalize: a transient failure (undefined) defers the whole
          // reconciliation — finalizing on it could append an irreversible wrong outcome, and
          // adopting the row would supersede the record locally through the park. A row that is
          // definitively missing (null — the id was minted for a park whose push then took a
          // fresh identity) or still pending finalizes as superseded: my one-pending-per-proposer
          // row is now `myRow`, so the old record is displaced either way.
          let settled = true;
          if (pending) {
            const priorRow = await live.store.getProposal(pending.id).catch(() => undefined);
            if (priorRow === undefined) settled = false; // transient — retry the whole block next attach
            else {
              const finalized = rds.resolveProposal(priorRow && priorRow.state !== "pending" ? priorRow.state : "superseded");
              // Corpse-restore for the DISPLACED record must run HERE, against the record we just
              // finalized: adopting the row below makes latestProposal() the NEW pending record,
              // so the generic check after this block could never match — leaving a stale working
              // copy that next turn would quarantine and push OVER the row's proposal.
              if (finalized && !rds.replayPending() && isDecidedProposalCorpse(finalized, rds.readWorkFile())) {
                rds.writeWorkFile(canonical);
                rds.recordSynced(canonical);
              }
            }
          }
          if (settled) rds.parkProposal(myRow.content, undefined, myRow.id); // adopt the row's identity — a fresh local id would split them
        } else if (myRow && pending && pending.hash !== hashBody(myRow.content)) {
          // Same identity, different content: the row is the pushed side of the pair — a crash
          // after the push but before the record write left the record on the older text. The
          // record follows the row in place (same id, converged content).
          rds.parkProposal(myRow.content, undefined, myRow.id);
        } else if (!myRow && pending) {
          // No pending row of mine, but a pending local record: its row names the outcome.
          // `null` (row gone — a legacy park with no row, or a purged doc) degrades to 'decided':
          // the human acted, which way is unknowable. A row still pending under an identity
          // myPendingProposal no longer matches is left alone — the next attach retries.
          const row = await live.store.getProposal(pending.id).catch(() => undefined);
          if (row === null) justFinalized = rds.resolveProposal("decided") !== null;
          else if (row && row.state !== "pending") justFinalized = rds.resolveProposal(row.state) !== null;
        }
      } catch (e) {
        // Local persistence trouble must not stop the attach: the cloud proposal stays live and
        // reconciliation retries on the next run.
        process.stderr.write(`inplan: could not reconcile the local proposal record (${String(e)}); continuing — it will retry next run\n`);
      }
    }

    // A working copy equal to a JUST-decided proposal's text is not "unsynced agent edits" — the
    // post-turn re-sync died before running, and the human has since decided. Restore canonical
    // (the decision stands, whichever way it went); keeping the copy would quarantine it again
    // next turn and re-park a proposal the human may have just rejected. Gated on justFinalized:
    // on any LATER attach an identical copy is a deliberate re-edit to preserve, not a corpse.
    // Skip when a replay is pending — that copy holds an unpushed direct edit.
    if (justFinalized && !rds.replayPending() && isDecidedProposalCorpse(rds.latestProposal(), rds.readWorkFile())) {
      rds.writeWorkFile(canonical);
      rds.recordSynced(canonical);
    }

    // Decide whether to (re)hydrate the working copy from the freshly probed canonical. Seed if
    // absent; keep it if a local fallback edit is pending (must push first); otherwise refresh it
    // ONLY when the agent hasn't touched it since our last sync (hash match) — so we pull the
    // human's edits without clobbering unsynced agent edits. This is also what lets a FAILED
    // end-of-turn re-sync self-heal on the next run.
    if (shouldHydrateWorkFile(rds.hydrateInput())) {
      rds.writeWorkFile(canonical);
      rds.recordSynced(canonical);
    }

    // Working doc stays on the local file, but Review-mode PROPOSALS persist to the CLOUD doc's
    // proposal store (via live.store) — otherwise a parked proposal would sit in this machine's
    // sidecar, invisible to the human in the web editor who's meant to accept/reject it. The
    // wrapper writes the durable proposal record (#88) the moment the cloud push confirms — at
    // park time, not at turn end — so a waiter killed mid-wait (SIGTERM, network death) still
    // leaves the record + text on disk, and it exists long before the end-of-turn re-sync
    // overwrites the working copy.
    const localStore = fsBackend(workFile).store;
    let hubParkFailed = false;
    const gateStore: DocumentStore = {
      loadDoc: () => localStore.loadDoc(),
      saveDoc: (c) => localStore.saveDoc(c),
      getCanonical: () => localStore.getCanonical(),
      setCanonical: (c) => localStore.setCanonical(c),
      backup: (c, m) => localStore.backup(c, m),
      myPendingProposal: () => live.store.myPendingProposal(),
      getProposal: (id) => live.store.getProposal(id),
      // Cloud-side lifecycle transitions settle the LOCAL record too, or it would stay
      // pending_review while its cloud row is terminal — and the id-reuse on the next park
      // would then converge against an immutable row and the content would never land. The
      // local record mirrors the row's ACTUAL terminal state, not the intended one: our
      // transition is state-guarded and can lose a race (zero rows updated, no error) to a
      // human decision that landed first — the decision wins, locally too.
      withdrawProposal: async (id) => {
        await live.store.withdrawProposal(id);
        // The local record settles ONLY from a read-back non-pending row: a transient or missing
        // read must not stamp the requested outcome over a decision that won the state-guarded
        // race. Left pending, the next attach reconciles from the cloud's truth.
        if (rds.pendingProposal()?.id === id) {
          const row = await live.store.getProposal(id).catch(() => null);
          if (row && row.state !== "pending") rds.resolveProposal(row.state);
        }
      },
      decideProposal: async (id, st) => {
        // The CLI deliberately TOLERATES a lost decision race (transitioned=false): the human's
        // earlier decision wins, and the local record mirrors the row's actual state either way.
        const result = await live.store.decideProposal(id, st);
        if (rds.pendingProposal()?.id === id) {
          const row = await live.store.getProposal(id).catch(() => null);
          if (row && row.state !== "pending") rds.resolveProposal(row.state);
        }
        return result;
      },
      createProposal: async (input) => {
        // Re-parking identical content reuses the LOCAL record's id, so a retry after a lost
        // response converges on the same row (client-generated-id idempotency). Only a failed
        // PUSH is a failed park (the edit's sole copy stays local; the post-turn path must
        // keep-local). A failed local record write after a confirmed push is NOT — the proposal
        // is live in the cloud, and the record is reconciled from it at the next attach.
        const prior = rds.pendingProposal();
        const id = input.id ?? (prior && prior.hash === hashBody(input.content) ? prior.id : undefined);
        let created: { id: string };
        try {
          created = await live.store.createProposal({ ...input, ...(id ? { id } : {}) });
          // A reused id can be TERMINAL in the cloud (the human decided mid-session; the local
          // record only settles at attach or via our own transitions). createProposal returns a
          // terminal id untouched — verify the park actually landed pending, and if not, settle
          // the local record from the cloud's terminal state and re-park under a fresh identity.
          // The verification lookup is NOT allowed to fail silently: an unknown state must report
          // an unconfirmed park (park_failed means exactly that), never a claimed pending_review.
          if (id) {
            const row = await live.store.getProposal(created.id);
            // A row we cannot read back is an UNVERIFIED identity — publishing a local pending
            // record under it would claim a landing nothing confirms. Unconfirmed = park_failed.
            if (!row) throw new Error(`park verification found no row for reused id ${created.id}`);
            if (row.state !== "pending") {
              if (rds.pendingProposal()?.id === created.id) rds.resolveProposal(row.state);
              // Fresh id — a genuine successor. Strip any caller-supplied id: passing input
              // unchanged would reuse the very terminal id we just detected, returning it
              // untouched again and never landing the content.
              created = await live.store.createProposal({ content: input.content, baseHash: input.baseHash, baseContent: input.baseContent });
            }
          }
        } catch (e) {
          hubParkFailed = true;
          throw e;
        }
        // A DIFFERENT id displaces the prior local pending record — but the cloud may have
        // DECIDED that prior mid-session (our supersede is state-guarded and skips terminal
        // rows). Mirror the cloud's actual state before the local park would mark it superseded;
        // the decision wins, locally too. This reconciliation is OUTSIDE the park's failure
        // envelope: the park is confirmed by now, and a transient lookup here must not
        // masquerade as park_failed — on failure the next attach settles it from the cloud.
        try {
          if (prior && prior.id !== created.id) {
            const priorRow = await live.store.getProposal(prior.id);
            if (priorRow && priorRow.state !== "pending" && priorRow.state !== "superseded") rds.resolveProposal(priorRow.state);
          }
        } catch {
          /* deferred to next-attach reconciliation */
        }
        try {
          rds.parkProposal(input.content, undefined, created.id);
        } catch (e) {
          process.stderr.write(`inplan: could not write the local proposal record (${String(e)}); the proposal is live in the cloud and the record will be reconciled on the next run\n`);
        }
        return created;
      },
    };
    // Save-local handoff on the gate path reads the HUB canonical (the source of truth here);
    // live.store isn't updated by gate.applyRevision, so reading it would write a stale doc. If
    // the hub read fails we throw BEFORE writing status, so the doc isn't switched to local.
    const onSaveLocallyGate = localFile
      ? async (info: { proposal?: { state: "pending_review" | "park_failed"; id?: string; bytes: number; hash: string } }) => {
          const body = await gate.readCanonical();
          // The handoff writes CANONICAL to the local file. A working copy diverging from the
          // last sync at this moment holds an edit that never reached the hub (e.g. this turn's
          // park failed) — it stays in the remote sidecar, where nothing will replay it once the
          // doc is local. Not silently: say where it is, and the moved_local output already
          // carries the park_failed signal via `info`.
          const leftover = rds.readWorkFile();
          if (leftover !== null && hashBody(leftover) !== (rds.hydrateInput().syncedHash ?? "") && parse(leftover).body !== parse(body).body) {
            process.stderr.write(`inplan: the doc moved local, but an unpushed edit remains at ${workFile} — merge it into ${localFile} by hand if you still want it.\n`);
          }
          writeFileSync(localFile, body);
          writeStatus(docPaths(localFile).statusPath, { location: "local", originalPath: localFile, lastSyncedHash: hashBody(body) });
          const pid = spawnApp(localFile);
          output({ status: "moved_local", path: localFile, reopened: pid !== null, ...info });
        }
      : undefined;

    // Guard BOTH hub directions so any drop degrades gracefully instead of crashing the turn,
    // tracking read and write failures separately (see trackGateDegradations): a read failure
    // re-throws (waitCycle falls back to the local store); a write failure persists the edit
    // locally and doesn't re-throw (the turn still emits a status). Any failure skips the
    // end-of-turn re-sync; only a WRITE marks `.pending` — a read-only failure must not, or the
    // next healthy run would skip hydration and risk reverting newer hub edits.
    const tracked = trackGateDegradations(gate, localStore, (m) =>
      process.stderr.write(`inplan: live-collab hub write failed (${m}); kept the edit locally to retry\n`),
    );
    process.stderr.write(`inplan: live-collab — plan at ${workFile}; read/edit it there, then re-run to sync\n`);
    const outcome = await waitCycle(
      {
        channel: live.channel, // turns/comments still ride the cloud control log (self-refreshing)…
        store: gateStore, // …the agent reads/edits a local working copy; proposals go to the cloud…
        history: async () => (await live.channel.readSince(0)).entries,
        logExit: () => {},
        localPendingProposalId: () => rds.pendingProposal()?.id, // local file read only — see WaitBackend
        // A refused working copy must not stay in place: attaching validates it, so it would refuse
        // every later run too, locking the agent out exactly when the doc needs it (#118). Keep the
        // refused text beside the copy, refresh the copy from the hub, and say where both are.
        onIntegrityRefused: () => recoverRefusedCopy(gate, rds),
        ...(onSaveLocallyGate ? { onSaveLocally: onSaveLocallyGate } : {}),
      },
      explicitCursor,
      confirmed,
      model,
      tracked.gate, // …and accepted edits apply through the hub, not the store.
    );

    // A failed park counts as a write failure: the edit exists ONLY in the working copy, so the
    // healthy-path re-sync below would destroy it, and `.pending` must protect it until the next
    // run's quarantine re-parks it.
    const degraded = { readFailed: tracked.readFailed(), writeFailed: tracked.writeFailed() || hubParkFailed };
    const action = postTurnAction(outcome, degraded);
    if (action === "stop") return; // a fail-fast exit is pending — never touch the working copy

    if (action === "keep-local") {
      // The hub dropped mid-turn; DO NOT re-sync (that would overwrite a local edit with stale hub
      // canonical). Mark `.pending` ONLY when a WRITE failed — that's the case with a local
      // revision persisted off-hub that must be replayed. A read-only failure leaves the working
      // copy either unchanged (clean) or hash-diverged (agent edited); both are handled by the
      // start-of-turn hydration check, and a spurious `.pending` would wrongly skip it next run.
      if (pendingRequiresReplay(degraded)) {
        rds.markReplayPending();
      }
      process.stderr.write("inplan: hub was unavailable this turn — keeping local edits (will sync next turn)\n");
    } else {
      // Turn applied to the hub. Any proposal parked this turn already has its durable record on
      // disk (written at park time by the gateStore wrapper above), so the re-sync below can
      // safely overwrite the working copy — the parked text stays recoverable from `.proposed.md`,
      // unlike the 2026-08-11 incident where this overwrite destroyed the only local copy. Record
      // the working copy's hash (this makes a FAILED re-sync self-heal: next run sees a matching
      // hash and safely hydrates), then re-sync to the latest canonical (folding in the human's
      // just-taken turn) so the agent's NEXT turn builds on it, and clear pending.
      rds.clearReplayPending();
      rds.recordSynced(rds.readWorkFile() ?? "");
      try {
        const fresh = await gate.readCanonical();
        rds.writeWorkFile(fresh);
        rds.recordSynced(fresh);
      } catch {
        /* transient: leave the copy (its hash still matches) so the next run hydrates it */
      }
    }
    return;
  } finally {
    presence.destroy();
  }
}

/** Print where a document currently lives (local vs cloud) and its cloud pointer. */
function doStatus(file: string): void {
  output(readStatus(docPaths(file).statusPath));
}

/**
 * Record that a local file is now collaborated on in the cloud — the status side
 * of "Collaborate on Cloud". (The upload + seed of the `documents` row is the
 * editor's job at promote time; this writes the local pointer so the running
 * `wait` and future `open`/`wait` calls follow the doc to the cloud.)
 */
function doPromote(file: string, args: string[]): void {
  const cloudDocId = getFlag(args, "cloud-doc");
  if (!cloudDocId) {
    process.stderr.write("usage: inplan promote <file> --cloud-doc <docId> [--locator org/repo/path]\n");
    process.exit(64);
  }
  const body = existsSync(file) ? readFileSync(file, "utf8") : "";
  const status: DocStatus = { location: "cloud", cloudDocId, originalPath: file, lastSyncedHash: hashBody(body) };
  const locator = getFlag(args, "locator");
  if (locator) {
    const [org, repo, ...rest] = locator.split("/");
    if (org && repo && rest.length) status.cloudLocator = { org, repo, path: rest.join("/") };
  }
  writeStatus(docPaths(file).statusPath, status);
  output({ status: "promoted", location: "cloud", cloudDocId });
}

/**
 * Bring a cloud doc back to disk — the CLI side of "Save locally" / "Download":
 * download the live body to its original path and flip the status to local, so
 * subsequent `open`/`wait` runs the file locally again.
 *
 * Reads the HUB canonical whenever a gate is available, exactly as `onSaveLocallyGate` does and for
 * the same reason: `live.store` is NOT updated by `gate.applyRevision`, so on a doc a local agent has
 * been editing through the hub it holds a stale body. Demoting from it would overwrite the original
 * file with pre-hub content — silently losing every edit made since, which is the one thing a
 * "bring it back to disk" command must never do. No gate (free plan, or the hub is down) ⇒ the store
 * is the best source there is, and the caller is told what it got.
 */
async function doDemote(file: string, args: string[]): Promise<void> {
  const p = docPaths(file);
  const st = readStatus(p.statusPath);
  if (st.location !== "cloud" || !st.cloudDocId) {
    process.stderr.write("inplan demote: document is not in the cloud\n");
    process.exit(1);
  }
  const backend = await remoteBackend(st.cloudDocId, "cli-agent");
  if (!backend) {
    process.stderr.write("inplan: not logged in (or session expired) — run `inplan login`\n");
    process.exit(1);
  }
  const hubSession = JSON.stringify({ url: resolveHubUrl(), docName: st.cloudDocId, token: backend.token });
  const { gate } = await loadPluginGateOutcome(hubSession, { token: backend.token });
  let hubBody: string | null = null;
  try {
    if (gate) hubBody = await gate.readCanonical();
  } catch {
    hubBody = null; // hub unreachable — we cannot verify what the store copy is missing
  }
  const dest = st.originalPath ?? file;
  const choice = demoteSource({ hubReadable: hubBody !== null, fromStore: hasFlag(args, "from-store") });
  if (choice.use === "abort") {
    process.stderr.write(
      "inplan demote: couldn't read the live document from the collab hub.\n" +
        `  The server copy may be missing edits made through the hub, and demoting overwrites ${shellQuote(dest)}\n` +
        "  and switches the document to local — together, that can't be undone.\n" +
        "  Retry when the hub is reachable, or re-run with --from-store to accept the server copy as-is.\n",
    );
    output({ status: "demote_blocked", reason: choice.reason, path: dest });
    exitAfterFlush(EXIT_PLUGIN_UNAVAILABLE);
    return;
  }
  const body = choice.use === "hub" ? hubBody! : await backend.store.loadDoc();
  writeFileSync(dest, body);
  writeStatus(p.statusPath, { location: "local", originalPath: dest, lastSyncedHash: hashBody(body) });
  output({ status: "demoted", location: "local", path: dest, source: choice.use });
}

/** First Markdown H1 in the body, for a cloud doc's title (falls back to the filename).
 *
 *  Comment anchors are unwrapped: anchoring a comment to the title rewrites the heading in place to
 *  `# [Title](#cmt-id)`, and storing that verbatim shows the raw Markdown wherever the title is
 *  printed as text (a document list, a tab). The anchor is inplan's own machinery, not part of the
 *  name the author gave the plan. An anchor whose link text is empty leaves nothing behind, so the
 *  caller's filename fallback still applies. */
export function firstHeading(body: string): string | null {
  const heading = body.match(/^#\s+(.+?)\s*$/m)?.[1];
  return heading ? stripAnchors(heading).trim() || null : null;
}

/** Print the signed-in identity (the desktop app reads this for its profile menu). */
async function doWhoami(): Promise<void> {
  const user = await currentUser();
  if (!user) {
    output({ signedIn: false });
    return;
  }
  output({ signedIn: true, id: user.id, ...(user.email ? { email: user.email } : {}), ...(user.name ? { name: user.name } : {}) });
}

/** `inplan profile <file>` (resolve) | `inplan profile set --name N [--email E]`. */
async function doProfile(args: string[]): Promise<void> {
  if (args[0] === "set") {
    const name = getFlag(args, "name");
    if (!name || !name.trim()) {
      process.stderr.write('inplan profile set: usage: inplan profile set --name "Your Name" [--email you@example.com]\n');
      process.exit(64);
    }
    output(setManualProfile(name, getFlag(args, "email")));
    return;
  }
  // Otherwise resolve (and persist) the effective identity for the given doc.
  const file = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
  output((await resolveIdentity(file)) ?? {});
}

/** Print a fresh access token for the signed-in session, for callers that talk to the
 *  cloud HTTP endpoints directly (the desktop app uses it to fetch entitlement-gated
 *  i18n catalogs). Refreshes via the stored session so the token is current. Prints an
 *  empty object when logged out — "no token" means not-signed-in, never an error. */
async function doToken(): Promise<void> {
  const s = await authedSession();
  output(s ? { token: s.session.access_token } : {});
}

/** The bundled `skill/SKILL.md` shipped in the published package (next to bin/), or null
 *  when running from source/dev (no sibling skill — auto-install is a published-package
 *  feature). `INPLAN_SKILL_SRC` overrides the path (used by tests so each spec points at its
 *  own SKILL.md instead of racing on the shared sibling `skill/` dir). */
function bundledSkillPath(): string | null {
  try {
    const override = process.env.INPLAN_SKILL_SRC;
    if (override) return existsSync(override) ? override : null;
    const p = join(dirname(fileURLToPath(import.meta.url)), "..", "skill", "SKILL.md");
    return existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** AI agents that use the same global skills convention as ours — a `skills/<name>/SKILL.md`
 *  under a per-user agent dir. `root` is the agent's home (we only install when it exists, so
 *  we never touch agents you don't have). Project-scoped agents (Cline `.clinerules`, Aider
 *  `CONVENTIONS.md`, Cursor `.cursor/rules`) read rules from the working repo, not a global
 *  dir — those are handled per-project, not by this global install. */
// --- Agent console relay (launch-independent hook target) ---------------------
//
// `install-skill` configures each present agent (Claude Code / Codex / Pi) to fire a
// hook on its own turn/tool events; the hook invokes `inplan relay`, which resolves the
// plan doc the agent is working on (the most-recently-active sidecar under the agent's
// CWD) and relays the note onto the SAME ControlChannel the agent already uses — so it
// surfaces in the editor's agent-message history whether the doc is local
// (FsControlChannel) or cloud-promoted (Supabase). Best-effort: it never errors the
// agent's turn (no active doc / not logged in / unparseable payload → silent no-op),
// and it rides the existing message channel — no new transport, no local socket.

/** The plan doc the agent is working on in `cwd`: the most-recently-active sidecar whose
 *  document path is at or under `cwd`. Null when none — so relay no-ops on ordinary,
 *  non-inplan turns. Works for local and cloud docs alike (both keep a sidecar with an
 *  `originalPath` + control log). */
export function activeDocForCwd(cwd: string): string | null {
  const root = sidecarRoot();
  if (!existsSync(root)) return null;
  // Compare *realpaths* so the under-CWD test survives symlinks (macOS /var → /private/var),
  // but return the doc's STORED path so docPaths() keys the same sidecar the editor uses.
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const base = real(cwd);
  let best: { file: string; mtime: number } | null = null;
  for (const entry of readdirSync(root)) {
    try {
      const dir = join(root, entry);
      const orig = readStatus(join(dir, "status.json")).originalPath;
      if (!orig) continue;
      const rel = relative(base, real(orig));
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue; // not strictly under cwd
      const logPath = join(dir, "log.jsonl");
      const mtime = existsSync(logPath) ? statSync(logPath).mtimeMs : 0;
      if (!best || mtime > best.mtime) best = { file: resolve(orig), mtime };
    } catch {
      /* skip an unreadable sidecar */
    }
  }
  return best?.file ?? null;
}

/** Extract the note text from an agent hook payload, or null to no-op. Claude Code and
 *  Codex hooks both deliver one JSON object on stdin; Codex `notify` passes JSON as the
 *  last CLI argument. Tool events become a terse "▸ name" activity line. */
// Intra-turn flushing: a per-session cursor tracks how many assistant text blocks we've
// already relayed from the agent's transcript, so each tool-hook (which fires repeatedly
// DURING a turn) can flush the new prose the agent has written so far — sentences arrive as
// the agent works, not in one dump at turn end. Keyed by the agent's session id (or its
// transcript path), stored outside the per-doc sidecars.
function relayCursorPath(sessionKey: string): string {
  const id = createHash("sha1").update(sessionKey).digest("hex").slice(0, 16);
  return join(sidecarRoot(), ".relay-cursors", `${id}.json`);
}
function readRelayCursor(sessionKey: string): number {
  try {
    const v = JSON.parse(readFileSync(relayCursorPath(sessionKey), "utf8")) as { sent?: unknown };
    return typeof v.sent === "number" && v.sent >= 0 ? v.sent : 0;
  } catch {
    return 0;
  }
}
function writeRelayCursor(sessionKey: string, sent: number): void {
  try {
    const p = relayCursorPath(sessionKey);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ sent }) + "\n");
  } catch {
    /* cursor is an optimization; losing it only risks a re-send */
  }
}

/** Assistant text blocks (in order) from a Claude/Codex-style JSONL transcript — one per
 *  completed assistant text message. Defensive about shape; [] if unreadable/unknown. */
export function transcriptTextBlocks(path: string): string[] {
  const out: string[] = [];
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const msg = (e.message ?? e) as Record<string, unknown>;
    const role = e.type ?? (msg as { role?: unknown }).role;
    if (role !== "assistant") continue;
    const content = (msg as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const c of content) {
        const cc = c as { type?: unknown; text?: unknown };
        if (cc.type === "text" && typeof cc.text === "string" && cc.text.trim()) out.push(cc.text.trim());
      }
    } else if (typeof content === "string" && content.trim()) {
      out.push(content.trim());
    }
  }
  return out;
}

/** The notes to relay for one agent-hook firing: any NEW assistant prose since the session
 *  cursor (so it streams intra-turn at tool boundaries), then a "▸ tool" activity line for a
 *  tool event. Falls back to the payload's final message when no transcript is available
 *  (e.g. Codex `notify`). Advances the cursor as a side effect. */
export function notesFromHook(kind: string, stdin: string, argv: string[]): string[] {
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const parse = (s: string): Record<string, unknown> => {
    try {
      return s.trim() ? (JSON.parse(s.trim()) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const notes: string[] = [];
  if (kind === "codex-notify") {
    // `notify` is per-turn (no transcript): just the final message.
    const last = str(parse(argv[argv.length - 1] ?? "")["last-assistant-message"]);
    if (last) notes.push(last);
    return notes;
  }
  const p = parse(stdin);
  const transcript = str(p.transcript_path);
  const sessionKey = str(p.session_id) || transcript;
  const blocks = transcript && existsSync(transcript) && sessionKey ? transcriptTextBlocks(transcript) : [];
  if (blocks.length > 0) {
    const sent = readRelayCursor(sessionKey);
    for (let i = Math.max(0, sent); i < blocks.length; i++) notes.push(blocks[i]!);
    if (blocks.length !== sent) writeRelayCursor(sessionKey, blocks.length); // advance only on a non-empty transcript
  } else {
    // No transcript, or a transcript whose shape we don't recognize (e.g. Codex) → don't drop
    // the prose: fall back to the payload's final assistant message. Cursor is left untouched.
    const last = str(p.last_assistant_message);
    if (last) notes.push(last);
  }
  if (kind === "claude-tool" || kind === "codex-tool") {
    const line = toolActivityText(p.tool_name, p.tool_input);
    if (line) notes.push(`▸ ${line}`); // activity line, after any prose the agent wrote first
  }
  return notes;
}

/** Append a human-facing agent note onto the doc's control channel, routed to wherever the
 *  doc lives (local fs or cloud). Best-effort; swallows all errors. */
async function relayText(file: string, text: string): Promise<void> {
  try {
    const route = routeFor(file, "message", []);
    if (route.kind === "cloud") {
      const backend = await remoteBackend(route.docId, "cli-agent");
      if (!backend) return; // not logged in → skip silently
      await backend.channel.append({ actor: "agent", type: LogEventType.AgentMessage, payload: { text } });
    } else if (route.kind === "local") {
      const p = docPaths(file);
      mkdirSync(p.controlDir, { recursive: true });
      await new FsControlChannel(p).append({ actor: "agent", type: LogEventType.AgentMessage, payload: { text } });
    }
    // reconcile → skip: a relay must never force a sync decision.
  } catch {
    /* relay is best-effort; never break the agent's turn */
  }
}

/** Report a relay outcome.
 *
 *  In AGENT-HOOK mode (`--hook …`) stdout must be a BARE `{}`. Codex validates a PostToolUse
 *  hook's stdout against its own output schema and treats an object carrying keys it does not
 *  define as invalid output — which surfaced as "hook returned invalid post-tool-use JSON
 *  output" on EVERY tool call, our `{"status":…}` being exactly such an object. An empty object
 *  has no unknown keys and means "no decision" to both agents' schemas (Claude Code ignores a
 *  hook's stdout unless it carries a decision field). The status line therefore stays for
 *  `--text` (human/debug) invocations, and INPLAN_RELAY_DEBUG=1 mirrors it to stderr, which no
 *  agent parses. */
function relayStatus(obj: Record<string, unknown>, hookMode: boolean): void {
  if (!hookMode) {
    output(obj);
    return;
  }
  process.stdout.write("{}\n");
  if (process.env.INPLAN_RELAY_DEBUG === "1") process.stderr.write(`inplan: relay ${JSON.stringify(obj)}\n`);
}

/** `inplan relay` — invoked by an agent hook (see install-skill). Resolves the active plan doc
 *  for the CWD and relays the agent's new prose + tool activity to its editor. Always exits 0
 *  (best-effort). Resolves the doc FIRST so a no-op never advances the transcript cursor. */
async function doRelay(args: string[]): Promise<void> {
  // Read before the first status write: `--hook` selects hook mode, `--text` stays human-facing.
  const hookMode = args.some((a) => a === "--hook" || a.startsWith("--hook="));
  const file = activeDocForCwd(process.cwd());
  if (!file) {
    relayStatus({ status: "relay_skipped", reason: "no_active_doc" }, hookMode);
    return;
  }
  const hook = getFlag(args, "hook");
  let notes: string[];
  if (hook) {
    let stdin = "";
    // codex-notify carries its payload in argv, not stdin — skip the fd0 read (which could
    // block on a TTY with no piped input). All other hooks deliver JSON on stdin.
    if (hook !== "codex-notify") {
      try {
        stdin = readFileSync(0, "utf8");
      } catch {
        /* no stdin available */
      }
    }
    notes = notesFromHook(hook, stdin, process.argv);
  } else {
    const t = getFlag(args, "text");
    notes = t === undefined ? [] : [hasFlag(args, "activity") ? `▸ ${t}` : t];
  }
  const clean = notes.map((n) => n.trim().slice(0, 2000)).filter(Boolean); // cap each note
  if (clean.length === 0) {
    relayStatus({ status: "relay_skipped", reason: "no_text" }, hookMode);
    return;
  }
  for (const n of clean) await relayText(file, n);
  relayStatus({ status: "relayed", count: clean.length }, hookMode);
}

function skillTargets(): { name: string; root: string; target: string }[] {
  const home = homedir();
  return [
    { name: "Claude Code", root: join(home, ".claude"), target: join(home, ".claude", "skills", "inplan", "SKILL.md") },
    { name: "Pi", root: join(home, ".pi", "agent"), target: join(home, ".pi", "agent", "skills", "inplan", "SKILL.md") },
    { name: "Codex", root: join(home, ".codex"), target: join(home, ".codex", "skills", "inplan", "SKILL.md") },
  ];
}

/** Scoped auto-approval rules merged into Claude Code's user settings: the inplan CLI,
 *  editing plan files, and the ~/.inplan sidecars (control log / canonical / proposed /
 *  backups / status). The human reviews every change in the inplan app, so these never
 *  need a per-edit prompt. Deliberately narrow — NOT a global permission bypass. */
// NB: no `Write(...)` rules — an `Edit(<path>)` rule already covers ALL file-editing tools (Write
// included), and Claude Code's permission system ignores `Write(<path>)` rules and warns about them.
const SKILL_ALLOW = ["Bash(inplan *)", "Edit(**/*.plan.md)", "Read(~/.inplan/**)", "Edit(~/.inplan/**)"];
// Rules earlier versions added that are now inert + warned-about — pruned on merge (below) so an
// existing install stops surfacing the warning. Only ever the exact rules we added, never a user's.
const SKILL_ALLOW_OBSOLETE = ["Write(**/*.plan.md)", "Write(~/.inplan/**)"];
const SKILL_DIRS = ["~/.inplan/"]; // sidecars live outside the project cwd; grant file access there

/** Merge {@link SKILL_ALLOW} / {@link SKILL_DIRS} into `~/.claude/settings.json`, preserving
 *  everything else and de-duplicating. Returns whether it changed anything. Never throws and
 *  never clobbers an unparseable / non-object settings file. */
function grantClaudePermissions(claudeRoot: string): boolean {
  const settingsPath = join(claudeRoot, "settings.json");
  let settings: Record<string, unknown> = {};
  try {
    if (existsSync(settingsPath)) {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false; // don't clobber
      settings = parsed as Record<string, unknown>;
    }
  } catch {
    return false; // unparseable — leave the user's settings untouched
  }
  // A plain object only — an array (or null) for `permissions` would silently drop our
  // allow/additionalDirectories keys on JSON.stringify (and falsely report a grant).
  const rawPerms = settings.permissions;
  const perms = (rawPerms && typeof rawPerms === "object" && !Array.isArray(rawPerms) ? rawPerms : {}) as Record<string, unknown>;
  let allow = Array.isArray(perms.allow) ? (perms.allow as string[]) : [];
  const dirs = Array.isArray(perms.additionalDirectories) ? (perms.additionalDirectories as string[]) : [];
  let changed = false;
  // Prune the now-obsolete Write(...) rules a prior install added (Edit already covers Write, and
  // these trip a Claude Code warning). Only these exact strings — never a user's own Write rules.
  const beforePrune = allow.length;
  allow = allow.filter((r) => !SKILL_ALLOW_OBSOLETE.includes(r));
  if (allow.length !== beforePrune) changed = true;
  for (const r of SKILL_ALLOW) {
    if (!allow.includes(r)) {
      allow.push(r);
      changed = true;
    }
  }
  for (const d of SKILL_DIRS) {
    if (!dirs.includes(d)) {
      dirs.push(d);
      changed = true;
    }
  }
  if (!changed) return false;
  perms.allow = allow;
  perms.additionalDirectories = dirs;
  settings.permissions = perms;
  // Atomic: write a sibling temp file then rename over the target, so a crash mid-write
  // can never leave a truncated/corrupt settings.json. Honors the "never throws" contract.
  try {
    const tmp = settingsPath + ".tmp";
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
    renameSync(tmp, settingsPath);
  } catch {
    return false;
  }
  return true;
}

// Agent-console relay hooks per agent: event → the `inplan relay --hook` command the
// agent runtime fires. Claude Code + Codex share the Claude-style hooks schema
// (`<settings>.hooks.<Event>`). Installed by `install-skill` (extends the #49 scoped grant).
const CLAUDE_RELAY_HOOKS = [
  { event: "Stop", command: "inplan relay --hook claude-stop" },
  { event: "PostToolUse", command: "inplan relay --hook claude-tool" },
];
const CODEX_RELAY_HOOKS = [
  { event: "Stop", command: "inplan relay --hook codex-stop" },
  { event: "PostToolUse", command: "inplan relay --hook codex-tool" },
];

/** Merge command-hooks into a Claude/Codex-style hooks object (`obj.hooks.<Event>` = array
 *  of groups, each `{ hooks: [{ type:"command", command }] }`). Idempotent — skips a command
 *  already present under its event. Returns whether it changed anything. */
function mergeRelayHooks(settings: Record<string, unknown>, entries: { event: string; command: string }[]): boolean {
  const raw = settings.hooks;
  const hooks = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  let changed = false;
  for (const { event, command } of entries) {
    const existing = hooks[event];
    // Coerce to the array shape WITHOUT clobbering a user's config: an array is used as-is;
    // a single hook-group object is wrapped; any other non-array (string / unknown shape) is
    // left untouched and skipped (we'd rather not install our hook than overwrite it).
    let arr: Array<Record<string, unknown>>;
    if (Array.isArray(existing)) {
      arr = existing as Array<Record<string, unknown>>;
    } else if (existing === undefined) {
      arr = [];
    } else if (existing && typeof existing === "object" && Array.isArray((existing as { hooks?: unknown }).hooks)) {
      arr = [existing as Record<string, unknown>]; // a lone group object → wrap into an array
    } else {
      continue; // unknown non-array shape → don't touch it
    }
    const present = arr.some((g) => {
      const hs = (g as { hooks?: unknown }).hooks;
      return Array.isArray(hs) && hs.some((h) => (h as { command?: unknown })?.command === command);
    });
    if (!present) {
      arr.push({ hooks: [{ type: "command", command }] });
      changed = true;
    }
    hooks[event] = arr;
  }
  if (changed) settings.hooks = hooks;
  return changed;
}

/** Read a JSON config file into a plain object; `null` if it exists but isn't a JSON object
 *  (so we never clobber a file we don't understand). A missing file reads as `{}`. */
function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Atomic JSON write (sibling temp + rename). Returns false on any IO error. */
function writeJsonAtomic(path: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/** Install the agent-console relay hooks into Claude Code's settings.json (alongside the
 *  scoped permissions already written there). Idempotent, atomic, never clobbers. */
function installClaudeHooks(claudeRoot: string): boolean {
  const path = join(claudeRoot, "settings.json");
  const settings = readJsonObject(path);
  if (!settings || !mergeRelayHooks(settings, CLAUDE_RELAY_HOOKS)) return false;
  return writeJsonAtomic(path, settings);
}

/** Install the relay hooks into Codex's hooks.json (same schema, JSON form — avoids TOML).
 *  Idempotent, atomic, never clobbers. */
function installCodexHooks(codexRoot: string): boolean {
  const path = join(codexRoot, "hooks.json");
  const cfg = readJsonObject(path);
  if (!cfg || !mergeRelayHooks(cfg, CODEX_RELAY_HOOKS)) return false;
  return writeJsonAtomic(path, cfg);
}

// The Pi auto-loaded extension that relays turn messages + tool activity to `inplan relay`.
// The marker lets the installer re-write it on upgrade without clobbering a user's own file.
const PI_RELAY_MARKER = "// inplan-relay (managed by `inplan install-skill`)";
const PI_RELAY_EXTENSION = `${PI_RELAY_MARKER}
// Auto-loaded on every \`pi\` run from ~/.pi/agent/extensions/. Forwards the agent's per-turn
// message + per-tool activity to the inplan editor via \`inplan relay\` (which routes to the
// local or cloud doc). Fire-and-forget so it never stalls the agent.
import { spawn } from "node:child_process";

function relay(args) {
  try {
    const child = spawn("inplan", ["relay", ...args], { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    /* best-effort */
  }
}

function assistantText(message) {
  if (!message || message.role !== "assistant") return "";
  if (Array.isArray(message.content)) {
    return message.content.filter((c) => c && c.type === "text").map((c) => c.text).join(" ").trim();
  }
  return typeof message.content === "string" ? message.content.trim() : "";
}

export default function (pi) {
  // message_end fires per COMPLETED assistant message — so prose streams during the turn,
  // not in one dump at agent_end.
  pi.on("message_end", (event) => {
    const text = assistantText(event && event.message);
    if (text) relay(["--text", text]);
  });
  pi.on("tool_execution_start", (event) => {
    if (!event || !event.toolName) return;
    // Best-effort detail when Pi exposes the tool input on the event (field name varies):
    // Bash → first 30 chars of the command; file tools → the file (tail). Else the tool name.
    const a = event.args || event.toolInput || event.input || {};
    const clip = (s, head) => (s.length > 30 ? (head ? s.slice(0, 30) + "…" : "…" + s.slice(s.length - 30)) : s);
    let detail = "";
    if (event.toolName === "Bash" && typeof a.command === "string") detail = clip(a.command.replace(/\\s+/g, " ").trim(), true);
    else { const f = a.file_path || a.notebook_path || a.path; if (typeof f === "string" && f.trim()) detail = clip(f.trim(), false); }
    relay(["--activity", "--text", detail ? String(event.toolName) + ": " + detail : String(event.toolName)]);
  });
}
`;

/** Drop the Pi relay extension into ~/.pi/agent/extensions/. Writes only when absent or when
 *  our own marker is present but stale (idempotent upgrades) — never clobbers a user file. */
function installPiRelayExtension(piAgentRoot: string): boolean {
  const path = join(piAgentRoot, "extensions", "inplan-relay.ts");
  try {
    if (existsSync(path)) {
      const cur = readFileSync(path, "utf8");
      if (cur === PI_RELAY_EXTENSION) return false; // already current
      if (!cur.startsWith(PI_RELAY_MARKER)) return false; // a user's own file — leave it
    }
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, PI_RELAY_EXTENSION);
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Install the inplan skill into AI agents already present on this machine (the npm→skill
 * half of the bidirectional bootstrap; the skill→CLI half lives in SKILL.md's install
 * note). Guard-railed: opt-out via INPLAN_NO_SKILL_INSTALL, only touches agents that
 * already exist, never overwrites an existing skill (idempotent), and never throws — so
 * it's safe to run from `postinstall`. `--quiet` suppresses the JSON summary (postinstall).
 */
function doInstallSkill(args: string[]): void {
  const quiet = hasFlag(args, "quiet");
  if (process.env.INPLAN_NO_SKILL_INSTALL) {
    if (!quiet) output({ status: "skipped", reason: "INPLAN_NO_SKILL_INSTALL" });
    return;
  }
  const src = bundledSkillPath();
  if (!src) {
    if (!quiet) output({ status: "unavailable" }); // dev/source — nothing bundled to install
    return;
  }
  const installed: string[] = [];
  for (const a of skillTargets()) {
    try {
      if (!existsSync(a.root)) continue; // agent not installed → leave it alone
      if (!existsSync(a.target)) {
        mkdirSync(dirname(a.target), { recursive: true });
        copyFileSync(src, a.target);
        installed.push(a.name);
        process.stderr.write(`inplan: installed the inplan skill into ${a.name} (${a.target}). Set INPLAN_NO_SKILL_INSTALL=1 to skip.\n`);
      }
      // Claude Code: also grant scoped auto-approval so the agent doesn't prompt on plan-file
      // / sidecar edits + the inplan CLI (the human reviews every change in the app). Runs even
      // when the skill was already present, so existing installs pick up the grant.
      if (a.name === "Claude Code" && grantClaudePermissions(a.root)) {
        process.stderr.write(`inplan: granted scoped auto-approval (plan files + ~/.inplan + inplan CLI) in ${join(a.root, "settings.json")}.\n`);
      }
      // Agent-console relay: configure each agent's own hooks (launch-independent) to relay
      // the agent's turn message + tool activity to the editor. Runs even when the skill was
      // already present, so existing installs pick up the relay.
      if (a.name === "Claude Code" && installClaudeHooks(a.root)) {
        process.stderr.write(`inplan: configured the agent-console relay hooks in ${join(a.root, "settings.json")}.\n`);
      }
      if (a.name === "Codex" && installCodexHooks(a.root)) {
        process.stderr.write(`inplan: configured the agent-console relay hooks in ${join(a.root, "hooks.json")}.\n`);
      }
      if (a.name === "Pi" && installPiRelayExtension(a.root)) {
        process.stderr.write(`inplan: installed the agent-console relay extension in ${join(a.root, "extensions", "inplan-relay.ts")}.\n`);
      }
    } catch {
      /* never fail an install over a skill copy / settings merge */
    }
  }
  if (!quiet) output({ status: "ok", installed });
}

/** Revoke the current server-side session when possible, then forget stored credentials. */
async function doLogout(): Promise<void> {
  const { revoked } = await revokeAndClearAuth();
  output({ status: "logged_out", revoked });
}

/**
 * Collaborate on Cloud: create + seed a cloud `documents` row from a local file in
 * one of the user's writable orgs, then promote the local file's status to point
 * at it. After this, the running `wait` (and future `open`/`wait`) follow the doc
 * into the cloud (slice 2b). The editor's "Collaborate on Cloud" menu item shells
 * out to this.
 */
export async function doUpload(file: string, args: string[]): Promise<void> {
  const s = await authedSession();
  if (!s) {
    process.stderr.write("inplan: not logged in (or session expired) — run `inplan login`\n");
    process.exit(1);
  }
  const orgSlug = getFlag(args, "org");
  const { data: mems, error } = await s.db.from("memberships").select("org_id, role, orgs(slug, name)").in("role", ["owner", "editor"]);
  if (error) {
    process.stderr.write(`inplan upload: ${error.message}\n`);
    process.exit(1);
  }
  type Row = { org_id: string; orgs: { slug: string | null; name: string } | { slug: string | null; name: string }[] | null };
  const rows = (mems ?? []) as Row[];
  const orgOf = (r: Row) => (Array.isArray(r.orgs) ? r.orgs[0] : r.orgs) ?? null;
  const pick = rows.find((r) => (orgSlug ? orgOf(r)?.slug === orgSlug : true));
  if (!pick) {
    process.stderr.write(`inplan upload: no organization you can write to${orgSlug ? ` matching "${orgSlug}"` : ""}\n`);
    process.exit(1);
  }
  const org = orgOf(pick);

  const body = existsSync(file) ? readFileSync(file, "utf8") : "";
  // Provenance: stamp the doc with its git repo + repo-relative path so the cloud
  // locator mirrors the source (relative MD links then resolve the same on the web).
  const prov = gitProvenance(file);
  const repo = getFlag(args, "repo") ?? prov.repo;
  const path = getFlag(args, "path") ?? prov.path;
  const title = firstHeading(body) ?? basename(path);

  // Create through the shared create_document RPC (the single source of truth for the active-doc
  // cap + LRU eviction) so `inplan upload` behaves identically to the web plan-list and the editor
  // Create/Move. Without --evict-lru it is a SIDE-EFFECT-FREE probe: at the cap it returns
  // {status:'limit', ...} and writes nothing, so the desktop can confirm before deactivating the
  // LRU. With --evict-lru the confirmed call deactivates the LRU then inserts. The RPC stamps the
  // owner (auth.uid()) so the uploader owns the doc (M4.8 doc scope).
  const { data: res, error: de } = await s.db.rpc("create_document", {
    p_org: pick.org_id,
    p_repo: repo,
    p_path: path,
    p_title: title,
    p_body: body,
    p_draft_pending: false,
    p_evict_lru: hasFlag(args, "evict-lru"),
  });
  const out0 = res as { status?: string; id?: string; limit?: number; lru_id?: string; lru_title?: string } | null;
  if (de || !out0) {
    process.stderr.write(`inplan upload: ${de?.message ?? "could not create the cloud document"}\n`);
    process.exit(1);
  }
  // At the cap (and not confirmed): emit the limit + the LRU and stop — NOTHING was created or
  // deactivated. The desktop parses this to confirm, then re-runs `upload <file> --evict-lru`.
  if (out0.status === "limit") {
    output({ status: "limit", limit: out0.limit ?? 0, lru: { id: out0.lru_id ?? "", title: out0.lru_title ?? "" } });
    return;
  }
  // The doc already exists at this locator (a re-upload): adopt the existing row so the upload is
  // idempotent — point the local status at it instead of failing.
  let cloudDocId: string;
  if (out0.status === "exists") {
    const { data: ex } = await s.db.from("documents").select("id").eq("org_id", pick.org_id).eq("repo", repo).eq("path", path).maybeSingle();
    const exId = (ex as { id?: string } | null)?.id;
    if (!exId) {
      process.stderr.write("inplan upload: a document already exists at this path but could not be resolved\n");
      process.exit(1);
    }
    cloudDocId = exId;
  } else if (out0.status === "created" && out0.id) {
    cloudDocId = out0.id;
  } else {
    process.stderr.write("inplan upload: could not create the cloud document\n");
    process.exit(1);
  }

  // Migrate any pre-existing local images (pasted while the doc was still local, so they're
  // relative links into a sibling `.assets/` folder) into the cloud bucket, and rewrite the body's
  // links to the resulting public URLs — otherwise the doc arrives in the cloud with links into a
  // folder that has no counterpart there. Applied to the file on disk too so the local copy's hash
  // matches what's now stored in the cloud (status.lastSyncedHash below), keeping the next
  // local⇄cloud reconcile check honest. Best-effort: a migration failure must not fail the promote
  // itself — the doc is already created; the human can always fall back to re-pasting the images
  // once collaborating in the cloud.
  //
  // Only for a brand-new row (out0.status === "created"): under the unified-Yjs model the collab
  // hub is the SOLE writer of `documents.body` (materialized from the live CRDT) once a doc has
  // ever been touched there. A freshly-created row has no hub session yet, so writing its body
  // here is safe; re-running `upload` against an EXISTING doc (out0.status === "exists") must
  // never do this write — it would race the hub and can silently clobber edits made in the cloud
  // that this local file hasn't pulled (flagged in review: cubic-dev-ai + melly-lgtm on PR #91).
  let finalBody = body;
  if (out0.status === "created") {
    try {
      const migrated = await migrateLocalImages(body, dirname(file), s.db, pick.org_id, cloudDocId);
      if (migrated.migrated > 0) {
        // Optimistic concurrency, conditioned on CONTENT rather than time: under the unified-Yjs
        // model the collab hub can attach to this doc at any point after create_document returns
        // (the row already exists, so a human could open it) and start materializing ITS OWN
        // writes to documents.body — an unconditional write here would race it. `.eq("body",
        // body)` conditions on the exact original body this migration was derived from, so the
        // write only commits if nothing else touched the row first. Unlike a timestamp baseline,
        // this closes the create→baseline-read window (there's no separate baseline read to race)
        // and is immune to client clock skew (flagged in review: melly-lgtm on PR #91).
        const { data: updatedRows, error: updateErr } = await s.db
          .from("documents")
          .update({ body: migrated.body, updated_at: new Date().toISOString() })
          .eq("id", cloudDocId)
          .eq("body", body)
          .select("id");
        if (updateErr) {
          await cleanupOrphanedUploads(s.db, migrated.uploadedPaths);
          throw new Error(`cloud write failed: ${updateErr.message}`);
        }
        if (!updatedRows || updatedRows.length === 0) {
          await cleanupOrphanedUploads(s.db, migrated.uploadedPaths);
          // A re-run of `upload` against this now-`created` doc resolves to `status: "exists"`,
          // and the whole migration block above is gated to `status: "created"` only — so a retry
          // cannot actually re-attempt this migration. Say what's actually true instead of
          // promising a retry that doesn't happen (flagged in review: cubic-dev-ai on PR #91).
          throw new Error(
            "the document changed in the cloud while migrating images (a live session attached first) — not overwriting it; the local images were not migrated, re-paste them once you're collaborating on this doc in the cloud",
          );
        }
        // The cloud write succeeded — a failure past this point is a DIFFERENT failure (the
        // images and the cloud body are already correct), so it must not be reported as "the
        // cloud write failed", and finalBody must reflect whatever actually ends up on disk
        // rather than what we merely intended to write (flagged in review: cubic-dev-ai on #91).
        //
        // `migrated.body` is derived from the `body` snapshot read at the very top of doUpload —
        // before create_document, the baseline read, and every network upload. If the local file
        // was edited during that window, writing the stale snapshot back would silently discard
        // those edits. Compare against what's actually on disk right now and skip the write (the
        // cloud copy already has the correct image links; only the local file needs reconciling)
        // rather than clobbering unrelated changes (flagged in review: cubic-dev-ai on PR #91).
        const onDiskNow = existsSync(file) ? readFileSync(file, "utf8") : null;
        if (onDiskNow !== null && onDiskNow !== body) {
          finalBody = onDiskNow;
          throw new Error(
            "the local file changed while migrating images, so it was left untouched to avoid discarding those edits — the cloud copy already has the migrated image links; open this doc in the editor to reconcile",
          );
        }
        try {
          writeFileSync(file, migrated.body);
          finalBody = migrated.body;
        } catch (e) {
          finalBody = existsSync(file) ? readFileSync(file, "utf8") : body;
          throw new Error(
            `the cloud copy was updated, but writing it back to the local file failed (${e instanceof Error ? e.message : String(e)}) — the local file is now stale; open this doc in the editor (or re-run \`inplan wait\`) to pull the migrated body back down`,
          );
        }
      }
    } catch (e) {
      process.stderr.write(`inplan upload: image migration failed (${e instanceof Error ? e.message : String(e)})\n`);
    }
  }

  const status: DocStatus = {
    location: "cloud",
    cloudDocId,
    originalPath: file,
    lastSyncedHash: hashBody(finalBody),
    ...(org?.slug ? { cloudLocator: { org: org.slug, repo, path } } : {}),
  };
  writeStatus(docPaths(file).statusPath, status);
  output({ status: "uploaded", cloudDocId, ...(org?.slug ? { locator: { org: org.slug, repo, path } } : {}) });
}

/** Extensions this uploader accepts, mapped to their Storage `Content-Type` — kept in step with
 *  the cloud edition's own asset MIME map and with the `doc-images` bucket's allowed types. An
 *  extension this map offers but the bucket does not allow is rejected at upload; an extension the
 *  bucket allows but this map omits falls back to png, same as the local `asset:save` write path. */
const ASSET_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
};
const ASSET_BUCKET = "doc-images";

/** Upload one image's bytes to the `doc-images` bucket at `orgId/docId/image-<stamp>[-n].<ext>`,
 *  disambiguating on a name collision (409) — shared by `doAssetUpload` (a single live paste) and
 *  {@link migrateLocalImages} (a promote-time batch). Returns the storage path (needed to clean up
 *  an orphaned upload if the caller's body commit doesn't land) and public URL, or null on a real
 *  (non-collision) failure. */
async function uploadAssetBytes(db: SupabaseClient, orgId: string, docId: string, bytes: Buffer, ext: string): Promise<{ path: string; url: string } | null> {
  // hasOwnProperty, not a truthy lookup: ASSET_MIME_BY_EXT[ext] is truthy for inherited
  // Object.prototype names too ("constructor", "toString"), which would pick a bogus extension.
  // The cloud edition's own uploader guards this the same way.
  const safeExt = Object.prototype.hasOwnProperty.call(ASSET_MIME_BY_EXT, ext) ? ext : "png";
  const contentType = ASSET_MIME_BY_EXT[safeExt]!;
  const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14); // YYYYMMDDHHMMSS
  // An unguessable per-attempt suffix, not just a small counter: `stamp` only has 1s resolution,
  // so a batch (migrateLocalImages promoting several pre-existing images at once) can easily put
  // more than a handful of uploads in the same second — a fixed n<=5 counter-only name would run
  // out of retries and silently strand the 7th+ image as a still-local, still-broken-in-the-cloud
  // link (flagged in review: coderabbitai on PR #91). The loop remains only as a defensive
  // fallback for the now-vanishingly-rare case of two random suffixes actually colliding.
  for (let n = 0; n <= 5; n++) {
    const suffix = randomBytes(4).toString("hex");
    const name = `image-${stamp}-${suffix}.${safeExt}`;
    const path = `${orgId}/${docId}/${name}`;
    const { error } = await db.storage.from(ASSET_BUCKET).upload(path, bytes, { contentType });
    if (!error) return { path, url: db.storage.from(ASSET_BUCKET).getPublicUrl(path).data.publicUrl };
    if (error.status !== 409) return null; // not a name collision — a real failure, don't retry
  }
  return null; // exhausted collision retries
}

/** Best-effort delete of images that {@link migrateLocalImages} already uploaded but whose body
 *  commit didn't land (lost the CAS race, or the update itself failed) — otherwise they'd sit in
 *  the bucket forever, unreferenced by any document (flagged in review: cubic-dev-ai on PR #91).
 *  Never throws: this runs while already handling one failure, and a cleanup error here must not
 *  mask or replace it — a stranded object is a much smaller problem than losing the real error. */
async function cleanupOrphanedUploads(db: SupabaseClient, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    await db.storage.from(ASSET_BUCKET).remove(paths);
  } catch {
    // best-effort — swallow
  }
}

/**
 * Upload a pasted/picked image straight to the cloud `doc-images` bucket instead of writing it
 * next to the local file — the desktop app calls this when it's live-connected to a cloud doc
 * (Collaborate on Cloud), so a locally pasted image never needs a later migration. `--bytes-file`
 * points at a temp file the caller (Electron main) wrote the raw bytes to; this command only
 * reads it — the caller owns its lifecycle (creation + cleanup).
 *
 * Takes an already-resolved cloud doc id so both entry points share one body: a promoted local
 * file (`asset-upload <file>`, id from the status sidecar) and a doc attached by id alone
 * (`asset-upload --remote <id>`), which has no sidecar to read a location from.
 */
export async function doAssetUploadForDoc(cloudDocId: string, args: string[]): Promise<void> {
  const bytesFile = getFlag(args, "bytes-file");
  if (!bytesFile) {
    process.stderr.write("inplan asset-upload: usage: inplan asset-upload <file|--remote DOC_ID> --bytes-file <path> [--ext <ext>]\n");
    process.exit(64);
  }
  const s = await authedSession();
  if (!s) {
    process.stderr.write("inplan: not logged in (or session expired) — run `inplan login`\n");
    process.exit(1);
  }
  // The bucket's insert policy checks the path's org segment against `documents.org_id` itself,
  // so this lookup doubles as the ownership check — an
  // upload for a doc this session can't write to fails the RLS check with the wrong org anyway.
  // That holds for the `--remote` entry point too: an id the session can't read resolves to no
  // org and stops here, so passing an arbitrary doc id grants nothing.
  const { data: doc, error: docErr } = await s.db.from("documents").select("org_id").eq("id", cloudDocId).maybeSingle();
  const orgId = (doc as { org_id?: string } | null)?.org_id;
  if (docErr || !orgId) {
    process.stderr.write(`inplan asset-upload: ${docErr?.message ?? "could not resolve the document's organization"}\n`);
    process.exit(1);
  }
  const requestedExt = (getFlag(args, "ext") ?? "png").toLowerCase();
  const bytes = readFileSync(bytesFile);
  // uploadAssetBytes falls back to png for an unrecognized extension, so hash under the extension
  // it will ACTUALLY store — otherwise a `.bmp` paste registers under 'bmp' and never matches the
  // 'png' object it produced, and every repeat paste uploads again.
  const storedExt = Object.prototype.hasOwnProperty.call(ASSET_MIME_BY_EXT, requestedExt) ? requestedExt : "png";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  // Pasting the same screenshot twice is the common case this catches — the editor hands us bytes,
  // not a path, so there's nothing else that could recognize it as a repeat.
  const known = await assetPathByContent(s.db, cloudDocId, sha256, storedExt);
  if (known) {
    output({ status: "uploaded", relPath: s.db.storage.from(ASSET_BUCKET).getPublicUrl(known).data.publicUrl, reused: true });
    return;
  }
  const uploaded = await uploadAssetBytes(s.db, orgId, cloudDocId, bytes, requestedExt);
  if (!uploaded) {
    process.stderr.write("inplan asset-upload: upload failed\n");
    process.exit(1);
  }
  await rememberAsset(s.db, cloudDocId, sha256, storedExt, uploaded.path);
  output({ status: "uploaded", relPath: uploaded.url });
}

/** `asset-upload <file>` — a local file promoted to the cloud, whose doc id lives in its status
 *  sidecar. A doc attached by id alone goes through `doAssetUploadForDoc` instead. */
export async function doAssetUpload(file: string, args: string[]): Promise<void> {
  const status = readStatus(docPaths(file).statusPath);
  if (status.location !== "cloud" || !status.cloudDocId) {
    process.stderr.write("inplan asset-upload: document is not in the cloud — for a doc you attached by id, use `inplan asset-upload --remote <docId>`\n");
    process.exit(1);
  }
  await doAssetUploadForDoc(status.cloudDocId, args);
}

/** A Markdown image reference: `![alt](<dest>)` (the angle-bracket form the editor writes for
 *  asset:save — needed because `<docname>.assets/…` can contain spaces) or the bare `![alt](dest)`
 *  form (no unescaped whitespace/parens, which the bracket-less destination syntax can't carry). */
const IMAGE_REF_RE = /!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^()\s]+))\s*\)/g;

/** True for a relative path (not a URL) — mirrors the renderer's image-src resolver
 *  (`markdown.ts`) so promote-time migration and live rendering agree on what counts as "local". */
function isLocalRelativePath(dest: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(dest) && !dest.startsWith("//") && !dest.startsWith("/");
}

/** `[start, end)` byte ranges of `body` that are inside a fenced code block (``` or ~~~, either
 *  character repeated 3+ times to open, closed by a line starting with 3+ of the SAME character)
 *  or an inline code span (`` `...` ``). An `![](...)` written as a documentation/example inside
 *  either is a code sample, not a real asset reference, and must never be read off disk, uploaded,
 *  or rewritten (flagged in review: cubic-dev-ai on PR #91). Not a full CommonMark parser — good
 *  enough to keep migration from treating example text as real links. */
function codeRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const fenceRe = /^(`{3,}|~{3,})/;
  let offset = 0;
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let fenceStart = 0;
  for (const line of body.split("\n")) {
    const m = fenceRe.exec(line.trimStart());
    if (fenceChar) {
      if (m && m[1]![0] === fenceChar && m[1]!.length >= fenceLen) {
        ranges.push([fenceStart, offset + line.length]);
        fenceChar = null;
      }
    } else if (m) {
      fenceChar = m[1]![0]!;
      fenceLen = m[1]!.length;
      fenceStart = offset;
    }
    offset += line.length + 1; // + the \n split() consumed
  }
  if (fenceChar) ranges.push([fenceStart, body.length]); // an unterminated fence runs to EOF
  // Inline spans, outside any fence already captured above — CommonMark's exact backtick-count
  // matching isn't needed here, only "don't treat this as a real link".
  for (const m of body.matchAll(/`[^`\n]*`/g)) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

function inRange(ranges: Array<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** The doc-images content registry (`doc_assets`): which bytes this document already holds, and
 *  under which object. Object names are random by design — the bucket is public, so a
 *  content-derived name would let anyone with a candidate file probe whether it's in a given
 *  doc — so "do you already have these bytes?" can't be asked of storage itself. It's asked here.
 *
 *  Both helpers FAIL OPEN. A cloud that predates the table, a denied select, any error at all:
 *  the caller uploads, exactly as it did before this existed. Reusing an object is an
 *  optimization; uploading a second copy is only waste. Treating a lookup failure as fatal would
 *  trade a duplicate object for a failed promote, which is much worse. */
async function assetPathByContent(db: SupabaseClient, docId: string, sha256: string, ext: string): Promise<string | null> {
  try {
    const { data, error } = await db
      .from("doc_assets")
      .select("object_path")
      .eq("doc_id", docId)
      .eq("sha256", sha256)
      .eq("ext", ext)
      .maybeSingle();
    if (error) return null;
    const path = (data as { object_path?: string } | null)?.object_path;
    return typeof path === "string" && path.length > 0 ? path : null;
  } catch {
    return null;
  }
}

/** Record an upload so a later sync can reuse it. Best-effort for the same reason: a doc whose
 *  registry write failed still has a correct body pointing at a real object — it just won't get
 *  the reuse next time. Never let this failure surface as a promote failure. */
async function rememberAsset(db: SupabaseClient, docId: string, sha256: string, ext: string, objectPath: string): Promise<void> {
  try {
    await db.from("doc_assets").insert({ doc_id: docId, sha256, ext, object_path: objectPath });
  } catch {
    // best-effort — swallow
  }
}

/**
 * Scan `body` for local relative image links, upload each referenced file (resolved against
 * `docDir`) to the cloud `doc-images` bucket, and rewrite the links to the resulting public URLs.
 * Run at promote time (`inplan upload`) so a doc pasted into while still local doesn't arrive in
 * the cloud with links into a `.assets/` folder that has no counterpart there — otherwise the CLI
 * command genuinely would be pointless, since nothing would ever call it for the images that
 * matter most (the ones already in the doc when it's promoted). Best-effort per image: a missing
 * file or a failed upload just leaves that one link untouched rather than losing the reference.
 */
async function migrateLocalImages(
  body: string,
  docDir: string,
  db: SupabaseClient,
  orgId: string,
  docId: string,
): Promise<{ body: string; migrated: number; uploadedPaths: string[] }> {
  const excluded = codeRanges(body); // fenced/inline code — example text, never a real asset
  // Matches to actually migrate, keyed by their position (not just their destination string) —
  // position-keying is what lets the rewrite pass below leave a CODE EXAMPLE alone even when it
  // happens to name the exact same path as a real, migrated image elsewhere in the doc.
  const migrations = new Map<number, { dest: string; url: string }>();
  const uploadedByDest = new Map<string, { path: string; url: string }>(); // dest → upload, so a repeated real ref reuses one
  // content hash → upload. `uploadedByDest` only catches the SAME spelling twice; two different
  // links to byte-identical files (a screenshot copied into two folders, or the same asset
  // referenced by both a relative and a `./`-prefixed path) would each upload their own object,
  // leaving the bucket holding duplicate bytes under unrelated random names with no way to tell
  // afterwards that they're the same image. Keying the second cache on the bytes collapses those
  // to one upload and one URL.
  const uploadedByHash = new Map<string, { path: string; url: string }>();
  const uploadedPaths: string[] = []; // every bucket object actually created — the caller cleans these up on a failed body commit
  // A doc body isn't trusted-solely-authored input (cloned repos, collaborators, agents write
  // it), so a crafted `../../.ssh/id_ed25519`-style link must not let this read a file outside
  // the doc's own directory and publish it to the (public) bucket. Resolve symlinks on the root
  // once, up front — a missing docDir (shouldn't happen; the doc file itself was just read) means
  // nothing here can be verified as contained, so no image gets migrated rather than trusting an
  // unresolved path.
  let docDirReal: string;
  try {
    docDirReal = realpathSync(docDir);
  } catch {
    return { body, migrated: 0, uploadedPaths };
  }
  for (const m of body.matchAll(IMAGE_REF_RE)) {
    const dest = m[2] ?? m[3] ?? "";
    if (!dest || inRange(excluded, m.index) || !isLocalRelativePath(dest)) continue;
    const cached = uploadedByDest.get(dest);
    if (cached) {
      migrations.set(m.index, { dest, url: cached.url });
      continue;
    }
    const abs = resolve(docDir, dest);
    if (!existsSync(abs)) continue; // already dangling — nothing to migrate
    // Containment: resolve symlinks on this side too, so a symlink that LOOKS like it's inside
    // docDir can't point at a file outside it.
    let absReal: string;
    try {
      absReal = realpathSync(abs);
    } catch {
      continue;
    }
    const rel = relative(docDirReal, absReal);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    // Only a recognized image extension — never fall back to png here. Unlike the live-paste path
    // (doAssetUpload), where the bytes are known to be an image the user just picked, this reads
    // an arbitrary file off disk; an unrecognized extension is a reason to skip it, not to guess
    // and publish it as one anyway.
    const ext = extname(abs).slice(1).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ASSET_MIME_BY_EXT, ext)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(abs);
    } catch {
      continue;
    }
    // Extension is part of the key, not just the bytes: the same bytes served as `.png` and as
    // `.jpg` need their own objects, because the stored Content-Type comes from the extension and
    // reusing one object would hand back a URL that serves the wrong type for the other link.
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const contentKey = `${ext}:${sha256}`;
    const byHash = uploadedByHash.get(contentKey);
    if (byHash) {
      uploadedByDest.set(dest, byHash); // so a third ref to this same dest short-circuits earlier
      migrations.set(m.index, { dest, url: byHash.url });
      continue;
    }
    // Already uploaded by an earlier sync of this same doc (a demote → edit → promote cycle):
    // reuse that object instead of publishing a second copy of identical bytes under a new name.
    // NOT added to uploadedPaths — this run didn't create it, and the failed-commit cleanup must
    // never delete an object that earlier, still-referenced bodies resolve through.
    const known = await assetPathByContent(db, docId, sha256, ext);
    if (known) {
      const reused = { path: known, url: db.storage.from(ASSET_BUCKET).getPublicUrl(known).data.publicUrl };
      uploadedByDest.set(dest, reused);
      uploadedByHash.set(contentKey, reused);
      migrations.set(m.index, { dest, url: reused.url });
      continue;
    }
    const uploaded = await uploadAssetBytes(db, orgId, docId, bytes, ext);
    if (!uploaded) continue;
    await rememberAsset(db, docId, sha256, ext, uploaded.path);
    uploadedByDest.set(dest, uploaded);
    uploadedByHash.set(contentKey, uploaded);
    uploadedPaths.push(uploaded.path);
    migrations.set(m.index, { dest, url: uploaded.url });
  }
  if (migrations.size === 0) return { body, migrated: 0, uploadedPaths };
  // Rebuild by position rather than a global body.replace: alt text can itself contain parens
  // (`![a (x) b](img.png)`), so regex surgery on the whole match would rewrite the URL into the
  // alt text's parens instead of the destination; and a string-keyed replace would also rewrite a
  // CODE EXAMPLE that happens to name the same path as a real migrated image. Walking the same
  // matchAll positions used above keeps both cases correct.
  let newBody = "";
  let cursor = 0;
  for (const m of body.matchAll(IMAGE_REF_RE)) {
    const hit = migrations.get(m.index);
    newBody += body.slice(cursor, m.index);
    newBody += hit ? `![${m[1]}](${hit.url})` : m[0];
    cursor = m.index + m[0].length;
  }
  newBody += body.slice(cursor);
  return { body: newBody, migrated: migrations.size, uploadedPaths };
}

/** `comment` (see ./commentAdd.ts) only knows how to rewrite a local file — reject it before
 *  either cloud path (`--remote DOC_ID`, or a promoted local doc that `routeFor` sends to the
 *  Supabase backend) reaches `runRemote`, which has no "comment" case and would otherwise fall
 *  through into `waitCycle` and silently do the wrong thing. `hasLocalFile` distinguishes the
 *  two: a promoted doc genuinely has a local file to hand-edit as a fallback; a pure `--remote
 *  DOC_ID` has no local file at all, so that advice would be nonsensical there. */
function rejectCommentOnCloud(cmd: string, hasLocalFile: boolean): void {
  if (cmd !== "comment") return;
  const fallback = hasLocalFile ? " — edit the file directly and `wait`." : ".";
  process.stderr.write(`inplan comment: cloud docs aren't supported yet${fallback}\n`);
  process.exit(64);
}

/** Where an `open`/`wait`/`signal` on a local path should run, per the doc's status. */
type Route = { kind: "local" } | { kind: "cloud"; docId: string } | { kind: "reconcile"; docId: string };

/**
 * Decide whether a local-path command runs locally or follows the doc to the
 * cloud. A `cloud` status routes to the Supabase backend — unless the on-disk
 * file has diverged from the last sync (downloaded or hand-edited), in which case
 * we surface a reconcile so the human can choose to continue locally. `signal`
 * and a missing file never reconcile (there is nothing to compare).
 */
function routeFor(file: string, cmd: string, args: string[]): Route {
  const p = docPaths(file);
  const status = readStatus(p.statusPath);
  if (status.location !== "cloud" || !status.cloudDocId) return { kind: "local" };
  const docId = status.cloudDocId;
  // `signal` and `message` are lightweight agent→editor events with nothing to compare,
  // so they skip the reconcile gate (like a missing file) and go straight to the cloud backend.
  if (cmd === "signal" || cmd === "message" || !existsSync(file)) return { kind: "cloud", docId };

  const local = readFileSync(file, "utf8");
  const diverged = status.lastSyncedHash !== undefined && hashBody(local) !== status.lastSyncedHash;
  if (!diverged || hasFlag(args, "use-cloud")) return { kind: "cloud", docId };
  if (hasFlag(args, "continue-locally")) {
    writeStatus(p.statusPath, { location: "local", originalPath: file, lastSyncedHash: hashBody(local) });
    return { kind: "local" };
  }
  return { kind: "reconcile", docId };
}

/** Exported for the dispatch tests — `isProgramEntry()` guards the real invocation, so importing
 *  this module never runs it. */
export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (cmd === "--version" || cmd === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (cmd === "login") {
    await doLogin(argv.slice(1));
    return;
  }
  if (cmd === "whoami") {
    await doWhoami();
    return;
  }
  if (cmd === "profile") {
    await doProfile(argv.slice(1));
    return;
  }
  if (cmd === "token") {
    await doToken();
    return;
  }
  if (cmd === "install-skill") {
    doInstallSkill(argv.slice(1));
    return;
  }
  if (cmd === "logout") {
    await doLogout();
    return;
  }
  // Internal (`update`): make sure the bundled editor's Electron binary is downloaded.
  if (cmd === "prepare-editor") {
    const bundled = resolveBundledApp();
    const ready = "electron" in bundled || (bundled.appMain !== null && autoInstallElectron(import.meta.url));
    output({ status: ready ? "ready" : "unavailable" });
    return;
  }
  // Internal (the desktop app's Restart): start an editor on <file> and return at once — no wait, no
  // agent-side loop. Run through the CLI on disk, so after a self-update it is the NEW install that
  // resolves the NEW Electron: Electron's own app.relaunch() re-ran the binary the old process came
  // from, which the update had just replaced.
  if (cmd === "launch-editor") {
    const target = argv[1] ? resolve(argv[1]) : "";
    if (!target || !existsSync(target)) {
      output({ status: "launch_failed", message: `file not found: ${target || "(none)"}` });
      process.exitCode = 1;
      return;
    }
    const pid = spawnApp(target);
    if (pid === null) {
      output({ status: "launch_failed", message: "the editor could not be started" });
      process.exitCode = 1;
      return;
    }
    const p = docPaths(target);
    mkdirSync(p.controlDir, { recursive: true });
    await new FsControlChannel(p).append({ actor: "agent", type: LogEventType.EditorPid, payload: { pid, v: CONTROL_LOG_VERSION } });
    output({ status: "launched", pid });
    return;
  }

  // Self-update over npm (inplan ships as a global npm install).
  if (cmd === "update") {
    const updArgs = argv.slice(1);
    const pkg = getFlag(updArgs, "pkg") ?? UPDATE_PKG;
    if (hasFlag(updArgs, "check")) {
      output({ status: "update_check", pkg, ...(await checkForUpdate({ pkg, current: VERSION })) });
    } else {
      const r = await selfUpdate(pkg);
      // Download the new install's editor runtime now, while the user waits on "Updating…", rather
      // than on Restart: since Electron 44 npm no longer fetches it, and Restart's launch has a timeout.
      // Run the CLI now on disk (the new one); best-effort, a failure leaves the download to launch time.
      // Bounded: the download itself times out (runElectronInstaller), so a stalled download can't leave
      // the user on "Updating…" forever. That inner bound is the one that counts: the app reads this
      // command's stderr through a pipe, which a still-running install.js would hold open. The timeout
      // here is only a backstop for prepare-editor itself.
      if (r.ok && process.argv[1]) spawnSync(process.execPath, [process.argv[1], "prepare-editor"], { stdio: ["ignore", 2, 2], timeout: electronInstallTimeoutMs() + 30_000, killSignal: "SIGKILL" });
      output({ status: r.ok ? "updated" : "update_failed", pkg, output: r.output });
    }
    return;
  }

  // Flags are parsed from everything after the subcommand (`argv.slice(1)`), so a
  // cloud invocation (`wait --remote DOC_ID`) and a local one (`wait file.md --cursor N`)
  // both resolve their flags regardless of whether arg 1 is a path or a flag.
  const args = argv.slice(1);
  const cursorFlag = getFlag(args, "cursor");
  const explicitCursor = cursorFlag !== undefined ? Number(cursorFlag) : null; // optional override; wait self-manages otherwise
  const model = getFlag(args, "model"); // the agent declares its model (presence badge + comment author)
  const confirmed = new Set(
    (getFlag(args, "confirmed-comment-deletion") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  // `--handoff` (open/wait): process the agent's turn, then return instead of waiting for the human
  // — for hosts that start the agent's next turn themselves (see waitCycle).
  const handoff = (cmd === "open" || cmd === "wait") && hasFlag(args, "handoff");

  if (!cmd || !["open", "wait", "signal", "message", "comment", "relay", "status", "promote", "demote", "upload", "asset-upload"].includes(cmd)) {
    process.stderr.write(
      "usage: inplan open  <file> [--model NAME] [--handoff]   (create/open a local plan in the editor)\n" +
        "       inplan wait   <file|--remote DOC_ID> [--model NAME] [--cursor N] [--confirmed-comment-deletion=a,b] [--handoff] [--done] [--reload]\n" +
        "       inplan signal <file|--remote DOC_ID> [--done] [--reload]\n" +
        '       inplan message <file> "your message"   (relay a note to the editor status bar)\n' +
        "       inplan comment <file> (--parent-id <id>|--doc|--span \"text\") --text \"...\" [--model NAME] [--may-resolve] [--question <json>]\n" +
        "       inplan relay [--hook <kind> | --text <s> [--activity]]   (agent-hook → editor; resolves the active doc)\n" +
        "       inplan status  <file>\n" +
        "       inplan upload  <file> [--org <slug>] [--repo <name>] [--path <p>] [--evict-lru]   (Collaborate on Cloud)\n" +
        "       inplan promote <file> --cloud-doc <docId> [--locator org/repo/path]\n" +
        "       inplan demote  <file> [--from-store]   (bring a cloud doc back to disk; --from-store accepts the server copy when the hub is unreadable)\n" +
        "       inplan asset-upload <file|--remote DOC_ID> --bytes-file <path> [--ext <ext>]   (cloud doc: paste/pick an image straight to storage)\n" +
        "       inplan login   (opens the browser to sign in; or --url <url> --anon <key> --refresh <token> for scripts)\n" +
        "       inplan whoami | logout\n",
    );
    process.exit(64);
  }

  // `relay` takes no <file> — it resolves the active doc from the CWD itself (it's an
  // agent-hook target, fired wherever the agent runs).
  if (cmd === "relay") {
    await doRelay(args);
    return;
  }

  // Cloud target: `--remote DOC_ID` routes to the Supabase backend instead of
  // resolving a local file/sidecar.
  const remoteDocId = getFlag(args, "remote");
  if (remoteDocId) {
    rejectCommentOnCloud(cmd, false);
    if (handoff) rejectHandoffOnCloud();
    // Storage-only: no collab session to open, so this never enters `runRemote` (which has no
    // asset-upload case and would fall through to a sync).
    if (cmd === "asset-upload") {
      await doAssetUploadForDoc(remoteDocId, args);
      return;
    }
    // `open` and `wait` are the same over the cloud backend — a cloud doc has no local
    // editor to launch, which is the only thing `open` adds locally. So `open --remote`
    // is deprecated: warn and behave exactly as `wait --remote`.
    const remoteCmd = cmd === "open" ? "wait" : cmd;
    if (cmd === "open") {
      process.stderr.write("inplan: `open --remote` is deprecated (a cloud doc has no local editor to launch) — use `wait --remote`. Attaching as `wait`.\n");
    }
    await runRemote(remoteCmd, remoteDocId, explicitCursor, confirmed, args, undefined, model);
    return;
  }

  // Resolve to an absolute path up front so the CLI and the editor it spawns
  // compute the same sidecar key (the editor resolves its arg against its own CWD).
  const file = argv[1] ? resolve(argv[1]) : argv[1];
  if (!file) {
    process.stderr.write(`inplan ${cmd}: missing <file>\n`);
    process.exit(64);
  }

  // Location-state commands operate on the local sidecar pointer.
  if (cmd === "status") {
    doStatus(file);
    return;
  }
  if (cmd === "upload") {
    await doUpload(file, args);
    return;
  }
  if (cmd === "promote") {
    doPromote(file, args);
    return;
  }
  if (cmd === "demote") {
    await doDemote(file, args);
    return;
  }
  if (cmd === "asset-upload") {
    await doAssetUpload(file, args);
    return;
  }

  // Follow the doc to wherever it lives: a `cloud` status drives the Supabase
  // backend (reconciling first if the on-disk copy diverged); otherwise local.
  const route = routeFor(file, cmd, args);
  if (route.kind === "reconcile") {
    output({
      status: "reconcile_required",
      message:
        "Local file differs from the last cloud sync. Re-run with --continue-locally to switch this doc back to local, or --use-cloud to keep collaborating in the cloud.",
      path: file,
      cloudDocId: route.docId,
    });
    return;
  }
  if (route.kind === "cloud") {
    rejectCommentOnCloud(cmd, true);
    if (handoff) rejectHandoffOnCloud();
    // `file` is this promoted local doc — pass it so a Save-locally request can
    // bring the body back to disk here.
    await runRemote(cmd, route.docId, explicitCursor, confirmed, args, file, model);
    return;
  }

  if (cmd === "signal") {
    const p = docPaths(file);
    mkdirSync(p.controlDir, { recursive: true });
    const channel = new FsControlChannel(p);
    if (hasFlag(args, "done")) {
      await channel.append({ actor: "agent", type: LogEventType.AgentDoneSuggested });
    }
    // Ask the human to close the window so the agent can relaunch a new build —
    // a clean, user-initiated shutdown instead of the agent killing the process.
    if (hasFlag(args, "reload")) {
      await channel.append({ actor: "agent", type: LogEventType.ReloadSuggested });
    }
    output({ status: "signaled" });
    return;
  }

  // Relay a human-facing note to the editor's status bar (informational; not a wake
  // signal). Usage: `inplan message <file> "text"`.
  if (cmd === "message") {
    const text = (argv[2] ?? "").trim();
    if (!text) {
      process.stderr.write('inplan message: usage: inplan message <file> "your message"\n');
      process.exit(1);
    }
    const p = docPaths(file);
    mkdirSync(p.controlDir, { recursive: true });
    const channel = new FsControlChannel(p);
    await channel.append({ actor: "agent", type: LogEventType.AgentMessage, payload: { text } });
    output({ status: "messaged" });
    return;
  }

  // `open` is the one command that may be handed a not-yet-existing path: it creates the empty
  // doc below (open-then-fill). Every other command needs the file to already exist.
  if (cmd !== "open" && !existsSync(file)) {
    process.stderr.write(`inplan ${cmd}: file not found: ${file}\n`);
    process.exit(1);
  }

  // Append a comment (reply/answer, document-level, or span-anchored) with the CLI's own real
  // timestamp, instead of the agent hand-writing the JSON block (and having to invent the `date`
  // field itself — see ./commentAdd.ts). Just rewrites the file; the agent's next `wait` picks it
  // up like any other edit. Usage: `inplan comment <file> (--parent-id <id>|--doc|--span "text")
  // --text "..." [--model NAME] [--may-resolve] [--question <json>]`.
  if (cmd === "comment") {
    const text = getFlag(args, "text");
    if (!text) {
      process.stderr.write(
        'inplan comment: usage: inplan comment <file> (--parent-id <id>|--doc|--span "exact body text") --text "..." [--model NAME] [--may-resolve] [--question <json>]\n',
      );
      process.exit(64);
    }
    const parentId = getFlag(args, "parent-id");
    const span = getFlag(args, "span");
    const questionRaw = getFlag(args, "question");
    let question: unknown;
    if (questionRaw !== undefined) {
      try {
        question = JSON.parse(questionRaw);
      } catch {
        process.stderr.write("inplan comment: --question must be valid JSON\n");
        process.exit(64);
      }
    }
    try {
      // Plain read-modify-write, no lock: a concurrent save from the human (e.g. Instant mode,
      // live editing) in this window is a last-writer-wins race — no worse than a hand-edit via
      // Edit/Write ever was, but worth naming now that this is a fast, easily-repeatable command
      // rather than a one-off manual edit.
      const currentText = readFileSync(file, "utf8");
      const { text: nextText, comment } = addComment(currentText, {
        text,
        author: agentAuthorFor(model),
        ...(parentId ? { parentId } : {}),
        ...(hasFlag(args, "doc") ? { doc: true } : {}),
        ...(span ? { span } : {}),
        ...(question ? { question } : {}),
        mayResolve: hasFlag(args, "may-resolve"),
      });
      writeFileSync(file, nextText);
      // Notify the editor so the comment appears without a manual reload. The control
      // log is the only channel the desktop app watches — without this event the file
      // changes but the editor never learns about it until the next `inplan wait`.
      const p = docPaths(file);
      mkdirSync(p.controlDir, { recursive: true });
      await new FsControlChannel(p).append({
        actor: "agent",
        type: LogEventType.CommentCreated,
        payload: { id: comment.id },
      });
      output({ status: "commented", id: comment.id, date: comment.date, author: comment.author });
    } catch (err) {
      if (err instanceof AddCommentError) {
        process.stderr.write(`${err.message}\n`);
        process.exit(64);
      }
      throw err;
    }
    return;
  }

  if (cmd === "open") {
    const created = ensureDocFile(file); // a fresh path → create an empty doc, so open-then-fill works without a separate write
    const p = docPaths(file);
    mkdirSync(p.controlDir, { recursive: true });
    // An agent (it named its model) just created this document and is about to write the first
    // draft. Logged BEFORE the editor launches so its first load sees it: the editor then says the
    // agent may be drafting instead of showing a bare empty page. A document the human created —
    // an existing file, a terminal `open` without --model, the app's New Doc — gets no entry.
    if (created && model) await new FsControlChannel(p).append({ actor: "agent", type: LogEventType.DraftPending, payload: { model } });
    // Record this local doc's path in its status so the agent-console relay can resolve
    // "the doc being worked on in this CWD" later (doesn't disturb a cloud-promoted status).
    const st = readStatus(p.statusPath);
    if (st.location !== "cloud") writeStatus(p.statusPath, { ...st, location: "local", originalPath: file });
    const existing = runningEditorPid(p.logPath);
    if (existing !== null) {
      process.stderr.write(`[inplan] an editor is already open for this document (pid ${existing}); attaching without launching another window\n`);
    } else {
      const pid = spawnApp(file);
      if (pid !== null) {
        await new FsControlChannel(p).append({ actor: "agent", type: LogEventType.EditorPid, payload: { pid, v: CONTROL_LOG_VERSION } });
      }
    }
  }

  // If a runtime plugin is active for this doc (status.pluginSession, published by the entitled
  // desktop app), gate the agent through the plugin instead of the .md. The loader verifies the
  // user's entitlement + the signed plugin bundle before loading it; unverified / not entitled /
  // logged out ⇒ null ⇒ the file-backed gate. Only local docs (not cloud) carry a plugin session.
  let gate: PluginGate | null = null;
  const pluginSession = readStatus(docPaths(file).statusPath).pluginSession;
  if (pluginSession) {
    const session = await authedSession();
    gate = await loadPluginGate(pluginSession, { token: session?.session.access_token ?? null });
  }
  // liveFill: this is the local editor path, where `open` blocks here while the agent fills the
  // document in — those writes have to keep reaching the editor (see waitCycle's live-fill block).
  // Not the remote path: there the working copy's lifecycle belongs to runRemote's hydrate/re-sync,
  // and the agent edits between runs rather than during one.
  // A handoff never waits, so there is nothing for the live fill to watch.
  await waitCycle(fsBackend(file), explicitCursor, confirmed, model, gate, handoff ? { handoff: true } : { liveFill: true });
}

/** `--handoff` is for local documents only: a cloud doc's working copy is hydrated and re-synced
 *  around a blocking run (runRemote), and ending that run early would skip the re-sync. */
function rejectHandoffOnCloud(): never {
  process.stderr.write("inplan: --handoff works on local documents only; a cloud document needs a blocking `wait --remote`.\n");
  process.exit(64);
}

// Run the CLI only when this module IS the invoked program — i.e. `node dist/cli.js …` or the
// `inplan` bin. When a test imports it to exercise a command handler (e.g. doUpload), it's not the
// entry, so main() must not dispatch argv. We compare import.meta.url to argv[1] (realpath-resolved
// so the bin symlink matches). NB: a VITEST env check would be wrong — the CLI integration tests
// spawn the built CLI as a child that inherits VITEST, which would then wrongly suppress main().
function isProgramEntry(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
}
if (isProgramEntry()) {
  // Before ANY hub call, and only for a REAL invocation: Node's 250 ms per-address connect budget
  // turns a slow-but-healthy IPv4 path into ETIMEDOUT whenever the machine's IPv6 route is
  // black-holed (a VPN owning ::/0) — an unexplainable `inplan login: fetch failed` against a
  // healthy hub. Out here rather than in main(), which the dispatch tests import and call: a test
  // run must not mutate this process's socket defaults as a side effect.
  widenConnectAttemptBudget();
  // Backstop: stdout is the agent's JSON channel, so NOTHING may reach it as a raw Node stack trace.
  // An unhandled rejection anywhere (a stray promise in a poll loop, a listener callback) otherwise
  // kills the process under Node's default `--unhandled-rejections=throw`, leaving the agent with an
  // exit code, a stack trace on stderr, and no parseable result at all.
  // Latch: `exitAfterFlush` only SCHEDULES the exit, so concurrent rejections would each emit their
  // own JSON before the process actually goes — breaking the one-object-per-run stdout contract the
  // agent parses. First one wins; the rest are dropped.
  let exitingForUnhandledRejection = false;
  process.on("unhandledRejection", (reason) => {
    if (exitingForUnhandledRejection) return;
    exitingForUnhandledRejection = true;
    const message = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`inplan: unexpected error — ${message}\n`);
    output({ status: "internal_error", message });
    exitAfterFlush(1);
  });
  main().catch((err) => {
    process.stderr.write(`inplan: ${(err as Error).message}\n`);
    output({ status: "internal_error", message: (err as Error).message });
    exitAfterFlush(1);
  });
}
