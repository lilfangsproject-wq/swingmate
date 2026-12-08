const HOST = "fifo.8368872.xyz";
const SESSION_COOKIE = "__Host-swingmate-account";
const FLOW_COOKIE = "__Host-swingmate-login";
const SESSION_TTL = 30 * 86400;
const LIMIT = 256 * 1024;
const encoder = new TextEncoder();
const fields = ["setupDone", "theme", "seatPref", "roster", "pay", "flights", "expenses", "checklist"];

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

function token(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, "0")).join("");
}

async function hash(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

function readCookie(request, name) {
  return (request.headers.get("Cookie") || "").split(";").map(part => part.trim())
    .find(part => part.startsWith(name + "="))?.slice(name.length + 1) || "";
}

function redirect(target, cookies = []) {
  const headers = new Headers({ Location: target, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  for (const value of cookies) headers.append("Set-Cookie", value);
  return new Response(null, { status: 302, headers });
}

function ready(env) {
  return Boolean(env.ACCOUNT_SYNC && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function accountStub(env, id) {
  return env.ACCOUNT_SYNC.get(env.ACCOUNT_SYNC.idFromName(id));
}

export function isAccountCallback(url) {
  return url.pathname === "/api/auth/google/callback" && (url.searchParams.get("state") || "").startsWith("account-");
}

async function googleStart(url, env) {
  const state = "account-" + token(24);
  const verifier = token(32);
  const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const signIn = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  signIn.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/api/auth/google/callback`,
    response_type: "code",
    scope: "openid",
    prompt: "select_account",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });
  return redirect(signIn, [cookie(FLOW_COOKIE, `${state}.${verifier}`, 600)]);
}

async function googleCallback(request, url, env) {
  const clearFlow = cookie(FLOW_COOKIE, "", 0);
  const [state, verifier] = readCookie(request, FLOW_COOKIE).split(".");
  const code = url.searchParams.get("code");
  const fail = () => redirect(`${url.origin}/?v=49&account=failed`, [clearFlow]);
  if (!state || state !== url.searchParams.get("state") || !/^[a-f0-9]{64}$/.test(verifier || "") || !code) return fail();
  try {
    const exchange = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/auth/google/callback`,
        grant_type: "authorization_code",
        code_verifier: verifier
      })
    });
    if (!exchange.ok) return fail();
    const { access_token: accessToken } = await exchange.json();
    if (!accessToken) return fail();
    const userInfo = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!userInfo.ok) return fail();
    const { sub } = await userInfo.json();
    if (typeof sub !== "string" || !sub || sub.length > 255) return fail();

    const id = await hash(`google:${sub}`);
    const session = token(32);
    const saved = await accountStub(env, id).fetch("https://account/session", {
      method: "POST",
      headers: { Authorization: await hash(session) }
    });
    if (!saved.ok) return fail();
    return redirect(`${url.origin}/?v=49&account=ready`, [clearFlow, cookie(SESSION_COOKIE, `${id}.${session}`, SESSION_TTL)]);
  } catch {
    return fail();
  }
}

