// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the About panel says. Without an explicit version, Electron's About panel shows
// app.getVersion(), which for an unpackaged app (inplan runs on the electron npm package) is
// Electron's own version: users saw "Version 44.12.1" and took it for inplan's.

import { readFileSync } from "node:fs";

/** About-panel options: inplan's version, with the Electron version as the build line (macOS shows
 *  it in parentheses: "Version 0.3.13 (Electron 44.12.1)"). `inplanVersion` is baked in at build
 *  time; without it (running from source) say "dev" rather than fall back to Electron's number. */
export function aboutPanelOptions(inplanVersion: string | undefined, electronVersion: string): { applicationName: string; applicationVersion: string; version: string } {
  return { applicationName: "inplan", applicationVersion: inplanVersion?.trim() || "dev", version: `Electron ${electronVersion}` };
}

/** The version to bake in at build time: packages/cli/package.json's, the one a release bumps (the
 *  published package ships the CLI and this app under it). Throws, failing the build, when the file
 *  or a semver `version` is missing: a build that can't name its version must not ship as "dev". */
export function readInplanVersion(cliPackageJson: string): string {
  let version: unknown;
  try {
    version = (JSON.parse(readFileSync(cliPackageJson, "utf8")) as { version?: unknown }).version;
  } catch (e) {
    throw new Error(`can't read inplan's version from ${cliPackageJson}: ${(e as Error).message}`);
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`${cliPackageJson} has no semver "version" (got ${JSON.stringify(version)})`);
  }
  return version;
}
