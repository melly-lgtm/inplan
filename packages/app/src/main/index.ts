// SPDX-License-Identifier: AGPL-3.0-or-later

import { app, BrowserWindow, dialog, ipcMain, nativeImage, shell } from "electron";
import { APP_ICON_DATA_URL } from "./appIcon";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Acceptance, Cadence, SaveOptions, Settings } from "@inplan/renderer";
import { decodeLinkPath, isOnboarded, markOnboarded, parse, readStatus, serialize, widenConnectAttemptBudget, type Comment } from "@inplan/core/node";
import { Session } from "./session";
import { createNavTracker, createSerialQueue } from "./navSignal";
import { createI18nController } from "./i18nController";
import { track, type TelemetryProps } from "./telemetry";
import { registerPluginScheme, handlePluginScheme, pluginInfo, startDesktopPlugin, stopDesktopPlugin } from "./desktopPlugin";
import { startCloudSignIn, type CloudSignIn } from "./cloudAuth";
import { aboutPanelOptions } from "./aboutPanel";

const __dirname = dirname(fileURLToPath(import.meta.url));

// The main process fetches the same single-region hub the CLI does (plugin entitlement + bundle),
// so it needs the same widened per-address connect budget — Node's 250 ms default fails outright
// on a machine whose IPv6 default route is black-holed. See @inplan/core's happyEyeballs.
widenConnectAttemptBudget();

// Privileged scheme for runtime plugins — must register before app 'ready'. No-op effect unless an
// entitled, verified plugin bundle is later loaded (startDesktopPlugin).
registerPluginScheme();

/** Mint the user's token for the plugin entitlement check (the CLI owns auth; logged-out ⇒ null).
 *  Bounded: the editor's first paint waits on the plugin start this feeds, and an unbounded CLI call
 *  could hold it on the loading screen indefinitely. Past the bound the token is null and the plugin
 *  resolves from its cache, or not at all (the file-backed editor). */
const pluginToken = (): Promise<string | null> =>
  runCli(["token"], undefined, 15_000).then((r) => {
    try {
      return (JSON.parse(r.stdout.trim() || "{}") as { token?: string }).token ?? null;
    } catch {
      return null;
    }
  });

// Identify as "inplan" instead of the default "Electron" — set before `whenReady` so the
// macOS app menu (built from app.name) and the About panel read it. (Run via the bundled
// electron binary, the dock/⌘-Tab name still comes from the binary's bundle until packaged.)
app.setName("inplan");
// The About panel's version is inplan's (baked in from packages/cli/package.json by the build), not
// Electron's, which is what it showed by default.
app.setAboutPanelOptions(aboutPanelOptions(process.env.INPLAN_APP_VERSION, process.versions.electron));

// Log main-process errors to stderr instead of Electron's default GUI error dialog.
process.on("uncaughtException", (err) => {
  process.stderr.write(`[inplan] uncaught exception: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[inplan] unhandled rejection: ${String(reason)}\n`);
});

/** The plan file to open is the first non-flag CLI argument. */
function resolveTargetFile(): string | null {
  const args = process.argv.slice(app.isPackaged ? 1 : 2);
  // Prefer an arg that looks like a plan document; fall back to the first
  // non-flag arg. (Some launchers — e.g. Playwright's _electron — prepend flags
  // and the app path, so the bare "first non-flag" could be the app dir.)
  const candidate = args.find((a) => !a.startsWith("-") && a.endsWith(".md")) ?? args.find((a) => !a.startsWith("-"));
  if (!candidate) return null;
  const abs = resolve(candidate);
  return existsSync(abs) ? abs : null;
}

/** Whether the renderer may be holding a plugin activation (see navSignal.ts). */
const nav = createNavTracker();
const pluginRefreshes = createSerialQueue((err) => console.error("[inplan] starting or refreshing the plugin failed", err));
let session: Session | null = null;
let win: BrowserWindow | null = null;
let stopWatching: (() => void) | null = null;
/** Set once the user (or an internal close path) has confirmed the quit, so the
 *  close-intercept lets the window go instead of re-prompting the quit dialog. */
let quitConfirmed = false;
/** True once the renderer has finished loading and can receive the quit-confirm IPC.
 *  Until then — or if it crashes — close/quit must NOT block waiting for a dialog that
 *  can never appear, or the window would be impossible to close (force-kill only). */
let rendererReady = false;
/** True once the editor has reported its first document state (it does so as soon as a document is
 *  loaded). While it is still on its loading screen the quit dialog cannot be shown — and must not be:
 *  its save would write the empty pre-load document over the file — so a close then quits at once,
 *  saving nothing, instead of hanging on the confirm fallback. */
let editorReported = false;
/** One-shot fallback: if the renderer never answers `app:confirm-quit`, close anyway. */
let quitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
const QUIT_CONFIRM_TIMEOUT_MS = 8000;
/** Back/forward navigation history of opened doc paths (in-window link following). */
const navHistory: string[] = [];
let navIdx = -1;
/** The in-flight cloud sign-in handoff, if any — so a backdrop dismiss (renderer) can cancel it. */
let activeSignIn: CloudSignIn | null = null;

// --- Cloud profile (the shared <ProfileMenu>) ------------------------------
// The editor stays free of Supabase: cloud identity + actions are delegated to
// the `inplan` CLI (the same one that launched us), run as plain Node via
// ELECTRON_RUN_AS_NODE. `INPLAN_CLI` is the CLI's entry path, passed on spawn.

