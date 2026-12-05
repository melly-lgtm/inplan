// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The editor's Electron binary must be found, and downloaded when missing, without a byte reaching
// stdout. Since Electron 44 npm no longer downloads the binary at install time; `require("electron")`
// downloads it on first use and prints "Downloading Electron binary..." to STDOUT. That line, ahead
// of `launch-editor`'s JSON, made the desktop app's Restart report "Could not reopen inplan" on the
// first click after every update (0.3.12), and would break `inplan open`'s JSON the same way.

import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, openSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ELECTRON_INSTALL_TIMEOUT_MS, electronBinaryOnDisk, electronDistRel, electronInstallTimeoutMs, resolveElectronBinary, runElectronInstaller } from "../src/electronRuntime";
import { scrubAgentEnv } from "../src/cli";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_MODULES = join(HERE, "..", "..", "..", "node_modules");
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "inplan-electron-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("electronDistRel", () => {
  it("matches electron's own layout per platform", () => {
    expect(electronDistRel("win32")).toBe("electron.exe");
    expect(electronDistRel("darwin")).toBe(join("Electron.app", "Contents", "MacOS", "Electron"));
    expect(electronDistRel("linux")).toBe("electron");
  });
});

describe("electronBinaryOnDisk / resolveElectronBinary", () => {
  it("is null while the binary isn't downloaded", () => {
    expect(electronBinaryOnDisk(tmp, "linux")).toBeNull();
    expect(resolveElectronBinary(tmp, {}, "linux")).toBeNull();
  });

  it("finds the binary and writes the missing path.txt electron's index.js reads", () => {
    mkdirSync(join(tmp, "dist"));
    writeFileSync(join(tmp, "dist", "electron"), "");
    expect(resolveElectronBinary(tmp, {}, "linux")).toBe(join(tmp, "dist", "electron"));
    expect(readFileSync(join(tmp, "path.txt"), "utf8")).toBe("electron");
  });

  it("keeps an existing path.txt", () => {
    mkdirSync(join(tmp, "dist"));
    writeFileSync(join(tmp, "dist", "electron"), "");
    writeFileSync(join(tmp, "path.txt"), "kept");
    expect(electronBinaryOnDisk(tmp, "linux")).toBe(join(tmp, "dist", "electron"));
    expect(readFileSync(join(tmp, "path.txt"), "utf8")).toBe("kept");
  });

  it("still returns the binary when path.txt can't be written", () => {
    mkdirSync(join(tmp, "dist"));
    writeFileSync(join(tmp, "dist", "electron"), "");
    mkdirSync(join(tmp, "path.txt")); // a directory: the write throws
    expect(electronBinaryOnDisk(tmp, "linux")).toBe(join(tmp, "dist", "electron"));
  });

  it("honours ELECTRON_OVERRIDE_DIST_PATH, like electron's index.js", () => {
    const other = join(tmp, "elsewhere");
    expect(resolveElectronBinary(tmp, { ELECTRON_OVERRIDE_DIST_PATH: other }, "linux")).toBeNull();
    mkdirSync(other);
    writeFileSync(join(other, "electron"), "");
    expect(resolveElectronBinary(tmp, { ELECTRON_OVERRIDE_DIST_PATH: other }, "linux")).toBe(join(other, "electron"));
  });
});

describe("electronInstallTimeoutMs", () => {
  it("is the default unless INPLAN_ELECTRON_INSTALL_TIMEOUT_MS is a positive number", () => {
    expect(electronInstallTimeoutMs({})).toBe(ELECTRON_INSTALL_TIMEOUT_MS);
    expect(electronInstallTimeoutMs({ INPLAN_ELECTRON_INSTALL_TIMEOUT_MS: "600000" })).toBe(600_000);
    for (const bad of ["", "0", "-5", "soon"]) expect(electronInstallTimeoutMs({ INPLAN_ELECTRON_INSTALL_TIMEOUT_MS: bad })).toBe(ELECTRON_INSTALL_TIMEOUT_MS);
  });
});

describe("runElectronInstaller", () => {
  it("sends everything install.js prints to stderr, never stdout", () => {
    writeFileSync(join(tmp, "install.js"), "console.log('Downloading Electron binary...'); require('fs').writeFileSync('ran', '1');");
    // Run in a child so its stdout is observable: in this process, a stray write would just vanish.
    const probe = join(tmp, "probe.mjs");
    const mod = join(HERE, "..", "src", "electronRuntime.ts");
    writeFileSync(probe, `import { runElectronInstaller } from ${JSON.stringify(pathToFileURL(mod).href)};\nrunElectronInstaller(${JSON.stringify(tmp)}, ${JSON.stringify(process.execPath)});\n`);
    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", probe], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("Downloading Electron binary...");
    expect(existsSync(join(tmp, "ran"))).toBe(true);
  });

  it("throws when the installer fails", () => {
    writeFileSync(join(tmp, "install.js"), "process.exit(3)");
    expect(() => runElectronInstaller(tmp)).toThrow();
  });
});

