import { currentPlatform, type PlatformOs } from "../../core-api.js";

/** The host OS as Densemble supports it; undefined where Densemble does not run natively. Never throws. */
export function hostOs(): PlatformOs | undefined {
  try { return currentPlatform().os; } catch { return undefined; }
}
