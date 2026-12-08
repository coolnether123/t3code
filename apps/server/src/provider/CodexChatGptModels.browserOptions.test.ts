import { assert, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { chatGptModels } from "./CodexChatGptModels.ts";
import { CODEX_COMPUTER_CONTROL_OPTION_ID } from "./CodexComputerControl.ts";

it.effect("uses the native browser choices for a model only the account catalog knows", () =>
  Effect.gen(function* () {
    const browser = {
      id: CODEX_COMPUTER_CONTROL_OPTION_ID,
      label: "Browser provider",
      type: "select",
      options: [
        { id: "chrome", label: "T3 managed Chrome" },
        { id: "preview", label: "T3 Preview", isDefault: true },
      ],
      currentValue: "preview",
    } satisfies ProviderOptionDescriptor;
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            models: [
              {
                slug: "new-model",
                display_name: "New model",
                visibility: "list",
                default_reasoning_level: "high",
                supported_reasoning_levels: [{ effort: "high" }],
              },
            ],
          }),
        ),
      ),
    );
    const models = yield* chatGptModels("fixture", [
      {
        slug: "installed-model",
        name: "Installed model",
        isCustom: false,
        capabilities: { optionDescriptors: [browser] },
      },
    ]).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const options = models[0]?.capabilities?.optionDescriptors;
    assert.deepEqual(
      options?.map((option) => option.id),
      ["reasoningEffort", "computerControl"],
    );
    assert.deepEqual(options?.[1], browser);
  }),
);
