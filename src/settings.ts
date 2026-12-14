import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type OwaPlugin from "./main";
import { LlmClient, type LlmProvider } from "./llm";
import type { IgnoredGrammarRule } from "./types";

export type AutoCheckScope = "paragraph" | "note";

export interface OwaSettings {
  provider: LlmProvider;
  host: string;
  model: string;
  apiKey: string;
  temperature: number;
  disableThinking: boolean;
  autoCheck: boolean;
  checkOnOpen: boolean;
  autoCheckScope: AutoCheckScope;
  debounceMs: number;
  maxChars: number;
  minChars: number;
  extraInstructions: string;
  showStatusBar: boolean;
  ignoredGrammarRules: IgnoredGrammarRule[];
  continuityEnabled: boolean;
  multiStory: boolean;
  storyBiblePath: string;
  continuityExcludes: string;
  conflictConfidence: number;
  autoOpenPanel: boolean;
}

export const DEFAULT_SETTINGS: OwaSettings = {
  provider: "ollama",
  host: "http://mimir.local:11434",
  model: "gemma4:26b",
  apiKey: "",
  temperature: 0,
  disableThinking: true,
  autoCheck: true,
  checkOnOpen: false,
  autoCheckScope: "paragraph",
  debounceMs: 2500,
  maxChars: 6000,
  minChars: 20,
  extraInstructions: "",
  showStatusBar: true,
  ignoredGrammarRules: [],
  continuityEnabled: true,
  multiStory: false,
  storyBiblePath: "Story Bible.md",
  continuityExcludes: "Templates/\n.trash/\nAGENTS.md",
  conflictConfidence: 0.6,
  autoOpenPanel: true,
};

