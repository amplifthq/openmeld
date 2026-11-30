# Internal Staging Environment

## Agent Context

- Purpose: Define the reusable OpenMeld staging environment, its isolation
  boundary, and the commands that deploy and verify it.
- Read this when: You need to deploy or diagnose staging, test a cross-service
  change before production, or add a staging Cloudflare resource or secret.
- Update this when: Staging components, resource names, Doppler ownership,
  deploy ordering, public entry points, or verification commands change.
- Do not use this for: Production release authority, production data, local
  worktree development, or a feature-specific smoke script.
- Source of truth: This file owns the operator workflow and isolation contract
  for OpenMeld internal staging. Worker bindings remain owned by each
  `wrangler.jsonc`; Doppler allowlists live in
  `scripts/dev/doppler-environment.mjs`.

## What Staging Provides

Staging uses the existing Amplift `openmeld-postgresql-stg` PostgreSQL 18
database and its cache-disabled Hyperdrive. Auth and Core have one relational
binding, `OPENMELD_POSTGRESQL`, separate from production. The full guarded
deployment applies the same PostgreSQL migration history as production, grants
the staging runtime role, then deploys the product Workers.

The old `openmeld-db-stg` D1 database remains available for historical test-data
inspection. It is not a live binding or fallback. Existing D1 accounts and Spaces
are not copied automatically: use independent staging test identities. Preserve
the old D1, R2 and Durable Object data; this update does not authorize deletion.
The foundation probe is a temporary diagnostic, not the staging product.

For a CLI-only update smoke, `pnpm staging:cli:publish -- --retain-service`
keeps the currently published staging Service selection (or the current staging
CLI artifact for a coupled baseline). The selected artifact is embedded in the
new binary and published in the same manifest. Publish a current-code baseline
first; historical carriers do not prove the new maintenance behavior. Deploy
the Web manifest reader before this smoke so it preserves the Service selection.
Verify the Service process identity and connection remain unchanged across the
CLI upgrade; the ordinary coupled-update smoke does not prove this behavior.

Staging is a persistent, internal OpenMeld environment. It runs the same six
internal deployables as production:

- Web
- Website
- Auth
- Gateway
- Core
- Remote Agent

It has separate PostgreSQL, Hyperdrive, Cloudflare Workers, KV, R2 buckets, Queues, Durable Object
namespaces, and container identity. Its public entry points are:

- `https://staging.openmeld.ai`
- `https://app.staging.openmeld.ai`
- `https://auth.staging.openmeld.ai`
- `https://gateway.staging.openmeld.ai`

Staging never reads or copies production user data. It does not share
production D1, KV, R2, Queues, Worker identities, Durable Object namespaces, or
runtime containers. A staging deploy must not publish the production CLI,
change a production Worker, or touch `~/.openmeld`.

Staging Auth uses `AUTH_COOKIE_PREFIX=openmeld-staging`. Production keeps its
existing Better Auth cookie names. Domain scoping alone cannot isolate staging
from cookies inherited from `.openmeld.ai`; distinct names prevent a production
session from masking the staging session. Existing staging browser users sign
in once after this prefix change. Do not delete production cookies or migrate
session rows. Bearer-token CLI sessions are unchanged.

Remote Agent model traffic is the narrow exception to resource isolation.
Staging uses the operator-managed `openmeld-remote-agent-prod` AI Gateway and
its `openrouter` Provider Key because Provider Keys are gateway-scoped and the
Organization has one OpenRouter key. Requests still carry the Staging Worker
environment and Organization metadata. The Remote Agent Worker, conversation
state, containers, and every OpenMeld-owned data store remain staging-only.

The first staging baseline intentionally omits peripheral parity. Slack, Lark,
Feishu, OpenConnector administration, production OAuth clients, billing, and
production email delivery are not required for the internal chain to be
deployable. Magic-link authentication is the initial human sign-in path.
Enable an omitted integration only when a concrete staging test needs it and a
separate staging credential exists.

