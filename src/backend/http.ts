import type { Backend } from "./api";

/**
 * Backend over HTTP, used when the UI runs in a plain browser (development
 * today, a self-hosted server later). Every method is a POST to
 * /api/<method> with a JSON body; errors come back as { error } with a
 * non-2xx status.
 */
export function httpBackend(base = "/api"): Backend {
  async function call<T>(method: string, body: unknown = {}): Promise<T> {
    const res = await fetch(`${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(data.error ?? res.statusText);
    }
    return res.json() as Promise<T>;
  }

  return {
    startupProject: () => call("startupProject"),
    quit: async () => undefined,
    listProjects: () => call("listProjects"),
    openProject: (root) => call("openProject", { root }),
    createProject: (name) => call("createProject", { name }),
    listFiles: () => call("listFiles"),
    readFile: (path) => call("readFile", { path }),
    writeFile: (path, content) => call("writeFile", { path, content }),
    compile: (mainFile) => call("compile", { mainFile }),
    readPdf: async () => {
      const res = await fetch(`${base}/pdf?t=${Date.now()}`);
      if (!res.ok) throw new Error("No PDF yet");
      return new Uint8Array(await res.arrayBuffer());
    },
    syncForward: (file, line, column) => call("syncForward", { file, line, column }),
    syncInverse: (page, x, y) => call("syncInverse", { page, x, y }),
    gitStatus: () => call("gitStatus"),
    gitLog: (limit) => call("gitLog", { limit }),
    gitShow: (hash) => call("gitShow", { hash }),
    gitCommit: (message) => call("gitCommit", { message }),
    gitRestore: (hash) => call("gitRestore", { hash }),
    gitPush: () => call("gitPush"),
    gitPull: () => call("gitPull"),
  };
}
