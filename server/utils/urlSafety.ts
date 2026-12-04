import { withTimeout } from "../ai/resilience.ts";
// SSRF guards. Any URL from user input, AI output or a web search result goes
// through here before fetch(): http(s) only, no private, loopback or metadata
// addresses (checked again on every redirect hop), and a hard response cap.

import net from "net";
import dns from "dns/promises";
import {
  lookup as dnsCallbackLookup,
  type LookupOptions,
  type LookupAddress,
} from "dns";
import { Agent, fetch as undiciFetch } from "undici";
import { AppError, ValidationError } from "./AppError.ts";

/** Cap responses so a hostile page can't exhaust memory. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB of HTML is plenty for <head>

const NON_PUBLIC_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network" / unspecified (RFC 1122)
  ["10.0.0.0", 8], // private (RFC 1918)
  ["100.64.0.0", 10], // CGNAT (RFC 6598)
  ["127.0.0.0", 8], // loopback (RFC 1122)
  ["169.254.0.0", 16], // link-local / cloud metadata (RFC 3927)
  ["172.16.0.0", 12], // private (RFC 1918)
  ["192.0.0.0", 24], // IETF protocol assignments (RFC 6890)
  ["192.0.2.0", 24], // TEST-NET-1 documentation (RFC 5737)
  ["192.88.99.0", 24], // deprecated 6to4 relay anycast (RFC 7526)
  ["192.168.0.0", 16], // private (RFC 1918)
  ["198.18.0.0", 15], // benchmarking (RFC 2544)
  ["198.51.100.0", 24], // TEST-NET-2 documentation (RFC 5737)
  ["203.0.113.0", 24], // TEST-NET-3 documentation (RFC 5737)
  ["224.0.0.0", 4], // multicast (RFC 5771)
  ["240.0.0.0", 4], // reserved & broadcast (RFC 1112 / 919)
];

const NON_PUBLIC_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["::", 96], // unspecified (::), loopback (::1), deprecated IPv4-compatible
  ["::ffff:0:0:0", 96], // IPv4-translated (RFC 2765)
  ["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
  ["100::", 64], // discard-only (RFC 6666)
  ["2001::", 32], // Teredo tunneling (RFC 4380)
  ["2001:2::", 48], // benchmarking (RFC 5180)
  ["2001:db8::", 32], // documentation (RFC 3849)
  ["2002::", 16], // 6to4 tunneling (RFC 3056)
  ["fc00::", 7], // unique-local (RFC 4193)
  ["fe80::", 10], // link-local unicast (RFC 4291)
  ["fec0::", 10], // deprecated site-local (RFC 3879)
  ["ff00::", 8], // multicast (RFC 4291)
];

const nonPublicAddresses = new net.BlockList();
for (const [subnet, prefix] of NON_PUBLIC_IPV4) {
  // net.BlockList also matches IPv4-mapped IPv6 (::ffff:a.b.c.d and hex form)
  // against IPv4 subnets; mirror each rule under the NAT64 well-known prefix.
  nonPublicAddresses.addSubnet(subnet, prefix, "ipv4");
  nonPublicAddresses.addSubnet(`64:ff9b::${subnet}`, 96 + prefix, "ipv6");
}
for (const [subnet, prefix] of NON_PUBLIC_IPV6) {
  nonPublicAddresses.addSubnet(subnet, prefix, "ipv6");
}

/**
 * True when the address is private, loopback, link-local, multicast, or
 * otherwise non-global, so outbound fetches cannot be used as an SSRF proxy
 * into localhost services, internal networks, or cloud metadata.
 */
export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return nonPublicAddresses.check(address, "ipv4");
  if (family === 6) return nonPublicAddresses.check(address, "ipv6");
  return false;
}

/**
 * The message assertPublicHttpUrl gives when the name does not resolve.
 * Exported so a caller can tell "the network is down" from "this URL is not
 * allowed": both are ValidationErrors, but only the first is worth retrying
 * (server/utils/remoteImage.ts marks it transient).
 */
export const UNRESOLVABLE_HOST_MESSAGE = "Could not resolve URL host";

/**
 * Validate an unfurl target: http(s) only, and the hostname must not resolve
 * to a private/loopback address. Throws ValidationError on anything else.
 */
export async function assertPublicHttpUrl(targetUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    throw new ValidationError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("Only http(s) URLs can be unfurled");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw new ValidationError("URL resolves to a private address");
    }
    return url;
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new ValidationError("URL resolves to a private address");
  }
  try {
    const { address } = await dns.lookup(hostname);
    if (isPrivateAddress(address)) {
      throw new ValidationError("URL resolves to a private address");
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new ValidationError(UNRESOLVABLE_HOST_MESSAGE);
  }
  return url;
}

