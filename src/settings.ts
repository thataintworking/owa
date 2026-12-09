import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type OwaPlugin from "./main";
import { OllamaClient } from "./ollama";

export type AutoCheckScope = "paragraph" | "note";

export interface OwaSettings {
  host: string;
  model: string;
  temperature: number;
  disableThinking: boolean;
  autoCheck: boolean;
  autoCheckScope: AutoCheckScope;
  debounceMs: number;
  maxChars: number;
  minChars: number;
  extraInstructions: string;
  showStatusBar: boolean;
  continuityEnabled: boolean;
  storyBiblePath: string;
  canonSourcePath: string;
  continuityExcludes: string;
  conflictConfidence: number;
  autoOpenPanel: boolean;
}

export const DEFAULT_SETTINGS: OwaSettings = {
  host: "http://mimir.local:11434",
  model: "gemma4:26b",
  temperature: 0,
  disableThinking: true,
  autoCheck: true,
  autoCheckScope: "paragraph",
  debounceMs: 2500,
  maxChars: 6000,
  minChars: 20,
  extraInstructions: "",
  showStatusBar: true,
  continuityEnabled: true,
  storyBiblePath: "Story Bible.md",
  canonSourcePath: "",
  continuityExcludes: "Templates/\n.trash/\nAGENTS.md",
  conflictConfidence: 0.6,
  autoOpenPanel: true,
};

