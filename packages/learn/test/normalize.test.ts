import { describe, expect, it } from "vitest";
import { listParam, normalizePath, queryShape, routeKey } from "../src/normalize";

describe("normalize (unit)", () => {
  describe("normalizePath", () => {
    it("replaces numeric id segments", () => {
      expect(normalizePath("/api/users/42")).toBe("/api/users/:id");
      expect(normalizePath("/api/users/42/posts/7")).toBe("/api/users/:id/posts/:id");
    });

    it("replaces UUID segments", () => {
      expect(normalizePath("/o/3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe("/o/:id");
    });

    it("replaces long hex segments", () => {
      expect(normalizePath("/blob/deadbeefcafe")).toBe("/blob/:id");
      expect(normalizePath("/k/a1b2c3d4e5f6g7h8i9")).toBe("/k/:id");
    });

    it("preserves non-id segments", () => {
      expect(normalizePath("/api/v2/items")).toBe("/api/v2/items");
      expect(normalizePath("/static/beef")).toBe("/static/beef");
    });

    it("handles empty or root paths", () => {
      expect(normalizePath("/")).toBe("/");
      expect(normalizePath("")).toBe("/");
      expect(normalizePath("/api/items/")).toBe("/api/items");
    });

    it("handles mixed segments", () => {
      expect(normalizePath("/api/v2/items/42")).toBe("/api/v2/items/:id");
      expect(normalizePath("/api/items/42/posts")).toBe("/api/items/:id/posts");
    });

    it("handles long alphanumeric with digits and letters", () => {
      expect(normalizePath("/data/AbCdEfGh1jKlMnOp")).toBe("/data/:id");
      // No digit: not id-like, however long.
      expect(normalizePath("/data/AbCdEfGhIjKlMnOp")).toBe("/data/AbCdEfGhIjKlMnOp");
    });

    it("handles long alphanumeric without digits", () => {
      expect(normalizePath("/data/AbCdEfGhIjKlMn")).toBe("/data/AbCdEfGhIjKlMn");
    });

    it("treats all-digit segments as ids at any length", () => {
      expect(normalizePath("/data/1234567890123456")).toBe("/data/:id");
      expect(normalizePath("/a/123456")).toBe("/a/:id");
    });

    it("keeps short hex-letter segments", () => {
      expect(normalizePath("/a/abc123")).toBe("/a/abc123");
    });

    it("handles mixed case UUID", () => {
      expect(normalizePath("/o/3F2504E0-4F89-11D3-9A0C-0305E82C3301")).toBe("/o/:id");
    });
  });

  describe("routeKey", () => {
    it("builds a route key from method and URL string", () => {
      expect(routeKey("get", "https://x.test/api/items/9?ids=1")).toBe("GET /api/items/:id");
    });

    it("builds a route key from method and URL object", () => {
      expect(routeKey("POST", new URL("http://a.b/t/"))).toBe("POST /t");
    });

    it("handles root path", () => {
      expect(routeKey("GET", "https://x.test/")).toBe("GET /");
    });

    it("handles empty query string", () => {
      expect(routeKey("GET", "https://x.test/api/items/9")).toBe("GET /api/items/:id");
    });
  });

  describe("queryShape", () => {
    it("lists query parameter names, sorted and unique", () => {
      expect(queryShape("https://x.test/a?z=1&a=2&z=3")).toEqual(["a", "z"]);
    });

    it("handles empty query string", () => {
      expect(queryShape("https://x.test/a")).toEqual([]);
    });

    it("handles multiple parameters", () => {
      expect(queryShape("https://x.test/a?foo=1&bar=2&foo=3")).toEqual(["bar", "foo"]);
    });
  });

  describe("listParam", () => {
    it("reads list parameters from comma lists", () => {
      expect(listParam("https://x.test/a?ids=1,2&ids=3", "ids")).toEqual(["1", "2", "3"]);
    });

    it("handles whitespace and empty pieces", () => {
      expect(listParam("https://x.test/a?ids=%201%20,,2,1", "ids")).toEqual(["1", "2"]);
    });

    it("handles missing parameter", () => {
      expect(listParam("https://x.test/a?x=1", "ids")).toEqual([]);
    });

    it("handles single value", () => {
      expect(listParam("https://x.test/a?ids=1", "ids")).toEqual(["1"]);
    });

    it("handles repeated values", () => {
      expect(listParam("https://x.test/a?ids=1&ids=1", "ids")).toEqual(["1"]);
    });

    it("handles mixed single and list values", () => {
      expect(listParam("https://x.test/a?ids=1&ids=2,3", "ids")).toEqual(["1", "2", "3"]);
    });
  });
});
