// Deploys and desktop server swaps can invalidate lazy chunks; one reload fetches the fresh index.
// Keyed by build and kept across boots: a chunk loaded after boot can fail on every visit.
const CHUNK_RELOAD_GUARD_KEY = "t3code:chunk-load-reloaded";
const DEFERRED_FLUSH_TIMEOUT_MS = 2_000;

export interface ChunkReloadBlocker {
  readonly isActive: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly waitUntilFlushed?: () => Promise<void>;
}

const reloadBlockers = new Set<ChunkReloadBlocker>();
let deferredReloadPending = false;

export function registerChunkReloadBlocker(blocker: ChunkReloadBlocker): () => void {
  reloadBlockers.add(blocker);
  return () => {
    reloadBlockers.delete(blocker);
  };
}

function hasActiveReloadBlocker(): boolean {
  for (const blocker of reloadBlockers) {
    if (blocker.isActive()) return true;
  }
  return false;
}

function performReloadOnce(getStorage: () => Storage, reload: () => void, build: string): boolean {
  let alreadyReloaded: boolean;
  try {
    const storage = getStorage();
    alreadyReloaded = storage.getItem(CHUNK_RELOAD_GUARD_KEY) === build;
    if (!alreadyReloaded) storage.setItem(CHUNK_RELOAD_GUARD_KEY, build);
  } catch {
    // Without storage, the reload guard cannot prevent an infinite loop.
    return false;
  }
  if (alreadyReloaded) return false;
  reload();
  return true;
}

export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = () => window.location.reload(),
  build = import.meta.env.APP_VERSION,
): boolean {
  let alreadyReloaded: boolean;
  try {
    alreadyReloaded = getStorage().getItem(CHUNK_RELOAD_GUARD_KEY) === build;
  } catch {
    // Without storage, the reload guard cannot prevent an infinite loop.
    return false;
  }
  if (alreadyReloaded) return false;
  if (!hasActiveReloadBlocker()) {
    return performReloadOnce(getStorage, reload, build);
  }
  if (deferredReloadPending) return true;
  deferredReloadPending = true;
  const unsubscribes: Array<() => void> = [];
  const tryComplete = () => {
    if (!deferredReloadPending || hasActiveReloadBlocker()) return;
    deferredReloadPending = false;
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribes.length = 0;
    const flushes = [...reloadBlockers]
      .map((blocker) => blocker.waitUntilFlushed?.())
      .filter((promise): promise is Promise<void> => promise !== undefined);
    const waitForFlush =
      flushes.length === 0
        ? Promise.resolve()
        : Promise.race([
            Promise.allSettled(flushes).then(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, DEFERRED_FLUSH_TIMEOUT_MS)),
          ]);
    void waitForFlush.finally(() => {
      performReloadOnce(getStorage, reload, build);
    });
  };
  for (const blocker of reloadBlockers) {
    unsubscribes.push(blocker.subscribe(tryComplete));
  }
  tryComplete();
  return true;
}

export function resetChunkReloadGuardForTests(): void {
  deferredReloadPending = false;
  reloadBlockers.clear();
  chunkLoadState.reloadScheduled = false;
}

// Browsers cache a failed dynamic import per document, so only a reload can retry it.
const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module", // Chromium
  "error loading dynamically imported module", // Firefox
  "Importing a module script failed", // Safari
];

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : undefined;
  return (
    message !== undefined && CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
  );
}

export const chunkLoadState = { reloadScheduled: false };

let pendingOptionalLoads = 0;
const optionalChunkErrors = new WeakSet<object>();
const requiredChunkLoadErrors = new WeakSet<object>();

/** Lets callers with a fallback handle a missing chunk without reloading the app. */
export async function loadOptionalChunk<T>(load: () => Promise<T>): Promise<T> {
  pendingOptionalLoads += 1;
  try {
    return await load();
  } catch (error) {
    if (typeof error === "object" && error !== null) optionalChunkErrors.add(error);
    throw error;
  } finally {
    pendingOptionalLoads -= 1;
  }
}

export function preloadChunk(load: () => Promise<unknown>): void {
  void loadOptionalChunk(load).catch(() => {});
}

/**
 * Marks errors from a user-initiated lazy chunk load as required so a concurrent
 * speculative preload of the same chunk cannot suppress the one-shot reload.
 */
export function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  let promise: Promise<T>;
  try {
    promise = load();
  } catch (error) {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  }
  return promise.catch((error: unknown) => {
    if (typeof error === "object" && error !== null) requiredChunkLoadErrors.add(error);
    throw error;
  });
}

function scheduleChunkReload(): boolean {
  if (!reloadOnceForChunkLoadError()) return false;
  chunkLoadState.reloadScheduled = true;
  return true;
}

// Registered from the entry before main loads, so main-chunk and route-chunk failures share one decision.
export function handleChunkLoadErrors() {
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload;
    if (pendingOptionalLoads > 0 && typeof payload === "object" && payload !== null) {
      // Wait for the microtask checkpoint so the rejecting import's catch handler
      // can tag `payload` before deciding whether the failed chunk was optional.
      setTimeout(() => {
        if (optionalChunkErrors.has(payload) && !requiredChunkLoadErrors.has(payload)) return;
        scheduleChunkReload();
      }, 0);
      return;
    }
    if (scheduleChunkReload()) event.preventDefault();
  });
}