interface ActionDescriptor {
  id: string;
  label: string;
  primary?: boolean;
  danger?: boolean;
}
interface ProfileSnapshot {
  user: { name: string; email?: string } | null;
  agentLocation: "local" | "cloud" | null;
  actions: ActionDescriptor[];
  /** Where the human identity came from (cloud/git/manual), or null when unset. */
  identitySource?: "cloud" | "git" | "manual" | null;
}

/** Run an `inplan` subcommand under Electron's bundled Node, returning stdout JSON. `extraEnv`
 *  passes values that must NOT appear in argv (e.g. auth tokens, which `ps`/process listings would
 *  otherwise expose) — the CLI reads them from the environment. */
/** `timeoutMs` bounds how long the child may run before it's killed (SIGTERM) — most callers
 *  (whoami, upload, token, …) are short one-shot round-trips and stay unbounded by omitting it;
 *  a caller worth bounding (asset-upload, a network call the renderer is blocked waiting on)
 *  passes one explicitly so a stalled network can't hang the caller forever. */
function runCli(args: string[], extraEnv?: Record<string, string>, timeoutMs?: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const cli = process.env.INPLAN_CLI;
    if (!cli) {
      res({ code: -1, stdout: "", stderr: "INPLAN_CLI not set" });
      return;
    }
    execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...process.env, ...extraEnv, ELECTRON_RUN_AS_NODE: "1" }, ...(timeoutMs ? { timeout: timeoutMs } : {}) }, // RUN_AS_NODE last: never overridable
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number" ? Number((err as { code: number }).code) : err ? 1 : 0;
        res({ code, stdout, stderr });
      },
    );
  });
}

/** An image pasted/picked while the doc is live-connected to the cloud (Collaborate on Cloud):
 *  hand the bytes to `inplan asset-upload` so they land in the cloud's `doc-images` bucket
 *  directly, instead of writing them to a local `.assets/` folder that would need migrating
 *  later. The bytes cross the process boundary via a temp file (IPC args are JSON-only) — this
 *  function owns that file's whole lifecycle, cleaning it up whether the upload succeeds or not.
 *  Returns null on any failure (network, auth, upload) so the caller falls back the same way a
 *  local write failure does. */
/** A stalled network must not hang the paste forever — bound the subprocess and let the existing
 *  failure path (null → the renderer reports a failed paste) take over instead. */
const ASSET_UPLOAD_TIMEOUT_MS = 30_000;

async function uploadAssetToCloud(docFile: string, bytes: ArrayBuffer, ext: string): Promise<{ relPath: string } | null> {
  const tmp = join(tmpdir(), `inplan-asset-${randomUUID()}`);
  try {
    // 0o600: the OS temp dir is shared system-wide — a permissive umask-derived mode would let
    // another local user read the pasted image bytes before cleanup.
    writeFileSync(tmp, Buffer.from(bytes), { mode: 0o600 });
    const r = await runCli(["asset-upload", docFile, "--bytes-file", tmp, "--ext", ext], undefined, ASSET_UPLOAD_TIMEOUT_MS);
    const out = JSON.parse(r.stdout.trim() || "{}") as { status?: string; relPath?: string };
    if (out.status !== "uploaded" || !out.relPath) {
      process.stderr.write(`[inplan] asset-upload failed: ${r.stderr.trim() || out.status || "unknown error"}\n`);
      return null;
    }
    return { relPath: out.relPath };
  } catch (e) {
    process.stderr.write(`[inplan] asset-upload failed: ${(e as Error).message}\n`);
    return null;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* best-effort cleanup — a leaked temp file is harmless */
    }
  }
}

/** Base URL of the cloud edition (inplan.ai), for the reachability probe + cloud links. */
const CLOUD_BASE = (process.env.INPLAN_WEB_URL || "https://inplan.ai").replace(/\/$/, "");

// Localization (paid perk): fetched from the cloud via the CLI's token, entitlement-gated.
// English-only until a signed-in, entitled session is verified online. See i18nController.
const i18n = createI18nController({
  runCli: (args) => runCli(args).then((r) => ({ stdout: r.stdout })),
  cloudBase: CLOUD_BASE,
  onChange: () => win?.webContents.send("i18n:changed"),
});

// Cloud linking. The desktop app is local-first, so cloud affordances (sign in,
// collaborate) only appear when inplan.ai is both reachable AND advertising the cloud
// link as enabled — its health endpoint returns `link_enabled`, a server-side kill
// switch. While it's false (the default), the app shows nothing cloud-related, so
// open-core users aren't funneled toward the cloud. We cache the result; readProfile
// reads the cache (never blocks), and a background re-probe refreshes the menu whenever
// the flag flips.
let cloudLinkEnabled = false;
let lastCloudProbe = 0;
const CLOUD_PROBE_TTL_MS = 60_000;

async function probeCloud(): Promise<void> {
  lastCloudProbe = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  let enabled = false;
  try {
    const res = await fetch(`${CLOUD_BASE}/api/v1/healthz`, { signal: ctrl.signal });
    const body = (res.ok ? await res.json().catch(() => null) : null) as { link_enabled?: boolean } | null;
    enabled = body?.link_enabled === true; // reachable AND link explicitly enabled
  } catch {
    enabled = false; // offline / DNS failure / timeout / cloud down → no cloud chrome
  } finally {
    clearTimeout(timer);
  }
  if (enabled !== cloudLinkEnabled) {
    cloudLinkEnabled = enabled;
    win?.webContents.send("profile:changed"); // re-render the menu (cloud chrome on/off)
  }
}

