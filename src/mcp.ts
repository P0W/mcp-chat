import { Browser } from "@capacitor/browser";
import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { Mcps } from "./db";
import {
  LOOPBACK_CALLBACK_PATH,
  OAuthLoopback,
  preferredLoopbackPort,
  type OAuthLoopbackCallbackResult,
} from "./oauthLoopback";
import type {
  McpServerConfig,
  McpTool,
  OAuthState,
} from "./types";

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "mcp-chat", version: "0.1.0" };
const CUSTOM_SCHEME_REDIRECT_URI = "mcpchat://oauth-callback";
const OAUTH_TIMEOUT_MS = 5 * 60_000;

function isNative(): boolean {
  return Capacitor.isNativePlatform();
}

function hasNativeLoopback(): boolean {
  return isNative() && Capacitor.isPluginAvailable("OAuthLoopback");
}

// In dev (localhost browser), route MCP calls through Vite proxy so the
// server's missing CORS headers don't block us. Production builds (APK and
// PWA) NEVER use the proxy — vite strips `import.meta.env.DEV` to `false`.
function effectiveUrl(url: string): string {
  if (!import.meta.env.DEV) return url;
  if (isNative()) return url;
  if (
    typeof location !== "undefined" &&
    (location.hostname === "localhost" || location.hostname === "127.0.0.1")
  )
    return `/mcp-proxy/${url}`;
  return url;
}

function webRedirectUri(): string {
  return `${location.origin}${LOOPBACK_CALLBACK_PATH}`;
}

interface Session {
  sessionId?: string;
  rpcId: number;
  tools: McpTool[];
}

const sessions = new Map<string, Session>();

function nextId(s: Session) {
  s.rpcId += 1;
  return s.rpcId;
}

async function rpc<T>(
  cfg: McpServerConfig,
  s: Session,
  method: string,
  params?: unknown,
  notify = false,
  signal?: AbortSignal,
  retriedAuth = false,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
  };
  if (s.sessionId) headers["Mcp-Session-Id"] = s.sessionId;
  const auth = authHeader(cfg);
  if (auth) headers.Authorization = auth;

  const body: Record<string, unknown> = {
    jsonrpc: "2.0",
    method,
    ...(params ? { params } : {}),
  };
  if (!notify) body.id = nextId(s);

  const res = await fetch(effectiveUrl(cfg.url), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

  if (res.status === 401 && cfg.auth === "oauth" && !retriedAuth) {
    // Stopping the chat turn also abandons a login it is waiting on.
    const stop = () => cancelOAuth(cfg.id);
    const login = runOAuth(cfg, { forceReauth: true });
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try {
      cfg.oauth = await login;
    } finally {
      signal?.removeEventListener("abort", stop);
    }
    return rpc<T>(cfg, s, method, params, notify, signal, true);
  }
  if (!res.ok) throw new Error(`MCP ${res.status}: ${await res.text()}`);

  const sid = res.headers.get("Mcp-Session-Id");
  if (sid) s.sessionId = sid;
  if (notify) return undefined as T;

  const ctype = res.headers.get("content-type") ?? "";
  if (ctype.includes("text/event-stream")) {
    return readSseResponse<T>(res, body.id as number, signal);
  }
  const json = await res.json();
  if (json.error) throw new Error(`MCP error: ${json.error.message}`);
  return json.result as T;
}

async function readSseResponse<T>(
  res: Response,
  wantId: number,
  signal?: AbortSignal,
): Promise<T> {
  const reader = res.body!.getReader();
  const abort = () => void reader.cancel("aborted");
  signal?.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      // Aborting cancels the reader, which resolves the read as done.
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const events = buf.split(/\r?\n\r?\n/);
      // CapacitorHttp strips the body's final blank line on Android, so the
      // last event must be read even when it is unterminated.
      buf = done ? "" : (events.pop() ?? "");
      for (const evt of events) {
        const dataLines = evt
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (!dataLines.length) continue;
        try {
          const json = JSON.parse(dataLines.join("\n"));
          if (json.id === wantId) {
            if (json.error) throw new Error(`MCP error: ${json.error.message}`);
            return json.result as T;
          }
        } catch (e) {
          if (e instanceof SyntaxError) continue;
          throw e;
        }
      }
      if (done) break;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    void reader.cancel().catch(() => {});
  }
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  throw new Error("MCP: stream ended without response");
}

function authHeader(cfg: McpServerConfig): string | null {
  if (cfg.auth === "bearer" && cfg.bearer) return `Bearer ${cfg.bearer}`;
  if (cfg.auth === "oauth" && cfg.oauth?.accessToken)
    return `Bearer ${cfg.oauth.accessToken}`;
  return null;
}

