import assert from "node:assert/strict";
import test from "node:test";
import {
  assertStagingWorkflow,
  githubStagingSteps,
  stagingChildEnvironment,
  validateStagingInputs,
  verifyStagingHyperdrive,
} from "./staging-github-actions.mjs";

const MAIN_ONLY = /exact main/u;
const MISSING = /Missing staging GitHub/u;
const INVENTORY = /registered staging inventory/u;
const BRANCH = /staging (branch|migration URL)/u;
const HYPERDRIVE = /does not match/u;
const FORBIDDEN = /doppler|--apply|cloud\.mjs|"prod"|publish:/u;
const sha = "b".repeat(40);
const stagingId = "a".repeat(32);
const resources = {
  accountId: "staging-company",
  environments: {
    staging: {
      branchId: "branch-stg",
      host: "separate.pg.psdb.cloud",
      migrationRole: "migrate-stg",
      runtimeRole: "runtime-stg",
      hyperdriveId: stagingId,
      hyperdriveName: "openmeld-hyperdrive-stg",
    },
    production: { hyperdriveId: "b".repeat(32) },
  },
};
const env = {
  PATH: "/usr/bin",
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: "amplifthq/openmeld",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF:
    "amplifthq/openmeld/.github/workflows/staging-release.yml@refs/heads/main",
  GITHUB_SHA: sha,
  OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID: resources.accountId,
  OPENMELD_STAGING_CLOUDFLARE_API_TOKEN: "fake-staging-token",
  OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL:
    "postgresql://migrate-stg.branch-stg:fake@separate.pg.psdb.cloud:5432/postgres",
  OPENMELD_STAGING_BETTER_AUTH_OPENMELD_SECRET: "fake-auth",
  OPENMELD_STAGING_WEB_OPENMELD_SPACE_ACCESS_COOKIE_SECRET: "fake-web",
  OPENMELD_STAGING_CLOUDFLARE_OPENMELD_AI_GATEWAY_TOKEN: "fake-ai",
  CLOUDFLARE_API_TOKEN: "not-staging",
  DOPPLER_TOKEN: "not-staging",
};

test("requires manual dispatch from the exact trusted main source", () => {
  assert.doesNotThrow(() => assertStagingWorkflow(env, sha, ""));
  for (const changed of [
    { GITHUB_REF: "refs/heads/another" },
    { GITHUB_REPOSITORY: "fork/openmeld" },
    { GITHUB_EVENT_NAME: "pull_request_target" },
    {
      GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF.replace(
        "staging-release",
        "deploy"
      ),
    },
    { GITHUB_SHA: "a".repeat(40) },
  ]) {
    assert.throws(
      () => assertStagingWorkflow({ ...env, ...changed }, sha, ""),
      MAIN_ONLY
    );
  }
  assert.throws(
    () => assertStagingWorkflow(env, sha, "?? untracked"),
    MAIN_ONLY
  );
});

test("verify does not require deployment secrets; deploy fails closed without the registered credentials", () => {
  const {
    OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID,
    OPENMELD_STAGING_CLOUDFLARE_API_TOKEN,
  } = env;
  const readEnv = {
    OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID,
    OPENMELD_STAGING_CLOUDFLARE_API_TOKEN,
  };
  assert.doesNotThrow(() =>
    validateStagingInputs("verify", readEnv, resources)
  );
  assert.throws(
    () => validateStagingInputs("deploy", readEnv, resources),
    MISSING
  );
  assert.throws(
    () =>
      validateStagingInputs(
        "verify",
        { ...readEnv, OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID: "other" },
        resources
      ),
    INVENTORY
  );
  assert.doesNotThrow(() => validateStagingInputs("deploy", env, resources));
  const original = env.OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL;
  for (const wrong of [
    original.replace("branch-stg", "branch-prd"),
    original.replace("separate.pg", "production.pg"),
    original.replace(":5432", ":6432"),
    `${original}?host=elsewhere`,
    `${original}#fragment`,
    "invalid",
  ]) {
    assert.throws(
      () =>
        validateStagingInputs(
          "deploy",
          { ...env, OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL: wrong },
          resources
        ),
      BRANCH
    );
  }
});

test("passes only the secrets needed by each child, never ambient production credentials", () => {
  const worker = stagingChildEnvironment("web", env, resources);
  assert.deepEqual(worker, {
    PATH: "/usr/bin",
    CLOUDFLARE_ACCOUNT_ID: "staging-company",
    CLOUDFLARE_API_TOKEN: "fake-staging-token",
    WEB_OPENMELD_SPACE_ACCESS_COOKIE_SECRET: "fake-web",
  });
  assert.deepEqual(stagingChildEnvironment("db", env, resources), {
    PATH: "/usr/bin",
    POSTGRESQL_OPENMELD_MIGRATION_URL:
      env.OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL,
    POSTGRESQL_OPENMELD_RUNTIME_ROLE: "runtime-stg",
  });
  assert.throws(() => stagingChildEnvironment("production", env, resources));
});

test("requires the live Staging Hyperdrive to match the registered database", async () => {
  const target = resources.environments.staging;
  const result = {
    id: stagingId,
    name: target.hyperdriveName,
    caching: { disabled: true },
    origin: {
      host: target.host,
      port: 5432,
      database: "postgres",
      user: "runtime-stg.branch-stg",
    },
  };
  const request = (path) => {
    assert.equal(path, `/hyperdrive/configs/${stagingId}`);
    return result;
  };
  await verifyStagingHyperdrive({ request }, resources);
  await assert.rejects(
    verifyStagingHyperdrive(
      {
        request: () => ({
          ...result,
          origin: { ...result.origin, user: "runtime-prd.branch-prd" },
        }),
      },
      resources
    ),
    HYPERDRIVE
  );
});

test("keeps the staging order, verifies resources before mutations and never provisions or publishes production", () => {
  const steps = githubStagingSteps("deploy");
  assert.equal(steps[1].label, "Verify staging resources");
  assert.deepEqual(
    steps.filter((step) => step.mutates).map((step) => step.component),
    [
      "db",
      "db",
      "auth",
      "core",
      "gateway",
      "web",
      "remote-agent",
      "website",
      "docs",
    ]
  );
  assert.doesNotMatch(JSON.stringify(steps), FORBIDDEN);
  assert.equal(
    githubStagingSteps("verify").some((step) => step.mutates),
    false
  );
  assert.throws(() => githubStagingSteps("production"));
});
