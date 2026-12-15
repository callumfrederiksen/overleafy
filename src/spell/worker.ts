/// <reference lib="webworker" />
// Spell checking off the main thread: loading a dictionary takes a second
// or two and must never stall typing.
import { LocalEngine } from "./engine";

const engine = new LocalEngine();

self.onmessage = async (event: MessageEvent) => {
  const { id, method, args } = event.data as { id: number; method: keyof LocalEngine; args: unknown[] };
  try {
    const result = await (engine[method] as (...a: unknown[]) => Promise<unknown>)(...args);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
