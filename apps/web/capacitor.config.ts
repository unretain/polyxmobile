import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "trade.polyx.app",
  appName: "Polyx",
  webDir: "out",
  server: {
    // Use the production API
    url: "https://web-production-0d2ec.up.railway.app",
    cleartext: false,
  },
  ios: {
    // Dark behind the web view, so no white flash while the site loads.
    backgroundColor: "#0a0a0a",
    // Edge to edge: the site pads for the notch and home bar itself (env(safe-area-inset-*)).
    contentInset: "never",
    preferredContentMode: "mobile",
    scheme: "Polyx",
  },
  android: {
    backgroundColor: "#0a0a0a",
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 2000,
      backgroundColor: "#0a0a0a",
      showSpinner: false,
    },
    SocialLogin: {
      providers: { google: true, apple: true, facebook: false, twitter: false },
    },
  },
};

export default config;
