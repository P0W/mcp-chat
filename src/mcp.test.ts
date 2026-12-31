import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "./types";

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => true),
  isPluginAvailable: vi.fn(() => true),
  loopbackStart: vi.fn(),
  loopbackWaitForCallback: vi.fn(),
  loopbackStop: vi.fn(),
  browserOpen: vi.fn(),
  browserClose: vi.fn(),
  browserAddListener: vi.fn(),
  appAddListener: vi.fn(),
  mcpsPut: vi.fn(),
  mcpsUpdate: vi.fn(),
  mcpsGet: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: mocks.isNativePlatform,
    isPluginAvailable: mocks.isPluginAvailable,
  },
  registerPlugin: () => ({
    start: mocks.loopbackStart,
    waitForCallback: mocks.loopbackWaitForCallback,
    stop: mocks.loopbackStop,
  }),
}));

vi.mock("@capacitor/browser", () => ({
  Browser: {
    open: mocks.browserOpen,
    close: mocks.browserClose,
    addListener: mocks.browserAddListener,
  },
}));

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: mocks.appAddListener,
  },
}));

vi.mock("./db", () => ({
  Mcps: {
    put: mocks.mcpsPut,
    update: mocks.mcpsUpdate,
    get: mocks.mcpsGet,
  },
}));

import {
  cancelOAuth,
  connect,
  disconnect,
  extractAuthCode,
  matchesRedirectUri,
} from "./mcp";
import {
  DEFAULT_LOOPBACK_PORT,
  LOOPBACK_CALLBACK_PATH,
  preferredLoopbackPort,
} from "./oauthLoopback";

function kiteConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "kite",
    name: "Zerodha Kite",
    url: "https://mcp.kite.trade/mcp",
    auth: "oauth",
    enabled: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function okMcpFetch(
  expectedToken: string,
  extra: (url: string, init?: RequestInit) => Response | null = () => null,
) {
  return vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const custom = extra(url, init);
    if (custom) return custom;
    if (url === "https://mcp.kite.trade/mcp") {
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth !== `Bearer ${expectedToken}`) {
        return new Response("unauthorized", { status: 401 });
      }
      const rpcReq = JSON.parse(String(init?.body));
      if (rpcReq.method === "initialize") {
        return jsonResponse({ jsonrpc: "2.0", id: rpcReq.id, result: {} });
      }
      if (rpcReq.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (rpcReq.method === "tools/list") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: rpcReq.id,
          result: { tools: [{ name: "portfolio" }] },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

describe("preferredLoopbackPort", () => {
  it("extracts port from previously registered 127.0.0.1 callback URI", () => {
    expect(
      preferredLoopbackPort("http://127.0.0.1:51234/oauth-callback"),
    ).toBe(51234);
  });

  it("falls back to default port for custom scheme, non-loopback, or invalid ports", () => {
    expect(preferredLoopbackPort("mcpchat://oauth-callback")).toBe(
      DEFAULT_LOOPBACK_PORT,
    );
    expect(
      preferredLoopbackPort("https://example.com:8443/oauth-callback"),
    ).toBe(DEFAULT_LOOPBACK_PORT);
    expect(preferredLoopbackPort("http://127.0.0.1:80/oauth-callback")).toBe(
      DEFAULT_LOOPBACK_PORT,
    );
    expect(preferredLoopbackPort("http://127.0.0.1:43821/other")).toBe(
      DEFAULT_LOOPBACK_PORT,
    );
    expect(preferredLoopbackPort("not-a-url")).toBe(DEFAULT_LOOPBACK_PORT);
    expect(preferredLoopbackPort(undefined)).toBe(DEFAULT_LOOPBACK_PORT);
  });
});

describe("matchesRedirectUri", () => {
  it("matches exact protocol, host, and pathname while rejecting sibling paths", () => {
    expect(
      matchesRedirectUri(
        new URL("mcpchat://oauth-callback?code=1&state=s"),
        "mcpchat://oauth-callback",
      ),
    ).toBe(true);
    expect(
      matchesRedirectUri(
        new URL("mcpchat://oauth-callback-other?code=1"),
        "mcpchat://oauth-callback",
      ),
    ).toBe(false);
    expect(
      matchesRedirectUri(
        new URL("http://localhost:5173/oauth-callback?code=1"),
        "http://localhost:5173/oauth-callback",
      ),
    ).toBe(true);
    expect(
      matchesRedirectUri(
        new URL("http://localhost:5173/oauth-callback-extra?code=1"),
        "http://localhost:5173/oauth-callback",
      ),
    ).toBe(false);
  });
});

describe("extractAuthCode", () => {
  it("returns code when state matches", () => {
    expect(extractAuthCode({ code: "abc", state: "s1" }, "s1")).toBe("abc");
  });

  it("rejects CSRF state mismatch or missing state on both code and error", () => {
    expect(() =>
      extractAuthCode({ code: "abc", state: "wrong" }, "s1"),
    ).toThrow("CSRF state mismatch");
    expect(() =>
      extractAuthCode({ error: "access_denied", state: "wrong" }, "s1"),
    ).toThrow("CSRF state mismatch");
    expect(() => extractAuthCode({ code: "abc" }, "s1")).toThrow(
      "CSRF state mismatch",
    );
    expect(() => extractAuthCode({ error: "invalid_request" }, "s1")).toThrow(
      "CSRF state mismatch",
    );
  });

  it("surfaces OAuth error and description when state matches", () => {
    expect(() =>
      extractAuthCode(
        { error: "access_denied", errorDescription: "User denied", state: "s1" },
        "s1",
      ),
    ).toThrow("OAuth error: access_denied (User denied)");
    expect(() =>
      extractAuthCode({ error: "invalid_request", state: "s1" }, "s1"),
    ).toThrow("OAuth error: invalid_request");
  });

  it("rejects missing code", () => {
    expect(() => extractAuthCode({ state: "s1" }, "s1")).toThrow(
      "No code in callback",
    );
  });
});

describe("SSE responses", () => {
  afterEach(() => {
    disconnect("sse");
    vi.unstubAllGlobals();
  });

  it.each([
    ["without the final blank line (CapacitorHttp)", "\n", ""],
    ["with CRLF line endings", "\r\n", "\r\n\r\n"],
  ])("reads an event %s", async (_name, eol, ending) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const req = JSON.parse(String(init?.body));
        if (req.id === undefined) return new Response(null, { status: 202 });
        const data = JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: [{ name: "portfolio" }] },
        });
        return new Response(`event: message${eol}data: ${data}${ending}`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const tools = await connect(kiteConfig({ id: "sse", auth: "none" }));

    expect(tools.map((t) => t.name)).toEqual(["portfolio"]);
  });
});