/** Read at most MAX_RESPONSE_BYTES of the body as text. */
export async function readBodyCapped(
  res: globalThis.Response,
  signal?: AbortSignal,
): Promise<string> {
  return withTimeout(
    async (budget) => {
      const reader = res.body?.getReader();
      if (!reader) return "";
      const onAbort = () => {
        void reader.cancel().catch(() => undefined);
      };
      budget.addEventListener("abort", onAbort, { once: true });
      const decoder = new TextDecoder();
      let text = "";
      let received = 0;
      try {
        for (;;) {
          budget.throwIfAborted();
          const { done, value } = await reader.read();
          budget.throwIfAborted();
          if (done) break;
          const bounded = value.subarray(0, MAX_RESPONSE_BYTES - received);
          received += bounded.byteLength;
          text += decoder.decode(bounded, { stream: true });
          if (received >= MAX_RESPONSE_BYTES) break;
        }
        return text + decoder.decode();
      } finally {
        budget.removeEventListener("abort", onAbort);
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    8_000,
    signal,
  );
}

/**
 * Read a binary body, and refuse it once it passes `maxBytes`. readBodyCapped
 * truncates, which suits HTML, but a truncated image is corrupt, so this throws
 * instead. It stops at the first chunk over the cap, so a hostile server cannot
 * make it buffer more than `maxBytes` plus one chunk. Like readBodyCapped it
 * has its own time budget, so a server that trickles the body cannot hold the
 * request open.
 */
export async function readBytesCapped(
  res: globalThis.Response,
  maxBytes: number,
  signal?: AbortSignal,
  timeoutMs = 8_000,
): Promise<Buffer> {
  return withTimeout(
    async (budget) => {
      const reader = res.body?.getReader();
      if (!reader) return Buffer.alloc(0);
      const onAbort = () => {
        void reader.cancel().catch(() => undefined);
      };
      budget.addEventListener("abort", onAbort, { once: true });
      const chunks: Uint8Array[] = [];
      let received = 0;
      try {
        for (;;) {
          budget.throwIfAborted();
          const { done, value } = await reader.read();
          budget.throwIfAborted();
          if (done) break;
          received += value.byteLength;
          if (received > maxBytes) {
            throw new AppError(
              `Response body is larger than ${maxBytes} bytes`,
              502,
              { code: "RESPONSE_TOO_LARGE" },
            );
          }
          chunks.push(value);
        }
        return Buffer.concat(chunks, received);
      } finally {
        budget.removeEventListener("abort", onAbort);
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    timeoutMs,
    signal,
  );
}

/**
 * DNS lookup that refuses private addresses at connect time.
 * `assertPublicHttpUrl` resolves and checks the name, and then fetch() resolves
 * it again to open the socket: two queries, a rebinding hole where an
 * attacker's DNS answers the check with a public address and the connect with
 * 127.0.0.1. Checking inside the resolver the socket uses makes the checked
 * address the dialed one, on the first request and every redirect hop.
 *
 * Exported for tests only.
 */
export function guardedLookup(
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
): void {
  dnsCallbackLookup(
    hostname,
    options,
    (
      err: NodeJS.ErrnoException | null,
      result: string | LookupAddress[],
      family?: number,
    ) => {
      if (err) return callback(err, result, family);
      // net asks with all:true (Happy Eyeballs) and dials its own pick, so
      // every address is checked. A name that mixes public and private
      // addresses fails closed: that mix is the rebinding shape.
      const addresses = Array.isArray(result)
        ? result.map((entry) => entry.address)
        : [String(result)];
      if (addresses.some((address) => isPrivateAddress(address))) {
        const blocked: NodeJS.ErrnoException = new Error(
          "URL resolves to a private address",
        );
        blocked.code = "ERR_PRIVATE_ADDRESS";
        return callback(blocked, result, family);
      }
      callback(null, result, family);
    },
  );
}

/**
 * One shared dispatcher for every outbound unfurl and research fetch: its
 * lookup enforces the private-address policy, and it pools connections.
 */
const pinnedAgent = new Agent({ connect: { lookup: guardedLookup } });

function assertHttpUrl(targetUrl: string): URL {
  let url: URL;
  try {
    url = new URL(targetUrl);
  } catch {
    throw new ValidationError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ValidationError("Only http(s) URLs can be unfurled");
  }
  return url;
}

/**
 * Fetch a public http(s) URL with SSRF protection on every redirect hop.
 * Returns the response and the final URL, or throws AppError/ValidationError.
 */
export async function safeFetch(
  targetUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    allowPrivate?: boolean;
    timeoutMs?: number;
    maxRedirects?: number;
    /** "manual" returns a 3xx response as it is, without following it. */
    redirect?: "follow" | "manual";
    signal?: AbortSignal;
  } = {},
): Promise<{ response: globalThis.Response; finalUrl: string }> {
  const { timeoutMs = 6000, maxRedirects = 3, allowPrivate = false } = options;
  options.signal?.throwIfAborted();
  const initialUrl = allowPrivate
    ? assertHttpUrl(targetUrl)
    : await assertPublicHttpUrl(targetUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const currentHeaders = options.headers ? { ...options.headers } : undefined;
  try {
    let currentUrl = targetUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // undici's own fetch, not the global, whose types accept no dispatcher,
      // and the dispatcher holds the rebinding guard. The Response has the same
      // WHATWG shape, so only the nominal type needs the cast.
      const response = (await undiciFetch(currentUrl, {
        method: options.method,
        headers: currentHeaders,
        body: options.body,
        signal: options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal,
        redirect: "manual",
        ...(allowPrivate ? {} : { dispatcher: pinnedAgent }),
      })) as unknown as globalThis.Response;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location || options.redirect === "manual") {
          return { response, finalUrl: currentUrl };
        }
        void response.body?.cancel().catch(() => undefined);
        const nextUrlObj = new URL(location, currentUrl);
        currentUrl = nextUrlObj.toString();
        if (allowPrivate) assertHttpUrl(currentUrl);
        else await assertPublicHttpUrl(currentUrl);
        if (currentHeaders && initialUrl.origin !== nextUrlObj.origin) {
          delete currentHeaders.Authorization;
          delete currentHeaders.authorization;
        }
        continue;
      }
      return { response, finalUrl: currentUrl };
    }
    throw new AppError("Too many redirects", 502);
  } finally {
    clearTimeout(timer);
  }
}
