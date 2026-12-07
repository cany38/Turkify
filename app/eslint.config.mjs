import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["tests/**/*.spec.ts"],
    rules: { "@next/next/no-assign-module-variable": "off" },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".gradle/**",
    ".toolchains/**",
    ".signing/**",
    "node_modules/**",
    "android/**/build/**",
    "android/app/src/main/assets/**",
    "dist-mobile/**",
    "dist-desktop/**",
    "out/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
