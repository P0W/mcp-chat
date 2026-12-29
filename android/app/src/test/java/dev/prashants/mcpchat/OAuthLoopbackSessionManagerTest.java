package dev.prashants.mcpchat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class OAuthLoopbackSessionManagerTest {

    @Test
    public void staleSessionStopDoesNotTearDownNewerSession() throws Exception {
        OAuthLoopbackSessionManager mgr = new OAuthLoopbackSessionManager();
        try {
            OAuthLoopbackSessionManager.SessionInfo s1 = mgr.start(0, "/oauth-callback", "st1");
            CountDownLatch s1ErrLatch = new CountDownLatch(1);
            AtomicReference<String> s1Err = new AtomicReference<>();
            mgr.waitForCallback(s1.sessionId, 10_000, new OAuthLoopbackSessionManager.WaitHandler() {
                @Override
                public void onResult(LoopbackOAuthServer.CallbackResult result) {}

                @Override
                public void onError(String message) {
                    s1Err.set(message);
                    s1ErrLatch.countDown();
                }
            });

            // Starting a second session supersedes the first
            OAuthLoopbackSessionManager.SessionInfo s2 = mgr.start(0, "/oauth-callback", "st2");
            assertTrue(s1ErrLatch.await(2, TimeUnit.SECONDS));
            assertEquals("Replaced by new OAuth session", s1Err.get());

            CountDownLatch s2Latch = new CountDownLatch(1);
            AtomicReference<LoopbackOAuthServer.CallbackResult> s2Result = new AtomicReference<>();
            AtomicReference<String> s2Err = new AtomicReference<>();
            mgr.waitForCallback(s2.sessionId, 10_000, new OAuthLoopbackSessionManager.WaitHandler() {
                @Override
                public void onResult(LoopbackOAuthServer.CallbackResult result) {
                    s2Result.set(result);
                    s2Latch.countDown();
                }

                @Override
                public void onError(String message) {
                    s2Err.set(message);
                    s2Latch.countDown();
                }
            });

            // First session's finally block stops its old sessionId -> must NOT disturb s2
            mgr.stop(s1.sessionId, "OAuth loopback server stopped");

            String resp = LoopbackOAuthServerTest.sendRawHttp(
                s2.port,
                "GET /oauth-callback?code=s2-code&state=st2 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(resp.startsWith("HTTP/1.1 302 Found\r\n"));
            assertTrue(s2Latch.await(2, TimeUnit.SECONDS));
            assertNull(s2Err.get());
            assertNotNull(s2Result.get());
            assertEquals("s2-code", s2Result.get().code);
        } finally {
            mgr.destroy();
        }
    }

    @Test
    public void waitForCallbackRejectsStaleSessionIdAndHandlesTimeout() throws Exception {
        OAuthLoopbackSessionManager mgr = new OAuthLoopbackSessionManager();
        try {
            OAuthLoopbackSessionManager.SessionInfo s1 = mgr.start(0, "/oauth-callback", "st1");

            AtomicReference<String> wrongErr = new AtomicReference<>();
            mgr.waitForCallback("999", 5_000, new OAuthLoopbackSessionManager.WaitHandler() {
                @Override
                public void onResult(LoopbackOAuthServer.CallbackResult result) {}

                @Override
                public void onError(String message) {
                    wrongErr.set(message);
                }
            });
            assertEquals("OAuth loopback session is no longer active", wrongErr.get());

            CountDownLatch timeoutLatch = new CountDownLatch(1);
            AtomicReference<String> timeoutErr = new AtomicReference<>();
            mgr.waitForCallback(s1.sessionId, 1_000, new OAuthLoopbackSessionManager.WaitHandler() {
                @Override
                public void onResult(LoopbackOAuthServer.CallbackResult result) {}

                @Override
                public void onError(String message) {
                    timeoutErr.set(message);
                    timeoutLatch.countDown();
                }
            });
            assertTrue(timeoutLatch.await(3, TimeUnit.SECONDS));
            assertEquals("OAuth timeout", timeoutErr.get());
        } finally {
            mgr.destroy();
        }
    }

    @Test
    public void destroyRejectsPendingWaitAndRejectsFutureStarts() throws Exception {
        OAuthLoopbackSessionManager mgr = new OAuthLoopbackSessionManager();
        OAuthLoopbackSessionManager.SessionInfo s1 = mgr.start(0, "/oauth-callback", "st1");

        CountDownLatch errLatch = new CountDownLatch(1);
        AtomicReference<String> err = new AtomicReference<>();
        mgr.waitForCallback(s1.sessionId, 10_000, new OAuthLoopbackSessionManager.WaitHandler() {
            @Override
            public void onResult(LoopbackOAuthServer.CallbackResult result) {}

            @Override
            public void onError(String message) {
                err.set(message);
                errLatch.countDown();
            }
        });

        mgr.destroy();
        assertTrue(errLatch.await(2, TimeUnit.SECONDS));
        assertEquals("OAuth loopback plugin destroyed", err.get());

        boolean threw = false;
        try {
            mgr.start(0, "/oauth-callback", "st2");
        } catch (IllegalStateException ex) {
            threw = true;
        }
        assertTrue(threw);
    }
}
