import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.cany38.turkify",
  appName: "Turkify",
  webDir: "dist-mobile",
  server: {
    hostname: "localhost",
    iosScheme: "turkify",
  },
  ios: {
    contentInset: "never",
    scrollEnabled: true,
  },
};

export default config;
