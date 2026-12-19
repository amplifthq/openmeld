import { memberRoleHasOrganizationPermission } from "@openmeld/auth/organization-policy";
import { SLACK_BOT_SCOPES, slackOAuthStateSchema } from "@openmeld/schemas";
import type {
  SlackOAuthErrorCode,
  SlackOAuthOrganizationMembershipInput,
  SlackOAuthOrganizationMembershipResult,
  SlackOAuthStateConsumeResponse,
  SlackOAuthStateCreateResponse,
} from "@openmeld/schemas/types";

import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { HonoBindings } from "../lib/bindings";
import {
  exchangeSlackIdentityCode,
  exchangeSlackOAuthCode,
} from "../lib/slack-oauth-client";
import { resolveGatewayStructuredRpcErrorResponse } from "./rpc-http.helpers";

const SLACK_AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const SLACK_IDENTITY_AUTHORIZE_URL =
  "https://slack.com/openid/connect/authorize";

export function registerSlackOAuthRoutes(app: Hono<HonoBindings>): void {
  app.get("/slack/identity/start", async (c) => {
    const configuration = readSlackOAuthConfiguration(c);
    if (!configuration) {
      return redirectToSlackOAuthResult(c, {
        error: "configuration_missing",
      });
    }
    let state: SlackOAuthStateCreateResponse;
    try {
      state = await c.var.coreRpc.createSlackOAuthState({
        context: c.var.openMeldRequestContext,
        purpose: "member_identity",
      });
    } catch (error) {
      const requestId = c.var.ingressOpenMeldContext.requestId;
      console.warn("[gateway.slack.identity_state_creation_failed]", {
        error: toSafeOAuthErrorMessage(error),
        requestId,
      });
      return redirectToSlackOAuthResult(c, {
        error: resolveSlackOAuthCoreError({
          error,
          fallback: "state_creation_failed",
          requestId,
        }),
      });
    }
    if (!(state.purpose === "member_identity" && state.slackTeamId)) {
      return redirectToManagement(c, "/", {
        error: "identity_workspace_mismatch",
      });
    }
    const authorizeUrl = new URL(SLACK_IDENTITY_AUTHORIZE_URL);
    authorizeUrl.searchParams.set("client_id", configuration.clientId);
    authorizeUrl.searchParams.set("redirect_uri", configuration.redirectUri);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", "openid email profile");
    authorizeUrl.searchParams.set("state", state.state);
    authorizeUrl.searchParams.set("team", state.slackTeamId);
    return redirectToSlack(c, authorizeUrl, state);
  });

  app.get("/slack/oauth/start", async (c) => {
    const configuration = readSlackOAuthConfiguration(c);
    if (!configuration) {
      return redirectToSlackOAuthResult(c, {
        error: "configuration_missing",
      });
    }

    const moveFromOrganizationId = normalizeOptionalText(
      c.req.query("move_from")
    );
    if (moveFromOrganizationId) {
      const userId = normalizeOptionalText(c.var.authClaims.callerPrincipalId);
      if (!userId) {
        return redirectToSlackOAuthResult(c, {
          error: "workspace_already_bound",
        });
      }
      const membership = await resolveOrganizationMembership(c, {
        organizationId: moveFromOrganizationId,
        userId,
      });
      if (!canMoveSlackWorkspace(membership, moveFromOrganizationId)) {
        return redirectToSlackOAuthResult(c, {
          error: "workspace_already_bound",
        });
      }
    }

    let state: SlackOAuthStateCreateResponse;
    try {
      state = await c.var.coreRpc.createSlackOAuthState({
        context: c.var.openMeldRequestContext,
        ...(moveFromOrganizationId ? { moveFromOrganizationId } : {}),
      });
    } catch (error) {
      const requestId = c.var.ingressOpenMeldContext.requestId;
      console.warn("[gateway.slack.oauth_state_creation_failed]", {
        error: toSafeOAuthErrorMessage(error),
        requestId,
      });
      return redirectToSlackOAuthResult(c, {
        error: resolveSlackOAuthCoreError({
          error,
          fallback: "state_creation_failed",
          requestId,
        }),
      });
    }
    const authorizeUrl = new URL(SLACK_AUTHORIZE_URL);
    authorizeUrl.searchParams.set("client_id", configuration.clientId);
    authorizeUrl.searchParams.set("redirect_uri", configuration.redirectUri);
    authorizeUrl.searchParams.set("scope", SLACK_BOT_SCOPES.join(","));
    authorizeUrl.searchParams.set("state", state.state);
    return redirectToSlack(c, authorizeUrl, state);
  });

  // Slack returns to Gateway. The host-only start cookie belongs to Web,
  // so finish through Web's authenticated /v1 proxy, including in local dev.
  app.get("/slack/oauth/callback", (c) => {
    const web = normalizeHttpUrl(c.env.WEB_APP_URL);
    if (!web) {
      return c.text("OpenMeld Web is not configured.", 503);
    }
    const target = new URL("/v1/slack/oauth/complete", web);
    for (const key of ["state", "code", "error"]) {
      const value = c.req.query(key);
      if (value) {
        target.searchParams.set(key, value);
      }
    }
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.redirect(target.toString(), 302);
  });
  app.get("/v1/slack/oauth/complete", handleSlackOAuthCallback);
}

