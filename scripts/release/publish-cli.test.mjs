import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import {
  computeServiceBundleHash,
  resolveChangedLocalComponents,
  resolveTouchedLocalComponents,
} from "./local-components.mjs";
import {
  createPlatform as createReleasePlatform,
  LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
  planCliPublication,
  publishCli,
  releaseHistoryObjectKey,
  seedManifest,
} from "./publish-cli.mjs";
import { verifyReleaseReady } from "./verify-release-ready.mjs";

const SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);
const REFUSED_WITHOUT_SEED = /Seed it once/u;
const REFUSED_WITHOUT_HELPER = /Windows process helper/u;
const MISSING_SERVICE_POLICY = /OpenMeld Service changed/u;
const REQUIRED_FOR_EPOCH = /service\.updatePolicy must be required/u;
const OTHER_SOURCE = /already published from d{40}/u;
const MISSING_GIT_HEAD = /openmeld@0\.3\.265 gitHead is still missing/u;
const VERIFY_GIT_HEAD = /npm view openmeld@0\.3\.265 gitHead/u;
const RERUN = /rerun/u;
const WRONG_RECOVERY = /[Bb]ump|another|unknown commit/u;
const RELEASE_MISMATCH = /release manifest disagrees/iu;
const NPM_MISMATCH = /published npm.*binary channel/iu;
const NPM_NOT_VISIBLE = /npm.*not.*visible/iu;
const CHANNEL_MISSING = /without its matching binary channel/iu;
const HISTORY_READ_AUTH_FAILED = /Authentication failed/u;

test("only treats the exact Wrangler missing-key error as an absent object", () => {
  // Wrangler 4.147.0 emits this UserError for an object GET that returns null.
  // R2 also identifies NoSuchKey as code 10007.
  for (const stderr of [
    "[ERROR] The specified key does not exist.",
    "[ERROR] The specified key does not exist. [code: 10007]",
    'Command "wrangler" not found',
    "Bucket not found [code: 10006]",
    "Authentication failed [code: 10002]",
  ]) {
    const platform = createReleasePlatform({
      cwd: process.cwd(),
      env: {},
      bucket: "test-bucket",
      spawn: () => ({ status: 1, stderr, stdout: "" }),
    });
    if (stderr.startsWith("[ERROR] The specified key does not exist.")) {
      assert.equal(platform.readPublishedRelease(), null);
    } else {
      assert.throws(() => platform.readPublishedRelease(), {
        message: `Reading test-bucket/cli/local-components.json failed: ${stderr}`,
      });
    }
  }
});

