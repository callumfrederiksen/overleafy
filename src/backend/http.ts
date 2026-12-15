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
    createProject: (name, files) => call("createProject", { name, files }),
    setProjectSettings: (settings) => call("setProjectSettings", { settings }),
    importProject: (source) => call("importProject", { source }),
    cloneProject: (url) => call("cloneProject", { url }),
    listFiles: () => call("listFiles"),
    readFile: (path) => call("readFile", { path }),
    writeFile: (path, content) => call("writeFile", { path, content }),
    convertToUtf8: (path) => call("convertToUtf8", { path }),
    renamePath: (from, to) => call("renamePath", { from, to }),
    deletePath: (path) => call("deletePath", { path }),
    copyPath: (from, to) => call("copyPath", { from, to }),
    listPlaces: () => call("listPlaces"),
    mountDrive: (device) => call("mountDrive", { device }),
    ejectDrive: (device) => call("ejectDrive", { device }),
    listDir: (path) => call("listDir", { path }),
    importFiles: (sources, destDir) => call("importFiles", { sources, destDir }),
    exportPdf: (dest, overwrite) => call("exportPdf", { dest, overwrite }),
    exportZip: (dest, overwrite) => call("exportZip", { dest, overwrite }),
    compile: (mainFile) => call("compile", { mainFile }),
    cancelCompile: () => call("cancelCompile"),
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
    gitSetRemote: (url) => call("gitSetRemote", { url }),
    sshPublicKey: () => call("sshPublicKey"),
    lookupReference: (kind, id) => call("lookupReference", { kind, id }),
    dictionaries: () => call("dictionaries"),
    dictionary: (lang) => call("dictionary", { lang }),
    saveText: (dest, content, overwrite) => call("saveText", { dest, content, overwrite }),
    systemStatus: () => call("systemStatus"),
    wifiScan: () => call("wifiScan"),
    wifiConnect: (ssid, password) => call("wifiConnect", { ssid, password }),
    wifiSetEnabled: (enabled) => call("wifiSetEnabled", { enabled }),
    adjustBrightness: (step) => call("adjustBrightness", { step }),
    adjustVolume: (step) => call("adjustVolume", { step }),
    power: (action) => call("power", { action }),
  };
}
