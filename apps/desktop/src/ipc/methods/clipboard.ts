import { DesktopClipboardWriteSchema } from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { WRITE_CLIPBOARD_CHANNEL } from "../channels.ts";

export const writeClipboard = DesktopIpc.makeIpcMethod({
  channel: WRITE_CLIPBOARD_CHANNEL,
  payload: DesktopClipboardWriteSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.clipboard.write")(function* (input, event) {
    const window = yield* (yield* ElectronWindow.ElectronWindow).currentMainOrFirst;
    if (!event || Option.isNone(window) || event.sender.id !== window.value.webContents.id)
      return false;
    if (input.text === undefined && input.png === undefined) return false;
    if (input.png && input.png.byteLength > 32 * 1024 * 1024) return false;
    yield* Effect.annotateCurrentSpan({
      kind: input.png ? "image" : "text",
      rich: input.html !== undefined,
    });
    return yield* Effect.promise(async () => {
      try {
        const flavors: Record<string, string | Blob> = {};
        if (input.text !== undefined) flavors["text/plain"] = input.text;
        if (input.html !== undefined) flavors["text/html"] = input.html;
        if (input.png)
          flavors["image/png"] = new Blob([Uint8Array.from(input.png)], { type: "image/png" });
        await Electron.clipboard.write([new Electron.ClipboardItem(flavors)]);
        return true;
      } catch {
        return false;
      }
    });
  }),
});
