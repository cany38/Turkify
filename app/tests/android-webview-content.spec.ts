import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test("Android content streams never use InputStream.available as a length", () => {
  const source = fs.readFileSync(
    path.join(
      process.cwd(),
      "android/app/src/main/java/com/cany38/turkify/TurkifyWebViewClient.java",
    ),
    "utf8",
  );
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");

  expect(code).not.toMatch(/\.available\s*\(/);
  expect(code).toContain("openAssetFileDescriptor");
  const unknownLength = code.slice(
    code.indexOf("if (totalLength <= 0)"),
    code.indexOf("if (rangeHeader"),
  );
  expect(unknownLength).toContain('200, "OK"');
  expect(unknownLength).not.toContain("Content-Length");
  expect(unknownLength).not.toContain("Content-Range");
});