### Staging Apps Backend

Slack acceptance uses the dedicated OpenMeld Staging Slack app, with HTTP events
at `https://gateway.staging.openmeld.ai/slack/events` and OAuth redirect
`https://gateway.staging.openmeld.ai/slack/oauth/callback`. Disable Socket Mode
for this HTTP receiver. Store its OAuth client ID, client secret, and signing
secret in Gateway's staging Doppler config, and a separate 32-byte base64 token
encryption key in Core's staging config. Never rotate an existing encryption
key as part of routine deployment.

Sync these opt-in credentials through each component's scoped staging Doppler
environment using `pnpm --filter @openmeld/gateway sync:secrets:slack:stg` and
`pnpm --filter @openmeld/core sync:secrets:slack:stg`. The baseline deploy remains
usable without Slack credentials. Complete the normal Web Slack connection
flow and restrict acceptance messages to the authorized test scope; creating
the Slack app alone does not establish an OpenMeld Organization connection.

OpenConnector has a separate opt-in deployment for Apps acceptance:
`https://connectors.staging.openmeld.ai`. Its Worker, D1 database and transit
file bucket are `openmeld-open-connector-stg`,
`openmeld-open-connector-db-stg` and
`openmeld-open-connector-transit-files-stg`. The checked-in configuration is
`config/openconnector/wrangler.staging.jsonc`. The action policy matches the
reviewed production policy, including read-only Google actions and blocked
generic proxies. Staging credentials never come from production.

From a clean OpenMeld checkout and a separate clean OpenConnector checkout:

```bash
pnpm deploy:openconnector:staging -- --source <checkout> --source-sha <full-sha>
```

The guarded entry point obtains only the release and OpenConnector `stg`
credentials, verifies the environment contract, provisions missing staging
resources, builds the exact external source, applies only its staging D1
migrations, deploys with secrets over stdin, and checks its public health.
The five canonical deployment secrets are owned by
`openmeld-open-connector/stg`; Gateway owns its administration- and catalog
runtime-token copies and
Remote Agent owns its runtime-token copy. OAuth clients must use
`https://connectors.staging.openmeld.ai/oauth/callback` and independent staging
credentials. Provider authorization and real App actions remain separate
acceptance checks; a successful health response proves neither.

Gateway and Remote Agent point to that staging endpoint in their checked-in
configuration. Install the private GitHub App `openmeld-staging-flue2` only
on the authorized test repositories. After preparing each component's token
copy, sync it without exposing other components' credentials:

```bash
node scripts/dev/doppler-environment.mjs component:stg gateway -- pnpm --filter @openmeld/gateway sync:secrets:connectors:stg
node scripts/dev/doppler-environment.mjs component:stg remote-agent -- pnpm --filter @openmeld/remote-agent sync:secrets:connectors:stg
```

The optional inventory is included with
`provision-openmeld-resources.mjs --environment staging --include-open-connector`.
It does not make unfinished provider setup a prerequisite for baseline or
Remote Agent-only staging verification.

## Operate Staging

Use one guarded entry point from the repository root:

```bash
pnpm staging:plan
pnpm env:doctor:stg
pnpm staging:deploy
pnpm staging:deploy -- --scope web
pnpm staging:deploy -- --scope website
pnpm staging:deploy -- --scope docs
pnpm staging:deploy -- --scope auth
pnpm staging:deploy -- --scope remote-agent
pnpm staging:deploy -- --scope remote-agent --containers-rollout=none
pnpm staging:verify
pnpm staging:cli:plan
pnpm staging:cli:publish
pnpm staging:cli:verify
pnpm staging:smoke:computer -- plan
```

- `staging:plan` prints the exact order and changes nothing.
- `env:doctor:stg` checks Doppler access and required names without printing
  values or changing Cloudflare.