export async function connect(cfg: McpServerConfig): Promise<McpTool[]> {
  const session: Session = { rpcId: 0, tools: [] };
  sessions.set(cfg.id, session);

  await rpc(cfg, session, "initialize", {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { tools: {} },
    clientInfo: CLIENT_INFO,
  });
  await rpc(cfg, session, "notifications/initialized", undefined, true);

  const result = await rpc<{
    tools: { name: string; description?: string; inputSchema?: unknown }[];
  }>(cfg, session, "tools/list");

  session.tools = result.tools.map((t) => ({
    serverId: cfg.id,
    serverName: cfg.name,
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    inputSchema: t.inputSchema,
  }));
  return session.tools;
}

export async function callTool(
  serverId: string,
  name: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<string> {
  const cfg = await Mcps.get(serverId);
  if (!cfg) throw new Error(`MCP server ${serverId} not found`);
  let session = sessions.get(serverId);
  if (!session) {
    await connect(cfg);
    session = sessions.get(serverId);
  }
  if (!session) throw new Error("MCP: failed to open session");

  const result = await rpc<{
    content?: { type: string; text?: string }[];
    isError?: boolean;
  }>(cfg, session, "tools/call", { name, arguments: args ?? {} }, false, signal);

  const parts = (result.content ?? [])
    .map((c) => (c.type === "text" ? (c.text ?? "") : JSON.stringify(c)))
    .join("\n");
  return parts || (result.isError ? "Tool returned error" : "(empty result)");
}

export function listLoadedTools(serverId: string): McpTool[] {
  return sessions.get(serverId)?.tools ?? [];
}

export function disconnect(serverId: string) {
  cancelOAuth(serverId);
  sessions.delete(serverId);
}

// ---------------- OAuth (PKCE + DCR) ----------------

interface InFlightOAuth {
  task: Promise<OAuthState>;
  controller: AbortController;
}

const inFlightOAuth = new Map<string, InFlightOAuth>();
let interactiveOAuthQueue: Promise<void> = Promise.resolve();

export function cancelOAuth(serverId: string) {
  const flight = inFlightOAuth.get(serverId);
  if (!flight) return;
  // Removed synchronously so an immediate retry starts a new login.
  inFlightOAuth.delete(serverId);
  flight.controller.abort(new Error("OAuth cancelled"));
}

/** Rejects as soon as the signal aborts, which also releases the login queue. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject);
  });
}

function throwIfCancelled(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason;
}

function runOAuth(
  cfg: McpServerConfig,
  opts: { forceReauth?: boolean } = {},
): Promise<OAuthState> {
  const existing = inFlightOAuth.get(cfg.id);
  if (existing) {
    return existing.task.then((fresh) => {
      const copy: OAuthState = { ...fresh };
      cfg.oauth = copy;
      return copy;
    });
  }

  const controller = new AbortController();
  const task = abortable(
    runOAuthInternal(cfg, opts, controller.signal),
    controller.signal,
  ).finally(() => {
    if (inFlightOAuth.get(cfg.id)?.controller === controller) {
      inFlightOAuth.delete(cfg.id);
    }
  });
  inFlightOAuth.set(cfg.id, { task, controller });
  return task;
}

function enqueueInteractiveOAuth<T>(fn: () => Promise<T>): Promise<T> {
  const next = interactiveOAuthQueue.then(fn, fn);
  interactiveOAuthQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function persistOAuthState(
  cfg: McpServerConfig,
  state: OAuthState,
): Promise<OAuthState> {
  const snapshot: OAuthState = { ...state };
  cfg.oauth = snapshot;
  await Mcps.update(cfg.id, (cur) => ({ ...cur, oauth: snapshot }));
  return snapshot;
}

async function runOAuthInternal(
  cfg: McpServerConfig,
  opts: { forceReauth?: boolean },
  cancel: AbortSignal,
): Promise<OAuthState> {
  const state: OAuthState = { ...(cfg.oauth ?? {}) };
  if (!state.authorizationEndpoint || !state.tokenEndpoint) {
    await discover(cfg, state);
  }

  if (
    !opts.forceReauth &&
    state.accessToken &&
    state.expiresAt &&
    Date.now() < state.expiresAt - 60_000
  ) {
    return persistOAuthState(cfg, state);
  }

  if (opts.forceReauth) {
    delete state.accessToken;
    delete state.expiresAt;
    await persistOAuthState(cfg, state);
  }

  if (state.refreshToken && state.clientId) {
    try {
      await refresh(state);
      return persistOAuthState(cfg, state);
    } catch {
      delete state.refreshToken;
      await persistOAuthState(cfg, state);
      /* fall through to interactive */
    }
  }

  return enqueueInteractiveOAuth(async () => {
    throwIfCancelled(cancel);
    const csrf = randomString(16);
    let activeRedirectUri: string;
    let loopbackSessionId: string | null = null;
    if (hasNativeLoopback()) {
      const started = await OAuthLoopback.start({
        preferredPort: preferredLoopbackPort(state.registeredRedirectUri),
        path: LOOPBACK_CALLBACK_PATH,
        expectedState: csrf,
      });
      activeRedirectUri = started.redirectUri;
      loopbackSessionId = started.sessionId;
    } else if (isNative()) {
      activeRedirectUri = CUSTOM_SCHEME_REDIRECT_URI;
    } else {
      activeRedirectUri = webRedirectUri();
    }

    try {
      const needsRegistration =
        !state.clientId || state.registeredRedirectUri !== activeRedirectUri;
      if (needsRegistration && !state.registrationEndpoint) {
        await discover(cfg, state);
      }
      if (needsRegistration && state.registrationEndpoint) {
        await registerClient(state, activeRedirectUri);
        await persistOAuthState(cfg, state);
      }
      if (!state.clientId) {
        throw new Error("OAuth: no client_id and registration not supported");
      }

      const { verifier, challenge } = await pkce();
      const url = new URL(state.authorizationEndpoint!);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", state.clientId);
      url.searchParams.set("redirect_uri", activeRedirectUri);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("state", csrf);
      url.searchParams.set("resource", cfg.url);
      if (state.scope) url.searchParams.set("scope", state.scope);

      throwIfCancelled(cancel);
      const code = await abortable(
        openAndAwaitCode(
          url.toString(),
          csrf,
          activeRedirectUri,
          loopbackSessionId,
        ),
        cancel,
      );

      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: activeRedirectUri,
        client_id: state.clientId,
        code_verifier: verifier,
      });
      if (state.clientSecret) body.set("client_secret", state.clientSecret);

      const tokRes = await fetch(state.tokenEndpoint!, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!tokRes.ok)
        throw new Error(`OAuth token: ${tokRes.status} ${await tokRes.text()}`);
      const tok = await tokRes.json();
      state.accessToken = tok.access_token;
      if (typeof tok.refresh_token === "string" && tok.refresh_token) {
        state.refreshToken = tok.refresh_token;
      }
      state.expiresAt = Date.now() + (tok.expires_in ?? 3600) * 1000;
      return persistOAuthState(cfg, state);
    } finally {
      if (loopbackSessionId !== null) {
        await OAuthLoopback.stop({ sessionId: loopbackSessionId }).catch(
          () => {},
        );
      }
    }
  });
}

