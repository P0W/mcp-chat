package dev.prashants.mcpchat;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Ephemeral HTTP server bound strictly to 127.0.0.1 for RFC 8252 §7.3 OAuth
 * loopback callbacks on Android.
 */
final class LoopbackOAuthServer implements AutoCloseable {

    static final String DEFAULT_CALLBACK_PATH = "/oauth-callback";
    static final String RETURN_DEEP_LINK = "mcpchat://oauth-callback?done=1";

    private static final int CLIENT_SO_TIMEOUT_MS = 5_000;
    private static final int MAX_REQUEST_LINE_BYTES = 8_192;
    private static final int MAX_HEADER_LINES = 64;
    private static final int MAX_HEADER_LINE_BYTES = 8_192;
    private static final int MAX_WORKERS = 4;
    private static final int MAX_PENDING_CONNECTIONS = 16;

    static final class CallbackResult {
        final String code;
        final String state;
        final String error;
        final String errorDescription;

        CallbackResult(String code, String state, String error, String errorDescription) {
            this.code = code;
            this.state = state;
            this.error = error;
            this.errorDescription = errorDescription;
        }
    }

    interface CallbackListener {
        void onCallback(CallbackResult result);
    }

    private final class ClientTask implements Runnable {
        final Socket socket;

        ClientTask(Socket socket) {
            this.socket = socket;
        }

        @Override
        public void run() {
            handleClient(socket);
        }
    }

    private final ServerSocket serverSocket;
    private final int port;
    private final String callbackPath;
    private final String returnUrl;
    private final String expectedState;
    private final ExecutorService clientExecutor;
    private final Thread acceptThread;

    private final Object lock = new Object();
    private boolean closed = false;
    private CallbackResult capturedResult = null;
    private CallbackListener listener = null;

    private LoopbackOAuthServer(
        ServerSocket serverSocket,
        String callbackPath,
        String returnUrl,
        String expectedState
    ) {
        this.serverSocket = serverSocket;
        this.port = serverSocket.getLocalPort();
        this.callbackPath = callbackPath;
        this.returnUrl = returnUrl;
        this.expectedState = (expectedState == null || expectedState.isEmpty()) ? null : expectedState;

        final AtomicInteger workerSeq = new AtomicInteger(1);
        ThreadFactory workerFactory = r -> {
            Thread t = new Thread(r, "oauth-loopback-worker-" + workerSeq.getAndIncrement());
            t.setDaemon(true);
            return t;
        };
        ThreadPoolExecutor executor = new ThreadPoolExecutor(
            MAX_WORKERS,
            MAX_WORKERS,
            10L,
            TimeUnit.SECONDS,
            new LinkedBlockingQueue<>(MAX_PENDING_CONNECTIONS),
            workerFactory
        );
        executor.allowCoreThreadTimeOut(true);
        this.clientExecutor = executor;

        this.acceptThread = new Thread(this::acceptLoop, "oauth-loopback-accept-" + this.port);
        this.acceptThread.setDaemon(true);
        this.acceptThread.start();
    }

    static LoopbackOAuthServer start(int preferredPort, String callbackPath, String returnUrl) throws IOException {
        return start(preferredPort, callbackPath, returnUrl, null);
    }

    static LoopbackOAuthServer start(
        int preferredPort,
        String callbackPath,
        String returnUrl,
        String expectedState
    ) throws IOException {
        String normalizedPath = normalizeCallbackPath(callbackPath);
        String normalizedReturn = (returnUrl == null || returnUrl.isEmpty()) ? RETURN_DEEP_LINK : returnUrl;
        InetAddress loopback = InetAddress.getByAddress(new byte[] { 127, 0, 0, 1 });
        ServerSocket socket = bindLoopback(loopback, preferredPort);
        return new LoopbackOAuthServer(socket, normalizedPath, normalizedReturn, expectedState);
    }

    private static String normalizeCallbackPath(String path) {
        if (path == null || path.isEmpty()) {
            return DEFAULT_CALLBACK_PATH;
        }
        return path.startsWith("/") ? path : "/" + path;
    }

    private static ServerSocket bindLoopback(InetAddress loopback, int preferredPort) throws IOException {
        if (preferredPort >= 1024 && preferredPort <= 65535) {
            ServerSocket preferred = new ServerSocket();
            try {
                preferred.setReuseAddress(true);
                preferred.bind(new InetSocketAddress(loopback, preferredPort), MAX_PENDING_CONNECTIONS);
                return preferred;
            } catch (IOException ignored) {
                closeQuietly(preferred);
            }
        }
        ServerSocket ephemeral = new ServerSocket();
        try {
            ephemeral.setReuseAddress(true);
            ephemeral.bind(new InetSocketAddress(loopback, 0), MAX_PENDING_CONNECTIONS);
            return ephemeral;
        } catch (IOException ex) {
            closeQuietly(ephemeral);
            throw ex;
        }
    }

    int getPort() {
        return port;
    }

    String getRedirectUri() {
        return "http://127.0.0.1:" + port + callbackPath;
    }

