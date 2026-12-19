import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import {
  buildRuntimeInstructionParts,
  buildRuntimeInstructions,
  buildRuntimeInstructionsDelta,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("emits delta-only ACP instructions on mode, tool, and MCP changes", () => {
    const baseState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;

    const initial = t3AcpPromptWithInstructions({ prompt: "Start.", state: baseState });
    assert.include(initial, "## T3 Code interaction mode: Default");
    assert.include(initial, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(initial, "ACP fallback:");
    assert.notInclude(initial, "## T3 Code devices");
    assert.notInclude(initial, "## T3 Code browser");

    // Flip interactionMode: only the new mode section is emitted.
    const toPlan = t3AcpPromptWithInstructions({
      prompt: "Plan it.",
      state: { ...baseState, interactionMode: "plan" },
      previousState: baseState,
    });
    assert.include(toPlan, "## T3 Code interaction mode: Plan");
    assert.notInclude(toPlan, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(toPlan, "ACP fallback:");
    assert.equal(stripT3PromptInstructions(toPlan), "Plan it.");

    // Adding device tools mid-thread emits only the device section.
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...baseState, hasDeviceTools: true },
      previousState: baseState,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(withDevices, "## T3 Code interaction mode:");
    assert.notInclude(withDevices, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withDevices, "ACP fallback:");

    // Adding browser tools mid-thread emits only the browser section.
    const withBrowser = t3AcpPromptWithInstructions({
      prompt: "Inspect page.",
      state: { ...baseState, hasBrowserTools: true },
      previousState: baseState,
    });
    assert.include(withBrowser, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.notInclude(withBrowser, "## T3 Code interaction mode:");
    assert.notInclude(withBrowser, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withBrowser, "ACP fallback:");

    // Adding deferred-proxy exposure mid-thread emits only the deferred proxy guidance.
    const withProxyDelta = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...baseState, toolExposure: "deferred-proxy" },
      previousState: baseState,
    });
    assert.include(withProxyDelta, "including `delegate_task`");
    assert.include(withProxyDelta, "tool_call({ name, arguments })");
    assert.notInclude(withProxyDelta, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.notInclude(withProxyDelta, "## T3 Code interaction mode:");
    assert.notInclude(withProxyDelta, "ACP fallback:");

    // Enabling T3 MCP mid-thread emits orchestration + fallback + enabled tool sections, without re-sending unchanged mode.
    const withoutMcp = {
      interactionMode: "default",
      hasT3Mcp: false,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const mcpEnabled = t3AcpPromptWithInstructions({
      prompt: "Now use T3 tools.",
      state: {
        ...baseState,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
      },
      previousState: withoutMcp,
    });
    assert.notInclude(mcpEnabled, "## T3 Code interaction mode:");
    assert.include(mcpEnabled, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    assert.include(mcpEnabled, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.include(mcpEnabled, "tool_call({ name, arguments })");
    assert.include(mcpEnabled, "ACP fallback:");

    // Identical state or turning flags off with no additive changes returns prompt unchanged.
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state: baseState,
        previousState: baseState,
      }),
      "Again.",
    );
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "No browser.",
        state: baseState,
        previousState: { ...baseState, hasBrowserTools: true },
      }),
      "No browser.",
    );
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "No MCP.",
        state: withoutMcp,
        previousState: baseState,
      }),
      "No MCP.",
    );

    const withProxyInitial = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...baseState, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxyInitial, "including `delegate_task`");
    assert.include(withProxyInitial, "tool_call({ name, arguments })");
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state: baseState }),
      "tool_call(",
    );
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const workspaceDelta = buildRuntimeInstructionsDelta(
      buildRuntimeInstructionParts({
        harness: "acpRegistry",
        model: "default",
        runtimePolicy: {
          cwd: "/work/app",
          workspace: {
            folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
            extraRoots: [],
          },
        },
      }),
      buildRuntimeInstructionParts({ harness: "acpRegistry", model: "default" }),
    );
    assert.isDefined(workspaceDelta);
    assert.equal(stripT3PromptInstructions(workspaceDelta!), "");
    assert.equal(stripT3PromptInstructions(PULL_REQUEST_LINKING_INSTRUCTIONS), "");
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${workspaceDelta!}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});
