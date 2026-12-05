// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the About panel says. Without an explicit version, Electron's About panel shows
// app.getVersion(), which for an unpackaged app (inplan runs on the electron npm package) is
// Electron's own version: users saw "Version 44.12.1" and took it for inplan's.

/** About-panel options: inplan's version, with the Electron version as the build line (macOS shows
 *  it in parentheses: "Version 0.3.13 (Electron 44.12.1)"). `inplanVersion` is baked in at build
 *  time; without it (running from source) say "dev" rather than fall back to Electron's number. */
export function aboutPanelOptions(inplanVersion: string | undefined, electronVersion: string): { applicationName: string; applicationVersion: string; version: string } {
  return { applicationName: "inplan", applicationVersion: inplanVersion || "dev", version: `Electron ${electronVersion}` };
}
