import { App, Modal } from "obsidian";

/**
 * One confirmation per operation when the configured model is hosted outside
 * the local network. The caller decides whether the model is remote.
 */
export function confirmCloudConsent(
  app: App,
  action: string,
  detail: string,
  model: string,
  host: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = new Modal(app);
    let settled = false;

    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
      modal.close();
    };

    modal.onOpen = () => {
      modal.titleEl.setText(action);
      modal.contentEl.addClass("owa-consent-modal");
      modal.contentEl.createEl("p", { text: detail });
      modal.contentEl.createEl("p", {
        cls: "owa-warning",
        text: `This model is remote: ${model} at ${host}. Content sent to it may leave your network.`,
      });
      modal.contentEl.createEl("p", {
        text: "This confirmation is shown for each operation that sends vault content to a remote model.",
      });

      const actions = modal.contentEl.createDiv({ cls: "owa-modal-actions" });
      const cancel = actions.createEl("button", { text: "Cancel" });
      cancel.addEventListener("click", () => finish(false));
      const proceed = actions.createEl("button", {
        text: "Send to remote model",
        cls: "mod-cta",
      });
      proceed.addEventListener("click", () => finish(true));
    };

    modal.onClose = () => {
      if (!settled) resolve(false);
    };

    modal.open();
  });
}