function canMoveSlackWorkspace(
  membership: SlackOAuthOrganizationMembershipResult,
  organizationId: string
): membership is Extract<
  SlackOAuthOrganizationMembershipResult,
  { status: "member" }
> {
  return (
    membership.status === "member" &&
    membership.organizationId === organizationId &&
    memberRoleHasOrganizationPermission(membership.role, {
      channel: ["disconnect"],
    })
  );
}

function slackCookie(c: Context<HonoBindings>) {
  const secure = new URL(c.env.WEB_APP_URL).protocol === "https:";
  const name = `${secure ? "__Host-" : ""}openmeld_slack_state`;
  return {
    name,
    options: { httpOnly: true, path: "/", sameSite: "Lax", secure } as const,
  };
}

function redirectToSlack(
  c: Context<HonoBindings>,
  url: URL,
  state: SlackOAuthStateCreateResponse
): Response {
  const { name, options } = slackCookie(c);
  setCookie(c, name, state.state, {
    ...options,
    maxAge: Math.ceil((state.expiresAtMs - Date.now()) / 1000),
  });
  c.header("Cache-Control", "no-store");
  return c.redirect(url.toString(), 302);
}

type ValidSlackOAuthState = Extract<
  SlackOAuthStateConsumeResponse,
  { status: "valid" }
>;

async function handleSlackOAuthCallback(
  c: Context<HonoBindings>
): Promise<Response> {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const stateResolution = await resolveSlackOAuthCallbackState(c);
  if ("response" in stateResolution) {
    return stateResolution.response;
  }
  const authorization = resolveSlackOAuthCallbackAuthorization(
    c,
    stateResolution.state
  );
  if ("response" in authorization) {
    return authorization.response;
  }

  if (stateResolution.state.purpose === "member_identity") {
    return await finishSlackIdentityAuthorization(c, {
      code: authorization.code,
      configuration: authorization.configuration,
      state: stateResolution.state,
    });
  }

  let access: Awaited<ReturnType<typeof exchangeSlackOAuthCode>>;
  try {
    access = await exchangeSlackOAuthCode({
      clientId: authorization.configuration.clientId,
      clientSecret: authorization.configuration.clientSecret,
      code: authorization.code,
      redirectUri: authorization.configuration.redirectUri,
    });
  } catch (error) {
    console.warn("[gateway.slack.oauth_exchange_failed]", {
      error: toSafeOAuthErrorMessage(error),
      requestId: c.var.ingressOpenMeldContext.requestId,
    });
    return redirectToManagement(c, stateResolution.state.returnPath, {
      error: "oauth_exchange_failed",
    });
  }

  return await finishSlackOAuthInstallation(c, {
    access,
    state: stateResolution.state,
  });
}

async function finishSlackIdentityAuthorization(
  c: Context<HonoBindings>,
  input: {
    code: string;
    configuration: SlackOAuthConfiguration;
    state: ValidSlackOAuthState;
  }
): Promise<Response> {
  try {
    const identity = await exchangeSlackIdentityCode({
      clientId: input.configuration.clientId,
      clientSecret: input.configuration.clientSecret,
      code: input.code,
      redirectUri: input.configuration.redirectUri,
    });
    const issued = await c.var.coreRpc.issueSlackIdentityLinkFromOAuth({
      actorProfileId: input.state.actorProfileId,
      organizationId: input.state.organizationId,
      slackAccountEmail: identity.accountEmail,
      slackTeamId: identity.slackTeamId,
      slackUserId: identity.slackUserId,
      userId: input.state.userId,
    });
    const webAppUrl = normalizeHttpUrl(c.env.WEB_APP_URL);
    if (!webAppUrl) {
      return c.text("OpenMeld Web is not configured.", 503);
    }
    const target = new URL("/link-slack", webAppUrl);
    target.searchParams.set("token", issued.token);
    return c.redirect(target.toString(), 302);
  } catch (error) {
    const requestId = c.var.ingressOpenMeldContext.requestId;
    console.warn("[gateway.slack.identity_authorization_failed]", {
      error: toSafeOAuthErrorMessage(error),
      requestId,
    });
    return redirectToManagement(c, input.state.returnPath, {
      error: resolveSlackOAuthCoreError({
        error,
        fallback: "identity_link_failed",
        requestId,
      }),
    });
  }
}

