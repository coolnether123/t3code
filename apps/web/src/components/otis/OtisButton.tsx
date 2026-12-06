import { OtisRing } from "./OtisRing";
import { useEffect, useRef, useState } from "react";
import { ThreadId, type EnvironmentId, type ScopedThreadRef } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { requestSpeech } from "../../voice/browserSpeech";
import { Spinner } from "../ui/spinner";
import "./otis.css";

const otisName = "Otis";

export function OtisButton({
  environmentId,
  onOpen,
}: {
  environmentId: EnvironmentId | null;
  onOpen: (thread: ScopedThreadRef) => unknown;
}) {
  const gt = useGT();
  const abort = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the in-flight request when the button unmounts.
  useEffect(() => () => abort.current?.abort(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <>
      <button
        className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl py-1.5 font-sans text-sm font-semibold text-otis-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
        aria-busy={busy}
        disabled={busy || !environmentId}
        onClick={() => {
          if (!environmentId || busy) return;
          const controller = new AbortController();
          abort.current = controller;
          setBusy(true);
          setError(undefined);
          void requestSpeech(
            environmentId,
            { action: "otis.open", callId: "otis" },
            controller.signal,
          )
            .then((result) => {
              if (controller.signal.aborted) return;
              if (!result.threadId) throw new Error("Otis chat could not be opened.");
              return onOpen(scopeThreadRef(environmentId, ThreadId.make(result.threadId)));
            })
            .catch((error: unknown) => {
              if (!controller.signal.aborted)
                setError(error instanceof Error ? error.message : gt("An error occurred."));
            })
            .finally(() => {
              if (!controller.signal.aborted) setBusy(false);
            });
        }}
      >
        <span
          className="flex min-h-8 items-center gap-2 rounded-lg bg-otis-chrome px-2.5"
          data-slot="otis-switch-face"
        >
          <span className="grid size-6 shrink-0 place-items-center" aria-hidden="true">
            {busy ? <Spinner size="lg" /> : <OtisRing small />}
          </span>
          {otisName}
        </span>
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
}
