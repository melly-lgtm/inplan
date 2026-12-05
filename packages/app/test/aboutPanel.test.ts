// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The About panel must show inplan's version. By default it showed Electron's (44.12.1), which a
// user read as inplan's. The version is baked in at build time, so the build's read is tested too.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aboutPanelOptions, readInplanVersion } from "../src/main/aboutPanel";

const CLI_PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "package.json");

describe("aboutPanelOptions", () => {
  it("shows inplan's version, with Electron's as the build line", () => {
    expect(aboutPanelOptions("0.3.13", "44.12.1")).toEqual({ applicationName: "inplan", applicationVersion: "0.3.13", version: "Electron 44.12.1" });
  });

  it("says dev, never Electron's number, when no version was baked in, and keeps the rest", () => {
    for (const missing of [undefined, "", " "]) {
      expect(aboutPanelOptions(missing, "44.12.1")).toEqual({ applicationName: "inplan", applicationVersion: "dev", version: "Electron 44.12.1" });
    }
  });
});

describe("readInplanVersion", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "inplan-about-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("reads the version", () => {
    writeFileSync(join(tmp, "package.json"), JSON.stringify({ version: "1.2.3" }));
    expect(readInplanVersion(join(tmp, "package.json"))).toBe("1.2.3");
  });

  it("fails the build, naming the file, when it's missing or unreadable", () => {
    expect(() => readInplanVersion(join(tmp, "nope.json"))).toThrow(/can't read inplan's version from .*nope\.json/);
    writeFileSync(join(tmp, "bad.json"), "{");
    expect(() => readInplanVersion(join(tmp, "bad.json"))).toThrow(/can't read inplan's version/);
  });

  it("fails the build when there's no semver version", () => {
    for (const pkg of [{}, { version: 3 }, { version: "next" }]) {
      writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg));
      expect(() => readInplanVersion(join(tmp, "package.json"))).toThrow(/no semver "version"/);
    }
  });

  it("reads the real packages/cli/package.json", () => {
    expect(readInplanVersion(CLI_PKG)).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("electron.vite.config", () => {
  it("bakes the CLI's version into the main process as INPLAN_APP_VERSION", async () => {
    const config = (await import("../electron.vite.config")).default as { main: { define: Record<string, string> } };
    const { version } = JSON.parse(readFileSync(CLI_PKG, "utf8")) as { version: string };
    expect(config.main.define["process.env.INPLAN_APP_VERSION"]).toBe(JSON.stringify(version));
  });
});