async function resolveSlackOAuthCallbackState(
  c: Context<HonoBindings>
): Promise<{ response: Response } | { state: ValidSlackOAuthState }> {
  const parsed = slackOAuthStateSchema.safeParse(c.req.query("state"));
  if (
    !parsed.success ||
    c.var.authClaims.credentialKind !== "interactive_session"
  ) {
    return {
      response: redirectToSlackOAuthResult(c, { error: "invalid_state" }),
    };
  }
  const { name, options } = slackCookie(c);
  if (getCookie(c, name) !== parsed.data) {
    return {
      response: redirectToSlackOAuthResult(c, { error: "invalid_state" }),
    };
  }
  setCookie(c, name, "", { ...options, maxAge: 0 });
  let consumedState: SlackOAuthStateConsumeResponse;
  try {
    consumedState = await c.var.coreRpc.consumeSlackOAuthState({
      state: parsed.data,
    });
  } catch (error) {
    console.warn("[gateway.slack.oauth_state_validation_failed]", {
      error: toSafeOAuthErrorMessage(error),
      requestId: c.var.ingressOpenMeldContext.requestId,
    });
    return {
      response: redirectToSlackOAuthResult(c, {
        error: "state_validation_failed",
      }),
    };
  }
  if (consumedState.status === "invalid") {
    return {
      response: redirectToSlackOAuthResult(c, { error: "invalid_state" }),
    };
  }
  if (consumedState.status === "expired") {
    return {
      response: redirectToManagement(c, consumedState.returnPath, {
        error: "expired_state",
      }),
    };
  }
  if (
    consumedState.userId !== c.var.authClaims.callerPrincipalId ||
    consumedState.actorProfileId !== c.var.resolvedProfile.openMeldProfileId
  ) {
    return {
      response: redirectToSlackOAuthResult(c, { error: "invalid_state" }),
    };
  }
  return { state: consumedState };
}

function resolveSlackOAuthCallbackAuthorization(
  c: Context<HonoBindings>,
  state: ValidSlackOAuthState
):
  | { code: string; configuration: SlackOAuthConfiguration }
  | { response: Response } {
  const slackError = normalizeOptionalText(c.req.query("error"));
  if (slackError) {
    return {
      response: redirectToManagement(c, state.returnPath, {
        error:
          slackError === "access_denied"
            ? "access_denied"
            : "oauth_exchange_failed",
      }),
    };
  }
  const code = normalizeOptionalText(c.req.query("code"));
  if (!code) {
    return {
      response: redirectToManagement(c, state.returnPath, {
        error: "missing_code",
      }),
    };
  }
  const configuration = readSlackOAuthConfiguration(c);
  if (!configuration) {
    return {
      response: redirectToManagement(c, state.returnPath, {
        error: "configuration_missing",
      }),
    };
  }
  return { code, configuration };
}

async function finishSlackOAuthInstallation(
  c: Context<HonoBindings>,
  input: {
    access: Awaited<ReturnType<typeof exchangeSlackOAuthCode>>;
    state: ValidSlackOAuthState;
  }
): Promise<Response> {
  try {
    const installation = await c.var.coreRpc.installSlackWorkspaceFromOAuth({
      actorProfileId: input.state.actorProfileId,
      botScopes: input.access.botScopes,
      botToken: input.access.botToken,
      botUserId: input.access.botUserId,
      installedByUserId: input.state.userId,
      ...(input.state.moveFromOrganizationId
        ? { moveFromOrganizationId: input.state.moveFromOrganizationId }
        : {}),
      organizationId: input.state.organizationId,
      slackInstallerUserId: input.access.slackInstallerUserId,
      slackTeamId: input.access.slackTeamId,
    });
    if (installation.status === "workspace_already_bound") {
      const membership = await resolveOrganizationMembership(c, {
        organizationId: installation.existing.organizationId,
        userId: input.state.userId,
      });
      if (
        canMoveSlackWorkspace(membership, installation.existing.organizationId)
      ) {
        return redirectToManagement(c, input.state.returnPath, {
          moveRequired: {
            organizationId: membership.organizationId,
            organizationName: membership.organizationName,
          },
        });
      }
      return redirectToManagement(c, input.state.returnPath, {
        error: "workspace_already_bound",
      });
    }
    if (installation.status === "organization_already_bound") {
      return redirectToManagement(c, input.state.returnPath, {
        error: "organization_already_bound",
      });
    }
    return redirectToManagement(c, input.state.returnPath, {
      connected: true,
    });
  } catch (error) {
    const requestId = c.var.ingressOpenMeldContext.requestId;
    console.warn("[gateway.slack.oauth_installation_failed]", {
      error: toSafeOAuthErrorMessage(error),
      requestId,
    });
    return redirectToManagement(c, input.state.returnPath, {
      error: resolveSlackOAuthCoreError({
        error,
        fallback: "installation_failed",
        requestId,
      }),
    });
  }
}

