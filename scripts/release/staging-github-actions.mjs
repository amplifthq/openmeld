#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildStagingDeployStepSpecs,
  buildStagingVerifyStepSpecs,
} from "./staging-release.mjs";
import {
  admitWebsiteDomainRelease,
  executeObservedDomainRelease,
  websiteDomainClient,
} from "./website-domain-migration.mjs";

const inventory = JSON.parse(
  readFileSync(
    new URL("../../tooling/postgresql/resources.json", import.meta.url),
    "utf8"
  )
);
const EXACT_SHA = /^[0-9a-f]{40}$/u;
const CLOUDFLARE_ID = /^[0-9a-f]{32}$/u;
const repository = "amplifthq/openmeld";
const workflowRef = `${repository}/.github/workflows/staging-release.yml@refs/heads/main`;
const ambientNames = [
  "PATH",
  "HOME",
  "TMPDIR",
  "RUNNER_TEMP",
  "CI",
  "PNPM_HOME",
  "LANG",
  "LC_ALL",
];
const componentCredentials = {
  release: [],
  auth: ["BETTER_AUTH_OPENMELD_SECRET"],
  core: [],
  gateway: [],
  web: ["WEB_OPENMELD_SPACE_ACCESS_COOKIE_SECRET"],
  "remote-agent": ["CLOUDFLARE_OPENMELD_AI_GATEWAY_TOKEN"],
  website: [],
  docs: [],
};
const prefix = "OPENMELD_STAGING_";

function requireValues(names, env) {
  const missing = names.filter((name) => !env[prefix + name]?.trim());
  if (missing.length) {
    throw new Error(
      `Missing staging GitHub credentials: ${missing.map((name) => prefix + name).join(", ")}`
    );
  }
}

export function validateStagingInputs(mode, env, resources = inventory) {
  const cloudNames = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
  const deployNames = [
    "POSTGRESQL_OPENMELD_MIGRATION_URL",
    ...Object.values(componentCredentials).flat(),
  ];
  requireValues(
    mode === "deploy" ? [...cloudNames, ...deployNames] : cloudNames,
    env
  );
  if (env.OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID !== resources.accountId) {
    throw new Error(
      "Cloudflare account does not match the registered staging inventory."
    );
  }
  if (mode === "deploy") {
    const destination = resources.environments.staging;
    let url;
    let user;
    try {
      url = new URL(env.OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL);
      user = decodeURIComponent(url.username);
    } catch {
      throw new Error("Malformed staging migration URL.");
    }
    if (
      !(
        destination.branchId &&
        destination.migrationRole &&
        destination.runtimeRole &&
        destination.host &&
        ["postgres:", "postgresql:"].includes(url.protocol)
      ) ||
      url.hostname !== destination.host ||
      url.port !== "5432" ||
      url.pathname !== "/postgres" ||
      url.search ||
      url.hash ||
      user !== `${destination.migrationRole}.${destination.branchId}` ||
      !url.password
    ) {
      throw new Error(
        "Migration credential does not match the registered staging branch."
      );
    }
  }
}

export async function verifyStagingHyperdrive(client, resources = inventory) {
  const target = resources.environments.staging;
  if (
    !CLOUDFLARE_ID.test(target.hyperdriveId) ||
    target.hyperdriveId === resources.environments.production.hyperdriveId ||
    !target.host ||
    !target.runtimeRole ||
    !target.branchId
  ) {
    throw new Error("Staging Hyperdrive is not separately registered.");
  }
  const actual = await client.request(
    `/hyperdrive/configs/${target.hyperdriveId}`
  );
  if (
    actual?.id !== target.hyperdriveId ||
    actual.name !== target.hyperdriveName ||
    actual.caching?.disabled !== true ||
    actual.origin?.host !== target.host ||
    actual.origin?.port !== 5432 ||
    actual.origin?.database !== "postgres" ||
    actual.origin?.user !== `${target.runtimeRole}.${target.branchId}`
  ) {
    throw new Error(
      "Live Hyperdrive does not match registered Staging PostgreSQL."
    );
  }
}

export function assertStagingWorkflow(env, sha, dirty) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY?.toLowerCase() !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF?.toLowerCase() !== workflowRef ||
    !EXACT_SHA.test(sha) ||
    env.GITHUB_SHA !== sha ||
    dirty
  ) {
    throw new Error(
      "Staging release requires a clean, exact main checkout in the OpenMeld Staging workflow."
    );
  }
}

