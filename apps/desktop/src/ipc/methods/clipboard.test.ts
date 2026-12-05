import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

const { write } = vi.hoisted(() => ({ write: vi.fn() }));
vi.mock("electron", () => ({
  clipboard: { write },
  ClipboardItem: class {
    readonly data: Record<string, string | Blob>;
    constructor(data: Record<string, string | Blob>) {
      this.data = data;
    }
  },
}));
import { writeClipboard } from "./clipboard.ts";

const windowLayer = Layer.mock(ElectronWindow.ElectronWindow)({
  currentMainOrFirst: Effect.succeedSome({ webContents: { id: 7 } } as Electron.BrowserWindow),
});

describe("main-process clipboard fallback", () => {
  it.effect(
    "atomically writes text and rich content for the app renderer without reading the clipboard",
    () =>
      Effect.gen(function* () {
        write.mockReset().mockResolvedValue(undefined);
        const result = yield* writeClipboard.handler(
          { text: "fixture", html: "<b>fixture</b>" },
          { sender: { id: 7 } },
        );
        assert.isTrue(result);
        assert.deepEqual(write.mock.calls[0]?.[0][0].data, {
          "text/plain": "fixture",
          "text/html": "<b>fixture</b>",
        });
        assert.equal(write.mock.calls.length, 1);
      }).pipe(Effect.provide(windowLayer)),
  );

  it.effect(
    "refuses another renderer and surfaces an OS write failure instead of claiming success",
    () =>
      Effect.gen(function* () {
        write.mockReset().mockRejectedValue(new Error("fake OS refusal"));
        assert.isFalse(yield* writeClipboard.handler({ text: "fixture" }, { sender: { id: 99 } }));
        assert.equal(write.mock.calls.length, 0);
        assert.isFalse(yield* writeClipboard.handler({ text: "fixture" }, { sender: { id: 7 } }));
        assert.equal(write.mock.calls.length, 1);
      }).pipe(Effect.provide(windowLayer)),
  );

  it.effect("writes image bytes through the same isolated main-process adapter", () =>
    Effect.gen(function* () {
      write.mockReset().mockResolvedValue(undefined);
      assert.isTrue(
        yield* writeClipboard.handler(
          { png: new Uint8Array([137, 80, 78, 71]) },
          { sender: { id: 7 } },
        ),
      );
      const data = write.mock.calls[0]?.[0][0].data as Record<string, Blob>;
      assert.equal(data["image/png"]?.type, "image/png");
      assert.deepEqual(
        new Uint8Array(yield* Effect.promise(() => data["image/png"]!.arrayBuffer())),
        new Uint8Array([137, 80, 78, 71]),
      );
    }).pipe(Effect.provide(windowLayer)),
  );
});