/** Kick a background reachability probe if the cached result is stale (never blocks). */
function ensureCloudProbe(): void {
  if (Date.now() - lastCloudProbe > CLOUD_PROBE_TTL_MS) void probeCloud();
}

/** The profile: the resolved human identity (works offline) + the actions to offer. */
async function readProfile(): Promise<ProfileSnapshot> {
  ensureCloudProbe();

  // 1) Resolve the human identity (stored → cloud → git of the doc dir). This works
  //    offline and is what authors comments, independent of the cloud link.
  const idArgs = ["profile", ...(session ? [session.paths.file] : [])];
  let id: { name?: string; email?: string; source?: "cloud" | "git" | "manual" } = {};
  try {
    id = JSON.parse((await runCli(idArgs)).stdout.trim() || "{}");
  } catch {
    /* unset / unparseable → no identity yet (the menu prompts to set one) */
  }
  const user = id.name ? { name: id.name, ...(id.email ? { email: id.email } : {}) } : null;

  // Editing the local identity is rendered by the menu itself (host-agnostic), so it
  // isn't a host action. Cloud chrome below is gated by the kill switch.
  const actions: ActionDescriptor[] = [];

  // 2) Cloud chrome, gated by the kill switch. Resolve the cloud session regardless of the
  //    flag: when the link is on we offer sign-in / collaborate / sign-out as usual; when it
  //    is off we advertise nothing cloud-related — except, if the user still holds a cloud
  //    session, we keep "Sign out" so they can disconnect (we never funnel them back in).
  let who: { signedIn?: boolean } = {};
  try {
    who = JSON.parse((await runCli(["whoami"])).stdout.trim() || "{}");
  } catch {
    /* treat unparseable as signed out */
  }
  if (cloudLinkEnabled) {
    if (who.signedIn) {
      actions.push({ id: "collaborate", label: "Collaborate on Cloud", primary: true }, { id: "signout", label: "Sign out", danger: true });
    } else {
      actions.push({ id: "signin", label: "Sign in…" });
    }
  } else if (who.signedIn) {
    actions.push({ id: "signout", label: "Sign out", danger: true });
  }

  return { user, agentLocation: null, actions, identitySource: id.source ?? null };
}

/** Collaborate on Cloud: persist the latest body, upload+promote via the CLI,
 *  open the cloud URL, and quit so the agent's next `wait` follows it to the cloud. */
type UploadResult = {
  status?: string;
  cloudDocId?: string;
  locator?: { org: string; repo: string; path: string };
  limit?: number;
  lru?: { id: string; title: string };
};

async function collaborateOnCloud(): Promise<void> {
  if (!session) return;
  if (session.hasUnsaved) session.complete(session.pending); // upload the latest on-disk body
  const file = session.paths.file;

  // First attempt is a side-effect-free probe: if the org is at its active-doc cap the CLI returns
  // {status:'limit', lru} WITHOUT uploading or deactivating anything, so we can confirm first.
  let r = await runCli(["upload", file]);
  let out: UploadResult = {};
  try {
    out = JSON.parse(r.stdout.trim() || "{}");
  } catch {
    /* fall through to the error dialog */
  }

  if (out.status === "limit") {
    // At the cap: ask before deactivating the least-recently-used doc. Cancel is a strict no-op —
    // nothing was created or deactivated by the probe, so dismissing leaves the cloud untouched.
    const lruTitle = out.lru?.title?.trim() || "your least-recently-used document";
    const choice = dialog.showMessageBoxSync(win!, {
      type: "question",
      buttons: ["Deactivate & upload", "Cancel"],
      defaultId: 0,
      cancelId: 1,
      message: "Document limit reached",
      detail: `You’re at your ${out.limit ?? ""}-document limit. Deactivate the least-recently-used “${lruTitle}” to make room?`,
    });
    if (choice !== 0) return; // cancelled → no deactivation, no upload
    // Confirmed: re-run the upload, this time evicting the LRU to free a slot.
    r = await runCli(["upload", file, "--evict-lru"]);
    try {
      out = JSON.parse(r.stdout.trim() || "{}");
    } catch {
      out = {};
    }
  }

  if (out.status !== "uploaded" || !out.cloudDocId) {
    dialog.showMessageBoxSync(win!, { type: "error", message: "Couldn't move this plan to the cloud.", detail: r.stderr.trim() || "Are you signed in? Run `inplan login`." });
    return;
  }
  const url = out.locator ? `${CLOUD_BASE}/docs/${out.locator.org}/${out.locator.repo}/${out.locator.path}` : `${CLOUD_BASE}/?doc=${out.cloudDocId}`;
  await shell.openExternal(url);
  // The doc now lives in the cloud; close this window (the running wait reconnects there).
  quitNow("window_closed");
}

/** On launch, ask the CLI whether a newer npm version is published; if so, tell
 *  the renderer so it can offer an in-app update (inplan ships via `npm i -g`). */
async function checkForUpdate(): Promise<void> {
  const r = await runCli(["update", "--check"]);
  try {
    const out = JSON.parse(r.stdout.trim() || "{}") as { updateAvailable?: boolean; current?: string; latest?: string };
    if (out.updateAvailable && out.latest) {
      win?.webContents.send("app:update-available", { current: out.current ?? "?", latest: out.latest });
    }
  } catch {
    /* no update info — ignore */
  }
}

