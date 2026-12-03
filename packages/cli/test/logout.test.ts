// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const revokeAndClearAuth = vi.hoisted(() => vi.fn());
vi.mock("../src/cliAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cliAuth")>()),
  revokeAndClearAuth,
}));

import { main } from "../src/cli";

describe("logout dispatch", () => {
  let output = "";
  let write: { mockRestore: () => void };

  beforeEach(() => {
    output = "";
    revokeAndClearAuth.mockReset();
    write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      output += String(chunk);
      return true;
    });
  });

  afterEach(() => write.mockRestore());

  it.each([true, false])("prints the revocation result (%s)", async (revoked) => {
    revokeAndClearAuth.mockResolvedValue({ revoked });
    process.argv = ["node", "inplan", "logout"];

    await main();

    expect(revokeAndClearAuth).toHaveBeenCalledOnce();
    expect(JSON.parse(output)).toEqual({ status: "logged_out", revoked });
  });
});