async function discover(cfg: McpServerConfig, state: OAuthState) {
  const base = new URL(cfg.url);
  const resourceMeta = await tryFetchJson(
    `${base.origin}/.well-known/oauth-protected-resource`,
  );
  const authServer: string | undefined =
    resourceMeta?.authorization_servers?.[0];
  const asBase = authServer ? new URL(authServer).origin : base.origin;

  const asMeta = await tryFetchJson(
    `${asBase}/.well-known/oauth-authorization-server`,
  );
  if (!asMeta) throw new Error("OAuth: could not discover authorization server");
  state.authorizationEndpoint = asMeta.authorization_endpoint;
  state.tokenEndpoint = asMeta.token_endpoint;
  state.registrationEndpoint = asMeta.registration_endpoint;
  state.scope = (asMeta.scopes_supported ?? []).join(" ") || state.scope;
}

async function tryFetchJson(url: string): Promise<any | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function registerClient(state: OAuthState, redirectUriValue: string) {
  const res = await fetch(state.registrationEndpoint!, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "MCP Chat",
      redirect_uris: [redirectUriValue],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: isNative() ? "native" : "web",
    }),
  });
  if (!res.ok) throw new Error(`DCR ${res.status}: ${await res.text()}`);
  const j = await res.json();
  if (typeof j.client_id !== "string" || !j.client_id) {
    throw new Error("DCR: missing client_id in response");
  }
  state.clientId = j.client_id;
  if (typeof j.client_secret === "string" && j.client_secret) {
    state.clientSecret = j.client_secret;
  } else {
    delete state.clientSecret;
  }
  // Drop any refresh token bound to a previous client_id.
  delete state.refreshToken;
  state.registeredRedirectUri = redirectUriValue;
}

async function refresh(state: OAuthState) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: state.refreshToken!,
    client_id: state.clientId!,
  });
  if (state.clientSecret) body.set("client_secret", state.clientSecret);
  const r = await fetch(state.tokenEndpoint!, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!r.ok) throw new Error(`refresh ${r.status}`);
  const t = await r.json();
  state.accessToken = t.access_token;
  if (t.refresh_token) state.refreshToken = t.refresh_token;
  state.expiresAt = Date.now() + (t.expires_in ?? 3600) * 1000;
}