/** Wire the current session's control-log watch to the renderer IPC channels. */
function watchSession(): (() => void) | null {
  if (!session) return null;
  const s = session;
  return s.watch({
    onExternalChange: (content, opts) => win?.webContents.send("doc:external-change", { path: s.paths.file, content, ...opts }),
    onAgentDone: () => win?.webContents.send("agent:done"),
    onAgentActive: () => win?.webContents.send("agent:active"),
    onProposal: (content, id, baseContent, pending, path) => win?.webContents.send("doc:proposal", { content, ...(id ? { id } : {}), ...(baseContent !== undefined ? { baseContent } : {}), ...(pending !== undefined ? { pending } : {}), ...(path !== undefined ? { path } : {}) }),
    onReload: () => win?.webContents.send("agent:reload"),
    onAgentMessage: (text, ts) => win?.webContents.send("agent:message", { text, ts }),
  });
}

/** Tell the renderer whether back/forward navigation is currently possible. */
function sendNavState(): void {
  win?.webContents.send("nav:state", { canBack: navIdx > 0, canForward: navIdx < navHistory.length - 1 });
}

/**
 * Follow an in-window link to a sibling doc: prompt to save unsaved edits, park
 * `navigated_to` on the CURRENT doc's log (so its attached agent steps down +
 * re-attaches at `file`), swap the window's session to `file`, and tell the
 * renderer to load it. Returns whether it actually navigated — the caller owns the
 * history/index and only advances it on success (so Cancel can't desync them).
 */
function navigateTo(file: string): boolean {
  if (!session || !win) return false;
  if (resolve(file) === resolve(session.paths.file)) return false; // already here
  // Don't silently drop the human's in-progress edits when leaving the doc.
  if (session.hasUnsaved) {
    const choice = dialog.showMessageBoxSync(win, {
      type: "question",
      buttons: ["Save", "Don't Save", "Cancel"],
      defaultId: 0,
      cancelId: 2,
      message: "Save changes before leaving this plan?",
      detail: "Your edits this turn aren't saved to the plan yet.",
    });
    if (choice === 2) return false; // Cancel — stay put
    if (choice === 0) session.complete(session.pending); // Save → write file + canonical
    // "Don't Save" → proceed; the autosave backups remain as a safety net.
  }
  session.logNavigatedAway(file);
  stopWatching?.();
  session = new Session(file);
  session.logEditorPid(process.pid);
  stopWatching = watchSession();
  setDocTitle(file);
  // One at a time, in order. Two refreshes interleaving their stop/start left the plugin running
  // for whichever document's start resolved LAST — not the one on screen — and the renderer was
  // then told to bind this document's editor to that one's shared document.
  const forSession = session;
  void pluginRefreshes.run(() => refreshPluginAndView(file, forSession));
  return true;
}

/** After a doc swap: restart the plugin's per-doc hub for the new file, then re-bind in place. The
 *  plugin binds its CodeMirror at editor init, so the renderer re-activates the plugin (against the
 *  new hub) and re-mounts just the editor — far cheaper than a full `webContents.reload()`. With no
 *  plugin, take the light file-backed path (send the new doc to the existing renderer). */
async function refreshPluginAndView(file: string, forSession: Session): Promise<void> {
  // `forSession` is the session this refresh serves, captured when the navigation happened: a
  // later navigation can replace `session` while this one waits its turn or awaits below, and a
  // stale refresh must never start a plugin for, or send, a document that is no longer on screen.
  if (session !== forSession) return; // superseded before it began — the newer refresh does the work
  await stopDesktopPlugin();
  if (session !== forSession) return; // superseded during the stop — do not start a plugin for a document already left
  await startDesktopPlugin(file, pluginToken);
  if (!win || !session || session !== forSession) return; // overtaken: nothing sent, so the renderer holds what it held
  // The renderer re-runs activation + re-mounts the editor — also when it is still bound to a
  // PREVIOUS doc's plugin and this one has none, so the old binding is dropped (see navSignal.ts;
  // `nav` tracks what the renderer was last told, which survives an overtaken refresh).
  const hasPlugin = pluginInfo() !== null;
  if (nav.signalFor(hasPlugin) === "reactivate") {
    win.webContents.send("plugin:reactivate");
    nav.rendererActivated(hasPlugin);
  } else {
    const payload = await session.load();
    if (!win || session !== forSession) return; // replaced while loading — the newer refresh owns the send
    win.webContents.send("doc:navigated", payload);
  }
}

/** Record the close reason once and exit, bypassing the confirm-quit dialog.
 *  Used by the confirmed quit (app:quit) and internal close paths (cloud handoff). */
function quitNow(reason: "completed" | "window_closed"): void {
  // Always persist the latest reported edits before exiting. The interactive app:quit handler
  // already saves, but the non-confirmable paths reach here directly (renderer still loading,
  // crashed, or the quit-confirm timed out) — without this they'd drop the last edits on quit.
  if (session?.hasUnsaved) session.complete(session.pending);
  if (quitFallbackTimer) {
    clearTimeout(quitFallbackTimer);
    quitFallbackTimer = null;
  }
  session?.logClose(reason);
  // Activation funnel: how the session ended — "completed" = switched the agent to build mode.
  track("session_closed", session?.getSettings().telemetry === true, { reason });
  quitConfirmed = true;
  app.quit();
}

/** The renderer is present and able to display the quit-confirm dialog. */
function rendererCanConfirm(): boolean {
  return !!win && !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed() && rendererReady && editorReported;
}

