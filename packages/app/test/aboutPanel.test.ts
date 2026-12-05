// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The About panel must show inplan's version. By default it showed Electron's (44.12.1), which a
// user read as inplan's.

import { describe, expect, it } from "vitest";
import { aboutPanelOptions } from "../src/main/aboutPanel";

describe("aboutPanelOptions", () => {
  it("shows inplan's version, with Electron's as the build line", () => {
    expect(aboutPanelOptions("0.3.13", "44.12.1")).toEqual({ applicationName: "inplan", applicationVersion: "0.3.13", version: "Electron 44.12.1" });
  });

  it("says dev, never Electron's number, when no version was baked in", () => {
    expect(aboutPanelOptions(undefined, "44.12.1").applicationVersion).toBe("dev");
    expect(aboutPanelOptions("", "44.12.1").applicationVersion).toBe("dev");
  });
});
