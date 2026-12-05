import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const platforms = [
  "Turkify windows/app",
  "turkify linux/app",
  "turkify mac/app",
  "turkify android/app",
  "turkify ios/app",
];
const desktopPlatforms = new Set([
  "Turkify windows/app",
  "turkify linux/app",
  "turkify mac/app",
]);

// These three messages describe the desktop share gateway only; mobile builds omit them.
const desktopOnlyShareServerKeys = new Set(["shareServerDesktopTitle", "shareServerDesktopDescription", "shareServerFirewallHint"]);

// Keys that only the removed Settings > Server card used.
const removedSettingsKeys = [
  "serverTitle", "serverDescription", "serverRunning", "serverStopped",
  "serverAddress", "serverUptime", "serverVersion", "serverStop",
  "serverStopTitle", "serverStopMessage", "serverStopConfirm", "serverCancel",
  "serverStopping", "serverUnreachable", "serverJustNow", "serverUptimeMinutes",
  "serverUptimeHours", "serverUptimeDays",
];

const shareServerKeys = [
  "shareServerTitle", "shareServerDescription", "shareServerOn", "shareServerOff",
  "shareServerStarting", "shareServerEnable", "shareServerDisable",
  "shareServerAddressLabel", "shareServerCopy", "shareServerCopied",
  "shareServerOfflineHint", "shareServerHint", "shareServerBatteryHint",
  "shareServerFailed", "shareServerSettingsFailed", "shareServerDesktopTitle",
  "shareServerDesktopDescription", "shareServerFirewallHint",
];

const commonServerTestSuites = ["server-status.spec.ts", "lan-guard.spec.ts", "lan-assets.spec.ts", "server-download-queue.spec.ts", "host-access.spec.ts", "agent6-server-bugs.spec.ts"];
const desktopServerTestSuites = ["lan-server.spec.ts", "share-gateway.spec.ts"];
const mobileServerTestSuites = ["lan-server.spec.mjs"];

const serverRouteContracts = [
  { file: "src/app/api/server/route.ts", literals: ["export async function GET", "buildServerStatus(", "Cache-Control"] },
  { file: "src/app/api/server/stop/route.ts", literals: ["export async function POST", "hostOnlyRejection(request)", "process.exit(0)", "stopping: true"] },
  { file: "src/app/api/server/pair/route.ts", literals: ["export async function GET", "TURKIFY_LAN_TOKEN", "tokensMatch(", "LAN_COOKIE", "status: 403"] },
];
const lanServerRouteContract = {
  file: "src/app/api/lan-server/route.ts",
  literals: ["export async function GET", "export async function POST", "shareGatewayStatus", "startShareGateway", "stopShareGateway", "hostOnlyRejection(request)", "enabled"],
};

const source = (platform, file) => readFileSync(path.join(workspaceRoot, platform, file), "utf8");
const exists = (platform, file) => existsSync(path.join(workspaceRoot, platform, file));

/** Inner lines of every `name: {` block (the Messages type, then tr/en/az objects), with tolerant indentation. */
function blockLines(text, name) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  const opener = new RegExp(`^\\s{2}${name}\\s*:\\s*\\{\\s*$`);
  for (let i = 0; i < lines.length; i += 1) {
    if (!opener.test(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s{2}\}[;,]?\s*$/.test(lines[end])) end += 1;
    assert.ok(end < lines.length, `${name} block at line ${i + 1} is not closed`);
    blocks.push(lines.slice(i + 1, end));
    i = end;
  }
  return blocks;
}

function blockKeys(lines) {
  return new Set(
    lines
      .map((line) => line.match(/^\s{2,8}([A-Za-z][A-Za-z0-9_]*)\s*:/)?.[1])
      .filter(Boolean),
  );
}

function assertContains(platform, file, text, literal) {
  assert.ok(text.includes(literal), `${platform}: ${file} no longer contains ${JSON.stringify(literal)}`);
}

