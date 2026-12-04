// Security utilities — upload path containment, SSRF guards, rate limiting

import { describe, it, expect, vi } from "vitest";
import path from "path";
import type { Request, Response } from "express";
import {
  UPLOADS_DIR,
  resolveUploadPath,
} from "../../../../server/utils/paths.ts";
import {
  assertPublicHttpUrl,
  isPrivateAddress,
} from "../../../../server/utils/urlSafety.ts";
import {
  createRateLimiter,
  isAiCostPath,
} from "../../../../server/middleware/rateLimit.ts";
import {
  RateLimitedError,
  ValidationError,
} from "../../../../server/utils/AppError.ts";
import {
  guardReadOnlyToken,
  requireAuth,
} from "../../../../server/middleware/auth.ts";

// resolveUploadPath — containment

describe("resolveUploadPath", () => {
  it("resolves a valid avatar URL inside the uploads dir", () => {
    const resolved = resolveUploadPath("/uploads/avatars/abc.jpg");
    expect(resolved).toBe(path.join(UPLOADS_DIR, "avatars", "abc.jpg"));
  });

  it("resolves a top-level attachment URL", () => {
    const resolved = resolveUploadPath("/uploads/attachment-123.eml");
    expect(resolved).toBe(path.join(UPLOADS_DIR, "attachment-123.eml"));
  });

  it("rejects traversal via ..", () => {
    expect(
      resolveUploadPath("/uploads/avatars/../../../../etc/passwd"),
    ).toBeNull();
    expect(resolveUploadPath("/uploads/../server/db.ts")).toBeNull();
  });

  it("rejects paths outside /uploads/", () => {
    expect(resolveUploadPath("/etc/passwd")).toBeNull();
    expect(resolveUploadPath("avatars/x.jpg")).toBeNull();
    expect(resolveUploadPath("")).toBeNull();
  });

  it("rejects the uploads root itself", () => {
    expect(resolveUploadPath("/uploads/")).toBeNull();
    expect(resolveUploadPath("/uploads/.")).toBeNull();
  });
});

// URL safety — private address detection (SSRF guard)

