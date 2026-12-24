import { afterEach, describe, expect, it, vi } from "vitest";
import { checkUrl, isPublicIp, network, post, secretBytes, signMessage } from "../src/events/webhook";
import { newSecret } from "./helpers/events";

/** The checks on a webhook address (step 15, prompt 4). No database here: only text, a pretend DNS and a pretend network. */

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a webhook address", () => {
  it("is accepted when it is a public https host", () => {
    expect(checkUrl("https://hooks.example.org/mcp?x=1")).toEqual({ ok: true, url: "https://hooks.example.org/mcp?x=1" });
    expect(checkUrl("https://HOOKS.example.org:443/a").ok).toBe(true); // 443 is https's own port
  });

  it.each([
    "http://hooks.example.org/",
    "ftp://hooks.example.org/",
    "not a url",
    "https://user:pass@hooks.example.org/",
    "https://hooks.example.org:8443/",
    "https://hooks.example.org/#part",
    "https://localhost/",
    "https://localhost./",
    "https://api.localhost/",
    "https://printer.local/",
    "https://db.internal/",
    "https://intranet/",
    "https://127.0.0.1/",
    "https://2130706433/", // 127.0.0.1 as one number
    "https://0x7f.1/", // and in hex
    "https://10.0.0.8/",
    "https://93.184.215.14/", // public, but we only take names
    "https://[::1]/",
    "https://[::ffff:10.0.0.1]/",
    `https://hooks.example.org/${"a".repeat(3000)}`,
  ])("is refused: %s", (url) => {
    expect(checkUrl(url).ok).toBe(false);
  });
});

describe("the addresses a host resolves to", () => {
  it.each(["93.184.215.14", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4009::200e"])("%s is public", (ip) => {
    expect(isPublicIp(ip)).toBe(true);
  });
  it.each([
    ...["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.19.0.1", "203.0.113.9", "224.0.0.1", "255.255.255.255"],
    ...["::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2001:db8::1", "2002:a00:1::", "ff02::1"],
    ...["999.1.1.1", "", "example.org"],
  ])("%s is not", (ip) => {
    expect(isPublicIp(ip)).toBe(false);
  });
});

describe("a POST to a webhook", () => {
  const send = async () => post(await signMessage({ url: "https://hooks.example.org/x", subscriptionId: "sub_1", webhookId: "msg_1", body: "{}", secrets: [newSecret()] }));
  const answerWith = (answer: () => Promise<Response>) => vi.spyOn(network, "fetch").mockImplementation(answer);

  it.each([[["10.0.0.1"]], [["93.184.215.14", "10.0.0.1"]], [["::1"]], [[]]])("is never made when the host resolves to %j", async (addresses) => {
    vi.spyOn(network, "resolve").mockResolvedValue(addresses);
    const fetch = answerWith(async () => new Response("ok"));
    expect(await send()).toEqual({ ok: false, error: "connection_refused", permanent: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not follow a redirect", async () => {
    vi.spyOn(network, "resolve").mockResolvedValue(["93.184.215.14"]);
    const fetch = answerWith(async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } }));
    expect(await send()).toMatchObject({ ok: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1].redirect).toBe("manual");
  });

  it("reports a failure in one of the spec's words, and nothing the endpoint said", async () => {
    vi.spyOn(network, "resolve").mockResolvedValue(["93.184.215.14"]);
    const cases: [() => Promise<Response>, string, boolean][] = [
      [async () => new Response("secret page", { status: 404 }), "http_4xx", false],
      [async () => new Response("secret page", { status: 503 }), "http_5xx", false],
      [async () => new Response("gone", { status: 410 }), "http_4xx", true],
      [async () => new Response("too big", { status: 413 }), "http_4xx", true],
      [() => Promise.reject(new DOMException("slow", "TimeoutError")), "timeout", false],
      [() => Promise.reject(new TypeError("no route")), "connection_refused", false],
    ];
    for (const [answer, error, permanent] of cases) {
      const spy = answerWith(answer);
      expect(await send()).toEqual({ ok: false, error, permanent });
      spy.mockRestore();
    }
  });
});

describe("a signing secret", () => {
  it("must be whsec_ and 24 to 64 bytes in base64", () => {
    expect(secretBytes(newSecret())).toHaveLength(32);
    for (const bad of ["", "whsec_", "password123", `whsec_${btoa("short")}`, `whsec_${btoa("x".repeat(65))}`, `whsec_${"*".repeat(44)}`]) expect(secretBytes(bad)).toBeNull();
  });

  it("signs as the Standard Webhooks example does", async () => {
    // The published test vector, with the clock set to its timestamp.
    vi.spyOn(Date, "now").mockReturnValue(1_614_265_330_000);
    const message = await signMessage({
      url: "https://hooks.example.org/x",
      subscriptionId: "sub_1",
      webhookId: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      body: '{"test": 2432232314}',
      secrets: ["whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"],
    });
    expect(message.headers["webhook-signature"]).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
});