test("ServerSettings card component and render are gone in every platform", () => {
  for (const platform of platforms) {
    assert.equal(
      exists(platform, "src/components/server-settings.tsx"),
      false,
      `${platform}: src/components/server-settings.tsx still exists`,
    );
    const app = source(platform, "src/components/turkify-app.tsx");
    assert.doesNotMatch(
      app,
      /from\s*["']\.\/server-settings["']/,
      `${platform}: turkify-app still imports server-settings`,
    );
    assert.doesNotMatch(
      app,
      /<ServerSettings(?:\s|\/|>)/,
      `${platform}: turkify-app still renders <ServerSettings>`,
    );
  }
});

test("ShareServerSettings, server routes, handlers and their test suites are preserved", () => {
  for (const platform of platforms) {
    const app = source(platform, "src/components/turkify-app.tsx");
    assert.match(
      app,
      /import\s*\{\s*ShareServerSettings\s*\}\s*from\s*["']\.\/share-server-settings["']\s*;?/,
      `${platform}: ShareServerSettings import missing`,
    );
    assert.match(app, /<ShareServerSettings(?:\s|\/|>)/, `${platform}: ShareServerSettings render missing`);

    assert.ok(exists(platform, "src/components/share-server-settings.tsx"), `${platform}: ShareServerSettings component missing`);
    assertContains(platform, "share-server-settings.tsx", source(platform, "src/components/share-server-settings.tsx"), "/api/lan-server");

    for (const contract of serverRouteContracts) {
      const text = source(platform, contract.file);
      for (const literal of contract.literals) assertContains(platform, contract.file, text, literal);
    }

    assertContains(platform, "src/lib/server-status.ts", source(platform, "src/lib/server-status.ts"), "buildServerStatus");
    assertContains(platform, "src/lib/lan-server.ts", source(platform, "src/lib/lan-server.ts"), "parseLanServerStatus");
    assertContains(platform, "src/lib/lan-server.ts", source(platform, "src/lib/lan-server.ts"), "lanServerBlocker");
    assertContains(platform, "src/proxy.ts", source(platform, "src/proxy.ts"), '"/api/lan-server"');

    if (desktopPlatforms.has(platform)) {
      const text = source(platform, lanServerRouteContract.file);
      for (const literal of lanServerRouteContract.literals) {
        assertContains(platform, lanServerRouteContract.file, text, literal);
      }
    } else if (platform === "turkify android/app") {
      const handler = source(platform, "android/app/src/main/java/com/cany38/turkify/TurkifyPlugin.java");
      assertContains(platform, "TurkifyPlugin.java", handler, 'route.equals("/api/lan-server") && method.equals("GET")');
      assertContains(platform, "TurkifyPlugin.java", handler, 'route.equals("/api/lan-server") && method.equals("POST")');
      assertContains(platform, "TurkifyPlugin.java", handler, "TurkifyLanServer.status(getContext())");
      assertContains(platform, "TurkifyPlugin.java", handler, "lanServer(call, body)");
    } else if (platform === "turkify ios/app") {
      const handler = source(platform, "ios/App/App/Turkify/TurkifyPlugin.swift");
      assertContains(platform, "TurkifyPlugin.swift", handler, 'case ("/api/lan-server", "GET")');
      assertContains(platform, "TurkifyPlugin.swift", handler, 'case ("/api/lan-server", "POST")');
    }

    const extraSuites = desktopPlatforms.has(platform) ? desktopServerTestSuites : mobileServerTestSuites;
    const suites = [...commonServerTestSuites, ...extraSuites];
    for (const suite of suites) {
      const full = path.join(workspaceRoot, platform, "tests", suite);
      assert.ok(existsSync(full), `${platform}: test suite ${suite} is missing`);
      assert.match(readFileSync(full, "utf8"), /\btest\s*\(/, `${platform}: test suite ${suite} is empty`);
    }
  }
});

test("card-only Settings translations are removed and every shareServer message survives", () => {
  const blockLabels = ["type", "tr", "en", "az"];
  for (const platform of platforms) {
    const i18n = source(platform, "src/lib/i18n.ts");
    const settings = blockLines(i18n, "settings");
    assert.equal(settings.length, 4, `${platform}: expected the settings type plus tr/en/az objects`);

    // iOS keeps serverCancel because device-settings.tsx still uses it.
    const retained = platform === "turkify ios/app" ? new Set(["serverCancel"]) : new Set();
    const requiredShareKeys = shareServerKeys.filter(
      (key) => desktopPlatforms.has(platform) || !desktopOnlyShareServerKeys.has(key),
    );

    for (const [index, block] of settings.entries()) {
      const label = `${platform} settings ${blockLabels[index]} block`;
      const keys = blockKeys(block);
      for (const key of removedSettingsKeys) {
        if (retained.has(key)) assert.ok(keys.has(key), `${label}: lost retained ${key}`);
        else assert.equal(keys.has(key), false, `${label}: still contains the card-only ${key}`);
      }
      for (const key of requiredShareKeys) assert.ok(keys.has(key), `${label}: lost shareServer key ${key}`);
      if (!desktopPlatforms.has(platform)) {
        for (const key of desktopOnlyShareServerKeys) {
          assert.equal(keys.has(key), false, `${label}: unexpectedly gained desktop-only ${key}`);
        }
      }
    }

    if (retained.has("serverCancel")) {
      assert.match(
        source(platform, "src/components/device-settings.tsx"),
        /t\.settings\.serverCancel/,
        `${platform}: serverCancel is retained but no longer used`,
      );
    }

    // serverUnreachable lives on under remixExport and must stay there.
    const remix = blockLines(i18n, "remixExport");
    assert.equal(remix.length, 4, `${platform}: expected the remixExport type plus tr/en/az objects`);
    for (const [index, block] of remix.entries()) {
      assert.ok(
        blockKeys(block).has("serverUnreachable"),
        `${platform}: remixExport ${blockLabels[index]} block lost serverUnreachable`,
      );
    }
    assert.match(
      source(platform, "src/hooks/use-remix-export.ts"),
      /t\.remixExport\.serverUnreachable/,
      `${platform}: use-remix-export no longer reads remixExport.serverUnreachable`,
    );
  }
});
