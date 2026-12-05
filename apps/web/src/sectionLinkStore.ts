import type { ScopedProjectRef } from "@t3tools/contracts";
import { create } from "zustand";

export const useSectionLinkStore = create<{
  target: (ScopedProjectRef & { sectionId: string; parentSectionId?: string | undefined }) | null;
}>(() => ({ target: null }));
