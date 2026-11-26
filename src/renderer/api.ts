import type { DesktopApi } from "../shared/types.js";

declare global {
  interface Window {
    pix?: DesktopApi & { copy?(text: string): Promise<void> };
  }
}

if (!window.pix) throw new Error("PiX preload API is unavailable");

export const desktop = window.pix;

/** The preload clipboard write, with the web clipboard as the fallback. */
export async function copyText(text: string): Promise<void> {
  if (desktop.copy) await desktop.copy(text);
  else await navigator.clipboard.writeText(text);
}
