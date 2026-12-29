package dev.prashants.mcpchat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;

@CapacitorPlugin(name = "OAuthLoopback")
public class OAuthLoopbackPlugin extends Plugin {

    private final OAuthLoopbackSessionManager manager = new OAuthLoopbackSessionManager();

    @PluginMethod
    public void start(PluginCall call) {
        Integer preferredPortObj = call.getInt("preferredPort", 0);
        int preferredPort = preferredPortObj != null ? preferredPortObj : 0;
        String path = call.getString("path", LoopbackOAuthServer.DEFAULT_CALLBACK_PATH);
        String expectedState = call.getString("expectedState");

        try {
            OAuthLoopbackSessionManager.SessionInfo info = manager.start(preferredPort, path, expectedState);
            JSObject ret = new JSObject();
            ret.put("sessionId", info.sessionId);
            ret.put("port", info.port);
            ret.put("redirectUri", info.redirectUri);
            call.resolve(ret);
        } catch (IllegalArgumentException | IllegalStateException ex) {
            call.reject(ex.getMessage());
        } catch (IOException ex) {
            call.reject("Failed to start OAuth loopback server: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void waitForCallback(PluginCall call) {
        String sessionId = readSessionId(call);
        Integer timeoutObj = call.getInt("timeoutMs", OAuthLoopbackSessionManager.DEFAULT_TIMEOUT_MS);
        int timeoutMs = timeoutObj != null ? timeoutObj : OAuthLoopbackSessionManager.DEFAULT_TIMEOUT_MS;

        manager.waitForCallback(
            sessionId,
            timeoutMs,
            new OAuthLoopbackSessionManager.WaitHandler() {
                @Override
                public void onResult(LoopbackOAuthServer.CallbackResult result) {
                    JSObject ret = new JSObject();
                    if (result.code != null) {
                        ret.put("code", result.code);
                    }
                    if (result.state != null) {
                        ret.put("state", result.state);
                    }
                    if (result.error != null) {
                        ret.put("error", result.error);
                    }
                    if (result.errorDescription != null) {
                        ret.put("errorDescription", result.errorDescription);
                    }
                    call.resolve(ret);
                }

                @Override
                public void onError(String message) {
                    call.reject(message);
                }
            }
        );
    }

    @PluginMethod
    public void stop(PluginCall call) {
        String sessionId = readSessionId(call);
        manager.stop(sessionId, "OAuth loopback server stopped");
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        manager.destroy();
        super.handleOnDestroy();
    }

    /**
     * Reads sessionId from PluginCall data cleanly whether supplied as a JSON
     * string or number (avoiding Capacitor 6 PluginCall.getLong's Integer-boxing quirk).
     */
    private static String readSessionId(PluginCall call) {
        JSObject data = call.getData();
        if (data == null || data.isNull("sessionId")) {
            return null;
        }
        Object raw = data.opt("sessionId");
        if (raw instanceof String) {
            String s = (String) raw;
            return s.isEmpty() ? null : s;
        }
        if (raw instanceof Number) {
            return Long.toString(((Number) raw).longValue());
        }
        return null;
    }
}
