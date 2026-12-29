package dev.prashants.mcpchat;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(OAuthLoopbackPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