- `staging:deploy` requires a clean worktree, creates only missing staging
  prerequisites, applies staging PostgreSQL migrations and runtime grants, deploys the seven Workers, and
  verifies resources and public entry points.
  The Worker order is Auth, Core, Gateway, Web, Remote Agent, then Website so stream
  readers understand new activity fields before the runtime emits them. Docs
  follows Website and owns no App receiver dependency.
- `staging:deploy -- --scope web`, `--scope website`, `--scope docs`, `--scope auth`, and `--scope remote-agent` deploy one
  non-database Worker after verifying the existing Staging resources. Use these
  narrow paths for component-only changes so an unrelated Worker cannot block
  or enlarge the deploy. Database-backed component changes still use the full
  deployment. The Auth-only path is for compatible Auth changes with no pending
  database requirement; it does not apply migrations.

The full staging deployment can replace the old domain layout in one internal
maintenance window. It checks existing domain ownership first, then verifies
the App and Website hosts after deployment. Existing sessions need not survive
this full refresh. Production and scoped staging releases retain the staged
domain migration checks.

For a continuity-preserving website/App split, use the domain guard with staging-only
names. Run `staging:deploy -- --domain-phase prepare --domain-evidence <file>`,
then scoped Auth, real App browser checks, scoped Website, and the remaining
scopes as described in [Production Release](production-release.md#websiteapp-origin-migration).
Pass the same `--domain-evidence <file>` on those stages. Use
`--domain-phase rollback` to restore the recorded Web version and root owner.
The evidence fixes the environment to `stg`; no production binding is changed.
Staging domain work reuses the existing Auth/Web/Website leases and intentionally
serializes against production domain work rather than introducing another lock.
- `staging:verify` is read-only. It verifies the checked-in environment
  contract, Doppler readiness, Cloudflare resource inventory, and public
  staging entry points.
- For Worker-only changes with an already deployed, compatible Computer image,
  pass `--containers-rollout=none` to the full or Remote Agent scoped deploy.
  The guarded entry point still syncs staging secrets and verifies resources;
  Wrangler updates Worker code while retaining existing container images and
  instances. This avoids requiring local Docker. Do not use this option for
  first deployment or changed container images/configuration. The default
  deployment continues to deploy containers. See Cloudflare's
  [container rollout modes](https://developers.cloudflare.com/containers/configuration/rollouts/).
- `staging:cli:plan` shows the exact source, isolated prerelease version,
  bucket, and manifest without changing anything.
- `staging:cli:publish` builds, signs, notarizes, and uploads a binary only to
  the staging R2 bucket. It uses a staging prerelease version so update tests do
  not wait for or publish a production version.
- `staging:cli:verify` reads the public staging manifest and rejects any
  Production artifact URL or non-staging version.
- `staging:smoke:computer -- plan` shows the repeatable Computer update smoke
  without changing local or Staging state.

Do not replace this workflow with raw `wrangler deploy`, Dashboard edits, or a
Production release command. A clean worktree makes the exact deployed commit
recoverable. If `origin/main` changes before deployment, resolve that change
and rerun the same gate from the final commit.

The Staging Computer uses the `canary` OS-service identity and
`~/.openmeld-canary`; its Setup and Service preserve
`https://staging.openmeld.ai/cli/manifest.json` as the only update source. This
keeps launchd registration and local state separate from the published
`openmeld` lane. Never point this lane at the Production manifest.

## Run The Computer Update Smoke

The Computer smoke is the reusable regression check for the highest-risk local
update path. Sign in to `https://app.staging.openmeld.ai` with a magic link and copy
a fresh Computer Setup command. Save that single command in a private file
outside the repository, then run:

```bash
chmod 600 /tmp/openmeld-staging-setup.txt
pnpm staging:smoke:computer -- run --setup-command-file /tmp/openmeld-staging-setup.txt
```

The runner accepts only the official Staging Canary binary Setup URL. It never
executes the copied line as arbitrary shell, never prints its one-time tokens,
and rejects Production, lookalike hosts, npm distribution, extra flags, and
shell suffixes. It temporarily preserves an existing `~/.openmeld-canary` only
when both Canary launchd labels are free, then restores that exact directory
after the run. The temporary smoke home uses private file token storage so the
packaged CLI and the source API helper share one disposable Staging credential;
the runner deletes that home before restoring the previous Canary state.
After the local process starts, the runner reads the validated local Service
contract and waits for Core's projection of that device and lane to observe
the connection. Checks, maintenance, updates, and cleanup target this isolated
installation, never the account's previously selected Computer.

One run verifies the focused update safety contracts, connects a temporary
Canary Computer, publishes a newer prerelease only to the Staging CLI channel,
advances the existing hourly OS maintenance tick after startup settles, waits
for that worker to discover and start the automatic update, sends a manual Update through the same
authenticated explicit-Computer API used by Web, and requires both requests to
return one operation ID. It then verifies the managed CLI, restarted Service,
and Staging Core all report the new version. Success output is a short list of
`PASS` lines. Failure output includes the failed step; cleanup failures preserve
their recovery directory under `dev-tmp/staging-computer-smoke/`.

## Run Work Coordinator Acceptance

The Work Coordinator V2 fixture is a small, persistent Staging scenario for
workstation Wake coordination. It provides one owner, one non-owner, two Codex
Agent Profiles on different models, two Spaces, and one Direct Message. Read
the non-secret IDs and direct Web entry points with:

```bash
pnpm staging:work-coordinator:summary
```

Fixture credentials live only in Doppler project `openmeld-staging-smoke`,
config `stg_smoke`. Recreate the two human identities without printing their
credentials with:

```bash
pnpm staging:work-coordinator:prepare-identities
```

Identity preparation uses the registered staging PostgreSQL migration role and
one transaction. It does not write to the retained D1 database. This prepares
login fixtures only; verify product behavior through the staging App afterward.

That command is fixture preparation, not smoke evidence. Acceptance still uses
the listed Staging Web routes and a Staging-aligned Service with a fresh
temporary `OPENMELD_HOME`. Run the Service in the foreground or as a detached
process without registering an OS service. Never use `~/.openmeld`, stop a
published Service, or point the fixture at Production. The scenario is scoped
to workstation Wake, same-Profile FIFO across its two Spaces and Direct
Message, two-model collaboration, owner/member projections, Usage and
recovery, configuration revisions, and end-to-end timing. Add more fixture
surface only when the Work Coordinator acceptance actually needs it.

## Deployment Order

The guarded deployment order is intentional:

1. verify checked-in staging contracts;
2. verify the minimal Doppler values;
3. create missing staging account resources;
4. create missing route-free Worker identities;
5. apply PostgreSQL migrations and runtime grants to `openmeld-postgresql-stg`;
6. deploy Auth, Core, Remote Agent, Gateway, and Web;
7. verify the resource inventory and public entry points.

Worker identities exist before the real deploy because the internal Service
Bindings form a cycle. The bootstrap Workers have no routes and return a
diagnostic `503`; the guarded deploy replaces them with the real code.

Core receives runtime contracts before Remote Agent produces them, and Web
publishes new input metadata only after both backend receivers are deployed.
If a change requires Remote Agent's receiver before Core's sender, deploy the
compatible Remote Agent scope first, then run the full guarded deployment.

## GitHub Actions release lane (existing Staging)

The **OpenMeld Staging release** workflow provides a Doppler-free lane for the
registered Staging stack. The local Doppler lane and all production workflows
are unchanged. This workflow does not bootstrap missing Workers, databases,
Hyperdrive or domains. Do not use it to adopt a new Staging stack.

Set up the repository's GitHub **staging** environment first. Set its deployment
branch policy to **Selected branches and tags**, allow the branch `main` only,
and do not add tag rules. Place these as environment secrets, not repository or
organization secrets. Never reuse production deployment or application secrets.

| Environment secret | Purpose |
| --- | --- |
| `OPENMELD_STAGING_CLOUDFLARE_ACCOUNT_ID` | Registered Cloudflare account |
| `OPENMELD_STAGING_CLOUDFLARE_API_TOKEN` | Dedicated revocable Staging release token with required resource reads and deployment rights |
| `OPENMELD_STAGING_POSTGRESQL_OPENMELD_MIGRATION_URL` | Direct TLS migration URL for the registered Staging branch and migration role; no query or fragment |
| `OPENMELD_STAGING_BETTER_AUTH_OPENMELD_SECRET` | Existing Staging Auth secret; do not rotate during setup |
| `OPENMELD_STAGING_WEB_OPENMELD_SPACE_ACCESS_COOKIE_SECRET` | Existing Staging Web cookie secret |
| `OPENMELD_STAGING_CLOUDFLARE_OPENMELD_AI_GATEWAY_TOKEN` | Authorized Staging Remote Agent AI Gateway token |

Actions → **OpenMeld Staging release** → **Run workflow** on `main`:

1. **plan** (default) prints steps without reading secrets or contacting the cloud.
2. **verify** checks existing cloud resources, the live Hyperdrive database target,
   and hosted endpoints without migrating or deploying. It uses the two Cloudflare
   environment secrets only; it does not verify database login or app behavior.
3. **deploy** checks the Staging migration credential, verifies existing resources,
   applies migrations and runtime grants, deploys only the seven Staging Workers,
   and checks domain ownership and endpoint health. The workflow pins the dispatch
   commit; it never deploys a PR branch and does not publish a CLI or Desktop build.
   Use a signed-in disposable Space for feature acceptance after the run.

The environment permits only `main` independently of the workflow's branch guards.
Match new credentials against the documented Staging resource inventory and scope
them as narrowly as Cloudflare and PlanetScale allow. Initial setup requires an
authorized operator who can access those resources; this workflow does not grant
provider privileges. For partial failures, check which stages took effect before
re-running the original workflow attempt at the same commit. No original secret
value should be posted in an issue, PR or chat.

## Secrets And Authority

Staging uses only Doppler `stg` configs. The release credential is stored once
in `openmeld-release/stg`; component secrets stay in the component that owns
them. The staging launcher requests only the names required by one step and
maps the canonical OpenMeld release token to Cloudflare's CLI variable only at
the child-process boundary.

Creating or rotating a Cloudflare token, AI Gateway token, or Doppler secret is
an explicit operator action. Never put the value in Git, command output, a PR,
or a staging report. Staging credentials must be independently revocable and
must not reuse a Production deploy token.

## Evidence And Failure Handling

A successful deployment report must name:

- the exact Git commit;
- the `staging` environment;
- the contract and Doppler checks that passed;
- the PostgreSQL migration and runtime-grant outcome;
- the five deployed Workers;
- the public entry points that returned success;
- any product flow that still needs a separate real-user smoke.

Resource-list commands, D1 inspection, and direct Worker calls are diagnostics,
not real-user smoke. Feature smoke must still use Web, a staging-aligned CLI or
Service, and the product-supported trace path. A failed step stops the guarded
deployment and keeps its error context; do not report partial deployment as a
working staging environment.

## Planned Test Layers

The staging platform is deliberately delivered in layers:

1. the internal Cloudflare environment and guarded deployment;
2. a staging-only CLI and OpenMeld Service update channel;
3. one repeatable regression smoke for Computer connection, automatic and
   manual update coordination, Service recovery, and Wake result safety.

The third layer is worth automating because every CLI or Service release can
regress the same critical product promise. Feature-specific tests remain
manual or focused automation; staging is not a mandate to build one giant test
for every product surface.
