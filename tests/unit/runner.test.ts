import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildExit, driverConfig } from "../../src/runner/protocol.js";

test("maps script failures to Runner codes and records only the original integer", () => {
  const dir = mkdtempSync(join(tmpdir(), "yzc-"));
  try {
    const file = join(dir, "exit");
    expect(buildExit(42, { BUILD_FAILURE_EXIT_CODE: "73", BUILD_EXIT_CODE_FILE: file })).toBe(73);
    expect(readFileSync(file, "utf8")).toBe("42");
    expect(buildExit(0, {})).toBe(0);
    expect(() => buildExit(42, {})).toThrow();
    expect(driverConfig("key").job_env).toEqual({ YZC_EXECUTION_KEY: "key" });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