describe("isPrivateAddress", () => {
  it("flags loopback, private, and special-purpose IPv4 ranges", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "192.168.1.10",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.169.254", // cloud metadata
      "100.64.0.1", // CGNAT
      "0.0.0.0",
      "192.0.0.1", // IETF protocol assignments
      "192.0.2.1", // TEST-NET-1
      "198.18.0.1", // RFC 2544 benchmarking
      "198.19.255.254", // RFC 2544 benchmarking upper bound
      "198.51.100.1", // TEST-NET-2
      "203.0.113.1", // TEST-NET-3
      "224.0.0.1", // multicast
      "240.0.0.1", // reserved
      "255.255.255.255", // broadcast
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("allows public IPv4", () => {
    for (const ip of [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "172.32.0.1",
      "198.17.255.255",
      "198.20.0.0",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("flags private, loopback, link-local, multicast, and special-purpose IPv6", () => {
    for (const ip of [
      "::",
      "::1",
      "0:0:0:0:0:0:0:1", // non-canonical loopback
      "fe80::1",
      "fe81::1", // full fe80::/10 link-local range
      "fe8f::1",
      "fe90::1",
      "fea0::1",
      "febf::1",
      "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "fec0::1", // deprecated site-local
      "fc00::1",
      "fd00::1",
      "ff00::1", // multicast ff00::/8
      "ff02::1",
      "100::1", // discard-only
      "2001::1", // Teredo
      "2001:2::1", // benchmarking
      "2001:db8::1", // documentation
      "2002:7f00:1::", // 6to4
      "::127.0.0.1", // deprecated IPv4-compatible
      "::ffff:127.0.0.1", // IPv4-mapped
      "::ffff:198.18.0.1",
      "::ffff:0:127.0.0.1", // IPv4-translated
      "64:ff9b::198.18.0.1", // NAT64 well-known prefix
      "64:ff9b:1::1", // local-use NAT64
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("allows public IPv6", () => {
    for (const ip of [
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
      "64:ff9b::8.8.8.8",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("returns false for non-IP strings", () => {
    expect(isPrivateAddress("example.com")).toBe(false);
  });
});

describe("assertPublicHttpUrl", () => {
  it("rejects non-http(s) schemes", async () => {
    for (const url of [
      "file:///etc/passwd",
      "ftp://example.com/x",
      "javascript:alert(1)",
      "gopher://example.com",
    ]) {
      await expect(assertPublicHttpUrl(url)).rejects.toThrow(ValidationError);
    }
  });

  it("rejects literal private IPs without DNS", async () => {
    for (const url of [
      "http://127.0.0.1:3210/api/contacts",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://198.18.0.1/",
      "http://[::1]/",
      "http://[fe81::1]/",
      "http://[febf::1]/",
      "http://[ff02::1]/",
    ]) {
      await expect(assertPublicHttpUrl(url)).rejects.toThrow("private address");
    }
  });

  it("rejects localhost hostnames", async () => {
    await expect(assertPublicHttpUrl("http://localhost:8080/")).rejects.toThrow(
      "private address",
    );
    await expect(assertPublicHttpUrl("http://foo.localhost/")).rejects.toThrow(
      "private address",
    );
  });

  it("rejects unparseable URLs", async () => {
    await expect(assertPublicHttpUrl("not a url")).rejects.toThrow(
      ValidationError,
    );
  });

  it("accepts a public literal IP", async () => {
    const url = await assertPublicHttpUrl("https://1.1.1.1/");
    expect(url.hostname).toBe("1.1.1.1");
  });
});

// Rate limiter

/**
 * The limiter reads the caller's address and hands a refusal to `next`. The
 * error handler writes `Retry-After`, so the response here needs nothing.
 */
function fakeReqRes(ip = "10.0.0.1"): { req: Request; res: Response } {
  return {
    req: { ip } as unknown as Request,
    res: {} as Response,
  };
}

describe("createRateLimiter", () => {
  it("rejects requests over the limit with RateLimitedError", () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2, name: "t" });
    const { req, res } = fakeReqRes();
    const errors: unknown[] = [];
    for (let i = 0; i < 4; i++)
      limiter(req, res, (e?: unknown) => errors.push(e));
    expect(errors[0]).toBeUndefined();
    expect(errors[1]).toBeUndefined();
    expect(errors[2]).toBeInstanceOf(RateLimitedError);
    expect(errors[3]).toBeInstanceOf(RateLimitedError);
  });

  it("tracks limits per client IP", () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, name: "t" });
    const a = fakeReqRes("10.0.0.1");
    const b = fakeReqRes("10.0.0.2");
    const errors: unknown[] = [];
    limiter(a.req, a.res, (e?: unknown) => errors.push(e));
    limiter(b.req, b.res, (e?: unknown) => errors.push(e));
    expect(errors).toEqual([undefined, undefined]);
  });
});

// The per-account window, the wait a refused caller is told, and the requests
// nobody has identified go through both real limiters in
// tests/integration/api.rateLimit.test.ts.

describe("isAiCostPath", () => {
  it("covers the listed AI cost paths", () => {
    for (const path of [
      "/api/search/semantic",
      "/api/search/synthesize",
      "/api/parse-contact",
      "/api/contacts/abc/enrich",
      "/api/contacts/abc/briefing",
      "/api/ai-search",
      // Express routes a trailing slash to the same handler.
      "/api/ai-search/",
      "/api/dedupe/backfill-embeddings",
      "/api/link-preview/unfurl",
    ]) {
      expect(isAiCostPath(path), path).toBe(true);
    }
  });

  it("leaves the bulk import out on purpose", () => {
    // Rare, already capped at 50 MB, and its AI work runs after the response.
    expect(isAiCostPath("/api/contacts/bulk")).toBe(false);
    expect(isAiCostPath("/api/contacts")).toBe(false);
    expect(isAiCostPath("/api/ai-search/status")).toBe(false);
  });
});

// Trailing slashes, on paths that need no sign-in

describe("a path of 200,000 slashes and a letter", () => {
  it("is read in linear time by the guards that trim it", () => {
    // `replace(/\/+$/, "")` backtracked from every slash of the run: 16,000
    // and a letter cost 0.1 s on a 401, and the cost grows with the square.
    const originalUrl = `/api${"/".repeat(200_000)}x`;
    const next = vi.fn();
    const started = performance.now();
    requireAuth(
      { originalUrl, headers: {} } as Request,
      { setHeader: vi.fn() } as unknown as Response,
      next,
    );
    guardReadOnlyToken(
      {
        originalUrl,
        method: "POST",
        principal: { via: "token", readOnly: true },
      } as unknown as Request,
      {} as Response,
      next,
    );
    expect(isAiCostPath(originalUrl)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(next).toHaveBeenCalledTimes(2);
  });
});
