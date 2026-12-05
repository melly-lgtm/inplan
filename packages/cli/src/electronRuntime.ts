// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Finding, and when missing downloading, the Electron binary the bundled editor runs on.
//
// Electron 44's package no longer downloads its binary at install time. Its index.js downloads it
// on the first `require("electron")` and announces that with console.log, which goes to STDOUT.
// For this CLI stdout is the agent's JSON channel, and the desktop app's Restart parses the same
// line from `launch-editor`, so that one stray line made the first launch after every update fail
// (0.3.12). So never require the package to find the binary: probe the disk, and when it is
// missing run electron's own install.js with its output sent to stderr.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Electron's binary path relative to its package's `dist/`, as electron's own index.js builds it.
 *  win32: electron.exe; darwin: the .app's MacOS binary. */
export function electronDistRel(platform: NodeJS.Platform): string {
  if (platform === "win32") return "electron.exe";
  if (platform === "darwin") return join("Electron.app", "Contents", "MacOS", "Electron");
  return "electron";
}

/** The binary in `<pkgDir>/dist`, or null when it isn't there (not downloaded yet, or the download
 *  was blocked). Writes `path.txt` when it is missing, so electron's own index.js agrees with us. */
export function electronBinaryOnDisk(pkgDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const rel = electronDistRel(platform);
  const bin = join(pkgDir, "dist", rel);
  if (!existsSync(bin)) return null;
  try {
    const pathFile = join(pkgDir, "path.txt");
    if (!existsSync(pathFile)) writeFileSync(pathFile, rel);
  } catch {
    /* best-effort: we already have the path to return */
  }
  return bin;
}

/** The binary to launch, without ever triggering electron's own stdout download. An explicit
 *  ELECTRON_OVERRIDE_DIST_PATH wins, as it does for electron's index.js. */
export function resolveElectronBinary(pkgDir: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (env.ELECTRON_OVERRIDE_DIST_PATH) {
    const bin = join(env.ELECTRON_OVERRIDE_DIST_PATH, electronDistRel(platform));
    return existsSync(bin) ? bin : null;
  }
  return electronBinaryOnDisk(pkgDir, platform);
}

/** How long the ~100 MB download may take before it is abandoned. A proxy that accepts the connection
 *  and then goes silent would otherwise block its caller (`open`, `update`) forever. */
export const ELECTRON_INSTALL_TIMEOUT_MS = 180_000;

/** The download bound in effect: INPLAN_ELECTRON_INSTALL_TIMEOUT_MS (a positive number of ms) when
 *  set, which lets a slow line allow more and lets the tests prove a stall is abandoned. */
export function electronInstallTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env.INPLAN_ELECTRON_INSTALL_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : ELECTRON_INSTALL_TIMEOUT_MS;
}

/** Run electron's install.js to download the binary. Its progress goes to stderr, never stdout.
 *  Throws if the installer fails or outlives `timeoutMs`; the caller decides what a failure means. */
export function runElectronInstaller(pkgDir: string, nodeExe: string = process.execPath, env: NodeJS.ProcessEnv = process.env, timeoutMs: number = electronInstallTimeoutMs(env)): void {
  // fd 2 for the child's stdout as well as its stderr: whatever install.js prints is for humans.
  execFileSync(nodeExe, [join(pkgDir, "install.js")], { cwd: pkgDir, stdio: ["ignore", 2, 2], env, timeout: timeoutMs });
}