// The published layout (bin/cli.js + app/main/index.cjs + node_modules/electron), with a fake electron
// package that behaves like Electron 44's: no binary until first use, and index.js announcing the
// download on stdout. Its "binary" is a shell script, so this runs where /bin/sh does.
describe.skipIf(process.platform === "win32")("the built CLI with an undownloaded Electron", () => {
  // The CLI is compiled from THIS source, here, so the suite never runs a stale or missing dist/.
  // Bundled like tsup does it: @inplan/* inside (from source, as vitest.config.ts aliases them),
  // third-party packages left as imports, resolved from each fake install's node_modules.
  let builtDir: string;
  let BUILT_CLI: string;
  beforeAll(async () => {
    builtDir = mkdtempSync(join(tmpdir(), "inplan-cli-build-"));
    BUILT_CLI = join(builtDir, "cli.js");
    const pkgs = join(HERE, "..", "..");
    await build({
      entryPoints: [join(HERE, "..", "src", "cli.ts")],
      outfile: BUILT_CLI,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      packages: "external",
      alias: {
        "@inplan/core/node": join(pkgs, "core", "src", "node.ts"),
        "@inplan/core": join(pkgs, "core", "src", "index.ts"),
        "@inplan/backend-supabase": join(pkgs, "backend-supabase", "src", "index.ts"),
      },
      logLevel: "silent",
    });
  }, 60_000);
  afterAll(() => rmSync(builtDir, { recursive: true, force: true }));

  function install(): { cli: string; electronDir: string; bin: string } {
    const root = join(tmp, "inplan");
    mkdirSync(join(root, "bin"), { recursive: true });
    copyFileSync(BUILT_CLI, join(root, "bin", "cli.js"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "inplan", version: "0.0.0", type: "module" }));
    mkdirSync(join(root, "app", "main"), { recursive: true });
    writeFileSync(join(root, "app", "main", "index.cjs"), "");
    const modules = join(root, "node_modules");
    mkdirSync(modules);
    for (const dep of ["@supabase", "@hocuspocus", "ws", "yjs", "lib0"]) symlinkSync(join(REPO_MODULES, dep), join(modules, dep));
    const electronDir = join(modules, "electron");
    mkdirSync(electronDir);
    const rel = electronDistRel(process.platform);
    const bin = join(electronDir, "dist", rel);
    writeFileSync(join(electronDir, "package.json"), JSON.stringify({ name: "electron", version: "44.0.0", main: "index.js" }));
    // The "download": a launcher script that records its argv next to itself.
    const download =
      `const fs = require('fs'), path = require('path');` +
      `const bin = path.join(__dirname, 'dist', ${JSON.stringify(rel)});` +
      `fs.mkdirSync(path.dirname(bin), { recursive: true });` +
      `fs.writeFileSync(bin, '#!/bin/sh\\necho "$@" > "$0.argv"\\n'); fs.chmodSync(bin, 0o755);` +
      `fs.writeFileSync(path.join(__dirname, 'path.txt'), ${JSON.stringify(rel)});` +
      `fs.appendFileSync(path.join(__dirname, 'downloads'), 'x');`;
    writeFileSync(join(electronDir, "install.js"), `console.log('Downloading Electron binary...'); ${download}`);
    // Electron 44's index.js: download on first require, announced on stdout.
    writeFileSync(
      join(electronDir, "index.js"),
      `const fs = require('fs'), path = require('path'); const bin = path.join(__dirname, 'dist', ${JSON.stringify(rel)});` +
        `if (!fs.existsSync(bin)) { console.log('Downloading Electron binary...'); require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'install.js')], { stdio: 'inherit' }); }` +
        `module.exports = bin;`,
    );
    return { cli: join(root, "bin", "cli.js"), electronDir, bin };
  }

  function run(cli: string, args: string[], extra: Record<string, string> = {}) {
    const { INPLAN_APP_CMD: _cmd, ELECTRON_OVERRIDE_DIST_PATH: _dist, ...base } = scrubAgentEnv(process.env);
    const env = { ...base, INPLAN_HOME: join(tmp, "home"), INPLAN_SIDECAR_DIR: join(tmp, "home", "sidecars"), CI: "1", INPLAN_NO_SKILL_INSTALL: "1", ...extra };
    // Bounded, so a regression that hangs fails here instead of blocking the run (spawnSync also blocks
    // vitest's own timeout). Output goes to files, not pipes: a stalled install.js left behind would
    // hold a pipe open and keep spawnSync waiting after the timeout.
    const out = join(tmp, `out-${Math.random().toString(36).slice(2)}`);
    const fds = [openSync(`${out}.1`, "w"), openSync(`${out}.2`, "w")] as const;
    try {
      const r = spawnSync(process.execPath, [cli, ...args], { env, stdio: ["ignore", fds[0], fds[1]], timeout: 20_000, killSignal: "SIGKILL" });
      return { status: r.status, stdout: readFileSync(`${out}.1`, "utf8"), stderr: readFileSync(`${out}.2`, "utf8") };
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
  }

  it("launch-editor downloads it and prints only its JSON, which the app's Restart parses whole", async () => {
    const { cli, electronDir, bin } = install();
    const file = join(tmp, "plan.md");
    writeFileSync(file, "# Plan\n");
    const r = run(cli, ["launch-editor", file]);
    expect(r.status).toBe(0);
    // Exactly what the app does with this output (packages/app/src/main/index.ts, app:restart).
    expect((JSON.parse(r.stdout.trim()) as { status: string }).status).toBe("launched");
    expect(r.stderr).toContain("Downloading Electron binary...");
    expect(readFileSync(join(electronDir, "downloads"), "utf8")).toBe("x");
    const end = Date.now() + 5000;
    while (!existsSync(`${bin}.argv`) && Date.now() < end) await new Promise((done) => setTimeout(done, 20));
    expect(readFileSync(`${bin}.argv`, "utf8")).toContain(file);
  });

  it("prepare-editor downloads it ahead of time, once", () => {
    const { cli, electronDir, bin } = install();
    const first = run(cli, ["prepare-editor"]);
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout.trim())).toEqual({ status: "ready" });
    expect(existsSync(bin)).toBe(true);
    expect(JSON.parse(run(cli, ["prepare-editor"]).stdout.trim())).toEqual({ status: "ready" });
    expect(readFileSync(join(electronDir, "downloads"), "utf8")).toBe("x");
  });

  /** A fake `npm` first on PATH that exits with `code`. */
  function fakeNpm(code: number): Record<string, string> {
    const dir = join(tmp, "fake-bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "npm $*"\nexit ${code}\n`, { mode: 0o755 });
    return { PATH: `${dir}:${process.env.PATH ?? ""}` };
  }

  it("update downloads the new install's runtime before reporting updated, so Restart needn't", () => {
    const { cli, electronDir, bin } = install();
    const r = run(cli, ["update"], fakeNpm(0));
    expect(r.status).toBe(0);
    expect((JSON.parse(r.stdout.trim()) as { status: string }).status).toBe("updated");
    expect(existsSync(bin)).toBe(true);
    expect(readFileSync(join(electronDir, "downloads"), "utf8")).toBe("x");
  });

  it("a failed download still reports a successful update as updated", () => {
    const { cli, electronDir, bin } = install();
    writeFileSync(join(electronDir, "install.js"), "console.log('x'); process.exit(1);");
    const r = run(cli, ["update"], fakeNpm(0));
    expect((JSON.parse(r.stdout.trim()) as { status: string }).status).toBe("updated");
    expect(existsSync(bin)).toBe(false);
  });

  it("a download that stalls is abandoned, and the update still reports updated promptly", () => {
    const { cli, electronDir, bin } = install();
    writeFileSync(join(electronDir, "install.js"), "console.log('Downloading Electron binary...'); setInterval(() => {}, 1000);");
    const started = Date.now();
    const r = run(cli, ["update"], { ...fakeNpm(0), INPLAN_ELECTRON_INSTALL_TIMEOUT_MS: "500" });
    expect((JSON.parse(r.stdout.trim()) as { status: string }).status).toBe("updated");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(existsSync(bin)).toBe(false);
  });

  it("prepare-editor downloads nothing under INPLAN_NO_ELECTRON_DOWNLOAD=1", () => {
    const { cli, electronDir, bin } = install();
    const r = run(cli, ["prepare-editor"], { INPLAN_NO_ELECTRON_DOWNLOAD: "1" });
    expect(JSON.parse(r.stdout.trim())).toEqual({ status: "unavailable" });
    expect(existsSync(bin)).toBe(false);
    expect(existsSync(join(electronDir, "downloads"))).toBe(false);
  });

  it("a failed update downloads nothing", () => {
    const { cli, electronDir } = install();
    const r = run(cli, ["update"], fakeNpm(1));
    expect((JSON.parse(r.stdout.trim()) as { status: string }).status).toBe("update_failed");
    expect(existsSync(join(electronDir, "downloads"))).toBe(false);
  });

  it("prepare-editor reports a download that fails, still with clean stdout", () => {
    const { cli, electronDir } = install();
    writeFileSync(join(electronDir, "install.js"), "console.log('Downloading Electron binary...'); process.exit(1);");
    const r = run(cli, ["prepare-editor"]);
    expect(JSON.parse(r.stdout.trim())).toEqual({ status: "unavailable" });
  });
});