type SlackOAuthConfiguration = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

function readSlackOAuthConfiguration(
  c: Context<HonoBindings>
): SlackOAuthConfiguration | null {
  const clientId = normalizeOptionalText(c.env.SLACK_OPENMELD_OAUTH_CLIENT_ID);
  const clientSecret = normalizeOptionalText(
    c.env.SLACK_OPENMELD_OAUTH_CLIENT_SECRET
  );
  const redirectUri = normalizeHttpUrl(c.env.OPENMELD_SLACK_OAUTH_REDIRECT_URL);
  const webAppUrl = normalizeHttpUrl(c.env.WEB_APP_URL);
  return clientId && clientSecret && redirectUri && webAppUrl
    ? { clientId, clientSecret, redirectUri }
    : null;
}

function redirectToManagement(
  c: Context<HonoBindings>,
  returnPath: string,
  outcome: SlackOAuthOutcome
): Response {
  const webAppUrl = normalizeHttpUrl(c.env.WEB_APP_URL);
  if (!webAppUrl) {
    return c.text("OpenMeld Web is not configured.", 503);
  }
  const url = new URL(returnPath, webAppUrl);
  if (url.origin !== new URL(webAppUrl).origin) {
    return c.text("Slack OAuth return path is invalid.", 400);
  }
  applyOAuthOutcome(url, outcome);
  return c.redirect(url.toString(), 302);
}

function redirectToSlackOAuthResult(
  c: Context<HonoBindings>,
  outcome: { error: SlackOAuthErrorCode }
): Response {
  const webAppUrl = normalizeHttpUrl(c.env.WEB_APP_URL);
  if (!webAppUrl) {
    return c.text("OpenMeld Web is not configured.", 503);
  }
  const url = new URL("/slack/oauth/result", webAppUrl);
  applyOAuthOutcome(url, outcome);
  return c.redirect(url.toString(), 302);
}

function applyOAuthOutcome(url: URL, outcome: SlackOAuthOutcome): void {
  if ("connected" in outcome) {
    url.searchParams.set("slack_oauth", "connected");
    url.searchParams.delete("slack_oauth_error");
    return;
  }
  if ("moveRequired" in outcome) {
    url.searchParams.set("slack_oauth", "move_required");
    url.searchParams.delete("slack_oauth_error");
    url.searchParams.set(
      "slack_oauth_from_organization_id",
      outcome.moveRequired.organizationId
    );
    url.searchParams.set(
      "slack_oauth_from_organization_name",
      outcome.moveRequired.organizationName
    );
    return;
  }
  url.searchParams.set("slack_oauth", "error");
  url.searchParams.set("slack_oauth_error", outcome.error);
}

type SlackOAuthOutcome =
  | { connected: true }
  | { error: SlackOAuthErrorCode }
  | {
      moveRequired: {
        organizationId: string;
        organizationName: string;
      };
    };

async function resolveOrganizationMembership(
  c: Context<HonoBindings>,
  input: SlackOAuthOrganizationMembershipInput
): Promise<SlackOAuthOrganizationMembershipResult> {
  try {
    return await c.var.authRpc.resolveOrganizationMembership(input);
  } catch (error) {
    console.warn("[gateway.slack.organization_membership_lookup_failed]", {
      error: toSafeOAuthErrorMessage(error),
      organizationId: input.organizationId,
      requestId: c.var.ingressOpenMeldContext.requestId,
    });
    return { status: "not_member" };
  }
}

function normalizeOptionalText(value: unknown): string | null {
  const normalized = String(value ?? "").trim();
  return normalized.length > 0 ? normalized : null;
}

function normalizeHttpUrl(value: unknown): string | null {
  const normalized = normalizeOptionalText(value);
  if (!normalized) {
    return null;
  }
  try {
    const url = new URL(normalized);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function toSafeOAuthErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

function resolveSlackOAuthCoreError(input: {
  error: unknown;
  fallback: SlackOAuthErrorCode;
  requestId: string;
}): SlackOAuthErrorCode {
  const structured = resolveGatewayStructuredRpcErrorResponse({
    err: input.error,
    requestId: input.requestId,
  });
  return structured?.code === "message_channel.organization_required"
    ? "organization_required"
    : input.fallback;
}