/** Arm a one-shot fallback so a hung/unresponsive renderer can never trap the user
 *  in an uncloseable window: if no `app:quit` arrives in time, close with a safe default. */
function armQuitFallback(): void {
  if (quitFallbackTimer) return;
  quitFallbackTimer = setTimeout(() => {
    quitFallbackTimer = null;
    if (!quitConfirmed) quitNow("window_closed");
  }, QUIT_CONFIRM_TIMEOUT_MS);
}

/** The inplan mark (same as inplan.ai), for the window + dock icon. */
const appIcon = nativeImage.createFromDataURL(APP_ICON_DATA_URL);

/** Window title: `inplan - <filename>` for the open doc (just `inplan` with none). */
function setDocTitle(file: string | null): void {
  win?.setTitle(file ? `inplan - ${basename(file)}` : "inplan");
}

function createWindow(): void {
  rendererReady = false; // becomes true on did-finish-load (below)
  editorReported = false; // becomes true on the editor's first doc:report-state
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: "inplan",
    icon: appIcon, // window/taskbar icon on Windows + Linux (macOS uses the dock icon below)
    // Hidden until the renderer's first paint (below), on the editor's own paper colour: shown at
    // once, the window sat plain white while the editor bundle loaded.
    show: false,
    backgroundColor: "#fdfbf6",
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      sandbox: false,
    },
  });
  // Show on first paint — and never leave it hidden: a renderer that fails to load or dies before
  // painting still gets its window, or the app would run with nothing on screen.
  // One-shot, for THIS window: once shown, nothing here may show it again — on Windows a minimised
  // window reports not-visible, and a late show() would restore and focus it over the user.
  const w = win;
  let revealed = false;
  const reveal = (): void => {
    if (revealed) return;
    revealed = true;
    clearTimeout(revealFallback);
    if (!w.isDestroyed()) w.show();
  };
  const revealFallback = setTimeout(reveal, 5_000);
  w.once("ready-to-show", () => {
    reveal();
    const readyPath = process.env.INPLAN_RESTART_READY;
    if (readyPath && w === win && !w.isDestroyed()) {
      delete process.env.INPLAN_RESTART_READY;
      try { writeFileSync(readyPath, "ready"); } catch { /* the original window timed out */ }
    }
  });
  w.webContents.once("did-fail-load", reveal);
  w.webContents.once("render-process-gone", reveal);
  // The renderer's <title> would otherwise overwrite our window title — keep ours.
  win.on("page-title-updated", (e) => e.preventDefault());
  setDocTitle(session?.paths.file ?? null);

  // Links must never navigate the editor window. Route external links to the
  // system browser; block any in-window navigation away from the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win?.webContents.getURL()) {
      event.preventDefault();
      if (/^https?:/.test(url)) void shell.openExternal(url);
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  // Once the renderer is up (and listening), check npm for a newer version and probe
  // cloud reachability (which gates the cloud login affordance).
  win.webContents.once("did-finish-load", () => {
    rendererReady = true; // the renderer can now receive + answer app:confirm-quit
    void checkForUpdate();
    void probeCloud();
    void i18n.bootstrap(); // load cached locale + refresh catalogs from the cloud (paid perk)
  });

  stopWatching = watchSession();

  // Closing the window (red X / Cmd+W) asks the renderer to raise the shared
  // quit dialog — Save? + Tell the agent the plan is ready? — rather than quitting
  // outright. The renderer answers via the app:quit IPC (which sets quitConfirmed).
  win.on("close", (e) => {
    if (quitConfirmed) return;
    // If the renderer can't show the dialog (still loading, crashed, or destroyed),
    // don't trap the user behind a confirm that can never appear — close safely.
    if (!rendererCanConfirm()) {
      quitNow("window_closed");
      return;
    }
    e.preventDefault();
    win!.webContents.send("app:confirm-quit");
    armQuitFallback(); // …and if the renderer never answers, close anyway after a timeout
  });

  win.on("closed", () => {
    stopWatching?.();
    void stopDesktopPlugin();
    win = null;
  });
}

