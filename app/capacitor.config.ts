import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.cany38.turkify",
  appName: "Turkify",
  webDir: "dist-mobile",
  ios: {
    contentInset: "always",
    scrollEnabled: false,
  },
};

export default config;
