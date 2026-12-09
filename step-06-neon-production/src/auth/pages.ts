/**
 * The three small HTML pages of the sign-in flow, served by the Worker.
 *
 * When Claude or ChatGPT connects, the user's browser is sent to
 * /api/auth/oauth2/authorize. Better Auth then redirects to these pages with
 * the original request as a *signed query* (the authorize parameters plus
 * `sig` and `ba_param`). Each page sends that query back as `oauth_query`, so
 * Better Auth can check nobody changed it, and then continues the flow:
 *
 *   /sign-in         email + password (or create an account)
 *   /select-company  only when the user belongs to more than one company
 *   /consent         "Allow <client host> to use your account in <company>?"
 *
 * Plain HTML and a few lines of script, no framework: the pages only call
 * Better Auth's JSON endpoints and follow the `url` it returns. Every value
 * that comes from the request or the database is inserted with textContent,
 * never as HTML, so a crafted client name cannot inject markup.
 */

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin: .75rem 0 .25rem; }
  input, select, button { font: inherit; width: 100%; box-sizing: border-box; padding: .5rem; }
  button { margin-top: 1rem; cursor: pointer; }
  .row { display: flex; gap: .5rem; }
  .muted { opacity: .75; font-size: .9rem; }
  .error { color: #c0392b; }
  [hidden] { display: none !important; }
`;

/**
 * Shared helpers for every page: rebuild the signed query from the address bar
 * (only `sig`, `ba_param` and the parameters it lists, exactly as Better Auth's
 * own client plugin does) and POST JSON to an auth endpoint.
 */
const SHARED_SCRIPT = `
  function signedQuery() {
    const params = new URLSearchParams(location.search);
    const names = new Set(params.getAll("ba_param"));
    const out = new URLSearchParams();
    for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
    return out.toString();
  }
  async function call(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && (data.message || data.error_description || data.error)) || "Request failed (" + res.status + ")");
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  function showError(e) {
    const el = document.getElementById("error");
    el.textContent = e instanceof Error ? e.message : String(e);
    el.hidden = false;
  }
`;

function page(title: string, body: string, script: string): Response {
  // A fresh nonce per response: only our own <style> and <script> blocks,
  // which carry it, may run. An injected tag (if a bug ever let one in) won't.
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}
<p id="error" class="error" hidden></p>
<script nonce="${nonce}">${SHARED_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // These pages handle passwords and consent: never cache them, and never
      // let another site frame them (clickjacking).
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      // Nothing loads except our own nonce-tagged style and script; fetch()
      // may only call this origin (Better Auth's endpoints); no plugins, no
      // <base> tricks, no form posting elsewhere, and no framing.
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">An app wants to connect to your Stockroom account.</p>
<form id="form">
  <div id="name-field" hidden>
    <label for="name">Your name</label>
    <input id="name" autocomplete="name">
  </div>
  <label for="email">Email</label>
  <input id="email" type="email" autocomplete="email" required>
  <label for="password">Password</label>
  <input id="password" type="password" autocomplete="current-password" minlength="8" required>
  <button id="submit" type="submit">Sign in</button>
</form>
<p class="muted"><a href="#" id="toggle">New here? Create an account</a></p>`,
    `
  let creating = false;
  document.getElementById("toggle").addEventListener("click", (e) => {
    e.preventDefault();
    creating = !creating;
    document.getElementById("name-field").hidden = !creating;
    document.getElementById("name").required = creating;
    document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    e.target.textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
  });
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const body = {
        email: document.getElementById("email").value,
        password: document.getElementById("password").value,
        oauth_query: signedQuery(),
      };
      if (creating) body.name = document.getElementById("name").value;
      const data = await call(creating ? "/sign-up/email" : "/sign-in/email", body);
      if (!follow(data)) showError("Signed in, but there is no app waiting. Start the connection again from your app.");
    } catch (err) { showError(err); }
  });`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">You belong to more than one company. The app will only see data of the company you choose.</p>
<form id="form">
  <label for="company">Company</label>
  <select id="company" required></select>
  <button type="submit">Continue</button>
</form>`,
    `
  (async () => {
    try {
      const companies = await call("/organization/list");
      const select = document.getElementById("company");
      for (const c of companies) {
        const option = document.createElement("option");
        option.value = c.id;
        option.textContent = c.name;
        select.append(option);
      }
    } catch (err) { showError(err); }
  })();
  document.getElementById("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await call("/organization/set-active", { organizationId: document.getElementById("company").value });
      follow(await call("/oauth2/continue", { postLogin: true, oauth_query: signedQuery() }));
    } catch (err) { showError(err); }
  });`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow <span id="client"></span>?</h1>
<p>It will be able to use your Stockroom account in <strong id="company">your company</strong>
and ask for: <span id="scopes"></span>.</p>
<p class="muted">After you answer, you return to <strong id="return">the app</strong>.</p>
<p class="muted" id="note"></p>
<div class="row">
  <button id="deny" type="button">Deny</button>
  <button id="allow" type="button">Allow</button>
</div>`,
    `
  const params = new URLSearchParams(location.search);
  const clientId = params.get("client_id") || "";
  document.getElementById("scopes").textContent = (params.get("scope") || "").split(" ").filter(Boolean).join(", ") || "basic access";
  // A Client ID Metadata Document client_id is an HTTPS URL, and its host is
  // the one thing about the client we have verified (we fetched the document
  // from it). Show the host, not the self-declared client name.
  // Where the answer (and, if you allow, the authorization code) will be sent.
  // Better Auth has already checked it is one of the client's registered
  // redirect URIs; showing its host lets you spot an app that registered
  // itself under a trusted name but sends you somewhere else.
  try { document.getElementById("return").textContent = new URL(params.get("redirect_uri") || "").host || "the app"; } catch {}
  let host = "";
  try { const u = new URL(clientId); if (u.protocol === "https:") host = u.host; } catch {}
  if (host) {
    document.getElementById("client").textContent = host;
  } else {
    // A dynamically registered client: its name is self-declared, so say so.
    document.getElementById("client").textContent = "an app";
    call("/oauth2/public-client?client_id=" + encodeURIComponent(clientId)).then((c) => {
      document.getElementById("client").textContent = (c.client_name || "an app") ;
      document.getElementById("note").textContent = "This app registered itself and its name is not verified.";
    }).catch(() => {});
  }
  (async () => {
    try {
      const session = await call("/get-session");
      const companies = await call("/organization/list");
      const active = companies.find((c) => c.id === (session && session.session.activeOrganizationId));
      if (active) document.getElementById("company").textContent = active.name;
    } catch (err) { showError(err); }
  })();
  async function answer(accept) {
    try { follow(await call("/oauth2/consent", { accept, oauth_query: signedQuery() })); }
    catch (err) { showError(err); }
  }
  document.getElementById("allow").addEventListener("click", () => answer(true));
  document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}