export function extractAuthCode(
  params: OAuthLoopbackCallbackResult,
  expectedState: string,
): string {
  if (params.state !== expectedState) {
    throw new Error("CSRF state mismatch");
  }
  if (params.error) {
    throw new Error(
      params.errorDescription
        ? `OAuth error: ${params.error} (${params.errorDescription})`
        : `OAuth error: ${params.error}`,
    );
  }
  if (!params.code) {
    throw new Error("No code in callback");
  }
  return params.code;
}

export function matchesRedirectUri(
  candidate: URL,
  expectedRedirectUri: string,
): boolean {
  const expected = new URL(expectedRedirectUri);
  return (
    candidate.protocol === expected.protocol &&
    candidate.host === expected.host &&
    candidate.pathname === expected.pathname
  );
}

function callbackParamsFromUrl(url: URL): OAuthLoopbackCallbackResult {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const errorDescription = url.searchParams.get("error_description");
  return {
    ...(code !== null ? { code } : {}),
    ...(state !== null ? { state } : {}),
    ...(error !== null ? { error } : {}),
    ...(errorDescription !== null ? { errorDescription } : {}),
  };
}

async function openAndAwaitCode(
  authUrl: string,
  expectedState: string,
  activeRedirectUri: string,
  loopbackSessionId: string | null,
): Promise<string> {
  if (loopbackSessionId !== null) {
    return new Promise<string>((resolve, reject) => {
      let settled = false;

      const done = (code: string) => {
        if (settled) return;
        settled = true;
        resolve(code);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      // Start waiting on the native loopback server before opening the browser
      // so an immediate redirect cannot race ahead of the listener.
      OAuthLoopback.waitForCallback({
        sessionId: loopbackSessionId,
        timeoutMs: OAUTH_TIMEOUT_MS,
      })
        .then((params) => {
          try {
            const code = extractAuthCode(params, expectedState);
            done(code);
          } catch (e) {
            fail(e as Error);
          }
          void Browser.close().catch(() => {});
        })
        .catch((e) => {
          fail(e instanceof Error ? e : new Error(String(e)));
        });

      // Android can report browserFinished when login switches to another app.
      // Only the native callback/timeout or an open failure ends this session.
      Browser.open({ url: authUrl, presentationStyle: "popover" }).catch((e) =>
        fail(e instanceof Error ? e : new Error(String(e))),
      );
    });
  }

  if (isNative()) {
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let handle: { remove: () => Promise<void> } | null = null;

      const cleanup = () => {
        clearTimeout(timeout);
        if (handle) {
          void handle.remove().catch(() => {});
          handle = null;
        }
      };

      const done = (code: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(code);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const timeout = setTimeout(() => {
        fail(new Error("OAuth timeout"));
      }, OAUTH_TIMEOUT_MS);

      App.addListener("appUrlOpen", (event) => {
        try {
          const u = new URL(event.url);
          if (!matchesRedirectUri(u, activeRedirectUri)) return;
          const code = extractAuthCode(callbackParamsFromUrl(u), expectedState);
          done(code);
          void Browser.close().catch(() => {});
        } catch (e) {
          fail(e as Error);
        }
      })
        .then((h) => {
          if (settled) {
            void h.remove().catch(() => {});
          } else {
            handle = h;
          }
        })
        .catch((e) => fail(e instanceof Error ? e : new Error(String(e))));

      Browser.open({ url: authUrl, presentationStyle: "popover" }).catch((e) =>
        fail(e instanceof Error ? e : new Error(String(e))),
      );
    });
  }

  const popup = window.open(authUrl, "_blank", "width=480,height=720");
  if (!popup) throw new Error("Popup blocked");
  return new Promise<string>((resolve, reject) => {
    const timer = setInterval(() => {
      try {
        if (popup.closed) {
          clearInterval(timer);
          reject(new Error("OAuth popup closed"));
          return;
        }
        const href = popup.location.href;
        const u = new URL(href);
        if (matchesRedirectUri(u, activeRedirectUri)) {
          clearInterval(timer);
          popup.close();
          try {
            resolve(extractAuthCode(callbackParamsFromUrl(u), expectedState));
          } catch (e) {
            reject(e as Error);
          }
        }
      } catch {
        /* cross-origin until redirect lands */
      }
    }, 500);
  });
}

async function pkce() {
  const verifier = randomString(64);
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const challenge = base64url(new Uint8Array(digest));
  return { verifier, challenge };
}

function randomString(len: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return base64url(bytes).slice(0, len);
}

function base64url(bytes: Uint8Array) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
