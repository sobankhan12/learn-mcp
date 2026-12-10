import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * The network transport the CIMD plugin uses to download a client's
 * Client ID Metadata Document (and, for clients such as ChatGPT that sign
 * their token requests, the `jwks_uri` keys it points to).
 *
 * Why our own: `@better-auth/cimd/node` resolves DNS once and pins the
 * connection to that address with Node's `net` and `tls` modules, which do not
 * exist on Workers. So the Worker brings its own transport, built on the
 * standard `fetch`.
 *
 * About DNS pinning: the plugin's docs ask a transport to resolve the host
 * once, reject private or special-use addresses and connect only to that
 * address, so a client_id URL can never make the server call an internal
 * machine (server-side request forgery). A Worker cannot do that: it has no
 * DNS API and no raw sockets for HTTPS. That is acceptable here because
 * a Worker's `fetch` runs on Cloudflare's network, not inside a private
 * network: it cannot reach localhost, our own machines or a cloud metadata
 * service. On top of that, the auth config only lets the plugin fetch
 * documents from an allowlist of client hosts (claude.ai and chatgpt.com).
 * The checks below cover the rest: HTTPS only, no redirects, a short timeout
 * and a small size limit.
 */

/** Documents are a few hundred bytes; anything bigger is refused. */
const MAX_BODY_BYTES = 5 * 1024;
/** A slow host must not hold the sign-in request open. */
const TIMEOUT_MS = 5_000;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  // Only plain HTTPS reads. The plugin only ever reads these documents.
  if (url.protocol !== "https:") {
    throw new Error("Client metadata must be fetched over HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("Client metadata URL must not contain credentials");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new Error("Client metadata can only be read with GET or HEAD");
  }

  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    // Never follow a redirect: a client_id URL must serve its own document,
    // and a redirect could point us somewhere we did not approve.
    redirect: "manual",
    signal: AbortSignal.any([
      AbortSignal.timeout(TIMEOUT_MS),
      ...(init?.signal ? [init.signal] : []),
    ]),
  });

  // 304 Not Modified is how a cached document is revalidated, so it passes.
  // Every other 3xx is a redirect, and we refuse it.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel();
    throw new Error(`Client metadata request was redirected (HTTP ${response.status})`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw new Error("Client metadata document is too large");
  }

  // Content-Length can be missing or wrong, so count the bytes as they arrive.
  const body = await readCapped(response.body, MAX_BODY_BYTES);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

/** Reads a body up to `limit` bytes, and throws if it is longer. */
async function readCapped(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array | null> {
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("Client metadata document is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
