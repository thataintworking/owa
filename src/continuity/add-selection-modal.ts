import { App, Modal, Notice, setIcon } from "obsidian";
import type { ContinuityService } from "./service";
import {
  CATEGORY_ORDER,
  VISIBILITIES,
  type ManualFactDraft,
  type SelectionCapture,
  type Visibility,
} from "./types";

export class AddSelectionToStoryBibleModal extends Modal {
  private loading = true;
  private error: string | null = null;
  private drafts: ManualFactDraft[] = [];
  private checked = new Set<number>();
  private addButton: HTMLButtonElement | null = null;
  private closed = false;

  constructor(
    app: App,
    private readonly service: ContinuityService,
    private readonly capture: SelectionCapture,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.titleEl.setText("Add selection to Story Bible");
    this.contentEl.addClass("owa-add-selection-modal");
    this.render();
    void this.extract();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async extract(): Promise<void> {
    try {
      const drafts = await this.service.extractSelectionFacts(this.capture);
      if (this.closed) return;

      this.loading = false;
      if (!drafts || drafts.length === 0) {
        this.error =
          drafts === null
            ? "Model extraction was canceled. You can add the selection manually."
            : "No facts could be extracted automatically. You can add the selection manually.";
        this.setDrafts([this.fallbackDraft()]);
      } else {
        this.setDrafts(drafts);
      }
      this.render();
    } catch (error) {
      if (this.closed) return;
      this.loading = false;
      this.error = `Fact extraction failed: ${error instanceof Error ? error.message : String(error)}`;
      this.setDrafts([this.fallbackDraft()]);
      this.render();
    }
  }

  private setDrafts(drafts: ManualFactDraft[]): void {
    this.drafts = drafts;
    this.checked = new Set(drafts.map((_, index) => index));
  }

  private fallbackDraft(): ManualFactDraft {
    const text = this.capture.selectedText.replace(/\s+/g, " ").trim();
    let attribute = "Note";
    let value = text;

    const labelled = /^\s*(?:\*\*)?([^:\n]{2,40})(?:\*\*)?\s*:\s*(.+)$/.exec(text);
    if (labelled?.[2]?.trim()) {
      attribute = labelled[1].trim();
      value = labelled[2].trim();
    }

    return {
      category: "Notes",
      entity: "",
      attribute,
      value,
      visibility: "canon",
      quote: this.capture.selectedText,
      sourcePath: this.capture.sourcePath,
      from: this.capture.from,
      to: this.capture.to,
      line: this.capture.line,
    };
  }

  private render(): void {
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: "The selected text is captured as a fact. Nearby context is used only to identify the subject.",
    });

    this.contentEl.createEl("div", {
      cls: "owa-selection-note",
      text: this.capture.sourcePath || "Current note",
    });
    this.contentEl.createEl("div", {
      cls: "owa-selection-text",
      text: this.capture.selectedText.trim(),
    });

    const context = this.contentEl.createEl("details", {
      cls: "owa-selection-context",
    });
    context.createEl("summary", { text: "Nearby context" });
    context.createEl("div", {
      cls: "owa-selection-context-text",
      text: this.capture.contextText.trim(),
    });

    if (this.loading) {
      const loading = this.contentEl.createDiv({ cls: "owa-modal-loading" });
      setIcon(loading.createSpan({ cls: "owa-spinner" }), "loader-2");
      loading.appendText(" Extracting facts from the selection and nearby context…");
      return;
    }

    if (this.error) {
      this.contentEl.createEl("p", {
        cls: "owa-warning",
        text: this.error,
      });
    }

    if (this.drafts.length === 0) {
      this.contentEl.createEl("p", {
        cls: "owa-warning",
        text: "No facts were found. Cancel and try a larger selection, or add the text manually.",
      });
      return;
    }

    this.contentEl.createEl("div", {
      cls: "owa-manual-facts-heading",
      text: "Review facts before adding",
    });

    this.drafts.forEach((draft, index) => this.renderDraft(draft, index));