function shortenedSettingValue(value: string, max = 70): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export class OwaSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: OwaPlugin,
  ) {
    super(app, plugin);
  }

  private makeClient(): LlmClient {
    const { provider, host, model, apiKey, temperature, disableThinking } = this.plugin.settings;
    return new LlmClient(host, model, {
      provider,
      apiKey,
      temperature,
      disableThinking,
    });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const isOpenAi = this.plugin.settings.provider === "openai";

    containerEl.createEl("h2", { text: "Ollama Writing Assistant (OWA)" });
    containerEl.createEl("p", {
      text: "Inline grammar and style checking, plus a Story Bible and continuity review for one story or several story folders, powered by Ollama or another OpenAI-compatible API.",
    });

    new Setting(containerEl)
      .setName("Provider")
      .setDesc("Ollama is the default and recommended provider. OpenAI-compatible uses the standard /v1/chat/completions API.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("ollama", "Ollama (default)")
          .addOption("openai", "OpenAI-compatible")
          .setValue(this.plugin.settings.provider)
          .onChange(async (value) => {
            this.plugin.settings.provider = value as LlmProvider;
            await this.plugin.saveSettings();
            this.display();
          }),
      );

    new Setting(containerEl)
      .setName(isOpenAi ? "API base URL" : "Ollama host")
      .setDesc(
        isOpenAi
          ? "The base URL of your OpenAI-compatible server, for example http://localhost:1234/v1. Include /v1 if your server uses a custom path."
          : "The address of your Ollama server. This can be a machine on your LAN, for example http://mimir.local:11434.",
      )
      .addText((text) =>
        text
          .setPlaceholder(isOpenAi ? "http://localhost:1234/v1" : "http://localhost:11434")
          .setValue(this.plugin.settings.host)
          .onChange(async (value) => {
            this.plugin.settings.host = value.trim() || DEFAULT_SETTINGS.host;
            await this.plugin.saveSettings();
          }),
      );

    if (isOpenAi) {
      new Setting(containerEl)
        .setName("API key")
        .setDesc("Optional. Sent as a Bearer token. Stored in this plugin's data file.")
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "off";
          text
            .setPlaceholder("Optional API key")
            .setValue(this.plugin.settings.apiKey)
            .onChange(async (value) => {
              this.plugin.settings.apiKey = value.trim();
              await this.plugin.saveSettings();
            });
        });
    }

    const modelSetting = new Setting(containerEl)
      .setName("Model")
      .setDesc(
        isOpenAi
          ? "One model is used for grammar, Story Bible extraction and continuity adjudication. Use the exact model ID your server expects, for example gpt-4o-mini or llama-3.1-8b-instruct."
          : "One model is used for grammar, Story Bible extraction and continuity adjudication. For example gemma4:26b, qwen3.8:27b or safe-llama:latest.",
      )
      .addText((text) =>
        text
          .setPlaceholder(isOpenAi ? "gpt-4o-mini" : "gemma4:26b")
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
        const serverName = isOpenAi ? "OpenAI-compatible server" : "Ollama";
        try {
          const models = await this.makeClient().listModels();
          if (models.length === 0) {
            new Notice(
              `${serverName} returned no models. Enter the model name manually if your server does not support model listing.`,
            );
          } else {
            new Notice(`Models: ${models.join(", ")}`, 12000);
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
              ? `Connected. ${this.plugin.settings.model} is available.`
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
      .setName("Check when opening notes")
      .setDesc(
        "Run a whole-note grammar check when Obsidian starts or when you switch to a Markdown note. Long notes can take a while.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.checkOnOpen).onChange(async (value) => {
          this.plugin.settings.checkOnOpen = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Automatic check scope")
      .setDesc(
        "Checking only the edited paragraph is faster and keeps requests small. Whole note rechecks the entire note after each typing pause.",
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("paragraph", "Edited paragraph")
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

    if (!isOpenAi) {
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
    }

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

    containerEl.createEl("h3", { text: "Ignored grammar suggestions" });

    const ignoredRules = this.plugin.settings.ignoredGrammarRules;
    if (ignoredRules.length === 0) {
      containerEl.createEl("p", {
        cls: "setting-item-description",
        text: "No ignored grammar suggestions. Use Ignore → This occurrence or Everywhere on a grammar suggestion.",
      });
    } else {
      for (const rule of ignoredRules) {
        const scope =
          rule.scope === "everywhere"
            ? "Everywhere"
            : `This occurrence${rule.notePath ? ` · ${rule.notePath}` : ""}`;
        const details = [rule.type, scope];
        if (rule.excerpt) details.push(`“${shortenedSettingValue(rule.excerpt, 90)}”`);

        new Setting(containerEl)
          .setName(
            `${shortenedSettingValue(rule.original)} → ${shortenedSettingValue(rule.suggestion || "(delete)")}`,
          )
          .setDesc(details.join(" · "))
          .addButton((button) =>
            button.setButtonText("Remove").onClick(async () => {
              this.plugin.settings.ignoredGrammarRules =
                this.plugin.settings.ignoredGrammarRules.filter((item) => item !== rule);
              await this.plugin.saveSettings();
              this.display();
              new Notice("OWA: ignored grammar suggestion removed.");
            }),
          );
      }
    }

    new Setting(containerEl)
      .setName("Reset ignored grammar suggestions")
      .setDesc("Remove all saved grammar ignore rules. Run a grammar check to see the suggestions again.")
      .addButton((button) =>
        button.setButtonText("Reset").onClick(async () => {
          this.plugin.settings.ignoredGrammarRules = [];
          await this.plugin.saveSettings();
          this.display();
          new Notice("OWA: ignored grammar suggestions reset.");
        }),
      );

    containerEl.createEl("h3", { text: "Story Bible and continuity" });

    new Setting(containerEl)
      .setName("Enable continuity features")
      .setDesc("Adds the OWA panel, Story Bible commands and continuity checking.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.continuityEnabled).onChange(async (value) => {
          this.plugin.settings.continuityEnabled = value;
          await this.plugin.saveSettings();
          this.plugin.refreshStatusBar();
        }),
      );

    new Setting(containerEl)
      .setName("Continuity scope")
      .setDesc("Use one Story Bible for the vault, or designate multiple story folders with one Story Bible each.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("single", "Single story")
          .addOption("multi", "Multiple stories")
          .setValue(this.plugin.settings.multiStory ? "multi" : "single")
          .onChange(async (value) => {
            const multi = value === "multi";
            this.plugin.settings.multiStory = multi;
            await this.plugin.saveSettings();
            if (multi) await this.plugin.migrateSingleStoryToMulti();
            await this.plugin.reconfigureStories();
            this.display();
          }),
      );

    if (this.plugin.settings.multiStory) {
      containerEl.createEl("h4", { text: "Stories" });
      const stories = this.plugin.storyManager.getStories();
      if (stories.length === 0) {
        containerEl.createEl("p", {
          cls: "setting-item-description",
          text: "No story folders designated yet. Add a folder below or right-click a folder and choose OWA: designate as story folder.",
        });
      } else {
        for (const story of stories) {
          new Setting(containerEl)
            .setName(story.name)
            .setDesc(`${story.folder} · ${story.bibleFile}`)
            .addButton((button) =>
              button.setButtonText("Edit").onClick(() => {
                this.plugin.openStoryDesignation(story.folder, story, () => this.display());
              }),
            )
            .addButton((button) =>
              button.setButtonText("Remove").onClick(async () => {
                try {
                  await this.plugin.storyManager.removeStory(story);
                  await this.plugin.reconfigureStories();
                  this.display();
                  new Notice("OWA: story designation removed. Story files and cache were kept.");
                } catch (error) {
                  new Notice(`OWA: could not remove the story: ${error instanceof Error ? error.message : String(error)}`);
                }
              }),
            );
        }
      }

      new Setting(containerEl)
        .setName("Add story folder")
        .setDesc("Choose a folder, then set its story name and Story Bible filename. A .owa folder will be created inside it.")
        .addButton((button) =>
          button.setButtonText("Choose folder").onClick(() => {
            this.plugin.openStoryFolderPicker(() => this.display());
          }),
        );

      new Setting(containerEl)
        .setName("Refresh stories")
        .setDesc("Re-read .owa/story.json manifests from story folders.")
        .addButton((button) =>
          button.setButtonText("Refresh").onClick(async () => {
            await this.plugin.storyManager.discover();
            await this.plugin.reconfigureStories();
            this.display();
            new Notice("OWA: story folders refreshed.");
          }),
        );
    } else {
      new Setting(containerEl)
        .setName("Story Bible path")
        .setDesc("The canonical note the continuity checker reads. It is created only after you approve the review.")
        .addText((text) =>
          text
            .setPlaceholder("Story Bible.md")
            .setValue(this.plugin.settings.storyBiblePath)
            .onChange(async (value) => {
              this.plugin.settings.storyBiblePath = value.trim() || DEFAULT_SETTINGS.storyBiblePath;
              await this.plugin.saveSettings();
            }),
        );
    }

    new Setting(containerEl)
      .setName("Excluded files and folders")
      .setDesc("One per line. Prefixes, filenames or folder names to skip when scanning. Story folders may add their own exclusions.")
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
      .setDesc("Show the Ollama Writing Assistant panel when file induction, a scan or a continuity check finishes.")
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
