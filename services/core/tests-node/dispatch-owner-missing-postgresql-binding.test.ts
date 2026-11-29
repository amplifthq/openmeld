import type { OpenMeldDaemonDispatchQueueMessage } from "@openmeld/schemas/types";
import { describe, expect, it, vi } from "vitest";
import type { CoreBindings } from "../src/lib/bindings";

vi.mock("../src/member-agent/member-agents-feature", () => ({
  isMemberAgentsEnabled: () => true,
  isRequestChainEnforced: () => true,
}));

const { isDispatchRequestedByAgentOwner } = await import(
  "../src/dispatch/application/accepted-dispatch-snapshot"
);
const { keepsColleagueConversationOffBinding } = await import(
  "../src/dispatch/application/colleague-conversation"
);

const message = {
  organizationId: "org-1",
  requestChain: [{ kind: "human", profileId: "human-owner" }],
  sourceSignalSnapshot: {
    profileId: "human-owner",
  },
} as unknown as OpenMeldDaemonDispatchQueueMessage;
const envWithoutPostgresql = {} as CoreBindings;

describe("dispatch ownership without the PostgreSQL binding", () => {
  it("treats missing ownership evidence as not requested by the owner", async () => {
    await expect(
      isDispatchRequestedByAgentOwner({
        env: envWithoutPostgresql,
        message,
        requestChain: message.requestChain,
        targetOwnerUserId: "owner-user",
      })
    ).resolves.toBe(false);
  });

  it("keeps the request-chain conversation off the Binding", async () => {
    await expect(
      keepsColleagueConversationOffBinding({
        agentControllerRef: "builtin:opencode",
        env: envWithoutPostgresql,
        message,
        targetOwnerUserId: "owner-user",
      })
    ).resolves.toBe(true);
  });
});
