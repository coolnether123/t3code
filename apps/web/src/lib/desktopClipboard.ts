import type { DesktopClipboardWrite } from "@t3tools/contracts";

export async function writeDesktopClipboard(input: DesktopClipboardWrite): Promise<boolean> {
  if (typeof window === "undefined" || !window.desktopBridge?.writeClipboard) return false;
  try {
    return (await window.desktopBridge.writeClipboard(input)) === true;
  } catch {
    return false;
  }
}
