import type { Backend } from "./api";
import { httpBackend } from "./http";

export type * from "./api";

/** Picks the Tauri backend inside the desktop app, HTTP everywhere else. */
export async function connectBackend(): Promise<Backend> {
  if ("__TAURI_INTERNALS__" in window) {
    const { tauriBackend } = await import("./tauri");
    return tauriBackend();
  }
  return httpBackend();
}
