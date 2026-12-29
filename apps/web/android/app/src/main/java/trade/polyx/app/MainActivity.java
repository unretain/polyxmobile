package trade.polyx.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Edge to edge on every Android version, not just 15+, so the app looks the
        // same everywhere. Capacitor's SystemBars hands the bar sizes to the page as
        // --safe-area-inset-* CSS variables, and the site pads for them.
        EdgeToEdge.enable(this);
        super.onCreate(savedInstanceState);
    }
}
