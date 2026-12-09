import { describe, expect, it } from "vitest";
import { listParam, normalizePath, queryShape, routeKey } from "../src/normalize";

describe("normalize (acceptance)", () => {
  it("replaces id-like segments with :id", () => {
    expect(normalizePath("/api/users/42")).toBe("/api/users/:id");
    expect(normalizePath("/api/users/42/posts/7")).toBe("/api/users/:id/posts/:id");
    expect(normalizePath("/o/3f2504e0-4f89-11d3-9a0c-0305e82c3301")).toBe("/o/:id");
    expect(normalizePath("/blob/deadbeefcafe")).toBe("/blob/:id");
    expect(normalizePath("/k/a1b2c3d4e5f6g7h8i9")).toBe("/k/:id");
    expect(normalizePath("/api/v2/items")).toBe("/api/v2/items");
    expect(normalizePath("/api/items/")).toBe("/api/items");
    expect(normalizePath("/")).toBe("/");
    expect(normalizePath("")).toBe("/");
    expect(normalizePath("/static/beef")).toBe("/static/beef");
  });
  it("builds a route key from method and URL", () => {
    expect(routeKey("get", "https://x.test/api/items/9?ids=1")).toBe("GET /api/items/:id");
    expect(routeKey("POST", new URL("http://a.b/t/"))).toBe("POST /t");
  });
  it("lists query parameter names, sorted and unique", () => {
    expect(queryShape("https://x.test/a?z=1&a=2&z=3")).toEqual(["a", "z"]);
    expect(queryShape("https://x.test/a")).toEqual([]);
  });
  it("reads list parameters from comma lists and repeated keys", () => {
    expect(listParam("https://x.test/a?ids=1,2&ids=3", "ids")).toEqual(["1", "2", "3"]);
    expect(listParam("https://x.test/a?ids=%201%20,,2,1", "ids")).toEqual(["1", "2"]);
    expect(listParam("https://x.test/a?x=1", "ids")).toEqual([]);
  });
});