test("hashes the actual published npm package and verifies its source", async () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "openmeld-npm-recovery-test-")
  );
  const pkg = path.join(directory, "package");
  try {
    mkdirSync(path.join(pkg, "dist/windows"), { recursive: true });
    writeFileSync(path.join(pkg, "README.md"), "test");
    writeFileSync(path.join(pkg, "dist/openmeld.js"), "cli");
    writeFileSync(
      path.join(pkg, "dist/windows/openmeld-windows-process.exe"),
      "original helper"
    );
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({
        name: "openmeld",
        version: "0.3.265",
        gitHead: SHA,
        bin: { openmeld: "dist/openmeld.js" },
        dependencies: {},
      })
    );
    const archive = path.join(directory, "original.tgz");
    execFileSync("tar", ["-czf", archive, "-C", directory, "package"]);
    const platform = createReleasePlatform({
      cwd: directory,
      env: process.env,
      bucket: "unused",
      spawn: (command, args, options) => {
        if (command === "npm") {
          copyFileSync(archive, path.join(args[3], "openmeld-0.3.265.tgz"));
          return { status: 0, stdout: "openmeld-0.3.265.tgz\n", stderr: "" };
        }
        return spawnSync(command, args, options);
      },
    });
    assert.deepEqual(
      await platform.readPublishedNpmServiceHashes({
        version: "0.3.265",
        releaseSha: SHA,
      }),
      {
        bundleHash: await computeServiceBundleHash({
          rootDir: path.join(pkg, "dist"),
        }),
        portableBundleHash: await computeServiceBundleHash({
          rootDir: path.join(pkg, "dist"),
          excludeWindows: true,
        }),
      }
    );
    await assert.rejects(
      platform.readPublishedNpmServiceHashes({
        version: "0.3.265",
        releaseSha: OTHER_SHA,
      }),
      { message: "The npm artifact gitHead does not match the release source." }
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Shape of the manifest Core reads (packages/schemas local-components.ts).
function publishedManifest() {
  return {
    schemaVersion: 1,
    updatedAt: "2026-10-16T16:25:15.531Z",
    components: {
      cli: {
        commandContractVersion: "command-v1",
        packageVersion: "0.3.264",
        updatePolicy: "available",
        reason: "Existing CLI commands remain wire-compatible.",
      },
      service: {
        bundleHash: "a".repeat(64),
        portableBundleHash: "b".repeat(64),
        bundleVersion: "0.3.264",
        runtimeContractEpoch: "epoch-v1",
        serviceContractVersion: "service-v1",
        updatePolicy: "required",
        reason: "Native account checks must run each minute.",
      },
      skills: {
        bundleHash: "e".repeat(64),
        skillContractVersion: "skills-v1",
        skillIds: ["openmeld-cli"],
        updatePolicy: "available",
        reason: "Guidance clarifies existing command prefixes.",
      },
    },
  };
}

function facts(overrides = {}) {
  const published = publishedManifest().components;
  return {
    cli: { commandContractVersion: "command-v1", packageVersion: "0.3.265" },
    cliRequiredFloor: "0.3.200",
    hasWindowsProcessHelper: true,
    service: {
      bundleHash: published.service.bundleHash,
      portableBundleHash: published.service.portableBundleHash,
      bundleVersion: "0.3.265",
      runtimeContractEpoch: "epoch-v1",
      serviceContractVersion: "service-v1",
    },
    serviceRequiredFloor: "0.3.264",
    skills: {
      bundleHash: published.skills.bundleHash,
      skillContractVersion: "skills-v1",
      skillIds: ["openmeld-cli"],
    },
    ...overrides,
  };
}

const CLI_POLICY = {
  updatePolicy: "available",
  reason: "Adds a diagnostics command without changing existing ones.",
};

test("keeps the published Service and Skills when their bytes did not change", () => {
  const { changed, manifest } = planCliPublication({
    facts: facts(),
    policy: { version: "0.3.265", cli: CLI_POLICY },
    published: publishedManifest(),
    now: "2026-10-18T00:00:00.000Z",
  });
  assert.deepEqual(changed, ["cli"]);
  assert.equal(manifest.components.cli.packageVersion, "0.3.265");
  assert.deepEqual(
    manifest.components.service,
    publishedManifest().components.service
  );
  assert.deepEqual(
    manifest.components.skills,
    publishedManifest().components.skills
  );
});

test("refuses a changed Service without an explicit decision", () => {
  const changedService = facts({
    service: { ...facts().service, bundleHash: "f".repeat(64) },
  });
  assert.throws(
    () =>
      planCliPublication({
        facts: changedService,
        policy: { version: "0.3.265", cli: CLI_POLICY },
        published: publishedManifest(),
      }),
    MISSING_SERVICE_POLICY
  );
  const { manifest } = planCliPublication({
    facts: changedService,
    policy: {
      version: "0.3.265",
      cli: CLI_POLICY,
      service: {
        updatePolicy: "available",
        reason: "Faster reconnect after sleep; old Services keep working.",
      },
    },
    published: publishedManifest(),
  });
  assert.equal(manifest.components.service.bundleVersion, "0.3.265");
  assert.equal(manifest.components.service.updatePolicy, "available");
});

test("requires a required Service policy when the runtime contract changes", () => {
  const nextEpoch = facts({
    service: {
      ...facts().service,
      bundleHash: "f".repeat(64),
      runtimeContractEpoch: "epoch-v2",
    },
  });
  assert.throws(
    () =>
      planCliPublication({
        facts: nextEpoch,
        policy: {
          version: "0.3.265",
          cli: CLI_POLICY,
          service: {
            updatePolicy: "available",
            reason: "New execution contract for Project work.",
          },
        },
        published: publishedManifest(),
      }),
    REQUIRED_FOR_EPOCH
  );
});

test("refuses before the manifest is seeded or without the Windows helper", () => {
  assert.throws(
    () =>
      planCliPublication({
        facts: facts(),
        policy: { version: "0.3.265", cli: CLI_POLICY },
        published: null,
      }),
    REFUSED_WITHOUT_SEED
  );
  assert.throws(
    () =>
      planCliPublication({
        facts: facts({ hasWindowsProcessHelper: false }),
        policy: { version: "0.3.265", cli: CLI_POLICY },
        published: publishedManifest(),
      }),
    REFUSED_WITHOUT_HELPER
  );
});

test("compares the portable Service hash when the Windows helper is absent", () => {
  const portable = facts({
    hasWindowsProcessHelper: false,
    service: { ...facts().service, bundleHash: "9".repeat(64) },
  });
  assert.deepEqual(
    resolveChangedLocalComponents({
      facts: portable,
      published: publishedManifest(),
    }),
    ["cli"]
  );
});

function createSource(version) {
  const root = mkdtempSync(path.join(tmpdir(), "publish-cli-"));
  mkdirSync(path.join(root, "clients/openmeld-cli"), { recursive: true });
  writeFileSync(
    path.join(root, "clients/openmeld-cli/package.json"),
    JSON.stringify({ version })
  );
  return root;
}

function commitSource(cwd) {
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=Release test",
    "-c",
    "user.email=release@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "test: release fixture"
  );
  return git("rev-parse", "HEAD");
}

