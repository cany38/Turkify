// Node's native test runner does not resolve the extensionless relative
// imports that Next/Webpack resolves in production (for example
// `./wrapped` -> `./wrapped.ts`). Registering the fallback here keeps the
// production sources untouched while letting the Node unit tests load the
// real module graph.
import fs from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const hasExtension = /\.[a-zA-Z0-9]+$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const relative = specifier.startsWith("./") || specifier.startsWith("../");
      if (!relative || hasExtension.test(specifier) || !context.parentURL) throw error;
      const target = new URL(specifier, context.parentURL);
      const file = `${fileURLToPath(target)}.ts`;
      if (fs.existsSync(file)) {
        return { url: `${target.href}.ts`, shortCircuit: true };
      }
      throw error;
    }
  },
});