export async function handleAccount(request, url, env) {
  const { method } = request;
  if (url.protocol !== "https:" || url.hostname !== HOST) return json({ available: false }, 404);
  if (!ready(env)) return json({ available: false }, 503);
  if (isAccountCallback(url) && method === "GET") return googleCallback(request, url, env);
  if (url.pathname === "/api/account/google" && method === "GET") return googleStart(url, env);
  const logout = url.pathname === "/api/account/logout" && method === "POST";
  const stateRoute = url.pathname === "/api/account/state" && (method === "GET" || method === "PUT");
  const deleteRoute = url.pathname === "/api/account" && method === "DELETE";
  if (!logout && !stateRoute && !deleteRoute) return json({ error: "Not found" }, 404);
  if (method !== "GET" && request.headers.get("Origin") !== url.origin) return json({ error: "Origin not allowed" }, 403);

  const session = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(readCookie(request, SESSION_COOKIE));
  if (!session) {
    if (logout) {
      const response = json({ ok: true });
      response.headers.set("Set-Cookie", cookie(SESSION_COOKIE, "", 0));
      return response;
    }
    return json({ available: true, signedIn: false }, 401);
  }

  const headers = { Authorization: await hash(session[2]) };
  const stub = accountStub(env, session[1]);
  if (deleteRoute) {
    // Verified session required. Wipes the account Durable Object, then the device-code KV data sent by the client.
    const wiped = await stub.fetch("https://account/delete", { method: "POST", headers });
    if (!wiped.ok) return wiped;
    let syncCode = "";
    try {
      const text = await request.text();
      if (text.length <= 1024) syncCode = String(JSON.parse(text)?.syncCode || "").toLowerCase();
    } catch {}
    if (env.SWINGMATE_KV && /^[a-z0-9-]{6,64}$/.test(syncCode)) {
      await Promise.all(["state", "flights", "push", "oauth:google", "oauth:microsoft"].map(prefix =>
        env.SWINGMATE_KV.delete(`${prefix}:${syncCode}`)));
    }
    const response = json({ ok: true });
    response.headers.set("Set-Cookie", cookie(SESSION_COOKIE, "", 0));
    return response;
  }
  if (logout) {
    await stub.fetch("https://account/session", { method: "DELETE", headers });
    const response = json({ ok: true });
    response.headers.set("Set-Cookie", cookie(SESSION_COOKIE, "", 0));
    return response;
  }

  if (method === "GET") {
    const response = await stub.fetch("https://account/state", { headers });
    if (!response.ok) return response;
    return json({ ...(await response.json()), id: session[1], available: true, signedIn: true });
  }

  if (!/^application\/json\b/i.test(request.headers.get("Content-Type") || "")) return json({ error: "Expected JSON" }, 415);
  const length = Number(request.headers.get("Content-Length"));
  if (length > LIMIT) return json({ error: "Backup is too large" }, 413);
  return stub.fetch("https://account/state", { method: "PUT", headers, body: request.body });
}

async function boundedJSON(stream) {
  if (!stream) return null;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export class AccountSync {
  constructor(ctx) {
    this.storage = ctx.storage;
  }

  async fetch(request) {
    // Internal Durable Object binding only; public routes cannot forward this path.
    if (new URL(request.url).pathname === "/calendar" && request.method === "GET") {
      const state = (await this.storage.get("state"))?.state;
      return json({state: state ? {roster: state.roster, flights: state.flights} : null});
    }
    const sessionHash = request.headers.get("Authorization") || "";
    if (!/^[a-f0-9]{64}$/.test(sessionHash)) return json({ available: true, signedIn: false }, 401);
    const sessionKey = `session:${sessionHash}`;
    const { pathname } = new URL(request.url);
    if (pathname === "/session" && request.method === "POST") {
      await this.storage.put(sessionKey, Date.now() + SESSION_TTL * 1000);
      return json({ ok: true });
    }
    if (pathname === "/session" && request.method === "DELETE") {
      await this.storage.delete(sessionKey);
      return json({ ok: true });
    }
    if (pathname === "/delete" && request.method === "POST") {
      const expiresAt = await this.storage.get(sessionKey);
      if (!expiresAt || expiresAt <= Date.now()) return json({ available: true, signedIn: false }, 401);
      await this.storage.deleteAll();
      return json({ ok: true });
    }
    if (pathname !== "/state") return json({ error: "Not found" }, 404);

    const payload = request.method === "PUT" ? await boundedJSON(request.body) : null;
    return this.storage.transaction(async tx => {
      const expiresAt = await tx.get(sessionKey);
      if (!expiresAt || expiresAt <= Date.now()) {
        if (expiresAt) await tx.delete(sessionKey);
        return json({ available: true, signedIn: false }, 401);
      }
      const current = await tx.get("state") || { revision: 0, state: null };
      if (request.method === "GET") return json(current);
      const data = payload?.state;
      if (!Number.isSafeInteger(payload?.revision) || !data?.roster || !data?.pay ||
          !["flights", "expenses", "checklist"].every(key => Array.isArray(data[key]))) {
        return json({ error: "Invalid backup" }, 400);
      }
      if (payload.revision !== current.revision) return json(current, 409);
      const state = Object.fromEntries(fields.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
      const revision = current.revision + 1;
      await tx.put("state", { state, revision });
      return json({ revision });
    });
  }
}