function registerIpc(): void {
  ipcMain.handle("doc:load", () => {
    if (!session) throw new Error("no document open");
    return session.load();
  });
  ipcMain.handle("doc:save", (_e, content: string, options: SaveOptions) => {
    session?.save(content, options);
  });
  ipcMain.handle("doc:log-action", (_e, type: string, payload?: unknown) => {
    session?.logAction(type, payload);
  });
  // Opt-in, anonymous telemetry from the renderer (gated here on the user's setting, so the
  // renderer never needs to know it). Fire-and-forget; track() no-ops when not opted in.
  ipcMain.handle("telemetry", (_e, event: string, props?: TelemetryProps) => {
    track(event, session?.getSettings().telemetry === true, props);
  });
  ipcMain.handle("doc:report-state", (_e, dirty: boolean, content: string) => {
    editorReported = true;
    session?.setPending(dirty, content);
  });
  ipcMain.handle("doc:set-mode", (_e, cadence: Cadence, acceptance: Acceptance) => {
    session?.setMode(cadence, acceptance);
  });
  ipcMain.handle("settings:get", () => session?.getSettings());
  ipcMain.handle("settings:set", (_e, settings: Settings) => {
    session?.setSettings(settings);
  });
  ipcMain.handle("window:close", () => {
    // Reload / restart / update-restart close without the quit dialog — but preserve any
    // unsaved edits to disk first (the relaunched editor reloads them), so a build reload
    // never silently drops the human's in-progress turn.
    if (session?.hasUnsaved) session.complete(session.pending);
    quitConfirmed = true;
    win?.close();
  });
  ipcMain.handle("proposal:get", async () => (await session?.pendingProposal()) ?? null);
  ipcMain.handle("proposal:clear", (_e, outcome?: "accepted" | "partially_accepted" | "rejected", id?: string) => session?.clearProposal(outcome, id));
  // New-doc actions (Create Doc / Move Text to New Doc): the renderer owns the body edit + the
  // (relative) link; main owns the location picker + the file write, both relative to the current
  // doc's directory so the embedded link is a normal sibling-relative Markdown link.
  const toPosix = (s: string): string => s.replace(/\\/g, "/");
  ipcMain.handle("newdoc:pick", async (_e, suggestedName: string) => {
    if (!session || !win) return null;
    const docDir = dirname(session.paths.file);
    const res = await dialog.showSaveDialog(win, {
      defaultPath: join(docDir, suggestedName || "untitled.md"),
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });
    if (res.canceled || !res.filePath) return null;
    return toPosix(relative(docDir, res.filePath)); // a relative href the renderer can embed + resolve
  });
  const resolveDocPath = (p: string): string | null => {
    if (!session || typeof p !== "string" || !p.trim()) return null;
    let abs = resolve(dirname(session.paths.file), p);
    if (!/\.md$/i.test(abs)) abs += ".md"; // case-insensitive: don't turn "x.MD" into "x.MD.md"
    return abs;
  };
  ipcMain.handle("newdoc:create", (_e, p: string, content: string) => {
    const abs = resolveDocPath(p);
    if (!abs || !session) return null;
    const linkTarget = toPosix(relative(dirname(session.paths.file), abs));
    // Don't clobber an existing file — report it so the renderer can offer link/append instead.
    if (existsSync(abs)) return { status: "exists", linkTarget };
    try {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    } catch (e) {
      process.stderr.write(`[inplan] newdoc:create failed: ${(e as Error).message}\n`);
      return null;
    }
    return { status: "created", linkTarget };
  });
  // Append moved blocks (+ their comment threads) to an EXISTING doc: parse it, append the body
  // after a blank line, merge the new comments (existing win on an id clash), re-serialize, write.
  ipcMain.handle("newdoc:append", (_e, p: string, body: string, comments: Comment[]) => {
    const abs = resolveDocPath(p);
    if (!abs || !session || !existsSync(abs)) return null;
    try {
      const existing = parse(readFileSync(abs, "utf8"));
      const seen = new Set(existing.comments.map((c) => c.id));
      const merged = {
        body: `${existing.body.replace(/\s*$/, "")}\n\n${body.replace(/\s*$/, "")}\n`,
        comments: [...existing.comments, ...(Array.isArray(comments) ? comments.filter((c) => c && !seen.has(c.id)) : [])],
      };
      writeFileSync(abs, serialize(merged));
    } catch (e) {
      process.stderr.write(`[inplan] newdoc:append failed: ${(e as Error).message}\n`);
      return null;
    }
    return { linkTarget: toPosix(relative(dirname(session.paths.file), abs)) };
  });
  // An image (pasted or picked via the Source toolbar). When the doc is live-connected to the
  // cloud (Collaborate on Cloud), it goes straight to the cloud's doc-images bucket, so both
  // sides see it immediately and no local-only image is ever left needing a later migration.
  // Otherwise (the local-first default) it's written into a `<docname>.assets/` folder next to
  // the doc (Typora-style), committed to git alongside it — never the sidecar dir, so the
  // Markdown link it produces stays valid for anyone who clones the repo.
  ipcMain.handle("asset:save", async (_e, bytes: ArrayBuffer, ext: string) => {
    if (!session) return null;
    const status = readStatus(session.paths.statusPath);
    if (status.location === "cloud" && status.cloudDocId) {
      return uploadAssetToCloud(session.paths.file, bytes, ext);
    }
    const docDir = dirname(session.paths.file);
    const assetsDir = join(docDir, `${basename(session.paths.file).replace(/\.md$/i, "")}.assets`);
    const safeExt = /^[a-z0-9]{1,5}$/i.test(ext) ? ext.toLowerCase() : "png";
    const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14); // YYYYMMDDHHMMSS
    let abs = join(assetsDir, `image-${stamp}.${safeExt}`);
    for (let n = 1; existsSync(abs); n++) abs = join(assetsDir, `image-${stamp}-${n}.${safeExt}`);
    try {
      mkdirSync(assetsDir, { recursive: true });
      writeFileSync(abs, Buffer.from(bytes));
    } catch (e) {
      process.stderr.write(`[inplan] asset:save failed: ${(e as Error).message}\n`);
      return null;
    }
    return { relPath: toPosix(relative(docDir, abs)) };
  });
  ipcMain.handle("doc:open", (_e, target: string) => {
    // `target` is the link path the renderer resolved against the current doc
    // (joined + `..`-normalized, relative to the filesystem root). Recover the
    // absolute path and swap the window to it if it's an existing .md file.
    // The renderer hands the link over as markdown-it parsed it — percent-encoded — so a file named
    // "my doc.md" arrives as "my%20doc.md". Decode it; fall back to the path as written for a file
    // whose name really contains an escape-like "%20".
    const decoded = resolve("/", decodeLinkPath(target));
    const abs = existsSync(decoded) ? decoded : resolve("/", target);
    if (!abs.endsWith(".md") || !existsSync(abs)) {
      process.stderr.write(`[inplan] open-doc: no such .md file: ${abs}\n`);
      return;
    }
    if (navigateTo(abs)) {
      navHistory.splice(navIdx + 1); // a fresh link drops any forward entries
      navHistory.push(abs);
      navIdx = navHistory.length - 1;
      sendNavState();
    }
  });
  // Current nav state, PULLED by the renderer when it (re)subscribes — a push on did-finish-load
  // races React's mount/subscribe after a navigation reload, so the renderer fetches it directly.
  ipcMain.handle("nav:get", () => ({ canBack: navIdx > 0, canForward: navIdx < navHistory.length - 1 }));
  ipcMain.handle("nav:go", (_e, dir: "back" | "forward") => {
    const target = dir === "back" ? navIdx - 1 : navIdx + 1;
    if (target < 0 || target >= navHistory.length) return;
    if (navigateTo(navHistory[target]!)) {
      navIdx = target; // advance the index only if we actually moved (Cancel keeps it)
      sendNavState();
    }
  });
  // The renderer's quit dialog resolved: optionally save the latest body, record
  // whether to notify the agent the plan is ready ("completed") or just close, then exit.
  ipcMain.handle("app:quit", (_e, content: string, opts: { startBuild: boolean }) => {
    session?.complete(content); // always write file + canonical on quit (no manual save prompt)
    // "Switch agent to build mode" → persist agentMode so the agent's next read sees it,
    // and close as "completed" so the wait surfaces the hand-off; otherwise just close.
    if (opts.startBuild && session) session.setSettings({ ...session.getSettings(), agentMode: "implementation" });
    quitNow(opts.startBuild ? "completed" : "window_closed");
  });

  // Self-update over npm: run the global install; the renderer then offers a restart.
  ipcMain.handle("app:apply-update", async () => {
    const r = await runCli(["update"]);
    try {
      return { ok: (JSON.parse(r.stdout.trim() || "{}") as { status?: string }).status === "updated" };
    } catch {
      return { ok: false };
    }
  });
  // npm may have replaced the Electron executable this process started from. Use
  // the system Node that runs the npm CLI, and keep this window until its replacement appears.
  let restarting = false;
  const logRestart = (msg: string): void => {
    // Restart runs with no terminal; leave a trace so a failed one can be diagnosed.
    try { appendFileSync(join(homedir(), ".inplan", "restart.log"), `${new Date().toISOString()} ${msg}\n`); } catch { /* best-effort */ }
  };
  ipcMain.handle("app:restart", async () => {
    const file = session?.paths.file;
    const cli = process.env.INPLAN_CLI;
    if (!file || !cli || restarting) return { ok: false };
    restarting = true;
    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(tmpdir(), "inplan-restart-"));
      const readyPath = join(dir, "ready");
      const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
      // A GUI-launched app may not have `node` on PATH, so try the Node that started the CLI first,
      // then PATH, then this Electron acting as Node (last: after an update it may be a different build).
      const attempts: Array<[string, Record<string, string | undefined>]> = [];
      if (process.env.INPLAN_NODE) attempts.push([process.env.INPLAN_NODE, {}]);
      attempts.push(["node", {}], [process.execPath, { ELECTRON_RUN_AS_NODE: "1" }]);
      let launched = false;
      for (const [exe, extra] of attempts) {
        launched = await new Promise<boolean>((done) => {
          execFile(exe, [cli, "launch-editor", file], { env: { ...env, ...extra, INPLAN_RESTART_READY: readyPath }, timeout: 20_000 }, (err, stdout, stderr) => {
            try { done(!err && JSON.parse(stdout.trim()).status === "launched"); }
            catch { done(false); }
            finally { if (err) logRestart(`launch via ${exe} failed: ${err.message} ${stderr.trim()}`); }
          });
        });
        if (launched) break;
      }
      if (!launched) return { ok: false };
      const deadline = Date.now() + 15_000;
      while (!existsSync(readyPath)) {
        if (Date.now() >= deadline) { logRestart("the replacement started but never reported ready"); return { ok: false }; }
        await new Promise((done) => setTimeout(done, 100));
      }
    } catch {
      return { ok: false };
    } finally {
      restarting = false;
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
    }
    app.exit(0);
    return { ok: true };
  });

  // First-run onboarding flag, persisted at the user level (~/.inplan/state.json) so the
  // tour shows once per machine, not once per Electron-userData. `get` is synchronous so
  // the renderer can decide the very first render without a flash of the tour.
  ipcMain.on("onboarding:get", (e) => {
    e.returnValue = isOnboarded();
  });
  ipcMain.handle("onboarding:set", () => markOnboarded());

  // Cloud profile menu: identity + host-injected actions for the shared <ProfileMenu>.
  ipcMain.handle("profile:get", () => readProfile());
  ipcMain.handle("profile:set", async (_e, identity: { name: string; email?: string }) => {
    const name = (identity?.name ?? "").trim();
    if (!name) return;
    await runCli(["profile", "set", "--name", name, ...(identity.email && identity.email.trim() ? ["--email", identity.email.trim()] : [])]);
    win?.webContents.send("profile:changed");
  });
  // The renderer's sign-in overlay was dismissed (backdrop click / Esc) → cancel the handoff.
  ipcMain.handle("cloud:signin-cancel", () => activeSignIn?.cancel());
  ipcMain.handle("profile:action", async (_e, id: string) => {
    if (id === "collaborate") {
      await collaborateOnCloud();
    } else if (id === "signout") {
      await runCli(["logout"]);
      win?.webContents.send("profile:changed");
      void i18n.bootstrap(); // credentials cleared → re-resolve to English-only (drop the paid perk)
    } else if (id === "signin") {
      // Browser-based sign-in: start the loopback handoff and ask the renderer to show the
      // /cli-auth page in an in-app modal overlay; await the captured credentials, then store
      // them through the CLI (which owns auth). No-op if the user dismisses or it times out.
      activeSignIn?.cancel(); // never run two at once
      const handoff = await startCloudSignIn(CLOUD_BASE);
      if (!handoff) {
        // The loopback listener couldn't bind — surface it rather than silently doing nothing.
        if (win && !win.isDestroyed()) dialog.showMessageBoxSync(win, { type: "error", message: "Couldn't start sign-in.", detail: "Please try again." });
        return;
      }
      activeSignIn = handoff;
      win?.webContents.send("cloud:signin-open", { url: handoff.authUrl });
      const creds = await handoff.done;
      // If a newer sign-in superseded this one (activeSignIn changed), don't tear down its overlay
      // or store this stale handoff's credentials — just step down.
      if (activeSignIn !== handoff) return;
      activeSignIn = null;
      win?.webContents.send("cloud:signin-close"); // tear down the overlay regardless of outcome
      if (creds) {
        // Pass the Supabase url/anon + refresh token via ENV (not argv), so they never appear in a
        // process listing; `inplan login` reads them from the environment.
        const r = await runCli(["login", ...(creds.email ? ["--email", creds.email] : [])], {
          INPLAN_SUPABASE_URL: creds.url,
          INPLAN_SUPABASE_ANON_KEY: creds.anon,
          INPLAN_REFRESH_TOKEN: creds.refresh,
        });
        // The user may have closed the editor while OAuth completed in the system browser —
        // only touch `win` when it's still alive.
        if (r.code !== 0 && win && !win.isDestroyed()) {
          dialog.showMessageBoxSync(win, { type: "error", message: "Couldn't complete sign-in.", detail: r.stderr.trim() || "Please try again." });
        }
        win?.webContents.send("profile:changed"); // refresh the menu (now signed in)
        void i18n.bootstrap(); // pick up the new session's locales/entitlement
      }
    }
  });

  // Localization seam (paid perk): the renderer reads the snapshot + switches locale.
  ipcMain.handle("i18n:get", () => i18n.getSnapshot());
  ipcMain.handle("i18n:set-locale", (_e, code: string) => i18n.setLocale(code));
  // Plugin connection info for the renderer ({session, rendererUrl} | null). Null ⇒ no plugin.
  // Answering this IS telling the renderer what to activate against, so it is recorded here, at
  // the moment of the answer: a refresh that sent the signal earlier may have seen a different
  // plugin state than the one this request is finally served with.
  ipcMain.handle("plugin:info", async () => {
    // The window opens before the first plugin start finishes (see whenReady); the renderer waits
    // HERE, behind its loading screen, so it still activates against the plugin's real state rather
    // than a half-started one.
    // Wait for the plugin queue to drain, not just the first start: a renderer reload during a later
    // navigation's restart must not read the plugin mid-swap (null, or the previous doc's hub).
    await pluginRefreshes.run(async () => {});
    const info = pluginInfo();
    nav.rendererActivated(info !== null);
    return info;
  });
}