    const actions = this.contentEl.createDiv({ cls: "owa-modal-actions" });
    const cancel = actions.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());

    this.addButton = actions.createEl("button", {
      text: "Add to Story Bible",
      cls: "mod-cta",
    });
    this.addButton.addEventListener("click", () => void this.addSelected());
    this.updateAddButton();
  }

  private renderDraft(draft: ManualFactDraft, index: number): void {
    const card = this.contentEl.createDiv({ cls: "owa-manual-fact" });
    const head = card.createDiv({ cls: "owa-manual-fact-head" });
    const checkbox = head.createEl("input", { type: "checkbox" });
    checkbox.checked = this.checked.has(index);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) this.checked.add(index);
      else this.checked.delete(index);
      this.updateAddButton();
    });
    head.createSpan({ text: `Fact ${index + 1}` });

    const fields = card.createDiv({ cls: "owa-manual-fact-fields" });

    const category = this.field(fields, "Category");
    const categorySelect = category.createEl("select");
    for (const option of CATEGORY_ORDER) {
      categorySelect.createEl("option", { value: option, text: option });
    }
    categorySelect.value = draft.category;
    categorySelect.addEventListener("change", () => {
      draft.category = categorySelect.value;
      updatePreview();
    });

    const entity = this.field(fields, "Entity");
    const entityInput = entity.createEl("input", { type: "text" });
    entityInput.placeholder = "Character, place or concept";
    entityInput.value = draft.entity;
    entityInput.addEventListener("input", () => {
      draft.entity = entityInput.value;
      updatePreview();
      this.updateAddButton();
    });

    const attribute = this.field(fields, "Attribute");
    const attributeInput = attribute.createEl("input", { type: "text" });
    attributeInput.placeholder = "Note";
    attributeInput.value = draft.attribute;
    attributeInput.addEventListener("input", () => {
      draft.attribute = attributeInput.value;
      updatePreview();
      this.updateAddButton();
    });

    const visibility = this.field(fields, "Visibility");
    const visibilitySelect = visibility.createEl("select");
    for (const option of VISIBILITIES) {
      visibilitySelect.createEl("option", { value: option, text: option });
    }
    visibilitySelect.value = draft.visibility;
    visibilitySelect.addEventListener("change", () => {
      draft.visibility = visibilitySelect.value as Visibility;
      updatePreview();
    });

    const value = this.field(fields, "Value");
    const valueInput = value.createEl("textarea");
    valueInput.rows = 2;
    valueInput.value = draft.value;
    valueInput.addEventListener("input", () => {
      draft.value = valueInput.value;
      updatePreview();
      this.updateAddButton();
    });

    const quote = this.field(fields, "Evidence quote");
    const quoteInput = quote.createEl("textarea");
    quoteInput.rows = 2;
    quoteInput.value = draft.quote;
    quoteInput.addEventListener("input", () => {
      draft.quote = quoteInput.value;
    });

    const preview = card.createDiv({ cls: "owa-fact-preview" });
    const updatePreview = () => {
      const label =
        draft.attribute.trim() && draft.attribute.trim() !== "general"
          ? `**${draft.attribute.trim()}:** ${draft.value.trim()}`
          : draft.value.trim();
      const link = draft.sourcePath ? ` — [[${draft.sourcePath}]]` : "";
      preview.setText(`> - ${label}${link}`);
    };
    updatePreview();
  }

  private field(parent: HTMLElement, label: string): HTMLElement {
    const wrapper = parent.createDiv({ cls: "owa-manual-field" });
    wrapper.createEl("label", { text: label });
    return wrapper;
  }

  private selectedDrafts(): ManualFactDraft[] {
    return this.drafts.filter((_, index) => this.checked.has(index));
  }

  private updateAddButton(): void {
    if (!this.addButton) return;
    const selected = this.selectedDrafts();
    this.addButton.disabled =
      selected.length === 0 ||
      selected.some((draft) => !draft.entity.trim() || !draft.value.trim());
  }

  private async addSelected(): Promise<void> {
    const selected = this.selectedDrafts();
    if (selected.length === 0) {
      new Notice("OWA: select at least one fact.");
      return;
    }
    if (selected.some((draft) => !draft.entity.trim())) {
      new Notice("OWA: each selected fact needs an entity.");
      return;
    }
    if (selected.some((draft) => !draft.value.trim())) {
      new Notice("OWA: each selected fact needs a value.");
      return;
    }

    if (this.addButton) this.addButton.disabled = true;
    try {
      await this.service.addManualFacts(selected);
      this.close();
    } catch (error) {
      new Notice(
        `OWA: could not add facts to the Story Bible: ${error instanceof Error ? error.message : String(error)}`,
        10000,
      );
      if (this.addButton) this.addButton.disabled = false;
    }
  }
}
