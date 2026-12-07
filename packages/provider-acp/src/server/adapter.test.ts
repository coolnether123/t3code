import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Redacted from "effect/Redacted";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it.each(["settings", "project"] as const)(
    "checks %s bridge provenance on every ACP transport",
    (definedBy) => {
      const fixture = "fixture-otis-credential";
      const bridge = {
        name: McpServerName.make("otis"),
        definedBy,
        transport: { type: "stdio" as const, command: "otis-bridge", args: [], env: [] },
      };
      const session = {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("launching-thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [bridge, { ...bridge, name: McpServerName.make("other") }],
          disabledSkills: [],
          fingerprint: "",
        },
      };
      const contextFor = (
        otisCaller: { serverName: string; token: Redacted.Redacted<string> } | undefined,
      ) =>
        acpMcpContext(
          { ...session, ...(otisCaller === undefined ? {} : { otisCaller }) },
          { command: "/usr/bin/t3", entrypoint: undefined },
          true,
          undefined,
          undefined,
          [{ name: "otis", command: "native-mcp", args: [], env: [] }],
        );
      const context = contextFor({ serverName: "otis", token: Redacted.make(fixture) });
      for (const servers of [context.servers, context.acpServers, context.httpServers]) {
        expect(servers.find((entry) => entry.name === "otis")).toMatchObject({
          command: "otis-bridge",
          env:
            definedBy === "settings"
              ? [
                  { name: "T3CODE_THREAD_ID", value: session.threadId },
                  { name: "T3_OTIS_CALLER_TOKEN", value: fixture },
                ]
              : [],
        });
        expect(JSON.stringify(servers.filter((entry) => entry.name !== "otis"))).not.toContain(
          "T3_OTIS_CALLER_TOKEN",
        );
      }
      expect(context.processEnvironment).not.toHaveProperty("T3_OTIS_CALLER_TOKEN");
      expect(JSON.stringify(contextFor(undefined))).not.toContain("T3_OTIS_CALLER_TOKEN");
    },
  );

  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
