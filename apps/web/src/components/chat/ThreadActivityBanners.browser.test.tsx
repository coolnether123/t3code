import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { goalNowItem } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it.each(["paused", "blocked"] as const)(
  "resumes the same %s goal from its play control",
  async (status) => {
    const onSendCommand = vi.fn().mockResolvedValue(undefined);
    const goal = { status, objective: "Complete the isolated fixture" };
    await using screen = await render(
      <ThreadNow
        attention={null}
        work={null}
        syncPhase={null}
        goal={goalNowItem({
          threadId: ThreadId.make("goal-fixture"),
          goal,
          isWorking: false,
          onSendCommand,
        })}
      />,
    );
    const button = screen.getByRole("button", { name: "Resume goal" });
    await expect.element(button).toBeVisible();
    if (status === "blocked") {
      await page.viewport(960, 540);
      await page.screenshot({ path: "__screenshots__/goal-resume-desktop.png" });
      await page.viewport(390, 540);
      await page.screenshot({ path: "__screenshots__/goal-resume-phone.png" });
    }
    await button.click();
    expect(onSendCommand).toHaveBeenCalledExactlyOnceWith("/goal resume", "Failed to resume goal.");
  },
);

it("keeps the play control visible but does not interrupt unrelated running work", async () => {
  const onSendCommand = vi.fn();
  await using screen = await render(
    <ThreadNow
      attention={null}
      work={null}
      syncPhase={null}
      goal={goalNowItem({
        threadId: ThreadId.make("goal-fixture"),
        goal: { status: "blocked", objective: "Fixture" },
        isWorking: true,
        onSendCommand,
      })}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "Resume goal" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Resume goal" })).toBeDisabled();
  expect(onSendCommand).not.toHaveBeenCalled();
});
