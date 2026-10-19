import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.cany38.turkify",
  appName: "Turkify",
  webDir: "dist-mobile",
  server: {
    androidScheme: "https",
    cleartext: false,
  },
  // No android.webContentsDebuggingEnabled on purpose: left out, Capacitor
  // enables remote debugging only for a debuggable build, never for the
  // release APK, where it would hand chrome://inspect the stored tokens.
};

export default config;
