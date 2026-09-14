import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.cany38.turkify",
  appName: "Turkify",
  webDir: "dist-mobile",
  server: {
    androidScheme: "https",
    cleartext: false,
  },
  android: {
    webContentsDebuggingEnabled: true,
  },
};

export default config;