void app.whenReady().then(async () => {
  // macOS shows the dock icon from the app bundle / running binary (not the window's
  // `icon`); set it explicitly so we don't show the default Electron icon when run via
  // the bundled `electron` dependency.
  if (process.platform === "darwin" && !appIcon.isEmpty()) app.dock?.setIcon(appIcon);
  handlePluginScheme(); // serve the verified plugin bundle to the renderer (when one is loaded)
  const target = resolveTargetFile();
  if (target) {
    session = new Session(target);
    // Authoritative editor pid for the CLI's liveness/duplicate checks.
    session.logEditorPid(process.pid);
    navHistory.push(target);
    navIdx = 0;
    // In the background, so the window opens at once — this took seconds (token mint, entitlement
    // fetch, bundle check) with no window at all. plugin:info waits for the queue to drain, and a
    // navigation's restart queues behind this, so neither can see or race a half-started plugin.
    void pluginRefreshes.run(() => startDesktopPlugin(target, pluginToken)); // entitlement-gated; fail-soft to no-plugin
    track("app_opened", session.getSettings().telemetry === true); // opt-in only
  }
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Cmd+Q (or any app.quit before a window-close was confirmed) routes through the
// same quit dialog: defer the quit and ask the renderer. Once confirmed — or if
// there's no window to ask — record the reason and let the quit proceed. logClose
// is idempotent, so an already-recorded "completed"/"window_closed" wins.
app.on("before-quit", (e) => {
  if (quitConfirmed || !win) {
    session?.logClose("window_closed"); // safety net for un-dialogged quits (a crash logs nothing)
    return;
  }
  // Renderer can't answer (loading/crashed/destroyed) → let the quit proceed, don't deadlock.
  if (!rendererCanConfirm()) {
    session?.logClose("window_closed");
    quitConfirmed = true;
    return;
  }
  e.preventDefault();
  win.webContents.send("app:confirm-quit");
  armQuitFallback();
});

app.on("window-all-closed", () => {
  app.quit();
});
