import { App, Modal, type TFile } from "obsidian";
import type { ContinuityService } from "./service";

export class AddFactsFromFilesModal extends Modal {
  private readonly files: TFile[];
  private readonly selected = new Set<string>();
  private filtered: TFile[] = [];
  private listEl: HTMLElement | null = null;
  private countEl: HTMLElement | null = null;
  private addButton: HTMLButtonElement | null = null;
  private search = "";

  constructor(
    app: App,
    private readonly service: ContinuityService,
  ) {
    super(app);
    this.files = service.getInductionFiles();
  }

  onOpen(): void {
    this.titleEl.setText("Add Reference Facts");
    this.contentEl.addClass("owa-files-modal");
    this.contentEl.createEl("p", {
      text: "Select one or more reference or canon Markdown files. OWA extracts broad reference-style facts and puts them in the Review tab. For chapter continuity, use Scan Story Files or Extract current note.",
    });

    const search = this.contentEl.createEl("input", {
      type: "search",
      cls: "owa-files-search",
      placeholder: "Filter by note name or path…",
    });
    search.addEventListener("input", () => {
      this.search = search.value.trim().toLowerCase();
      this.renderList();
    });

    const controls = this.contentEl.createDiv({ cls: "owa-files-controls" });
    const selectAll = controls.createEl("button", {
      text: "Select all visible",
      cls: "owa-link-button",
    });
    selectAll.addEventListener("click", () => {
      for (const file of this.filtered) this.selected.add(file.path);
      this.renderList();
    });
    const clear = controls.createEl("button", {
      text: "Clear",
      cls: "owa-link-button",
    });
    clear.addEventListener("click", () => {
      this.selected.clear();
      this.renderList();
    });
    this.countEl = controls.createSpan({ cls: "owa-files-count" });

    this.listEl = this.contentEl.createDiv({ cls: "owa-file-list" });

    const actions = this.contentEl.createDiv({ cls: "owa-modal-actions" });
    const cancel = actions.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
    this.addButton = actions.createEl("button", {
      text: "Add selected reference facts",
      cls: "mod-cta",
    });
    this.addButton.addEventListener("click", () => this.addSelected());

    this.renderList();
  }

  private renderList(): void {
    if (!this.listEl) return;
    this.listEl.empty();

    this.filtered = this.search
      ? this.files.filter((file) => file.path.toLowerCase().includes(this.search))
      : [...this.files];

    if (this.filtered.length === 0) {
      this.listEl.createEl("p", {
        cls: "owa-empty",
        text: this.files.length === 0
          ? "No eligible Markdown files were found. Check the excluded files and folders setting."
          : "No files match the filter.",
      });
    } else {
      for (const file of this.filtered) {
        const row = this.listEl.createEl("label", { cls: "owa-file-row" });
        const checkbox = row.createEl("input", { type: "checkbox" });
        checkbox.checked = this.selected.has(file.path);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) this.selected.add(file.path);
          else this.selected.delete(file.path);
          this.updateActions();
        });
        row.createSpan({ cls: "owa-file-path", text: file.path });
      }
    }

    this.updateActions();
  }

  private updateActions(): void {
    if (this.countEl) {
      this.countEl.setText(
        `${this.selected.size} of ${this.files.length} selected`,
      );
    }
    if (this.addButton) this.addButton.disabled = this.selected.size === 0;
  }

  private addSelected(): void {
    const selected = this.files.filter((file) => this.selected.has(file.path));
    if (selected.length === 0) return;
    this.close();
    void this.service.addFactsFromFiles(selected);
  }
}