describe("native Android loopback OAuth flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mocks.isNativePlatform.mockReturnValue(true);
    mocks.isPluginAvailable.mockReturnValue(true);
    mocks.loopbackStart.mockResolvedValue({
      sessionId: "1",
      port: DEFAULT_LOOPBACK_PORT,
      redirectUri: `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
    });
    mocks.loopbackStop.mockResolvedValue(undefined);
    mocks.browserOpen.mockResolvedValue(undefined);
    mocks.browserClose.mockResolvedValue(undefined);
    mocks.browserAddListener.mockResolvedValue({
      remove: vi.fn(async () => {}),
    });
    mocks.appAddListener.mockResolvedValue({
      remove: vi.fn(async () => {}),
    });
    mocks.mcpsPut.mockResolvedValue(undefined);
    mocks.mcpsUpdate.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    disconnect("kite");
    vi.unstubAllGlobals();
  });

  it("registers HTTP loopback redirect_uri via DCR, passes sessionId/expectedState, and completes PKCE exchange", async () => {
    let capturedState = "";
    let capturedAuthUrl = "";
    let dcrBody: Record<string, unknown> | null = null;
    let tokenBody = "";

    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedAuthUrl = url;
      capturedState = new URL(url).searchParams.get("state") ?? "";
    });
    mocks.loopbackWaitForCallback.mockImplementation(async () => {
      await Promise.resolve();
      return { code: "kite-auth-code", state: capturedState };
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("jwt-token-1", (url, init) => {
        if (url === "https://mcp.kite.trade/.well-known/oauth-protected-resource") {
          return jsonResponse({
            resource: "https://mcp.kite.trade/mcp",
            authorization_servers: ["https://mcp.kite.trade"],
          });
        }
        if (url === "https://mcp.kite.trade/.well-known/oauth-authorization-server") {
          return jsonResponse({
            authorization_endpoint: "https://mcp.kite.trade/authorize",
            token_endpoint: "https://mcp.kite.trade/token",
            registration_endpoint: "https://mcp.kite.trade/register",
            scopes_supported: ["default"],
          });
        }
        if (url === "https://mcp.kite.trade/register") {
          dcrBody = JSON.parse(String(init?.body));
          return jsonResponse({ client_id: "dcr1.signed.client" }, 201);
        }
        if (url === "https://mcp.kite.trade/token") {
          tokenBody = String(init?.body);
          return jsonResponse({
            access_token: "jwt-token-1",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        return null;
      }),
    );

    const cfg = kiteConfig();
    const tools = await connect(cfg);

    expect(tools).toHaveLength(1);
    expect(tools[0]!.name).toBe("portfolio");

    const expectedRedirect = `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`;
    expect(mocks.loopbackStart).toHaveBeenCalledWith({
      preferredPort: DEFAULT_LOOPBACK_PORT,
      path: LOOPBACK_CALLBACK_PATH,
      expectedState: capturedState,
    });
    expect(mocks.loopbackWaitForCallback).toHaveBeenCalledWith({
      sessionId: "1",
      timeoutMs: 5 * 60_000,
    });
    expect(mocks.loopbackStop).toHaveBeenCalledWith({ sessionId: "1" });

    expect(dcrBody).toMatchObject({
      redirect_uris: [expectedRedirect],
      application_type: "native",
    });

    const parsedAuth = new URL(capturedAuthUrl);
    expect(parsedAuth.searchParams.get("client_id")).toBe("dcr1.signed.client");
    expect(parsedAuth.searchParams.get("redirect_uri")).toBe(expectedRedirect);

    const parsedToken = new URLSearchParams(tokenBody);
    expect(parsedToken.get("code")).toBe("kite-auth-code");
    expect(parsedToken.get("redirect_uri")).toBe(expectedRedirect);
    expect(parsedToken.get("client_id")).toBe("dcr1.signed.client");

    expect(cfg.oauth?.registeredRedirectUri).toBe(expectedRedirect);
    expect(cfg.oauth?.accessToken).toBe("jwt-token-1");
  });

  it("re-registers via DCR when port falls back and clears stale refreshToken", async () => {
    let dcrCount = 0;
    let capturedState = "";
    const oldRedirect = `http://127.0.0.1:49999${LOOPBACK_CALLBACK_PATH}`;
    const fallbackRedirect = `http://127.0.0.1:54321${LOOPBACK_CALLBACK_PATH}`;

    mocks.loopbackStart.mockResolvedValue({
      sessionId: "7",
      port: 54321,
      redirectUri: fallbackRedirect,
    });
    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
    });
    mocks.loopbackWaitForCallback.mockImplementation(async () => {
      await Promise.resolve();
      return { code: "fresh-code", state: capturedState };
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("fresh-jwt", (url, init) => {
        if (url === "https://mcp.kite.trade/register") {
          dcrCount++;
          return jsonResponse({ client_id: "dcr1.fallback.client" }, 201);
        }
        if (url === "https://mcp.kite.trade/token") {
          const body = String(init?.body);
          if (body.includes("grant_type=refresh_token")) {
            return new Response("invalid_grant", { status: 400 });
          }
          // Token response omits refresh_token (like Zerodha Kite)
          return jsonResponse({
            access_token: "fresh-jwt",
            token_type: "Bearer",
            expires_in: 3600,
          });
        }
        return null;
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.old.client",
        registeredRedirectUri: oldRedirect,
        refreshToken: "stale-refresh-token",
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
        accessToken: "stale-jwt",
        expiresAt: Date.now() + 60 * 60_000,
      },
    });

    await connect(cfg);

    expect(dcrCount).toBe(1);
    expect(cfg.oauth?.clientId).toBe("dcr1.fallback.client");
    expect(cfg.oauth?.registeredRedirectUri).toBe(fallbackRedirect);
    expect(cfg.oauth?.refreshToken).toBeUndefined();
    expect(cfg.oauth?.accessToken).toBe("fresh-jwt");
  });

  it("uses refresh_token grant without starting loopback when refresh succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      okMcpFetch("refreshed-jwt", (url, init) => {
        if (url === "https://mcp.kite.trade/token") {
          const body = new URLSearchParams(String(init?.body));
          expect(body.get("grant_type")).toBe("refresh_token");
          expect(body.get("refresh_token")).toBe("valid-refresh");
          return jsonResponse({
            access_token: "refreshed-jwt",
            refresh_token: "rotated-refresh",
            expires_in: 3600,
          });
        }
        return null;
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing",
        registeredRedirectUri: `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
        refreshToken: "valid-refresh",
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
        accessToken: "expired-jwt",
        expiresAt: Date.now() + 60_000,
      },
    });

    await connect(cfg);

    expect(mocks.loopbackStart).not.toHaveBeenCalled();
    expect(mocks.browserOpen).not.toHaveBeenCalled();
    expect(cfg.oauth?.accessToken).toBe("refreshed-jwt");
    expect(cfg.oauth?.refreshToken).toBe("rotated-refresh");
  });

  it("reuses existing clientId without calling DCR when loopback port matches registeredRedirectUri", async () => {
    let dcrCount = 0;
    let capturedState = "";
    const savedRedirect = `http://127.0.0.1:49999${LOOPBACK_CALLBACK_PATH}`;

    mocks.loopbackStart.mockResolvedValue({
      sessionId: "2",
      port: 49999,
      redirectUri: savedRedirect,
    });
    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
    });
    mocks.loopbackWaitForCallback.mockImplementation(async () => {
      await Promise.resolve();
      return { code: "code-2", state: capturedState };
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("tok-2", (url) => {
        if (url === "https://mcp.kite.trade/register") {
          dcrCount++;
          return jsonResponse({ client_id: "should-not-happen" }, 201);
        }
        if (url === "https://mcp.kite.trade/token") {
          return jsonResponse({ access_token: "tok-2", expires_in: 3600 });
        }
        return null;
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing.client",
        registeredRedirectUri: savedRedirect,
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    await connect(cfg);

    expect(mocks.loopbackStart).toHaveBeenCalledWith({
      preferredPort: 49999,
      path: LOOPBACK_CALLBACK_PATH,
      expectedState: capturedState,
    });
    expect(dcrCount).toBe(0);
    expect(cfg.oauth?.clientId).toBe("dcr1.existing.client");
  });

  it("keeps the listener alive across a browser handoff until the native timeout", async () => {
    vi.useFakeTimers();
    const browserEvents: { finished?: () => void } = {};
    let rejectCallback: ((reason: Error) => void) | null = null;
    let markBrowserOpened: (() => void) | null = null;
    const browserOpened = new Promise<void>((res) => {
      markBrowserOpened = res;
    });

    mocks.loopbackWaitForCallback.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectCallback = reject;
      }),
    );
    mocks.browserAddListener.mockImplementation(
      async (event: string, cb: () => void) => {
        if (event === "browserFinished") browserEvents.finished = cb;
        return { remove: vi.fn(async () => {}) };
      },
    );
    mocks.browserOpen.mockImplementation(async () => {
      markBrowserOpened?.();
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "https://mcp.kite.trade/mcp") {
          return new Response("unauthorized", { status: 401 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing",
        registeredRedirectUri: `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    const promise = connect(cfg);
    const rejection = expect(promise).rejects.toThrow("OAuth timeout");
    await browserOpened;
    browserEvents.finished?.();
    await vi.advanceTimersByTimeAsync(1_600);
    expect(mocks.loopbackStop).not.toHaveBeenCalled();
    rejectCallback!(new Error("OAuth timeout"));
    await rejection;
    expect(mocks.loopbackStop).toHaveBeenCalledWith({ sessionId: "1" });
  });

  it("accepts a callback after a login handoff longer than the old cancellation grace period", async () => {
    vi.useFakeTimers();
    const browserEvents: { finished?: () => void } = {};
    let resolveCallback: ((v: { code: string; state: string }) => void) | null =
      null;
    let markBrowserOpened: (() => void) | null = null;
    const browserOpened = new Promise<void>((res) => {
      markBrowserOpened = res;
    });
    let capturedState = "";

    mocks.loopbackWaitForCallback.mockReturnValue(
      new Promise((res) => {
        resolveCallback = res;
      }),
    );
    // Simulate Browser.close never resolving across bridge
    mocks.browserClose.mockReturnValue(new Promise(() => {}));
    mocks.browserAddListener.mockImplementation(
      async (event: string, cb: () => void) => {
        if (event === "browserFinished") browserEvents.finished = cb;
        return { remove: vi.fn(async () => {}) };
      },
    );
    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
      markBrowserOpened?.();
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("grace-jwt", (url) => {
        if (url === "https://mcp.kite.trade/token") {
          return jsonResponse({ access_token: "grace-jwt", expires_in: 3600 });
        }
        return null;
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing",
        registeredRedirectUri: `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    const promise = connect(cfg);
    await browserOpened;
    browserEvents.finished?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.loopbackStop).not.toHaveBeenCalled();
    resolveCallback!({ code: "timely-code", state: capturedState });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(promise).resolves.toHaveLength(1);
    expect(cfg.oauth?.accessToken).toBe("grace-jwt");
  });

  it("cancels an abandoned login, releases the queue, and allows a retry", async () => {
    let opened = 0;
    mocks.loopbackWaitForCallback.mockReturnValue(new Promise(() => {}));
    mocks.browserOpen.mockImplementation(async () => {
      opened++;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unauthorized", { status: 401 })),
    );
    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing",
        registeredRedirectUri: `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`,
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
      },
    });

    for (const attempt of [1, 2]) {
      const rejection = expect(connect(cfg)).rejects.toThrow("OAuth cancelled");
      await vi.waitFor(() => expect(opened).toBe(attempt));
      cancelOAuth("kite");
      await rejection;
    }
    await vi.waitFor(() =>
      expect(mocks.loopbackStop).toHaveBeenCalledTimes(2),
    );
  });

  it("falls back to custom scheme on native platforms without OAuthLoopback and ignores sibling paths", async () => {
    mocks.isPluginAvailable.mockReturnValue(false);
    let appUrlHandler: ((e: { url: string }) => void) | null = null;
    let capturedState = "";

    mocks.appAddListener.mockImplementation(
      async (event: string, cb: (e: { url: string }) => void) => {
        if (event === "appUrlOpen") appUrlHandler = cb;
        return { remove: vi.fn(async () => {}) };
      },
    );
    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
      // Sibling path must be ignored
      appUrlHandler?.({
        url: `mcpchat://oauth-callback-other?code=wrong&state=${capturedState}`,
      });
      // Exact callback path succeeds
      appUrlHandler?.({
        url: `mcpchat://oauth-callback?code=deep-code&state=${capturedState}`,
      });
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("deep-jwt", (url) => {
        if (url === "https://mcp.kite.trade/register") {
          return jsonResponse({ client_id: "custom-scheme-client" }, 201);
        }
        if (url === "https://mcp.kite.trade/token") {
          return jsonResponse({ access_token: "deep-jwt", expires_in: 3600 });
        }
        return null;
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    await connect(cfg);

    expect(mocks.loopbackStart).not.toHaveBeenCalled();
    expect(cfg.oauth?.registeredRedirectUri).toBe("mcpchat://oauth-callback");
    expect(cfg.oauth?.accessToken).toBe("deep-jwt");
  });

  it("stops the loopback server if Browser.open fails", async () => {
    mocks.loopbackWaitForCallback.mockReturnValue(new Promise(() => {}));
    mocks.browserOpen.mockRejectedValue(new Error("No browser installed"));

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "https://mcp.kite.trade/mcp") {
          return new Response("unauthorized", { status: 401 });
        }
        if (url === "https://mcp.kite.trade/register") {
          return jsonResponse({ client_id: "dcr1.test" }, 201);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    await expect(connect(cfg)).rejects.toThrow("No browser installed");
    expect(mocks.loopbackStop).toHaveBeenCalledWith({ sessionId: "1" });
  });

  it("does not loop infinitely if server still returns 401 after re-authentication", async () => {
    let mcpCalls = 0;
    let capturedState = "";
    const savedRedirect = `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`;

    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
    });
    mocks.loopbackWaitForCallback.mockImplementation(async () => {
      await Promise.resolve();
      return { code: "c", state: capturedState };
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url === "https://mcp.kite.trade/mcp") {
          mcpCalls++;
          return new Response("still unauthorized", { status: 401 });
        }
        if (url === "https://mcp.kite.trade/token") {
          return jsonResponse({ access_token: "bad-tok", expires_in: 3600 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const cfg = kiteConfig({
      oauth: {
        clientId: "dcr1.existing",
        registeredRedirectUri: savedRedirect,
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    await expect(connect(cfg)).rejects.toThrow("MCP 401: still unauthorized");
    expect(mcpCalls).toBe(2);
  });

  it("handles web popup OAuth callback with exact redirect URI matching", async () => {
    vi.useFakeTimers();
    mocks.isNativePlatform.mockReturnValue(false);
    mocks.isPluginAvailable.mockReturnValue(false);

    const popup = {
      closed: false,
      location: { href: "https://mcp.kite.trade/login" },
      close: vi.fn(),
    };
    let capturedState = "";
    let markPopupOpened: (() => void) | null = null;
    const popupOpened = new Promise<void>((res) => {
      markPopupOpened = res;
    });
    const openSpy = vi.fn((authUrl: string) => {
      capturedState = new URL(authUrl).searchParams.get("state") ?? "";
      markPopupOpened?.();
      return popup;
    });
    vi.stubGlobal("location", {
      origin: "http://localhost:5173",
      hostname: "localhost",
    });
    vi.stubGlobal("window", { open: openSpy });

    const cfg = kiteConfig({
      oauth: {
        authorizationEndpoint: "https://mcp.kite.trade/authorize",
        tokenEndpoint: "https://mcp.kite.trade/token",
        registrationEndpoint: "https://mcp.kite.trade/register",
      },
    });

    let authed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("https://mcp.kite.trade/mcp")) {
          if (!authed) return new Response("unauthorized", { status: 401 });
          const rpcReq = JSON.parse(String(init?.body));
          if (rpcReq.method === "initialize")
            return jsonResponse({ jsonrpc: "2.0", id: rpcReq.id, result: {} });
          if (rpcReq.method === "notifications/initialized")
            return new Response(null, { status: 202 });
          if (rpcReq.method === "tools/list")
            return jsonResponse({
              jsonrpc: "2.0",
              id: rpcReq.id,
              result: { tools: [] },
            });
        }
        if (url === "https://mcp.kite.trade/register") {
          return jsonResponse({ client_id: "web-client" }, 201);
        }
        if (url === "https://mcp.kite.trade/token") {
          authed = true;
          return jsonResponse({ access_token: "web-jwt", expires_in: 3600 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const promise = connect(cfg);
    await popupOpened;
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Sibling path should NOT close popup
    popup.location.href = `http://localhost:5173/oauth-callback-other?code=bad&state=${capturedState}`;
    await vi.advanceTimersByTimeAsync(600);
    expect(popup.close).not.toHaveBeenCalled();

    // Exact callback path should resolve
    popup.location.href = `http://localhost:5173/oauth-callback?code=web-code&state=${capturedState}`;
    await vi.advanceTimersByTimeAsync(600);
    await expect(promise).resolves.toEqual([]);
    expect(popup.close).toHaveBeenCalledTimes(1);
    expect(cfg.oauth?.registeredRedirectUri).toBe(
      "http://localhost:5173/oauth-callback",
    );
    expect(cfg.oauth?.accessToken).toBe("web-jwt");
  });

  it("shares fresh OAuthState across concurrent 401 callers with separate config objects", async () => {
    let capturedState = "";
    const savedRedirect = `http://127.0.0.1:${DEFAULT_LOOPBACK_PORT}${LOOPBACK_CALLBACK_PATH}`;

    mocks.browserOpen.mockImplementation(async ({ url }: { url: string }) => {
      capturedState = new URL(url).searchParams.get("state") ?? "";
    });
    mocks.loopbackWaitForCallback.mockImplementation(async () => {
      await Promise.resolve();
      return { code: "shared-code", state: capturedState };
    });

    vi.stubGlobal(
      "fetch",
      okMcpFetch("shared-fresh-jwt", (url) => {
        if (url === "https://mcp.kite.trade/token") {
          return jsonResponse({
            access_token: "shared-fresh-jwt",
            expires_in: 3600,
          });
        }
        return null;
      }),
    );

    const baseOauth = {
      clientId: "dcr1.existing",
      registeredRedirectUri: savedRedirect,
      authorizationEndpoint: "https://mcp.kite.trade/authorize",
      tokenEndpoint: "https://mcp.kite.trade/token",
      registrationEndpoint: "https://mcp.kite.trade/register",
      accessToken: "stale-jwt",
      expiresAt: Date.now() + 60_000,
    };
    const cfg1 = kiteConfig({ oauth: { ...baseOauth } });
    const cfg2 = kiteConfig({ oauth: { ...baseOauth } });

    const [t1, t2] = await Promise.all([connect(cfg1), connect(cfg2)]);

    expect(t1).toHaveLength(1);
    expect(t2).toHaveLength(1);
    expect(mocks.loopbackStart).toHaveBeenCalledTimes(1);
    expect(cfg1.oauth?.accessToken).toBe("shared-fresh-jwt");
    expect(cfg2.oauth?.accessToken).toBe("shared-fresh-jwt");
  });
});
