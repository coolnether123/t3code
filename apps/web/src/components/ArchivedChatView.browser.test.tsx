import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { makeThreadProjectionFixture, makeStreamingTimelineFixture } from "../test-fixtures";

const state = vi.hoisted(() => ({ load: vi.fn(), restore: vi.fn() }));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.load) as never,
}));
vi.mock(import("../hooks/useThreadActions"), () => ({
  useThreadActions: (() => ({ unarchiveThread: state.restore })) as never,
}));
vi.mock(import("./ChatMarkdown"), () => ({
  default: (({ text }: { text: string }) => <p>{text}</p>) as never,
}));
import { ArchivedChatView } from "./ArchivedChatView";

it("reads an archived transcript without a composer and restores only on request", async () => {
  const projection = makeThreadProjectionFixture();
  state.load.mockReset().mockResolvedValue(
    AsyncResult.success({
      threadId: projection.thread.id,
      title: "Old chat",
      updatedAt: projection.thread.updatedAt,
      items: makeStreamingTimelineFixture().visibleTurnItems,
    }),
  );
  state.restore.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const threadRef = {
    environmentId: EnvironmentId.make("local"),
    threadId: ThreadId.make("archived"),
  };
  await using screen = await render(<ArchivedChatView threadRef={threadRef} title="Old chat" />);
  await expect.element(screen.getByText("Inspect", { exact: true })).toBeVisible();
  expect(screen.container.querySelector('textarea,[contenteditable="true"]')).toBeNull();
  expect(state.restore).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Restore", exact: true }));
  expect(state.restore).toHaveBeenCalledExactlyOnceWith(threadRef);
});
