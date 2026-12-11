import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/client-metadata-fetch";

// The transport Better Auth's CIMD plugin uses to download a client's
// metadata document. The network is replaced by a mock, so each case is exact.
const DOC_URL = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const DOC = JSON.stringify({ client_id: DOC_URL, client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });

function mockFetch(response: Response) {
  return vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CIMD fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect and does not follow it`, async () => {
      const fetchSpy = mockFetch(new Response(null, { status, headers: { location: "https://evil.example/doc" } }));
      await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(`redirected (HTTP ${status})`);
      // Called once, for the document only: the Location was never requested.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(DOC_URL);
      // And the runtime was told not to follow redirects by itself.
      expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe("manual");
    });
  }

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    const fetchSpy = mockFetch(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"v1"');
    // The plugin's If-None-Match reached the network unchanged.
    const sent = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(sent.get("if-none-match")).toBe('"v1"');
  });

  it("returns a normal document", async () => {
    mockFetch(new Response(DOC, { status: 200, headers: { "content-type": "application/json" } }));
    const response = await fetchClientMetadataResource(DOC_URL);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ client_name: "Claude" });
  });

  it("refuses a document that says it is over 5 KB", async () => {
    mockFetch(new Response("{}", { status: 200, headers: { "content-length": String(6 * 1024) } }));
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow("too large");
  });

  it("refuses a document over 5 KB that doesn't say its length", async () => {
    // A stream has no Content-Length, so the size is only known while reading.
    const big = new TextEncoder().encode("x".repeat(6 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big.slice(0, 3000));
        controller.enqueue(big.slice(3000));
        controller.close();
      },
    });
    mockFetch(new Response(stream, { status: 200 }));
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow("too large");
  });

  it("refuses plain HTTP, credentials in the URL and methods other than GET or HEAD", async () => {
    const fetchSpy = mockFetch(new Response(DOC));
    await expect(fetchClientMetadataResource("http://claude.ai/doc")).rejects.toThrow("HTTPS");
    await expect(fetchClientMetadataResource("https://user:pass@claude.ai/doc")).rejects.toThrow("credentials");
    await expect(fetchClientMetadataResource(DOC_URL, { method: "POST", body: "{}" })).rejects.toThrow("GET or HEAD");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("gives the request a time limit, and passes on the caller's cancel", async () => {
    const fetchSpy = mockFetch(new Response(DOC));
    const caller = new AbortController();
    await fetchClientMetadataResource(DOC_URL, { signal: caller.signal });
    const signal = fetchSpy.mock.calls[0]?.[1]?.signal;
    // Our 5-second timeout and the plugin's signal, combined.
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    caller.abort();
    expect(signal?.aborted).toBe(true);
  });
});
