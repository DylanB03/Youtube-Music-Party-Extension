import { readFile } from "node:fs/promises";

const releaseTag = process.argv[2] ?? process.env.GITHUB_REF_NAME;

if (!releaseTag) {
  throw new Error(
    "Pass a release tag (for example, v0.1.12) or set GITHUB_REF_NAME.",
  );
}

const [
  rootPackage,
  extensionPackage,
  backendPackage,
  sharedPackage,
  packageLock,
] = await Promise.all([
  readJson("package.json"),
  readJson("apps/extension/package.json"),
  readJson("apps/backend/package.json"),
  readJson("packages/shared/package.json"),
  readJson("package-lock.json"),
]);

const expectedVersion = extensionPackage.version;
if (typeof expectedVersion !== "string" || expectedVersion.length === 0) {
  throw new Error("apps/extension/package.json must define a version.");
}

const expectedTag = `v${expectedVersion}`;

if (releaseTag !== expectedTag) {
  throw new Error(
    `Release tag ${releaseTag} does not match extension version ${expectedVersion}; expected ${expectedTag}.`,
  );
}

const versionRecords = [
  ["package.json", rootPackage.version],
  ["apps/extension/package.json", extensionPackage.version],
  ["apps/backend/package.json", backendPackage.version],
  ["packages/shared/package.json", sharedPackage.version],
  ["package-lock.json version", packageLock.version],
  ['package-lock.json packages[""]', packageLock.packages?.[""]?.version],
  [
    'package-lock.json packages["apps/extension"]',
    packageLock.packages?.["apps/extension"]?.version,
  ],
  [
    'package-lock.json packages["apps/backend"]',
    packageLock.packages?.["apps/backend"]?.version,
  ],
  [
    'package-lock.json packages["packages/shared"]',
    packageLock.packages?.["packages/shared"]?.version,
  ],
];

const mismatches = versionRecords.filter(
  ([, actualVersion]) => actualVersion !== expectedVersion,
);
if (mismatches.length > 0) {
  const details = mismatches
    .map(
      ([label, actualVersion]) =>
        `  - ${label}: ${actualVersion ?? "<missing>"} (expected ${expectedVersion})`,
    )
    .join("\n");
  throw new Error(
    `Workspace and lockfile versions do not match release tag ${releaseTag}:\n${details}`,
  );
}

console.log(
  `Verified release tag ${releaseTag} for TogetherTune ${expectedVersion} across all manifests and package-lock.json.`,
);

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}
