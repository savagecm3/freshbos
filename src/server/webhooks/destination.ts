/**
 * Where a webhook may be sent (SSRF protection). A destination must be a public https URL:
 *
 * - https only, on the default port, with no user name or password in it;
 * - not an IP address in a private, loopback, link-local, shared or reserved range (IPv4 or IPv6);
 * - not a name that only resolves inside a network (localhost, *.local, *.internal, a bare host);
 * - at delivery time, the host name must resolve (DNS over HTTPS) to public addresses only, so a
 *   name pointed at an internal address is refused too.
 *
 * Deliveries never follow redirects (src/server/webhooks/webhooks.ts sends with
 * `redirect: "manual"` and treats any 3xx as a failure), so a public URL can't bounce the request
 * somewhere private.
 */

export type DestinationCheck =
  | { ok: true; url: URL }
  /** `retry`: the problem may clear up by itself (a host name that doesn't resolve yet). */
  | { ok: false; error: string; retry?: boolean };

/** Top-level names that never reach the public internet. */
const PRIVATE_SUFFIXES = [
  "localhost",
  "local",
  "localdomain",
  "internal",
  "intranet",
  "lan",
  "home",
  "home.arpa",
  "corp",
  "private",
  "test",
  "invalid",
  "onion",
];

export const MAX_WEBHOOK_URL_LENGTH = 2000;

/** Checks a webhook URL without any network access. */
export function checkWebhookUrl(input: string): DestinationCheck {
  const raw = String(input ?? "").trim();
  if (!raw) return { ok: false, error: "Enter the URL to send events to." };
  if (raw.length > MAX_WEBHOOK_URL_LENGTH) return { ok: false, error: "The URL is too long." };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "Enter a full URL, starting with https://" };
  }
  if (url.protocol !== "https:") return { ok: false, error: "The URL must start with https://" };
  if (url.username || url.password)
    return { ok: false, error: "The URL can't contain a user name or password." };
  if (url.port && url.port !== "443")
    return { ok: false, error: "The URL must use the standard https port (443)." };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return { ok: false, error: "The URL needs a host name." };

  if (host.startsWith("[")) {
    if (!isPublicIpv6(host.slice(1, -1)))
      return { ok: false, error: "The URL points at a private or reserved IP address." };
    return { ok: true, url };
  }
  if (isIpv4(host)) {
    if (!isPublicIpv4(host))
      return { ok: false, error: "The URL points at a private or reserved IP address." };
    return { ok: true, url };
  }
  if (!host.includes("."))
    return { ok: false, error: "The URL needs a public host name, like hooks.example.com." };
  if (PRIVATE_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`)))
    return { ok: false, error: "The URL must be reachable on the public internet." };
  return { ok: true, url };
}

/** True for a dotted-quad IPv4 address (the URL parser already turned 0x7f.1 and 2130706433 into one). */
export function isIpv4(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split(".").every((n) => Number(n) <= 255);
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, n) => acc * 256 + Number(n), 0);
}

/** IPv4 ranges that aren't public (RFC 6890 special-purpose registry, plus multicast and reserved). */
const PRIVATE_V4: Array<[string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

export function isPublicIpv4(ip: string): boolean {
  if (!isIpv4(ip)) return false;
  const value = ipv4ToInt(ip);
  return !PRIVATE_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = ipv4ToInt(base);
    return value >= start && value < start + size;
  });
}

/** Expands an IPv6 address to its eight 16-bit groups, or null when it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  let addr = ip.toLowerCase().split("%")[0]!;
  // An embedded IPv4 tail (::ffff:10.0.0.1): turn it into two groups.
  const v4 = addr.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) {
    if (!isIpv4(v4[1]!)) return null;
    const n = ipv4ToInt(v4[1]!);
    addr = `${addr.slice(0, -v4[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const parts = addr.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (parts.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array(parts.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

export function isPublicIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  const [a, b] = g as [number, number, ...number[]];
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): judge the IPv4 address.
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join(".");
    return isPublicIpv4(v4);
  }
  if (a === 0x64 && b === 0xff9b) return false; // NAT64 64:ff9b::/96
  if ((a & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((a & 0xffc0) === 0xfec0) return false; // site-local fec0::/10
  if ((a & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (a === 0x2001 && b === 0x0db8) return false; // documentation 2001:db8::/32
  if (a === 0x2001 && b < 0x0200) return false; // 2001::/23 special purpose (Teredo, ORCHID...)
  if (a === 0x2002) return false; // 6to4 can wrap a private IPv4 address
  if ((a & 0xe000) !== 0x2000) return false; // only 2000::/3 is global unicast
  return true;
}

/** Resolves a host name to its IP addresses. */
export type HostResolver = (host: string) => Promise<string[]>;

/**
 * Resolves A and AAAA records with Cloudflare's DNS over HTTPS. Throws when the lookup fails, so
 * the delivery is retried rather than sent unchecked.
 */
export function dohResolver(
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
): HostResolver {
  return async (host) => {
    const lookups = await Promise.all(
      ["A", "AAAA"].map(async (type) => {
        const res = await fetchImpl(
          `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
          { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(5000) },
        );
        if (!res.ok) throw new Error(`DNS lookup failed (HTTP ${res.status})`);
        const body = (await res.json()) as {
          Status?: number;
          Answer?: Array<{ type?: number; data?: string }>;
        };
        // 3 = NXDOMAIN: no such name.
        if (body.Status === 3) return [];
        if (body.Status !== 0) throw new Error(`DNS lookup failed (status ${body.Status})`);
        return (body.Answer ?? [])
          .filter((a) => a.type === 1 || a.type === 28)
          .map((a) => String(a.data ?? ""));
      }),
    );
    return lookups.flat();
  };
}

/**
 * Checks a destination right before sending: the URL rules, then (for a host name) that it resolves
 * and that every address it resolves to is public.
 */
export async function checkDestination(
  rawUrl: string,
  resolve: HostResolver,
): Promise<DestinationCheck> {
  const check = checkWebhookUrl(rawUrl);
  if (!check.ok) return check;
  const host = check.url.hostname.replace(/\.$/, "");
  if (host.startsWith("[") || isIpv4(host)) return check;
  const addresses = await resolve(host);
  if (!addresses.length)
    return { ok: false, retry: true, error: `${host} doesn't resolve to an address.` };
  const bad = addresses.find((ip) => !(isIpv4(ip) ? isPublicIpv4(ip) : isPublicIpv6(ip)));
  if (bad)
    return { ok: false, error: `${host} resolves to a private or reserved address (${bad}).` };
  return check;
}