export class OwaSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: OwaPlugin,
  ) {
    super(app, plugin);
  }

  private makeClient(): OllamaClient {
    const { host, model, temperature, disableThinking } = this.plugin.settings;
    return new OllamaClient(host, model, { temperature, disableThinking });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Ollama Writing Assistant (OWA)" });
    containerEl.createEl("p", {
      text: "Inline grammar and style checking, plus a vault-wide Story Bible and continuity review, all powered by your Ollama server.",
    });

    new Setting(containerEl)
      .setName("Ollama host")
      .setDesc("The address of your Ollama server. This can be a machine on your LAN, for example http://mimir.local:11434.")
      .addText((text) =>
        text
          .setPlaceholder("http://localhost:11434")
          .setValue(this.plugin.settings.host)
          .onChange(async (value) => {
            this.plugin.settings.host = value.trim() || DEFAULT_SETTINGS.host;
            await this.plugin.saveSettings();
          }),
      );

    const modelSetting = new Setting(containerEl)
      .setName("Model")
      .setDesc("One model is used for grammar, Story Bible extraction and continuity adjudication. For example gemma4:26b, qwen3.8:27b or safe-llama:latest.")
      .addText((text) =>
        text
          .setPlaceholder("gemma4:26b")
          .setValue(this.plugin.settings.model)
          .onChange(async (value) => {
            this.plugin.settings.model = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    modelSetting.addButton((button) =>
      button.setButtonText("List models").onClick(async () => {
        button.setDisabled(true);
        button.setButtonText("Loading…");
        try {
          const models = await this.makeClient().listModels();
          if (models.length === 0) {
            new Notice("Ollama is running but has no models installed. Install a model on the Ollama server first.");
          } else {
            new Notice(`Installed models: ${models.join(", ")}`, 12000);
          }
        } catch (error) {
          new Notice(String(error instanceof Error ? error.message : error), 10000);
        } finally {
          button.setDisabled(false);
          button.setButtonText("List models");
        }
      }),
    );

    modelSetting.addButton((button) =>
      button.setButtonText("Test").onClick(async () => {
        button.setDisabled(true);
        button.setButtonText("Testing…");
        try {
          const models = await this.makeClient().listModels();
          const found = models.includes(this.plugin.settings.model);
          new Notice(
            found
              ? `Connected. ${this.plugin.settings.model} is installed.`
              : `Connected, but "${this.plugin.settings.model}" was not found. Available: ${models.join(", ") || "(none)"}`,
            10000,
          );
        } catch (error) {
          new Notice(String(error instanceof Error ? error.message : error), 10000);
        } finally {
          button.setDisabled(false);
          button.setButtonText("Test");
        }
      }),
    );

    containerEl.createEl("h3", { text: "Grammar and style checking" });

    new Setting(containerEl)
      .setName("Check while typing")
      .setDesc("Automatically look for issues after you pause typing. Suggestions appear as wavy underlines.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoCheck).onChange(async (value) => {
          this.plugin.settings.autoCheck = value;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        }),
      );

    new Setting(containerEl)
      .setName("Automatic check scope")
      .setDesc("Checking only the current paragraph is faster and keeps requests small.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("paragraph", "Current paragraph")
          .addOption("note", "Whole note")
          .setValue(this.plugin.settings.autoCheckScope)
          .onChange(async (value) => {
            this.plugin.settings.autoCheckScope = value as AutoCheckScope;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Pause before checking")
      .setDesc("Milliseconds to wait after the last keystroke (500–10000).")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "500";
        text.inputEl.max = "10000";
        text
          .setValue(String(this.plugin.settings.debounceMs))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.debounceMs = Number.isFinite(parsed)
              ? Math.min(10000, Math.max(500, Math.round(parsed)))
              : DEFAULT_SETTINGS.debounceMs;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Maximum characters per request")
      .setDesc(
        "Long selections and notes are split into chunks of this size at paragraph or sentence boundaries. Larger chunks mean fewer requests but slower feedback.",
      )
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "500";
        text.inputEl.max = "50000";
        text
          .setValue(String(this.plugin.settings.maxChars))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.maxChars = Number.isFinite(parsed)
              ? Math.min(50000, Math.max(500, Math.round(parsed)))
              : DEFAULT_SETTINGS.maxChars;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Minimum characters per request")
      .setDesc("Do not send tiny snippets to the model.")
      .addText((text) => {
        text.inputEl.type = "number";
        text.inputEl.min = "0";
        text.inputEl.max = "500";
        text
          .setValue(String(this.plugin.settings.minChars))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.minChars = Number.isFinite(parsed)
              ? Math.min(500, Math.max(0, Math.round(parsed)))
              : DEFAULT_SETTINGS.minChars;
            await this.plugin.saveSettings();
          });
      });

    containerEl.createEl("h3", { text: "Model behaviour" });

    new Setting(containerEl)
      .setName("Disable model thinking")
      .setDesc(
        "Send think:false to Ollama. Recommended for reasoning models such as gemma4 and qwen3.8, which otherwise may spend the whole response on hidden reasoning and return no output.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.disableThinking).onChange(async (value) => {
          this.plugin.settings.disableThinking = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Temperature")
      .setDesc("0 keeps the model deterministic. Higher values make suggestions more varied.")
      .addSlider((slider) =>
        slider
          .setLimits(0, 1, 0.1)
          .setValue(this.plugin.settings.temperature)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.temperature = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Extra grammar instructions")
      .setDesc("Optional guidance appended to the grammar system prompt, for example a spelling preference or tone.")
      .addTextArea((area) => {
        area.inputEl.rows = 3;
        area.inputEl.style.width = "100%";
        area
          .setPlaceholder("Prefer British spelling. Keep a formal tone.")
          .setValue(this.plugin.settings.extraInstructions)
          .onChange(async (value) => {
            this.plugin.settings.extraInstructions = value;
            await this.plugin.saveSettings();
          });
      });

    containerEl.createEl("h3", { text: "Story Bible and continuity" });

    new Setting(containerEl)
      .setName("Enable continuity features")
      .setDesc("Adds the OWA panel, Story Bible commands and vault-wide continuity checking.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.continuityEnabled).onChange(async (value) => {
          this.plugin.settings.continuityEnabled = value;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        }),
      );

    new Setting(containerEl)
      .setName("Story Bible path")
      .setDesc("The canonical note the continuity checker reads. It is created only after you approve the seed.")
      .addText((text) =>
        text
          .setPlaceholder("Story Bible.md")
          .setValue(this.plugin.settings.storyBiblePath)
          .onChange(async (value) => {
            this.plugin.settings.storyBiblePath = value.trim() || DEFAULT_SETTINGS.storyBiblePath;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Seed note path")
      .setDesc("Optional. Your existing Characters and Notes note. Leave blank to detect a note whose name contains Characters and Notes.")
      .addText((text) =>
        text
          .setPlaceholder("Luan Book 1 -- Characters and Notes.md")
          .setValue(this.plugin.settings.canonSourcePath)
          .onChange(async (value) => {
            this.plugin.settings.canonSourcePath = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Excluded files and folders")
      .setDesc("One per line. Prefixes, filenames or folder names to skip when scanning the vault.")
      .addTextArea((area) => {
        area.inputEl.rows = 4;
        area.inputEl.style.width = "100%";
        area
          .setPlaceholder("Templates/\n.trash/\nAGENTS.md")
          .setValue(this.plugin.settings.continuityExcludes)
          .onChange(async (value) => {
            this.plugin.settings.continuityExcludes = value;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Minimum conflict confidence")
      .setDesc("Only contradictions at or above this confidence are shown.")
      .addSlider((slider) =>
        slider
          .setLimits(0.3, 1, 0.05)
          .setValue(this.plugin.settings.conflictConfidence)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.conflictConfidence = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Open panel after scans")
      .setDesc("Show the Ollama Writing Assistant panel when a seed, scan or continuity check finishes.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoOpenPanel).onChange(async (value) => {
          this.plugin.settings.autoOpenPanel = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Review queue")
      .setDesc("Dismissed facts are remembered so they are not proposed again on every scan.")
      .addButton((button) =>
        button.setButtonText("Open panel").onClick(() => this.plugin.openPanel()),
      )
      .addButton((button) =>
        button.setButtonText("Reset dismissed facts").onClick(async () => {
          await this.plugin.service.resetDismissed();
          new Notice("OWA: dismissed facts reset. Run a scan to propose them again.");
        }),
      )
      .addButton((button) =>
        button.setButtonText("Reset ignored conflicts").onClick(async () => {
          await this.plugin.service.resetIgnoredConflicts();
          new Notice("OWA: ignored conflicts reset. Run Check continuity again.");
        }),
      );

    containerEl.createEl("h3", { text: "Interface" });

    new Setting(containerEl)
      .setName("Show status bar item")
      .setDesc("Display the current model, spinner and pending review count in the status bar.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showStatusBar).onChange(async (value) => {
          this.plugin.settings.showStatusBar = value;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        }),
      );
  }
}