export function stagingChildEnvironment(component, env, resources = inventory) {
  const child = Object.fromEntries(
    ambientNames.filter((name) => name in env).map((name) => [name, env[name]])
  );
  if (component === "db") {
    child.POSTGRESQL_OPENMELD_MIGRATION_URL =
      env.OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL;
    child.POSTGRESQL_OPENMELD_RUNTIME_ROLE =
      resources.environments.staging.runtimeRole;
  } else if (component) {
    if (!Object.hasOwn(componentCredentials, component)) {
      throw new Error("Unrecognized staging release component.");
    }
    for (const name of [
      "CLOUDFLARE_ACCOUNT_ID",
      "CLOUDFLARE_API_TOKEN",
      ...componentCredentials[component],
    ]) {
      child[name] = env[prefix + name];
    }
  }
  return child;
}

export function githubStagingSteps(mode) {
  if (!["plan", "verify", "deploy"].includes(mode)) {
    throw new Error("Use plan, verify, or deploy.");
  }
  const verify = mode === "verify";
  const steps = verify
    ? buildStagingVerifyStepSpecs()
    : buildStagingDeployStepSpecs();
  const prior = buildStagingVerifyStepSpecs().find(
    ({ label }) => label === "Verify staging resources"
  );
  return steps.flatMap((step) => {
    if (step.label === "Check staging secrets") {
      // Verify existing resources before any mutation; this lane never
      // provisions identities, creates resources, or adopts new domains.
      return verify ? [] : [unwrap(prior)];
    }
    if (
      [
        "Create staging prerequisites",
        "Create staging Worker identities",
      ].includes(step.label)
    ) {
      return [];
    }
    if (
      step.command === "node" &&
      step.args[0] === "tooling/postgresql/cloud.mjs"
    ) {
      const [, command, target] = step.args;
      if (
        target !== "staging" ||
        !["migrate", "grant-runtime"].includes(command)
      ) {
        throw new Error("Unexpected staging database action.");
      }
      return [
        {
          ...step,
          component: "db",
          args: ["tooling/postgresql/cli.mjs", command, "staging"],
        },
      ];
    }
    return [unwrap(step)];
  });
}

function unwrap(step) {
  if (step.command !== "node") {
    return step;
  }
  const [script, mode, component, separator, command, ...args] = step.args;
  if (
    script !== "scripts/dev/doppler-environment.mjs" ||
    mode !== "component:stg" ||
    separator !== "--" ||
    !Object.hasOwn(componentCredentials, component)
  ) {
    throw new Error("Unexpected staging release step.");
  }
  return { ...step, component, command, args };
}

async function run(mode, env = process.env) {
  const steps = githubStagingSteps(mode);
  if (mode === "plan") {
    for (const step of steps) {
      console.log(`${step.mutates ? "write" : "read"}: ${step.label}`);
    }
    return;
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const dirty = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=all"],
    { encoding: "utf8" }
  ).trim();
  assertStagingWorkflow(env, sha, dirty);
  validateStagingInputs(mode, env);
  const client = websiteDomainClient(stagingChildEnvironment("release", env));
  await verifyStagingHyperdrive(client);
  const execute = async () => {
    for (const step of steps) {
      console.log(`[staging] ${step.label}`);
      if (step.urls) {
        for (const url of step.urls) {
          const response = await fetch(url, {
            redirect: "error",
            signal: AbortSignal.timeout(20_000),
          });
          await response.body?.cancel();
          if (!response.ok) {
            throw new Error(
              `Staging health failed: ${url} (${response.status})`
            );
          }
        }
      } else {
        const result = spawnSync(step.command, step.args, {
          env: stagingChildEnvironment(step.component, env),
          stdio: "inherit",
        });
        if (result.status !== 0) {
          throw new Error(`${step.label} did not complete.`);
        }
      }
    }
  };
  if (mode === "deploy") {
    const domain = {
      environment: "stg",
      sourceSha: sha,
      scopes: ["auth", "core", "gateway", "web", "website"],
      client,
    };
    const admission = await admitWebsiteDomainRelease(domain);
    await executeObservedDomainRelease(domain, admission, execute);
  } else {
    await execute();
  }
  console.log(
    `Staging ${mode} completed for checkout ${sha}. Signed-in acceptance is separate.`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run(process.argv[2]).catch((error) => {
    console.error(`[staging] ${error.message}`);
    process.exitCode = 1;
  });
}
