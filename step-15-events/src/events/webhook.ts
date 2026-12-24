import { env } from "cloudflare:workers";
import { resolve4, resolve6 } from "node:dns/promises";

/**
 * Everything that touches a webhook address: checking it, signing a message
 * and sending it. An address is text a client gave us, so without these
 * checks anyone with an account could make this server call hosts of their
 * choosing (server-side request forgery, SSRF).
 *
 * We check every address ourselves and don't count on the platform to block
 * internal ones, so the rules still hold if this code ever runs elsewhere.
 *
 * One gap stays open: the spec asks us to connect to the very IP we checked,
 * and a Worker's fetch can't be given an IP. Between the check and the
 * connection the name could be pointed somewhere else (DNS rebinding).
 * Checking again before every POST keeps that moment short. An allowlist of
 * known hosts would close it (EVENTS.md, step 16).
 */

/** The network, in one object so the tests can replace it. Nothing else here goes out. */
export const network = {
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
  /** Every IPv4 and IPv6 address of a host. A family with no records is an empty list. */
  async resolve(host: string): Promise<string[]> {
    const lists = await Promise.all([resolve4(host).catch(() => []), resolve6(host).catch(() => [])]);
    return lists.flat();
  },
};

/** How long an endpoint has to answer. A slow one is retried later by the queue. */
const TIMEOUT_MS = 5_000;
const MAX_URL_LENGTH = 2_048;
/** A challenge answer is tiny. Nothing else in an answer is ever read. */
const MAX_ANSWER_BYTES = 4_096;

// ---- Checking an address ----------------------------------------------------

/** Names that only mean something inside a network. */
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home", "corp", "private", "home.arpa", "test", "example", "invalid", "onion"];

/**
 * The checks that need no network. Returns the address in its normal form, or
 * why it can't be used.
 */
