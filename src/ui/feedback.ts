/**
 * The two interruptions the design allows: a toast for errors only, and a
 * modal for destructive actions only. Nothing else pops up.
 */

let toastEl: HTMLDivElement | null = null;
let toastTimer = 0;

export function showError(message: string): void {
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.className = "toast";
    toastEl.setAttribute("role", "alert");
    toastEl.addEventListener("click", () => toastEl?.remove());
    document.body.append(toastEl);
  }
  if (!toastEl.isConnected) document.body.append(toastEl);
  toastEl.textContent = message;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl?.remove(), 6000);
}

/** Removes the error toast, e.g. once a retry has worked. */
export function clearError(): void {
  window.clearTimeout(toastTimer);
  toastEl?.remove();
}

export function confirmDestructive(title: string, body: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    const previous = document.activeElement as HTMLElement | null;
    const scrim = document.createElement("div");
    scrim.className = "modal-scrim";
    const modal = document.createElement("div");
    modal.className = "modal";
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "modal-title");
    const heading = document.createElement("h2");
    heading.id = "modal-title";
    heading.textContent = title;
    const text = document.createElement("p");
    text.textContent = body;
    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    const confirm = document.createElement("button");
    confirm.className = "danger";
    confirm.textContent = action;
    actions.append(cancel, confirm);
    modal.append(heading, text, actions);
    scrim.append(modal);
    document.body.append(scrim);

    const done = (result: boolean) => {
      scrim.remove();
      previous?.focus();
      resolve(result);
    };
    cancel.addEventListener("click", () => done(false));
    confirm.addEventListener("click", () => done(true));
    scrim.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") done(false);
      if (event.key === "Tab") {
        // Keep focus inside the two buttons.
        event.preventDefault();
        (document.activeElement === cancel ? confirm : cancel).focus();
      }
    });
    cancel.focus();
  });
}
