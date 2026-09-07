package com.akshat.bro;

import android.Manifest;
import android.os.Build;
import android.os.Bundle;
import androidx.core.app.ActivityCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
  @Override
  public void onCreate(Bundle savedInstanceState) {
    // Must run before super.onCreate() — that's when Capacitor's Bridge finishes wiring up
    // plugins and the webview.
    registerPlugin(BroBackgroundPlugin.class);
    registerPlugin(WakeWordPlugin.class);
    registerPlugin(CardVaultPlugin.class);
    super.onCreate(savedInstanceState);

    // RECORD_AUDIO backs both the webview's getUserMedia() mic (app.js) and
    // BroBackgroundService's native AudioRecord — one Android permission covers both. Requested
    // once up front here rather than only reactively when getUserMedia first fires, since the
    // hands-free voice loop needs it granted before a task can ever reach a listening step.
    // POST_NOTIFICATIONS (Android 13+) is what lets the foreground service show the persistent
    // "Bro is working" notification it's legally required to display while running.
    String[] permissions =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? new String[] {Manifest.permission.RECORD_AUDIO, Manifest.permission.POST_NOTIFICATIONS}
            : new String[] {Manifest.permission.RECORD_AUDIO};
    ActivityCompat.requestPermissions(this, permissions, 100);
  }
}
