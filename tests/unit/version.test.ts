import { expect, test } from "vitest";
import { VERSION } from "../../src/version.js";

test("exposes a semantic package version", () => {
  expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
