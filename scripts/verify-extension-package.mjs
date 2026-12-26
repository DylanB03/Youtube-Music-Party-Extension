import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";

const ALLOWED_PERMISSIONS = new Set([
  "alarms",
  "contextMenus",
  "sidePanel",
  "storage",
]);
const FORBIDDEN_BACKGROUND_ORIGINS = [
  "http://localhost:8787",
  "http://127.0.0.1:8797",
];

const outputRoot = path.resolve("apps/extension/.output");
const outputDirectory = path.join(outputRoot, "chrome-mv3");
const [releaseEnvironment, extPkg, manifest, backgroundSource] = await Promise.all([
  readFile(path.resolve("apps/extension/.env.production"), "utf8"),
  readFile(path.resolve("apps/extension/package.json"), "utf8").then(JSON.parse),
  readFile(path.join(outputDirectory, "manifest.json"), "utf8").then(JSON.parse),
  readFile(path.join(outputDirectory, "background.js"), "utf8"),
]);
const configuredBackendUrl = releaseEnvironment
  .split(/\r?\n/)
  .find((line) => line.startsWith("WXT_PUBLIC_PARTY_API_BASE_URL="))
  ?.slice("WXT_PUBLIC_PARTY_API_BASE_URL=".length)
  .trim();
assertConfiguredBackend(configuredBackendUrl);
const configuredBackendOrigin = new URL(configuredBackendUrl).origin;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertConfiguredBackend(value) {
  if (!value?.startsWith("https://")) {
    throw new Error(".env.production must define an HTTPS backend URL.");
  }
}

assert(manifest.manifest_version === 3, "Release must use Manifest V3.");
assert(manifest.minimum_chrome_version === "116", "Release must require Chrome 116.");
assert(manifest.action?.default_icon, "Release must expose a toolbar action.");
assert(!manifest.permissions?.includes("tabs"), "Release must not request broad tabs access.");
const unexpectedPermissions = (manifest.permissions ?? []).filter(
  (permission) => !ALLOWED_PERMISSIONS.has(permission),
);
assert(
  unexpectedPermissions.length === 0,
  `Release requests unexpected permissions: ${unexpectedPermissions.join(", ")}.`,
);
assert(
  manifest.host_permissions?.includes("https://music.youtube.com/*"),
  "Release must be scoped to YouTube Music.",
);
assert(
  manifest.host_permissions?.some((origin) =>
    origin.startsWith(`${configuredBackendOrigin}/`),
  ),
  "Release must target the production HTTPS backend.",
);
assert(
  manifest.host_permissions?.every((origin) => origin.startsWith("https://")),
  "Release host permissions must all use HTTPS.",
);

assert(
  backgroundSource.includes(configuredBackendOrigin),
  `Compiled background.js must target production backend origin ${configuredBackendOrigin}.`,
);
for (const forbiddenOrigin of FORBIDDEN_BACKGROUND_ORIGINS) {
  assert(
    !backgroundSource.includes(forbiddenOrigin),
    `Compiled background.js must not include local backend origin ${forbiddenOrigin}.`,
  );
}

for (const size of [16, 32, 48, 128]) {
  const iconPath = manifest.icons?.[String(size)];
  assert(iconPath, `Release is missing its ${size}px icon declaration.`);
  await access(path.join(outputDirectory, iconPath));
}

const releaseZipPath = path.join(
  outputRoot,
  `${extPkg.name}-${extPkg.version}-chrome.zip`,
);
let verifiedZip = false;
try {
  const zipStat = await stat(releaseZipPath);
  assert(
    zipStat.isFile() && zipStat.size > 0,
    `Release archive ${releaseZipPath} must be a non-empty file.`,
  );
  verifiedZip = true;
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

console.log(
  verifiedZip
    ? "Verified production extension manifest, permissions, compiled backend origin, icons, and release archive."
    : "Verified production extension manifest, permissions, compiled backend origin, and icons.",
);