    /**
     * Attaches a one-shot listener. If a callback was already captured before
     * this call, the listener is invoked immediately on the calling thread.
     */
    boolean attachListener(CallbackListener cb) {
        CallbackResult ready;
        synchronized (lock) {
            if (capturedResult != null) {
                ready = capturedResult;
            } else if (closed) {
                return false;
            } else {
                this.listener = cb;
                return true;
            }
        }
        cb.onCallback(ready);
        return true;
    }

    private void acceptLoop() {
        while (true) {
            final Socket client;
            try {
                client = serverSocket.accept();
            } catch (IOException ex) {
                break;
            }
            try {
                clientExecutor.execute(new ClientTask(client));
            } catch (RejectedExecutionException ex) {
                closeQuietly(client);
            }
        }
    }

    private void handleClient(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(CLIENT_SO_TIMEOUT_MS);
            InputStream in = s.getInputStream();
            OutputStream out = s.getOutputStream();

            String requestLine;
            try {
                requestLine = readLineBounded(in, MAX_REQUEST_LINE_BYTES);
            } catch (LineTooLongException ex) {
                writePlainResponse(out, 414, "URI Too Long", "Request URI too long", null);
                return;
            }
            if (requestLine == null || requestLine.isEmpty()) {
                // Speculative preconnect or closed idle socket.
                return;
            }

            // Drain request headers to avoid TCP RST while writing our response.
            int headerCount = 0;
            while (true) {
                String line;
                try {
                    line = readLineBounded(in, MAX_HEADER_LINE_BYTES);
                } catch (LineTooLongException ex) {
                    writePlainResponse(out, 431, "Request Header Fields Too Large", "Header line too large", null);
                    return;
                }
                if (line == null || line.isEmpty()) {
                    break;
                }
                headerCount++;
                if (headerCount > MAX_HEADER_LINES) {
                    writePlainResponse(out, 431, "Request Header Fields Too Large", "Too many headers", null);
                    return;
                }
            }

            String[] parts = requestLine.split(" ");
            if (parts.length != 3 || !parts[2].startsWith("HTTP/")) {
                writePlainResponse(out, 400, "Bad Request", "Malformed HTTP request", null);
                return;
            }

            String method = parts[0].toUpperCase(Locale.ROOT);
            if (!"GET".equals(method)) {
                writePlainResponse(out, 405, "Method Not Allowed", "Method not allowed", "Allow: GET\r\n");
                return;
            }

            String target = parts[1];
            String pathAndQuery = extractPathAndQuery(target);
            if (pathAndQuery == null) {
                writePlainResponse(out, 400, "Bad Request", "Invalid request target", null);
                return;
            }

            String path;
            String query = null;
            int qIdx = pathAndQuery.indexOf('?');
            if (qIdx >= 0) {
                path = pathAndQuery.substring(0, qIdx);
                query = pathAndQuery.substring(qIdx + 1);
            } else {
                path = pathAndQuery;
            }

            if (!callbackPath.equals(path)) {
                writePlainResponse(out, 404, "Not Found", "Not found", null);
                return;
            }

            Map<String, String> params;
            try {
                params = parseQuery(query);
            } catch (IllegalArgumentException ex) {
                writePlainResponse(out, 400, "Bad Request", "Invalid query encoding", null);
                return;
            }

            String code = params.get("code");
            String state = params.get("state");
            String error = params.get("error");
            String errorDescription = params.get("error_description");

            boolean hasCode = code != null && !code.isEmpty();
            boolean hasError = error != null && !error.isEmpty();
            if (!hasCode && !hasError) {
                writePlainResponse(out, 400, "Bad Request", "Missing OAuth callback parameters", null);
                return;
            }

            // When expectedState is configured, reject stray or forged loopback
            // requests (including stateless errors) without shutting down the
            // listener so a local DoS cannot abort an in-progress login.
            if (expectedState != null && !expectedState.equals(state)) {
                writePlainResponse(out, 400, "Bad Request", "Invalid OAuth state", null);
                return;
            }

            CallbackResult result = new CallbackResult(
                hasCode ? code : null,
                state,
                hasError ? error : null,
                errorDescription
            );

            CallbackListener toNotify = null;
            boolean firstCapture = false;
            synchronized (lock) {
                if (capturedResult == null && !closed) {
                    capturedResult = result;
                    toNotify = listener;
                    listener = null;
                    firstCapture = true;
                }
            }

            if (firstCapture) {
                // Stop accepting further connections immediately to free the port,
                // while keeping this accepted socket open to deliver the 302 response.
                closeQuietly(serverSocket);
            }

            // Flush the 302 redirect back to Chrome Custom Tabs before notifying
            // JS so Browser.close() cannot tear down the Custom Tab mid-response.
            // Isolate write errors so a peer reset never drops the captured callback
            // or skips executor shutdown.
            try {
                writeRedirectResponse(out, returnUrl);
                s.shutdownOutput();
            } catch (IOException ignored) {
                // Client disconnected early; still deliver captured callback below.
            }

            if (firstCapture) {
                if (toNotify != null) {
                    try {
                        toNotify.onCallback(result);
                    } catch (RuntimeException ignored) {
                        // Never leave executor un-shut-down if listener throws.
                    }
                }
                clientExecutor.shutdown();
            }
        } catch (SocketException ignored) {
            // Peer reset or server closed.
        } catch (IOException ignored) {
            // Read timeout or broken pipe on speculative/abandoned connection.
        }
    }

    private static String extractPathAndQuery(String target) {
        if (target == null || target.isEmpty()) {
            return null;
        }
        int hashIdx = target.indexOf('#');
        String clean = hashIdx >= 0 ? target.substring(0, hashIdx) : target;
        if (clean.startsWith("/")) {
            return clean;
        }
        try {
            URI uri = URI.create(clean);
            String rawPath = uri.getRawPath();
            if (rawPath == null || rawPath.isEmpty()) {
                rawPath = "/";
            }
            String rawQuery = uri.getRawQuery();
            return rawQuery != null ? rawPath + "?" + rawQuery : rawPath;
        } catch (IllegalArgumentException ex) {
            return null;
        }
    }

    private static Map<String, String> parseQuery(String query) {
        Map<String, String> map = new HashMap<>();
        if (query == null || query.isEmpty()) {
            return map;
        }
        for (String pair : query.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
            String rawVal = eq >= 0 ? pair.substring(eq + 1) : "";
            String key = decodeUtf8(rawKey);
            String val = decodeUtf8(rawVal);
            if (!map.containsKey(key)) {
                map.put(key, val);
            }
        }
        return map;
    }

    private static String decodeUtf8(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (java.io.UnsupportedEncodingException ex) {
            throw new IllegalStateException("UTF-8 unsupported", ex);
        }
    }

    private static final class LineTooLongException extends IOException {}

    private static String readLineBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int b;
        int count = 0;
        while ((b = in.read()) != -1) {
            if (b == '\n') {
                byte[] bytes = buf.toByteArray();
                int len = bytes.length;
                if (len > 0 && bytes[len - 1] == '\r') {
                    len--;
                }
                return new String(bytes, 0, len, StandardCharsets.US_ASCII);
            }
            count++;
            if (count > maxBytes) {
                throw new LineTooLongException();
            }
            buf.write(b);
        }
        if (count == 0) {
            return null;
        }
        byte[] bytes = buf.toByteArray();
        int len = bytes.length;
        if (len > 0 && bytes[len - 1] == '\r') {
            len--;
        }
        return new String(bytes, 0, len, StandardCharsets.US_ASCII);
    }

    private static void writePlainResponse(
        OutputStream out,
        int status,
        String reason,
        String bodyText,
        String extraHeaders
    ) throws IOException {
        byte[] body = bodyText.getBytes(StandardCharsets.UTF_8);
        StringBuilder headers = new StringBuilder();
        headers.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        headers.append("Content-Type: text/plain; charset=utf-8\r\n");
        headers.append("Content-Length: ").append(body.length).append("\r\n");
        headers.append("Cache-Control: no-store\r\n");
        headers.append("Connection: close\r\n");
        if (extraHeaders != null) {
            headers.append(extraHeaders);
        }
        headers.append("\r\n");
        out.write(headers.toString().getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static void writeRedirectResponse(OutputStream out, String location) throws IOException {
        String safeLocation = location.replace("\r", "").replace("\n", "");
        String escapedHtml = escapeHtmlAttr(safeLocation);
        String html =
            "<!doctype html><html><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "<title>MCP Chat</title></head>" +
            "<body style=\"font-family:sans-serif;text-align:center;padding:2rem;background:#111;color:#eee\">" +
            "<p>Authorization complete. Returning to MCP Chat&hellip;</p>" +
            "<p><a href=\"" + escapedHtml + "\" style=\"color:#818cf8\">Return to MCP Chat</a></p>" +
            "</body></html>";
        byte[] body = html.getBytes(StandardCharsets.UTF_8);
        String headers =
            "HTTP/1.1 302 Found\r\n" +
            "Location: " + safeLocation + "\r\n" +
            "Content-Type: text/html; charset=utf-8\r\n" +
            "Content-Length: " + body.length + "\r\n" +
            "Cache-Control: no-store\r\n" +
            "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static String escapeHtmlAttr(String s) {
        return s
            .replace("&", "&amp;")
            .replace("\"", "&quot;")
            .replace("<", "&lt;")
            .replace(">", "&gt;");
    }

    @Override
    public void close() {
        synchronized (lock) {
            if (closed) {
                return;
            }
            closed = true;
            listener = null;
        }
        closeQuietly(serverSocket);
        List<Runnable> unstarted = clientExecutor.shutdownNow();
        for (Runnable task : unstarted) {
            if (task instanceof ClientTask) {
                closeQuietly(((ClientTask) task).socket);
            }
        }
    }

    private static void closeQuietly(AutoCloseable c) {
        if (c == null) return;
        try {
            c.close();
        } catch (Exception ignored) {
            // Best effort.
        }
    }
}
