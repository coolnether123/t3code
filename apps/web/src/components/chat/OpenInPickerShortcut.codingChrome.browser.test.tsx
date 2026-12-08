import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, type EditorId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { isCodingChromeVisible } from "../../hooks/useAgentInterface";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import {
  OPEN_FAVORITE_EDITOR_ATTRIBUTE,
  registerOpenFavoriteEditorCommand,
  useOpenFavoriteEditorShortcut,
} from "./OpenInPickerShortcut";

const run = vi.hoisted(() => vi.fn(async () => AsyncResult.success(undefined)));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => run) as never,
}));
vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => ({ mode: "local-exec" as const }),
}));

const environmentId = EnvironmentId.make("coding-chrome-shortcut");
const editors: readonly EditorId[] = ["vscode"];

function FallbackShortcut() {
  useOpenFavoriteEditorShortcut({
    enabled: true,
    when: isCodingChromeVisible,
    environmentId,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    availableEditors: editors,
    openInCwd: "/work/project",
  });
  return null;
}

async function pressShortcut() {
  const event = new KeyboardEvent("keydown", {
    key: "o",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  await act(async () => document.body.dispatchEvent(event));
  return event.defaultPrevented;
}

it("leaves the editor shortcut unhandled when coding chrome is hidden", async () => {
  const previous = getClientSettings();
  using _restore = { [Symbol.dispose]: () => __setClientSettingsForTests(previous) };
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  using _registration = {
    [Symbol.dispose]: registerOpenFavoriteEditorCommand(isCodingChromeVisible),
  };
  const click = vi.fn();
  await using screen = await render(
    <>
      <button type="button" {...{ [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" }} onClick={click}>
        Open
      </button>
      <FallbackShortcut />
    </>,
  );
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, agentInterface: true });
  expect(await pressShortcut()).toBe(false);
  expect(click).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();

  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, agentInterface: false });
  expect(await pressShortcut()).toBe(true);
  expect(click).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();

  await screen.rerender(<FallbackShortcut />);
  expect(await pressShortcut()).toBe(true);
  expect(run).toHaveBeenCalledOnce();
});
