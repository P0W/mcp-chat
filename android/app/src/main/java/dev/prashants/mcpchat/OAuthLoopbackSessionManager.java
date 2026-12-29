package dev.prashants.mcpchat;

import java.io.IOException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Thread-safe session coordinator for {@link LoopbackOAuthServer}.
 * Pure Java (no Android dependencies) so lifecycle transitions and races can
 * be unit-tested directly with JUnit.
 */
final class OAuthLoopbackSessionManager {

    static final int DEFAULT_TIMEOUT_MS = 300_000;
    static final int MIN_TIMEOUT_MS = 1_000;
    static final int MAX_TIMEOUT_MS = 600_000;

    static final class SessionInfo {
        final String sessionId;
        final int port;
        final String redirectUri;

        SessionInfo(String sessionId, int port, String redirectUri) {
            this.sessionId = sessionId;
            this.port = port;
            this.redirectUri = redirectUri;
        }
    }

    interface WaitHandler {
        void onResult(LoopbackOAuthServer.CallbackResult result);
        void onError(String message);
    }

    private final Object lock = new Object();
    private final ScheduledExecutorService timeoutScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "oauth-loopback-timeout");
        t.setDaemon(true);
        return t;
    });

    private boolean destroyed = false;
    private long sessionSeq = 0;
    private String activeSessionId = null;
    private LoopbackOAuthServer activeServer = null;
    private WaitHandler pendingHandler = null;
    private ScheduledFuture<?> timeoutFuture = null;

    SessionInfo start(int preferredPort, String path, String expectedState) throws IOException {
        if (preferredPort < 0 || preferredPort > 65535) {
            throw new IllegalArgumentException("Invalid preferredPort: " + preferredPort);
        }

        // Stop any existing session first so its preferredPort is released before re-binding.
        stopAll("Replaced by new OAuth session");

        final LoopbackOAuthServer server = LoopbackOAuthServer.start(
            preferredPort,
            path,
            LoopbackOAuthServer.RETURN_DEEP_LINK,
            expectedState
        );

        final String newSessionId;
        LoopbackOAuthServer supersededServer = null;
        WaitHandler supersededHandler = null;
        ScheduledFuture<?> supersededTimeout = null;
        boolean alreadyDestroyed = false;

        synchronized (lock) {
            if (destroyed) {
                alreadyDestroyed = true;
                newSessionId = null;
            } else {
                // Handle any concurrent start() that raced in between stopAll() and bind().
                supersededServer = activeServer;
                supersededHandler = pendingHandler;
                supersededTimeout = timeoutFuture;
                pendingHandler = null;
                timeoutFuture = null;
                sessionSeq++;
                newSessionId = Long.toString(sessionSeq);
                activeSessionId = newSessionId;
                activeServer = server;
            }
        }

        if (alreadyDestroyed) {
            server.close();
            throw new IllegalStateException("OAuth loopback plugin destroyed");
        }
        if (supersededTimeout != null) {
            supersededTimeout.cancel(false);
        }
        if (supersededServer != null) {
            supersededServer.close();
        }
        if (supersededHandler != null) {
            supersededHandler.onError("Replaced by new OAuth session");
        }

        return new SessionInfo(newSessionId, server.getPort(), server.getRedirectUri());
    }

    void waitForCallback(String requestedSessionId, int rawTimeoutMs, WaitHandler handler) {
        int timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, rawTimeoutMs));

        final LoopbackOAuthServer server;
        final String currentSessionId;
        WaitHandler supersededHandler = null;
        ScheduledFuture<?> oldTimeout = null;

        synchronized (lock) {
            if (destroyed || activeServer == null || activeSessionId == null) {
                handler.onError("OAuth loopback server is not running");
                return;
            }
            if (requestedSessionId != null && !requestedSessionId.equals(activeSessionId)) {
                handler.onError("OAuth loopback session is no longer active");
                return;
            }
            server = activeServer;
            currentSessionId = activeSessionId;
            supersededHandler = pendingHandler;
            oldTimeout = timeoutFuture;
            pendingHandler = handler;
            timeoutFuture = timeoutScheduler.schedule(
                () -> onTimeout(currentSessionId),
                timeoutMs,
                TimeUnit.MILLISECONDS
            );
        }

        if (oldTimeout != null) {
            oldTimeout.cancel(false);
        }
        if (supersededHandler != null) {
            supersededHandler.onError("Superseded by new waitForCallback call");
        }

        boolean attached = server.attachListener(result -> onCallback(currentSessionId, result));
        if (!attached) {
            WaitHandler toReject = null;
            ScheduledFuture<?> toCancel = null;
            synchronized (lock) {
                if (currentSessionId.equals(activeSessionId) && pendingHandler == handler) {
                    toReject = pendingHandler;
                    pendingHandler = null;
                    toCancel = timeoutFuture;
                    timeoutFuture = null;
                    if (activeServer == server) {
                        activeServer = null;
                        activeSessionId = null;
                    }
                }
            }
            if (toCancel != null) {
                toCancel.cancel(false);
            }
            if (toReject != null) {
                toReject.onError("OAuth loopback server stopped");
            }
        }
    }

    /**
     * Stops the active session. When {@code expectedSessionId} is non-null,
     * stops only if that session is still active so a stale finally block
     * cannot tear down a newer session.
     */
    void stop(String expectedSessionId, String reason) {
        WaitHandler toReject = null;
        ScheduledFuture<?> toCancel = null;
        LoopbackOAuthServer toClose = null;
        synchronized (lock) {
            if (expectedSessionId != null && !expectedSessionId.equals(activeSessionId)) {
                return;
            }
            if (activeServer == null && pendingHandler == null && timeoutFuture == null) {
                return;
            }
            activeSessionId = null;
            toReject = pendingHandler;
            pendingHandler = null;
            toCancel = timeoutFuture;
            timeoutFuture = null;
            toClose = activeServer;
            activeServer = null;
        }
        if (toCancel != null) {
            toCancel.cancel(false);
        }
        if (toClose != null) {
            toClose.close();
        }
        if (toReject != null) {
            toReject.onError(reason);
        }
    }

    void stopAll(String reason) {
        stop(null, reason);
    }

    void destroy() {
        WaitHandler toReject;
        ScheduledFuture<?> toCancel;
        LoopbackOAuthServer toClose;
        synchronized (lock) {
            destroyed = true;
            activeSessionId = null;
            toReject = pendingHandler;
            pendingHandler = null;
            toCancel = timeoutFuture;
            timeoutFuture = null;
            toClose = activeServer;
            activeServer = null;
        }
        if (toCancel != null) {
            toCancel.cancel(false);
        }
        if (toClose != null) {
            toClose.close();
        }
        if (toReject != null) {
            toReject.onError("OAuth loopback plugin destroyed");
        }
        timeoutScheduler.shutdownNow();
    }

    private void onCallback(String targetSessionId, LoopbackOAuthServer.CallbackResult result) {
        WaitHandler toResolve;
        ScheduledFuture<?> toCancel;
        synchronized (lock) {
            if (!targetSessionId.equals(activeSessionId) || pendingHandler == null) {
                return;
            }
            toResolve = pendingHandler;
            pendingHandler = null;
            toCancel = timeoutFuture;
            timeoutFuture = null;
            // The server closes its ServerSocket immediately upon capturing the
            // callback and shuts down its worker pool after flushing the 302.
            activeServer = null;
            activeSessionId = null;
        }
        if (toCancel != null) {
            toCancel.cancel(false);
        }
        toResolve.onResult(result);
    }

    private void onTimeout(String targetSessionId) {
        WaitHandler toReject;
        LoopbackOAuthServer toClose;
        synchronized (lock) {
            if (!targetSessionId.equals(activeSessionId) || pendingHandler == null) {
                return;
            }
            toReject = pendingHandler;
            pendingHandler = null;
            timeoutFuture = null;
            toClose = activeServer;
            activeServer = null;
            activeSessionId = null;
        }
        if (toClose != null) {
            toClose.close();
        }
        toReject.onError("OAuth timeout");
    }
}