export function checkUrl(raw: string): { ok: true; url: string } | { ok: false; problem: string } {
  const no = (problem: string) => ({ ok: false as const, problem });
  if (raw.length > MAX_URL_LENGTH) return no("The webhook address is too long.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return no("The webhook address is not a valid URL.");
  }
  if (url.protocol !== "https:") return no("The webhook address must start with https://.");
  if (url.username || url.password) return no("The webhook address must not contain a user name or password.");
  if (url.port !== "") return no("The webhook address must use the standard https port.");
  if (url.hash) return no("The webhook address must not contain a #fragment.");

  // URL has already turned 0x7f.1, 2130706433 and the like into 127.0.0.1.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return no("The webhook address must use a host name, not an IP address.");
  if (!host.includes(".") || LOCAL_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return no("The webhook address must be a public host name.");
  // Pointing our events at ourselves would be a loop.
  if (host === new URL(env.BETTER_AUTH_URL).hostname) return no("The webhook address can't be this server.");
  return { ok: true, url: url.href };
}

/** IPv4 ranges that aren't public (IANA's special-purpose registry), as [first address, prefix length]. */
const SPECIAL_IPV4: [string, number][] = [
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
const ipv4Number = (ip: string) => ip.split(".").reduce((n, part) => n * 256 + Number(part), 0);

/** True only for an address on the public internet. Anything we don't recognise is not public. */
export function isPublicIp(ip: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    if (ip.split(".").some((part) => Number(part) > 255)) return false;
    const address = ipv4Number(ip);
    return !SPECIAL_IPV4.some(([first, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(address / size) === Math.floor(ipv4Number(first) / size);
    });
  }
  if (!/^[0-9a-f:.]+$/i.test(ip) || !ip.includes(":")) return false;
  // Public IPv6 addresses all start with 2 or 3. That one rule already refuses
  // ::1, fc00::/7, fe80::/10 and IPv4 addresses written as IPv6 (::ffff:10.0.0.1).
  const [a, b] = ip.split(":").map((group) => Number.parseInt(group || "0", 16)) as [number, number];
  if (a < 0x2000 || a > 0x3fff) return false;
  if (a === 0x2001 && (b < 0x200 || b === 0xdb8)) return false; // protocol assignments, documentation
  if (a === 0x2002) return false; // 6to4, which can wrap a private IPv4 address
  if (a === 0x3fff && b < 0x1000) return false; // documentation
  return true;
}

// ---- Signing ----------------------------------------------------------------

/** "whsec_" and then 24 to 64 random bytes in base64, which the CLIENT makes. */
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** One signed message, ready to POST. */
export interface SignedMessage {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Signs a message the Standard Webhooks way: HMAC-SHA256 over
 * "<id>.<time>.<body>". Each try signs again with the current time, because
 * receivers refuse a signature more than a few minutes old. During a change of
 * secret, both the new and the old one sign.
 */
export async function signMessage(message: { url: string; subscriptionId: string; webhookId: string; body: string; secrets: string[] }): Promise<SignedMessage> {
  const encoder = new TextEncoder();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signatures: string[] = [];
  for (const secret of message.secrets) {
    const bytes = secretBytes(secret);
    if (!bytes) throw new Error("A stored webhook secret is malformed.");
    const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${message.webhookId}.${timestamp}.${message.body}`));
    signatures.push(`v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`);
  }
  return {
    url: message.url,
    body: message.body,
    headers: {
      "content-type": "application/json",
      "webhook-id": message.webhookId,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "x-mcp-subscription-id": message.subscriptionId,
    },
  };
}

// ---- Sending ----------------------------------------------------------------

/** Why a POST failed, as one of the spec's fixed words. Never anything the endpoint said. */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export type PostResult =
  | { ok: true; answer: string }
  /** permanent: the endpoint said not to try this message again (410 or 413). */
  | { ok: false; error: DeliveryError; permanent: boolean };

const failed = (error: DeliveryError, permanent = false): PostResult => ({ ok: false, error, permanent });

/**
 * POSTs a signed message, after checking the address again. Every request to a
 * webhook goes through here: events, the challenge and "terminated".
 * `readAnswer` is only for the challenge; otherwise the body is thrown away.
 */
export async function post(message: SignedMessage, readAnswer = false): Promise<PostResult> {
  if (!checkUrl(message.url).ok) return failed("connection_refused", true);
  const addresses = await network.resolve(new URL(message.url).hostname);
  // ALL of them must be public: with a mix, we couldn't tell which one fetch uses.
  if (addresses.length === 0 || !addresses.every(isPublicIp)) return failed("connection_refused");

  let response: Response;
  try {
    response = await network.fetch(message.url, {
      method: "POST",
      headers: message.headers,
      body: message.body,
      // A redirect could lead to an address we never checked, so it is never followed.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return failed(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "connection_refused");
  }

  try {
    if (response.ok) return { ok: true, answer: readAnswer ? await readStart(response) : "" };
    const { status } = response;
    if (status === 410 || status === 413) return failed("http_4xx", true);
    // Cloudflare's own codes for a host it couldn't reach.
    if (status === 521 || status === 523) return failed("connection_refused");
    if (status === 522 || status === 524) return failed("timeout");
    if (status === 525 || status === 526) return failed("tls_error");
    // A redirect (3xx) lands here too: the endpoint is set up wrongly.
    return failed(status >= 500 ? "http_5xx" : "http_4xx");
  } catch {
    return failed("timeout"); // it stopped part way through its answer
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

/** The first bytes of an answer, so a huge one can't fill our memory. */
async function readStart(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (size < MAX_ANSWER_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Stop the download, then let go of the body so the caller can cancel it too.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text;
}

/**
 * Asks an address whether it wants our events, by sending a random challenge
 * it must repeat. Without this, someone could subscribe a stranger's address
 * and use this server to flood it.
 */
export async function verifyEndpoint(target: { url: string; subscriptionId: string; secret: string }): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = randomId() + randomId();
  const message = await signMessage({
    url: target.url,
    subscriptionId: target.subscriptionId,
    webhookId: `msg_verification_${randomId()}`,
    body: JSON.stringify({ type: "verification", challenge }),
    secrets: [target.secret],
  });
  const result = await post(message, true);
  if (!result.ok) return result;
  let echoed: unknown;
  try {
    echoed = (JSON.parse(result.answer) as { challenge?: unknown } | null)?.challenge;
  } catch {
    // Not JSON: the endpoint doesn't speak this protocol.
  }
  return typeof echoed === "string" && sameText(echoed, challenge) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

/** 32 random hex digits: safe in a header. */
export const randomId = () => crypto.randomUUID().replaceAll("-", "");

/** Compares without stopping at the first difference, so the time taken says nothing. */
function sameText(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}
