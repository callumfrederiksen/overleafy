import "@fontsource-variable/inter";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "./styles/theme.css";
import "./styles/app.css";
import { App } from "./app";
import { connectBackend } from "./backend";
import { showError } from "./ui/feedback";

async function main(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) throw new Error("Missing #app");
  const backend = await connectBackend();
  const app = new App(root, backend);
  await app.boot();
}

window.addEventListener("unhandledrejection", (event) => {
  showError(event.reason instanceof Error ? event.reason.message : String(event.reason));
});

main().catch((error) => showError(error instanceof Error ? error.message : String(error)));