function createPlatform(state) {
  const calls = [];
  return {
    calls,
    platform: {
      readNpmVersion: () => state.npm,
      readPublishedRelease: () => state.published,
      readChannel: () =>
        state.channel
          ? {
              version: state.channel,
              componentPolicy: state.channelPolicy ?? null,
            }
          : null,
      readPublishedNpmServiceHashes: async () => state.npmHashes,
      buildPackagedCli: () => calls.push("build"),
      uploadBinary: () => calls.push("binary"),
      publishNpm: () => {
        calls.push("npm");
        state.npm = { version: "0.3.265", gitHead: SHA };
      },
      ensureTag: ({ tag }) => calls.push(`tag:${tag}`),
      writeRelease: (manifest) => {
        calls.push("manifest");
        state.published = manifest;
      },
      sleep: async () => undefined,
    },
  };
}

test("resumes at the same SHA without republishing and refuses a version from another commit", async () => {
  const cwd = createSource("0.3.265");
  const releaseSha = commitSource(cwd);
  try {
    const finished = createPlatform({
      npm: { version: "0.3.265", gitHead: releaseSha },
      channel: "0.3.265",
      channelPolicy: {
        cli: {
          ...publishedManifest().components.cli,
          packageVersion: "0.3.265",
        },
        service: publishedManifest().components.service,
      },
      npmHashes: {
        bundleHash: facts().service.bundleHash,
        portableBundleHash: facts().service.portableBundleHash,
      },
      published: {
        ...publishedManifest(),
        components: {
          ...publishedManifest().components,
          cli: {
            ...publishedManifest().components.cli,
            packageVersion: "0.3.265",
          },
        },
      },
    });
    assert.equal(
      (
        await publishCli({
          releaseSha,
          cwd,
          dryRun: true,
          platform: finished.platform,
        })
      ).status,
      "current"
    );
    assert.deepEqual(finished.calls, []);
    const tags = new Map();
    finished.platform.ensureTag = ({ tag, sha }) => tags.set(tag, sha);
    const input = { releaseSha, cwd, platform: finished.platform };
    assert.equal((await publishCli(input)).status, "current");
    assert.equal(tags.get("v0.3.265"), releaseSha);
    assert.equal((await publishCli(input)).status, "current");
    assert.equal(tags.size, 1);
    assert.deepEqual(finished.calls, []);
    finished.platform.readChannel = () => ({
      version: "0.3.265",
      componentPolicy: {
        cli: {
          ...publishedManifest().components.cli,
          packageVersion: "0.3.265",
        },
        service: {
          ...publishedManifest().components.service,
          bundleHash: "9".repeat(64),
        },
      },
    });
    await assert.rejects(publishCli(input), RELEASE_MISMATCH);

    const foreign = createPlatform({
      npm: { version: "0.3.265", gitHead: OTHER_SHA },
      published: publishedManifest(),
    });
    await assert.rejects(
      publishCli({
        releaseSha: SHA,
        cwd,
        dryRun: true,
        platform: foreign.platform,
      }),
      OTHER_SOURCE
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("resumes from published bytes instead of a newly rebuilt Windows helper", async () => {
  const cwd = createSource("0.3.265");
  const releaseSha = commitSource(cwd);
  const originalService = { ...facts().service, bundleHash: "f".repeat(64) };
  const state = {
    npm: { version: "0.3.265", gitHead: releaseSha },
    published: publishedManifest(),
    channel: "0.3.265",
    channelPolicy: {
      cli: { ...facts().cli, ...CLI_POLICY },
      service: { ...originalService, ...CLI_POLICY },
    },
    npmHashes: {
      bundleHash: originalService.bundleHash,
      portableBundleHash: originalService.portableBundleHash,
    },
  };
  const { platform } = createPlatform(state);
  const input = {
    cwd,
    releaseSha,
    platform,
    collectFacts: async () =>
      facts({ service: { ...originalService, bundleHash: "9".repeat(64) } }),
    readPolicy: async () => ({
      version: "0.3.265",
      cli: CLI_POLICY,
      service: CLI_POLICY,
    }),
  };
  try {
    assert.equal((await publishCli(input)).status, "published");
    assert.equal(
      state.published.components.service.bundleHash,
      originalService.bundleHash
    );
    state.published = publishedManifest();
    state.npmHashes.bundleHash = "8".repeat(64);
    await assert.rejects(publishCli(input), NPM_MISMATCH);
    assert.equal(state.published.components.cli.packageVersion, "0.3.264");
    state.npm = null;
    await assert.rejects(publishCli(input), NPM_NOT_VISIBLE);
    state.npm = { version: "0.3.265", gitHead: releaseSha };
    state.channel = "0.3.264";
    await assert.rejects(publishCli(input), CHANNEL_MISSING);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("detects touched components from pull request paths", () => {
  assert.deepEqual(
    resolveTouchedLocalComponents([
      "clients/openmeld-cli/skills/openmeld-cli/SKILL.md",
    ]),
    ["cli", "skills"]
  );
  assert.deepEqual(
    resolveTouchedLocalComponents(["runtime/local-service/src/index.ts"]),
    ["cli", "service"]
  );
  assert.deepEqual(
    resolveTouchedLocalComponents(["clients/web/src/routes/login.tsx"]),
    []
  );
});

test("waits for missing npm gitHead and lets a timed-out release resume", async () => {
  const cwd = createSource("0.3.265");
  const releaseSha = commitSource(cwd);
  mock.timers.enable({ apis: ["Date"], now: 0 });
  const state = {
    npm: { version: "0.3.265", gitHead: null },
    published: publishedManifest(),
    channel: "0.3.265",
    channelPolicy: {
      cli: { ...facts().cli, ...CLI_POLICY },
      service: publishedManifest().components.service,
    },
    npmHashes: {
      bundleHash: facts().service.bundleHash,
      portableBundleHash: facts().service.portableBundleHash,
    },
  };
  const { platform, calls } = createPlatform(state);
  const input = {
    cwd,
    releaseSha,
    platform,
    collectFacts: async () => facts(),
    readPolicy: async () => ({ version: "0.3.265", cli: CLI_POLICY }),
  };
  platform.sleep = (ms) => mock.timers.tick(ms);
  try {
    await assert.rejects(publishCli(input), (error) => {
      assert.match(error.message, MISSING_GIT_HEAD);
      assert.match(error.message, VERIFY_GIT_HEAD);
      assert.match(error.message, RERUN);
      assert.doesNotMatch(error.message, WRONG_RECOVERY);
      return true;
    });
    assert.deepEqual(calls, []);
    platform.sleep = () => {
      state.npm.gitHead = releaseSha;
    };
    assert.equal((await publishCli(input)).status, "published");
    assert.deepEqual(calls, ["build", "tag:v0.3.265", "manifest"]);
    assert.equal(state.published.components.cli.packageVersion, "0.3.265");
    state.npm.gitHead = null;
    platform.sleep = () => {
      state.npm.gitHead = OTHER_SHA;
    };
    await assert.rejects(publishCli(input), OTHER_SOURCE);
  } finally {
    mock.timers.reset();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("does not publish npm, a tag, or a release manifest before the binary succeeds", async () => {
  const cwd = createSource("0.3.265");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  try {
    git("init", "--quiet");
    git("add", ".");
    git(
      "-c",
      "user.name=Release test",
      "-c",
      "user.email=release@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "test: release fixture"
    );
    const releaseSha = git("rev-parse", "HEAD");
    const { platform, calls } = createPlatform({
      npm: null,
      published: publishedManifest(),
    });
    let rejectBinary;
    let started;
    const binaryStarted = new Promise((resolve) => {
      started = resolve;
    });
    platform.uploadBinary = () => {
      calls.push("binary");
      started();
      return new Promise((_resolve, reject) => {
        rejectBinary = reject;
      });
    };
    const publication = publishCli({
      cwd,
      releaseSha,
      platform,
      collectFacts: async () => facts(),
      readPolicy: async () => ({ version: "0.3.265", cli: CLI_POLICY }),
    });
    const rejected = assert.rejects(publication, {
      message: "binary upload failed",
    });
    await binaryStarted;
    assert.deepEqual(calls, ["build", "binary"]);
    rejectBinary(new Error("binary upload failed"));
    await rejected;
    assert.deepEqual(calls, ["build", "binary"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function manifestForVersion(version, updatedAt = "2026-10-18T00:00:00.000Z") {
  return {
    ...publishedManifest(),
    updatedAt,
    components: {
      ...publishedManifest().components,
      cli: {
        ...publishedManifest().components.cli,
        packageVersion: version,
      },
    },
  };
}

function objectKeyFromWranglerArgs(args, wranglerIndex) {
  return args[wranglerIndex + 4].split("/").slice(1).join("/");
}

function createR2MemoryPlatform(initialObjects = new Map()) {
  const objects = new Map(initialObjects);
  const puts = [];
  const handleGet = (args, wranglerIndex) => {
    const key = objectKeyFromWranglerArgs(args, wranglerIndex);
    const file = args[args.indexOf("--file") + 1];
    if (!objects.has(key)) {
      return {
        status: 1,
        stdout: "",
        stderr: "[ERROR] The specified key does not exist.",
      };
    }
    writeFileSync(file, objects.get(key));
    return { status: 0, stdout: "", stderr: "" };
  };
  const handlePut = (args, wranglerIndex) => {
    const key = objectKeyFromWranglerArgs(args, wranglerIndex);
    const file = args[args.indexOf("--file") + 1];
    const force = args.includes("--force");
    puts.push({ key, force });
    if (objects.has(key) && !force) {
      return { status: 1, stdout: "", stderr: "Object already exists" };
    }
    objects.set(key, readFileSync(file, "utf8"));
    return { status: 0, stdout: "", stderr: "" };
  };
  const spawn = (command, args) => {
    if (command !== "pnpm") {
      return { status: 0, stdout: "", stderr: "" };
    }
    const wranglerIndex = args.indexOf("wrangler");
    if (wranglerIndex === -1) {
      return { status: 0, stdout: "", stderr: "" };
    }
    if (
      args[wranglerIndex + 1] === "r2" &&
      args[wranglerIndex + 2] === "object"
    ) {
      return args[wranglerIndex + 3] === "get"
        ? handleGet(args, wranglerIndex)
        : handlePut(args, wranglerIndex);
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    objects,
    puts,
    platform: createReleasePlatform({
      cwd: process.cwd(),
      env: {},
      bucket: "test-bucket",
      spawn,
    }),
  };
}

test("writeRelease keeps per-version history immutable after first publication", () => {
  const version = "0.3.265";
  const historyKey = releaseHistoryObjectKey(version);
  const first = manifestForVersion(version, "2026-10-18T00:00:00.000Z");
  const { platform, puts, objects } = createR2MemoryPlatform();
  platform.writeRelease(first);
  assert.deepEqual(
    puts.map(({ key }) => key),
    [historyKey, LOCAL_COMPONENTS_RELEASE_OBJECT_KEY]
  );
  assert.equal(objects.get(historyKey), `${JSON.stringify(first, null, 2)}\n`);
  const archived = objects.get(historyKey);
  const rerun = manifestForVersion(version, "2026-10-18T01:00:00.000Z");
  platform.writeRelease(rerun);
  assert.equal(objects.get(historyKey), archived);
  assert.equal(
    objects.get(LOCAL_COMPONENTS_RELEASE_OBJECT_KEY),
    `${JSON.stringify(rerun, null, 2)}\n`
  );
  assert.deepEqual(
    puts.map(({ key }) => key),
    [
      historyKey,
      LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
      LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
    ]
  );
});

test("writeRelease skips a byte-identical history rewrite on rerun", () => {
  const version = "0.3.265";
  const historyKey = releaseHistoryObjectKey(version);
  const manifest = manifestForVersion(version);
  const { platform, puts } = createR2MemoryPlatform();
  platform.writeRelease(manifest);
  platform.writeRelease(manifest);
  assert.deepEqual(
    puts.map(({ key }) => key),
    [
      historyKey,
      LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
      LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
    ]
  );
  assert.equal(puts[0].force, false);
});

test("writeRelease refuses a conflicting per-version history object", () => {
  const version = "0.3.265";
  const historyKey = releaseHistoryObjectKey(version);
  const existing = manifestForVersion(version, "2026-10-18T00:00:00.000Z");
  const current = manifestForVersion("0.3.264");
  const { platform, objects, puts } = createR2MemoryPlatform(
    new Map([
      [historyKey, `${JSON.stringify(existing, null, 2)}\n`],
      [
        LOCAL_COMPONENTS_RELEASE_OBJECT_KEY,
        `${JSON.stringify(current, null, 2)}\n`,
      ],
    ])
  );
  const conflicting = manifestForVersion(version, "2026-10-18T01:00:00.000Z");
  assert.throws(
    () => platform.writeRelease(conflicting),
    new RegExp(
      `${historyKey.replaceAll("/", "\\/")} already records a different publication`
    )
  );
  assert.equal(
    objects.get(LOCAL_COMPONENTS_RELEASE_OBJECT_KEY),
    `${JSON.stringify(current, null, 2)}\n`
  );
  assert.deepEqual(puts, []);
});

test("writeRelease surfaces history read failures before changing the current manifest", () => {
  const version = "0.3.265";
  const historyKey = releaseHistoryObjectKey(version);
  let getCalls = 0;
  const spawn = (command, args) => {
    if (command === "pnpm" && args.includes("object") && args.includes("get")) {
      getCalls += 1;
      const key = args[args.indexOf("get") + 1];
      if (key.endsWith(historyKey)) {
        return {
          status: 1,
          stdout: "",
          stderr: "Authentication failed [code: 10002]",
        };
      }
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const platform = createReleasePlatform({
    cwd: process.cwd(),
    env: {},
    bucket: "test-bucket",
    spawn,
  });
  const manifest = manifestForVersion(version);
  assert.throws(
    () => platform.writeRelease(manifest),
    HISTORY_READ_AUTH_FAILED
  );
  assert.equal(getCalls, 1);
});

test("seedManifest writes the per-version history copy when seeding recovery", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "seed-manifest-"));
  const manifest = manifestForVersion("0.3.264");
  const manifestPath = path.join(directory, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const { platform, objects, puts } = createR2MemoryPlatform();
  try {
    const seeded = seedManifest({
      from: manifestPath,
      platform,
    });
    assert.deepEqual(seeded, manifest);
    assert.deepEqual(
      JSON.parse(objects.get(releaseHistoryObjectKey("0.3.264"))),
      manifest
    );
    assert.deepEqual(
      JSON.parse(objects.get(LOCAL_COMPONENTS_RELEASE_OBJECT_KEY)),
      manifest
    );
    assert.deepEqual(
      puts.map(({ key }) => key),
      [releaseHistoryObjectKey("0.3.264"), LOCAL_COMPONENTS_RELEASE_OBJECT_KEY]
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("defers the decision when a pull request changes components without a version bump", async () => {
  const written = [];
  const skipped = await verifyReleaseReady({
    options: { base: "base", force: false },
    resolveChangedPaths: () => ["clients/web/src/a.tsx"],
    write: (text) => written.push(text),
  });
  assert.equal(skipped.status, "skipped");
  let built = false;
  const deferred = await verifyReleaseReady({
    options: { base: "base", force: false },
    repoRoot: process.cwd(),
    resolveChangedPaths: () => [
      "clients/openmeld-cli/skills/openmeld-cli/SKILL.md",
    ],
    buildPackagedCli: () => {
      built = true;
    },
    readNpmVersion: () => ({ version: "0.3.264", gitHead: SHA }),
    write: (text) => written.push(text),
  });
  assert.equal(built, true);
  assert.equal(deferred.status, "deferred");
});
