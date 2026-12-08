import { describe, expect, it } from "vitest";
import { VERSION } from "../src/index";

describe("fetch", () => {
  it("exposes its version", () => {
    expect(VERSION).toBe("0.1.0");
  });
});
