import { getMessages, mSource, onLocaleChange, type M } from "gt-react";

// Synchronous `m()` for the fork's usage modules, which format labels outside React. gt-react only
// resolves messages asynchronously, so keep the active locale's resolver and fall back to the
// source text until it loads.
let current: M | null = null;
const refresh = () => {
  void getMessages().then(
    (resolver) => {
      current = resolver;
    },
    () => undefined,
  );
};
refresh();
onLocaleChange(refresh);

export const m = ((message, values) => (current ?? mSource)(message, values)) as M;
