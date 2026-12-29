import { registerPlugin } from "@capacitor/core";

export const DEFAULT_LOOPBACK_PORT = 43821;
export const LOOPBACK_CALLBACK_PATH = "/oauth-callback";

export interface OAuthLoopbackStartOptions {
  preferredPort?: number;
  path?: string;
  expectedState?: string;
}

export interface OAuthLoopbackStartResult {
  sessionId: string;
  port: number;
  redirectUri: string;
}

export interface OAuthLoopbackWaitOptions {
  sessionId?: string;
  timeoutMs?: number;
}

export interface OAuthLoopbackStopOptions {
  sessionId?: string;
}

export interface OAuthLoopbackCallbackResult {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export interface OAuthLoopbackPlugin {
  start(options?: OAuthLoopbackStartOptions): Promise<OAuthLoopbackStartResult>;
  waitForCallback(
    options?: OAuthLoopbackWaitOptions,
  ): Promise<OAuthLoopbackCallbackResult>;
  stop(options?: OAuthLoopbackStopOptions): Promise<void>;
}

export const OAuthLoopback =
  registerPlugin<OAuthLoopbackPlugin>("OAuthLoopback");

/**
 * Reuse the previously registered 127.0.0.1 loopback port when possible so
 * OAuth servers that bind the exact redirect_uri into DCR client_ids (such as
 * Zerodha Kite MCP) can reuse the existing client_id across logins.
 */
export function preferredLoopbackPort(registeredRedirectUri?: string): number {
  if (registeredRedirectUri) {
    try {
      const u = new URL(registeredRedirectUri);
      if (
        u.protocol === "http:" &&
        u.hostname === "127.0.0.1" &&
        u.pathname === LOOPBACK_CALLBACK_PATH &&
        u.port
      ) {
        const port = Number(u.port);
        if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
          return port;
        }
      }
    } catch {
      /* ignore malformed stored URI and fall back to default */
    }
  }
  return DEFAULT_LOOPBACK_PORT;
}
