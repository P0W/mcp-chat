package dev.prashants.mcpchat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public class LoopbackOAuthServerTest {

    static String sendRawHttp(int port, String rawRequest) throws IOException {
        try (Socket socket = new Socket("127.0.0.1", port)) {
            socket.setSoTimeout(3_000);
            OutputStream out = socket.getOutputStream();
            out.write(rawRequest.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            StringBuilder response = new StringBuilder();
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8)
            );
            String line;
            while ((line = reader.readLine()) != null) {
                response.append(line).append("\r\n");
            }
            return response.toString();
        }
    }

    @Test
    public void capturesAuthorizationCodeAndRedirectsToAppDeepLink() throws Exception {
        try (LoopbackOAuthServer server = LoopbackOAuthServer.start(0, "/oauth-callback", null, "st+1")) {
            assertTrue(server.getRedirectUri().startsWith("http://127.0.0.1:"));
            assertTrue(server.getRedirectUri().endsWith("/oauth-callback"));

            CountDownLatch latch = new CountDownLatch(1);
            AtomicReference<LoopbackOAuthServer.CallbackResult> captured = new AtomicReference<>();
            assertTrue(server.attachListener(res -> {
                captured.set(res);
                latch.countDown();
            }));

            // Stray favicon request must get 404 and not stop the server
            String faviconResp = sendRawHttp(
                server.getPort(),
                "GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(faviconResp.startsWith("HTTP/1.1 404 "));

            // Non-GET must get 405 and not stop the server
            String postResp = sendRawHttp(
                server.getPort(),
                "POST /oauth-callback?code=nope&state=st%2B1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(postResp.startsWith("HTTP/1.1 405 "));

            // Forged/mismatched state must get 400 and keep server alive
            String wrongStateResp = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?code=forged&state=evil HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(wrongStateResp.startsWith("HTTP/1.1 400 "));

            // Missing state on code callback must get 400 and keep server alive
            String missingStateResp = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?code=forged HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(missingStateResp.startsWith("HTTP/1.1 400 "));

            // Stateless error callback must also get 400 and keep server alive
            String statelessErrResp = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?error=access_denied HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(statelessErrResp.startsWith("HTTP/1.1 400 "));

            // Real OAuth callback with percent-encoded values
            String resp = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?code=abc%2F123%3D&state=st%2B1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(resp.startsWith("HTTP/1.1 302 Found\r\n"));
            assertTrue(resp.contains("Location: " + LoopbackOAuthServer.RETURN_DEEP_LINK + "\r\n"));

            assertTrue(latch.await(2, TimeUnit.SECONDS));
            LoopbackOAuthServer.CallbackResult res = captured.get();
            assertNotNull(res);
            assertEquals("abc/123=", res.code);
            assertEquals("st+1", res.state);
            assertNull(res.error);
        }
    }

    @Test
    public void rejectsMalformedRequestsWithoutStoppingServer() throws Exception {
        try (LoopbackOAuthServer server = LoopbackOAuthServer.start(0, "/oauth-callback", null)) {
            String malformed = sendRawHttp(server.getPort(), "GARBAGE\r\n\r\n");
            assertTrue(malformed.startsWith("HTTP/1.1 400 "));

            String missingParams = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?foo=bar HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(missingParams.startsWith("HTTP/1.1 400 "));

            String badEncoding = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?code=%ZZ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(badEncoding.startsWith("HTTP/1.1 400 "));

            StringBuilder longUri = new StringBuilder("GET /oauth-callback?code=");
            for (int i = 0; i < 8300; i++) longUri.append('a');
            longUri.append(" HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            String tooLong = sendRawHttp(server.getPort(), longUri.toString());
            assertTrue(tooLong.startsWith("HTTP/1.1 414 "));

            StringBuilder tooManyHeaders = new StringBuilder("GET /oauth-callback?code=ok HTTP/1.1\r\n");
            for (int i = 0; i < 70; i++) {
                tooManyHeaders.append("X-H-").append(i).append(": val\r\n");
            }
            tooManyHeaders.append("\r\n");
            String headerLimit = sendRawHttp(server.getPort(), tooManyHeaders.toString());
            assertTrue(headerLimit.startsWith("HTTP/1.1 431 "));

            // Server must still accept a valid callback after all bad requests
            String valid = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?code=good&state=s1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(valid.startsWith("HTTP/1.1 302 Found\r\n"));
        }
    }

    @Test
    public void capturesErrorCallbackAndDeliversIfListenerAttachesLate() throws Exception {
        try (LoopbackOAuthServer server = LoopbackOAuthServer.start(0, "/oauth-callback", null)) {
            String resp = sendRawHttp(
                server.getPort(),
                "GET /oauth-callback?error=access_denied&error_description=User+cancelled&state=s9 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            assertTrue(resp.startsWith("HTTP/1.1 302 Found\r\n"));

            AtomicReference<LoopbackOAuthServer.CallbackResult> captured = new AtomicReference<>();
            assertTrue(server.attachListener(captured::set));
            LoopbackOAuthServer.CallbackResult res = captured.get();
            assertNotNull(res);
            assertNull(res.code);
            assertEquals("access_denied", res.error);
            assertEquals("User cancelled", res.errorDescription);
            assertEquals("s9", res.state);
        }
    }

    @Test
    public void attachListenerReturnsFalseAfterClose() throws Exception {
        LoopbackOAuthServer server = LoopbackOAuthServer.start(0, "/oauth-callback", null);
        server.close();
        assertFalse(server.attachListener(res -> {}));
    }

    @Test
    public void fallsBackToEphemeralPortWhenPreferredPortIsBusy() throws Exception {
        InetAddress loopback = InetAddress.getByAddress(new byte[] { 127, 0, 0, 1 });
        try (ServerSocket occupied = new ServerSocket()) {
            occupied.bind(new InetSocketAddress(loopback, 0));
            int busyPort = occupied.getLocalPort();

            try (LoopbackOAuthServer server = LoopbackOAuthServer.start(busyPort, "/oauth-callback", null)) {
                assertNotEquals(busyPort, server.getPort());
                assertTrue(server.getPort() > 0);
            }
        }
    }

    @Test
    public void toleratesIdleSpeculativeConnectionAlongsideRealCallback() throws Exception {
        try (LoopbackOAuthServer server = LoopbackOAuthServer.start(0, "/oauth-callback", null)) {
            CountDownLatch latch = new CountDownLatch(1);
            AtomicReference<LoopbackOAuthServer.CallbackResult> captured = new AtomicReference<>();
            server.attachListener(res -> {
                captured.set(res);
                latch.countDown();
            });

            // Open an idle speculative TCP socket (Chrome preconnect) without sending bytes
            try (Socket idle = new Socket("127.0.0.1", server.getPort())) {
                String resp = sendRawHttp(
                    server.getPort(),
                    "GET /oauth-callback?code=real-code&state=ok HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
                );
                assertTrue(resp.startsWith("HTTP/1.1 302 Found\r\n"));
                assertTrue(latch.await(2, TimeUnit.SECONDS));
                assertEquals("real-code", captured.get().code);
            }
        }
    }
}
