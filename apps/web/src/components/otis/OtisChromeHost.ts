import { createContext } from "react";

export const OtisChromeHost = createContext<{
  chrome: HTMLDivElement;
  notice: HTMLDivElement | null;
} | null>(null);
