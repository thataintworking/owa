import {
  FuzzySuggestModal,
  Modal,
  Notice,
  normalizePath,
  type App,
  type TFolder,
} from "obsidian";
import type { StoryManager, StoryProfile } from "./stories";

function folderName(folder: string): string {
  const parts = normalizePath(folder).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

export class StoryDesignationModal extends Modal {
  constructor(
    app: App,
    private readonly manager: StoryManager,
    private readonly folder: string,
    private readonly existing: StoryProfile | null,
    private readonly onSaved: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.existing ? "Edit story folder" : "Designate story folder");
    this.contentEl.addClass("owa-story-modal");

    this.contentEl.createEl("p", {
      cls: "owa-selection-note",
      text: this.folder,
    });

    const name = this.field("Story name", "text");
    name.value = this.existing?.name ?? folderName(this.folder);

    const bible = this.field("Story Bible filename", "text");
    bible.value = this.existing?.bibleFile ?? "Story Bible.md";

    const excludes = this.field("Extra exclusions", "textarea") as HTMLTextAreaElement;
    excludes.rows = 3;
    excludes.value = this.existing?.excludes ?? "";
    excludes.placeholder = "One per line. These apply only to this story.";

    const actions = this.contentEl.createDiv({ cls: "owa-modal-actions" });
    const cancel = actions.createEl("button", { text: "Cancel" });
    cancel.addEventListener("click", () => this.close());
    const save = actions.createEl("button", {
      text: this.existing ? "Save story" : "Designate folder",
      cls: "mod-cta",
    });
    save.addEventListener("click", () => void this.submit(name, bible, excludes, save));
  }

  private field(label: string, type: "text" | "textarea"): HTMLInputElement | HTMLTextAreaElement {
    const wrapper = this.contentEl.createDiv({ cls: "owa-manual-field" });
    wrapper.createEl("label", { text: label });
    return type === "text"
      ? wrapper.createEl("input", { type: "text" })
      : wrapper.createEl("textarea");
  }

  private async submit(
    name: HTMLInputElement | HTMLTextAreaElement,
    bible: HTMLInputElement | HTMLTextAreaElement,
    excludes: HTMLInputElement | HTMLTextAreaElement,
    button: HTMLButtonElement,
  ): Promise<void> {
    button.disabled = true;
    try {
      if (this.existing) {
        await this.manager.updateStory(this.existing, name.value, bible.value, excludes.value);
      } else {
        await this.manager.designate(this.folder, name.value, bible.value, excludes.value);
      }
      this.onSaved();
      this.close();
    } catch (error) {
      new Notice(`OWA: ${error instanceof Error ? error.message : String(error)}`, 10000);
      button.disabled = false;
    }
  }
}

export class StoryFolderPickerModal extends FuzzySuggestModal<TFolder> {
  constructor(
    app: App,
    private readonly folders: TFolder[],
    private readonly onChoose: (folder: TFolder) => void,
  ) {
    super(app);
    this.setPlaceholder("Choose a folder to designate as a story");
  }

  getItems(): TFolder[] {
    return this.folders;
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    this.onChoose(folder);
  }
}
