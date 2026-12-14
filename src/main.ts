import {
  MarkdownView,
  Notice,
  normalizePath,
  Plugin,
  setIcon,
  TFolder,
  type Editor,
  type WorkspaceLeaf,
} from "obsidian";
import { EditorView } from "@codemirror/view";
import {
  clearIssuesEffect,
  getIssues,
  grammarExtension,
  removeIssueEffect,
  setIssuesEffect,
  suppressAutoCheck,
} from "./editor";
import { LlmClient } from "./llm";
import {
  GRAMMAR_CONTEXT_SIMILARITY,
  createGrammarRuleId,
  filterIgnoredGrammarIssues,
  grammarAnchor,
  grammarContextSimilarity,
  ignoredGrammarRuleKey,
} from "./grammar-ignore";
import { mergeGrammarIssues } from "./grammar-merge";
import {
  RESPONSE_SCHEMA,
  buildMessages,
  extractJson,
  locateIssues,
  maskIgnoredRegions,
  splitIntoChunks,
} from "./prompt";
import {
  DEFAULT_SETTINGS,
  OwaSettingTab,
  type OwaSettings,
} from "./settings";
import type {
  GrammarIgnoreScope,
  GrammarIssue,
  GrammarSnapshot,
  OwaPanelTab,
} from "./types";
import { confirmCloudConsent } from "./continuity/consent";
import { AddSelectionToStoryBibleModal } from "./continuity/add-selection-modal";
import { AddFactsFromFilesModal } from "./continuity/add-files-modal";
import { ContinuityService } from "./continuity/service";
import type { ContinuityCache, SelectionCapture } from "./continuity/types";
import { OWA_VIEW_TYPE, OwaView } from "./continuity/view";
import { isPathInStory, StoryManager, type StoryProfile } from "./stories";
import { StoryDesignationModal, StoryFolderPickerModal } from "./story-modal";

interface CheckOptions {
  mask: boolean;
  silent: boolean;
  source: "auto" | "open" | "manual";
  /** Split long selections or notes into several smaller requests. */
  chunk: boolean;
}

function getCMView(view: MarkdownView): EditorView | null {
  const candidate = (view.editor as unknown as { cm?: EditorView }).cm;
  if (candidate && typeof candidate.dispatch === "function" && candidate.state) {
    return candidate;
  }
  return null;
}

function blockRange(view: EditorView, pos: number): { from: number; to: number } | null {
  const doc = view.state.doc;
  let line = doc.lineAt(Math.min(pos, doc.length));

  // On an empty line, attach the check to the nearest non-empty line above.
  if (line.text.trim() === "") {
    let number = line.number;
    while (number > 1 && doc.line(number).text.trim() === "" && line.number - number < 3) number--;
    line = doc.line(number);
    if (line.text.trim() === "") return null;
  }

  let start = line.number;
  let end = line.number;
  while (start > 1 && doc.line(start - 1).text.trim() !== "") start--;
  while (end < doc.lines && doc.line(end + 1).text.trim() !== "") end++;

  const from = doc.line(start).from;
  const to = doc.line(end).to;
  return to > from ? { from, to } : null;
}

/** Expand a changed range to the paragraph blocks it touches. */
function blockRangeForChange(
  view: EditorView,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const doc = view.state.doc;
  const start = blockRange(view, Math.min(from, doc.length));
  const end = blockRange(view, Math.min(Math.max(to, from), doc.length));
  const blockFrom = start?.from ?? from;
  const blockTo = Math.max(start?.to ?? to, end?.to ?? to);
  return blockTo > blockFrom ? { from: blockFrom, to: blockTo } : null;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function shortened(value: string, max = 70): string {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export default class OwaPlugin extends Plugin {
  settings: OwaSettings = { ...DEFAULT_SETTINGS };
  service!: ContinuityService;
  storyManager!: StoryManager;

  private statusBar: HTMLElement | null = null;
  private statusIcon: HTMLElement | null = null;
  private statusText: HTMLElement | null = null;
  private statusNav: HTMLElement | null = null;
  private autoCheckTimer: number | null = null;
  private openCheckTimer: number | null = null;
  private inFlight = 0;
  private lastIssueCount = 0;
  private lastErrorAt = 0;
  private progress: string | null = null;
  private requestEpoch = new WeakMap<EditorView, number>();
  private checkCounts = new WeakMap<EditorView, number>();
  private pendingAutoCheckRanges = new WeakMap<EditorView, { from: number; to: number }>();
  private lastActiveCMView: EditorView | null = null;
  private lastOpenCheck: { path: string; at: number } | null = null;
  private layoutReady = false;
  private lastPanelTab: OwaPanelTab = "review";
  private grammarIssueListeners = new Set<() => void>();
  private grammarListeners = new Set<() => void>();

  async onload(): Promise<void> {
    await this.loadSettings();

    const pluginDir = this.manifest.dir ?? ".obsidian/plugins/ollama-writing-assistant";
    this.storyManager = new StoryManager(this.app, pluginDir);
    if (this.settings.multiStory) await this.storyManager.discover();

    this.service = new ContinuityService({
      app: this.app,
      pluginDir,
      getSettings: () => this.settings,
      notify: (message, duration) => new Notice(message, duration),
      confirmCloud: (action, detail) =>
        confirmCloudConsent(this.app, action, detail, this.settings.model, this.settings.host),
      openPanel: () => void this.openPanel(),
      isMultiStory: () => this.settings.multiStory,
    });
    await this.service.init();
    await this.syncActiveStory();
    this.register(
      this.service.onChange(() => {
        this.refreshStatusBar();
        if (!this.service.getWork().working) void this.syncActiveStory();
      }),
    );
    this.addSettingTab(new OwaSettingTab(this.app, this));

    const refreshStoryBible = (): void => {
      void this.service
        .refreshBibleFacts()
        .then((changed) => {
          if (changed) this.service.refreshUI();
        })
        .catch((error) => console.error("OWA Story Bible refresh failed", error));
    };
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file.path === this.service.getStoryBiblePath()) refreshStoryBible();
      }),
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file.path === this.service.getStoryBiblePath()) refreshStoryBible();
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (file.path === this.service.getStoryBiblePath()) refreshStoryBible();
        if (this.settings.multiStory && file instanceof TFolder) {
          void this.reconfigureStories();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        let grammarRulesChanged = false;
        for (const rule of this.settings.ignoredGrammarRules) {
          if (rule.scope === "occurrence" && rule.notePath === oldPath) {
            rule.notePath = file.path;
            grammarRulesChanged = true;
          }
        }
        if (grammarRulesChanged) void this.saveSettings();

        if (
          file.path === this.service.getStoryBiblePath() ||
          oldPath === this.service.getStoryBiblePath()
        ) {
          refreshStoryBible();
        }
        if (this.settings.multiStory && file instanceof TFolder) {
          void this.reconfigureStories();
        }
      }),
    );

    this.registerView(OWA_VIEW_TYPE, (leaf) => new OwaView(leaf, this));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        this.syncIssueCount();
        this.refreshStatusBar();
        this.emitGrammarIssuesChange();
        if (leaf?.view instanceof MarkdownView) {
          void this.syncActiveStoryForPath(leaf.view.file?.path ?? null);
          this.scheduleOpenCheck();
        }
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        const active = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (active) {
          void this.syncActiveStoryForPath(active.file?.path ?? null);
          this.scheduleOpenCheck();
        }
      }),
    );

    this.registerEditorExtension(
      grammarExtension({
        onDocumentChanged: (view, ranges) => this.scheduleAutoCheck(view, ranges),
        onIssuesChanged: (view) => {
          this.lastIssueCount = getIssues(view.state).length;
          this.emitGrammarIssuesChange();
          this.refreshStatusBar();
        },
        onIgnore: (view, issue, scope) => {
          void this.ignoreGrammarSuggestion(view, issue, scope);
        },
        isInklingEnabled: () => this.isInklingEnabled(),
        onInkling: (view, issue) => this.convertGrammarIssueToInkling(view, issue),
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        if (!this.getActiveCMView()) return;
        menu.addItem((item) =>
          item
            .setTitle("Check writing with OWA")
            .setIcon("spell-check")
            .onClick(() => void this.checkActiveView()),
        );
        menu.addItem((item) =>
          item
            .setTitle("OWA: next suggestion")
            .setIcon("arrow-down")
            .onClick(() => this.goToSuggestion("next")),
        );
        menu.addItem((item) =>
          item
            .setTitle("OWA: previous suggestion")
            .setIcon("arrow-up")
            .onClick(() => this.goToSuggestion("previous")),
        );

        if (
          this.settings.continuityEnabled &&
          this.app.workspace.getActiveFile()?.path !== this.service.getStoryBiblePath() &&
          this.isPathInActiveStory(this.app.workspace.getActiveFile()?.path ?? "") &&
          editor.getSelection().trim()
        ) {
          menu.addItem((item) =>
            item
              .setTitle("OWA: add selection to Story Bible…")
              .setIcon("book-plus")
              .onClick(() => void this.addSelectionToStoryBible(editor)),
          );
        }

        menu.addItem((item) =>
          item
            .setTitle("OWA: extract facts from this note")
            .setIcon("file-search")
            .onClick(() => void this.service.extractCurrentNote()),
        );
        menu.addItem((item) =>
          item
            .setTitle("Open Ollama Writing Assistant")
            .setIcon("book-open")
            .onClick(() => void this.openPanel()),
        );
      }),
    );

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!this.settings.multiStory || !(file instanceof TFolder)) return;
        if (!file.path || file.path === "/") return;
        if (file.path.split("/").some((part) => part.startsWith("."))) return;
        const existing =
          this.storyManager.getStories().find((story) => story.folder === file.path) ?? null;
        menu.addItem((item) =>
          item
            .setTitle(existing ? "OWA: edit story settings" : "OWA: designate as story folder")
            .setIcon("book-open")
            .onClick(() => this.openStoryDesignation(file.path, existing)),
        );
      }),
    );

    this.setupStatusBar();

    this.addRibbonIcon("spell-check", "Check writing with OWA", () => {
      void this.checkActiveView();
    });
    this.addRibbonIcon("book-open", "Open Ollama Writing Assistant", () => {
      void this.openPanel();
    });

    this.addCommand({
      id: "open-panel",
      name: "Open panel",
      callback: () => void this.openPanel(),
    });

    this.addCommand({
      id: "check-writing",
      name: "Check writing (selection or note)",
      callback: () => void this.checkActiveView(),
    });

    this.addCommand({
      id: "check-current-paragraph",
      name: "Check current paragraph",
      callback: () => void this.checkActiveView(true),
    });

    this.addCommand({
      id: "apply-all-suggestions",
      name: "Apply all suggestions in the active note",
      callback: () => this.applyAllSuggestions(),
    });

    this.addCommand({
      id: "clear-suggestions",
      name: "Clear suggestions in the active note",
      callback: () => this.clearSuggestions(),
    });

    this.addCommand({
      id: "next-grammar-suggestion",
      name: "Go to next grammar suggestion",
      callback: () => this.goToSuggestion("next"),
    });

    this.addCommand({
      id: "previous-grammar-suggestion",
      name: "Go to previous grammar suggestion",
      callback: () => this.goToSuggestion("previous"),
    });

    this.addCommand({
      id: "add-reference-facts",
      name: "Story Bible: add reference facts",
      callback: () => this.openAddFactsModal(),
    });

    this.addCommand({
      id: "extract-current-note",
      name: "Story Bible: extract facts from current note",
      callback: () => void this.service.extractCurrentNote(),
    });

    this.addCommand({
      id: "scan-story-files",
      name: "Continuity: scan story files for facts",
      callback: () => void this.service.scanVault(),
    });

    this.addCommand({
      id: "check-continuity",
      name: "Continuity: check for contradictions",
      callback: () => void this.service.checkContinuity(),
    });

    this.app.workspace.onLayoutReady(() => {
      this.layoutReady = true;
      this.scheduleOpenCheck();
      if (this.settings.multiStory) void this.reconfigureStories();

      // The file index can be incomplete while onload runs. Re-read the Story
      // Bible once the workspace is ready so a restored cache cannot leave the
      // continuity panel showing stale (or zero) canon facts.
      void this.service.refreshBibleFacts().then(() => {
        this.service.refreshUI();
        this.refreshStatusBar();
        if (
          this.settings.autoOpenPanel &&
          (this.service.getPendingCount() > 0 || this.service.getConflictCount() > 0)
        ) {
          void this.openPanel();
        }
      });
    });
  }

  onunload(): void {
    if (this.autoCheckTimer !== null) {
      window.clearTimeout(this.autoCheckTimer);
      this.autoCheckTimer = null;
    }
    if (this.openCheckTimer !== null) {
      window.clearTimeout(this.openCheckTimer);
      this.openCheckTimer = null;
    }
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.ignoredGrammarRules = Array.isArray(this.settings.ignoredGrammarRules)
      ? [...this.settings.ignoredGrammarRules]
      : [];
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshStatusBar();
  }

  isGrammarChecking(): boolean {
    return this.inFlight > 0;
  }

  isInklingEnabled(): boolean {
    const internal = this.app as unknown as {
      plugins?: {
        enabledPlugins?: Set<string>;
        plugins?: Record<string, unknown>;
      };
    };
    const plugins = internal.plugins;
    return Boolean(
      plugins?.enabledPlugins?.has("inkling-markup") ||
        plugins?.plugins?.["inkling-markup"],
    );
  }

  onGrammarStateChange(listener: () => void): () => void {
    this.grammarListeners.add(listener);
    return () => {
      this.grammarListeners.delete(listener);
    };
  }

  private emitGrammarState(): void {
    for (const listener of this.grammarListeners) {
      try {
        listener();
      } catch (error) {
        console.error("OWA grammar listener error", error);
      }
    }
  }

  onGrammarIssuesChange(listener: () => void): () => void {
    this.grammarIssueListeners.add(listener);
    return () => {
      this.grammarIssueListeners.delete(listener);
    };
  }

  private emitGrammarIssuesChange(): void {
    for (const listener of this.grammarIssueListeners) {
      try {
        listener();
      } catch (error) {
        console.error("OWA grammar issue listener error", error);
      }
    }
  }

  getLastPanelTab(): OwaPanelTab {
    return this.lastPanelTab;
  }

  setLastPanelTab(tab: OwaPanelTab): void {
    this.lastPanelTab = tab;
  }

  getGrammarSnapshot(): GrammarSnapshot | null {
    const view = this.getCheckCMView();
    if (!view) return null;
    return {
      path: this.getFilePathForView(view),
      issues: [...getIssues(view.state)].sort((left, right) => left.from - right.from),
    };
  }

  focusGrammarIssue(id: string): boolean {
    const view = this.getCheckCMView();
    if (!view) return false;

    const issue = getIssues(view.state).find((item) => item.id === id);
    if (!issue) return false;

    const leaf = this.getLeafForView(view);
    if (leaf) void this.app.workspace.revealLeaf(leaf);

    view.dispatch({
      selection: { anchor: issue.to },
      effects: EditorView.scrollIntoView(issue.from, { y: "center" }),
    });
    view.focus();
    return true;
  }

  private setupStatusBar(): void {
    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("owa-status-bar");
    this.statusIcon = this.statusBar.createSpan({ cls: "owa-status-icon" });
    this.statusText = this.statusBar.createSpan({ cls: "owa-status-text" });

    const nav = this.statusBar.createSpan({ cls: "owa-status-nav is-hidden" });
    this.statusNav = nav;

    const previous = nav.createEl("button", {
      cls: "owa-status-nav-button",
      attr: {
        type: "button",
        title: "Previous grammar suggestion",
        "aria-label": "Previous grammar suggestion",
      },
    });
    setIcon(previous, "chevron-left");
    previous.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.goToSuggestion("previous");
    });
    const next = nav.createEl("button", {
      cls: "owa-status-nav-button",
      attr: {
        type: "button",
        title: "Next grammar suggestion",
        "aria-label": "Next grammar suggestion",
      },
    });
    setIcon(next, "chevron-right");
    next.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.goToSuggestion("next");
    });
    setIcon(this.statusIcon, "book-open");
    this.statusBar.addEventListener("click", () => {
      void this.openPanel();
    });
    this.refreshStatusBar();
  }

  refreshStatusBar(): void {
    if (!this.statusBar) return;
    this.statusBar.style.display = this.settings.showStatusBar ? "" : "none";

    const work = this.service?.getWork() ?? {
      working: false,
      stage: "idle",
      current: 0,
      total: 0,
    };
    const pending = this.service?.getPendingCount() ?? 0;
    const conflicts = this.service?.getConflictCount() ?? 0;
    const working = work.working;

    const activeEditor = this.getActiveCMView();
    const issueCount = activeEditor ? getIssues(activeEditor.state).length : 0;
    if (!working) this.lastIssueCount = issueCount;
    this.statusNav?.classList.toggle("is-hidden", issueCount === 0);

    if (this.statusIcon) {
      const iconName = working ? "loader-2" : "book-open";
      if (this.statusIcon.dataset.owaIcon !== iconName) {
        setIcon(this.statusIcon, iconName);
        this.statusIcon.dataset.owaIcon = iconName;
      }
      this.statusIcon.classList.toggle("is-working", working);
    }

    let text = "OWA: ready";
    if (working) {
      text = `OWA: ${work.stage}${work.total > 1 ? ` ${Math.min(work.current, work.total)}/${work.total}` : ""}`;
    } else {
      const parts: string[] = [];
      if (issueCount > 0) {
        parts.push(`${issueCount} suggestion${issueCount === 1 ? "" : "s"}`);
      }
      if (pending > 0) parts.push(`${pending} pending`);
      if (conflicts > 0 && parts.length === 0) {
        parts.push(`${conflicts} conflict${conflicts === 1 ? "" : "s"}`);
      }
      if (parts.length > 0) text = `OWA: ${parts.join(" · ")}`;
    }

    this.statusText?.setText(text);
    this.statusBar.setAttribute(
      "aria-label",
      `${this.settings.model} at ${this.settings.host} · click to open Ollama Writing Assistant${issueCount > 0 ? " · use the arrows for the next or previous suggestion" : ""}`,
    );
  }

  async openPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(OWA_VIEW_TYPE);
    let leaf = existing[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf("tab");
      await leaf.setViewState({ type: OWA_VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  openAddFactsModal(): void {
    if (!this.settings.continuityEnabled) {
      new Notice("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.service.getWork().working) {
      new Notice("OWA: another operation is already running.");
      return;
    }
    if (this.settings.multiStory && !this.service.getActiveStory()) {
      new Notice("OWA: no active story. Open a note inside a story folder.");
      return;
    }
    new AddFactsFromFilesModal(this.app, this.service).open();
  }

  private getActiveMarkdownPath(): string | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file) return active.file.path;
    if (this.lastActiveCMView?.dom.isConnected) {
      return this.getFilePathForView(this.lastActiveCMView) || null;
    }
    return null;
  }

  private isPathInActiveStory(path: string): boolean {
    if (!this.settings.multiStory) return true;
    const story = this.service.getActiveStory();
    return Boolean(story && isPathInStory(path, story));
  }

  private async syncActiveStoryForPath(path: string | null): Promise<void> {
    if (!this.settings.multiStory || this.service.getWork().working) return;
    const story = path ? this.storyManager.inferFromPath(path) : null;
    this.storyManager.setActiveStory(story);
    await this.service.setActiveStory(story);
    this.refreshStatusBar();
  }

  private async syncActiveStory(): Promise<void> {
    if (!this.settings.multiStory) {
      this.storyManager.setActiveStory(null);
      await this.service.setActiveStory(null);
      return;
    }

    const path = this.getActiveMarkdownPath();
    const story = path !== null
      ? this.storyManager.inferFromPath(path)
      : this.storyManager.getActiveStory();
    this.storyManager.setActiveStory(story);
    await this.service.setActiveStory(story);
    this.refreshStatusBar();
  }

  async reconfigureStories(): Promise<void> {
    if (this.settings.multiStory) await this.storyManager.discover();
    if (this.service.getWork().working) {
      new Notice("OWA: wait for the current operation to finish before changing stories.");
      return;
    }
    await this.syncActiveStory();
  }

  openStoryDesignation(
    folder: string,
    existing: StoryProfile | null = null,
    after?: () => void,
  ): void {
    new StoryDesignationModal(
      this.app,
      this.storyManager,
      folder,
      existing,
      () => {
        void this.reconfigureStories().then(() => after?.());
      },
    ).open();
  }

  openStoryFolderPicker(after?: () => void): void {
    const existing = this.storyManager.getStories().map((story) => story.folder);
    const overlapsExisting = (path: string): boolean =>
      existing.some(
        (folder) =>
          path === folder ||
          path.startsWith(`${folder}/`) ||
          folder.startsWith(`${path}/`),
      );
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder)
      .filter(
        (folder) =>
          Boolean(folder.path) &&
          folder.path !== "/" &&
          !folder.path.split("/").some((part) => part.startsWith(".")) &&
          !overlapsExisting(folder.path),
      )
      .sort((left, right) => left.path.localeCompare(right.path));

    if (folders.length === 0) {
      new Notice("OWA: no eligible folders are available.");
      return;
    }
    new StoryFolderPickerModal(this.app, folders, (folder) => {
      this.openStoryDesignation(folder.path, null, after);
    }).open();
  }

  async migrateSingleStoryToMulti(): Promise<void> {
    await this.storyManager.discover();
    if (this.storyManager.getStories().length > 0) return;
    const raw = this.settings.storyBiblePath.trim() || "Story Bible.md";
    const biblePath = normalizePath(raw.toLowerCase().endsWith(".md") ? raw : `${raw}.md`);
    const slash = biblePath.lastIndexOf("/");
    if (slash <= 0) return;

    const folder = biblePath.slice(0, slash);
    const bibleFile = biblePath.slice(slash + 1);
    if (folder.split("/").some((part) => part.startsWith("."))) return;
    const tfolder = this.app.vault.getAbstractFileByPath(folder);
    if (!(tfolder instanceof TFolder)) return;

    try {
      const story = await this.storyManager.designate(
        folder,
        folder.split("/").pop() || folder,
        bibleFile,
        "",
      );
      await this.copyLegacyStoryData(story);
      new Notice("OWA: the current single Story Bible was added as a story folder.");
    } catch (error) {
      console.error("OWA: single-story migration failed", error);
    }
  }

  private async copyLegacyStoryData(story: StoryProfile): Promise<void> {
    const pluginDir = this.manifest.dir ?? ".obsidian/plugins/ollama-writing-assistant";
    const adapter = this.app.vault.adapter;
    const oldCachePath = normalizePath(`${pluginDir}/continuity-cache.json`);
    const newCacheDir = this.storyManager.getCacheDir(story);
    const newCachePath = normalizePath(`${newCacheDir}/continuity-cache.json`);

    if ((await adapter.exists(oldCachePath)) && !(await adapter.exists(newCachePath))) {
      const oldText = await adapter.read(oldCachePath);
      try {
        const parsed = JSON.parse(oldText) as ContinuityCache;
        const inStory = (path: string): boolean =>
          path === story.folder || path.startsWith(`${story.folder}/`);
        if (parsed.files && typeof parsed.files === "object") {
          parsed.files = Object.fromEntries(
            Object.entries(parsed.files).filter(([path]) => inStory(path)),
          );
        }
        if (Array.isArray(parsed.proposals)) {
          parsed.proposals = parsed.proposals.filter((proposal) =>
            proposal.fact.sources.every((source) => inStory(source.path)),
          );
        }
        if (Array.isArray(parsed.conflicts)) {
          parsed.conflicts = parsed.conflicts.filter((conflict) =>
            conflict.evidence.every((fact) =>
              fact.sources.every((source) => inStory(source.path)),
            ),
          );
        }
        await this.ensureVaultFolder(newCacheDir);
        await adapter.write(newCachePath, JSON.stringify(parsed, null, 2));
      } catch (error) {
        console.error("OWA: could not migrate the single-story cache", error);
      }
    }

    const backupDir = this.storyManager.getBackupDir(story);
    try {
      const listing = await adapter.list(pluginDir);
      const backups = listing.files.filter((path) => path.includes("Story Bible backup "));
      if (backups.length > 0) await this.ensureVaultFolder(backupDir);
      for (const path of backups) {
        const name = path.split("/").pop();
        if (!name) continue;
        const target = normalizePath(`${backupDir}/${name}`);
        if (!(await adapter.exists(target))) {
          await adapter.write(target, await adapter.read(path));
        }
      }
    } catch (error) {
      console.error("OWA: could not copy single-story backups", error);
    }
  }

  private async ensureVaultFolder(folder: string): Promise<void> {
    const parts = normalizePath(folder).split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(current))) {
        await this.app.vault.adapter.mkdir(current);
      }
    }
  }

  syncIssueCount(): void {
    const view = this.getActiveCMView();
    this.lastIssueCount = view ? getIssues(view.state).length : 0;
  }

  private goToSuggestion(direction: "next" | "previous"): void {
    const view = this.getActiveCMView();
    if (!view) {
      new Notice("OWA: open a Markdown note in editing mode first.");
      return;
    }

    const issues = getIssues(view.state)
      .slice()
      .sort((a, b) => a.from - b.from || a.to - b.to);
    if (issues.length === 0) {
      new Notice("OWA: no grammar suggestions in this note. Run Check writing first.");
      return;
    }

    const selection = view.state.selection.main;
    const cursor = selection.empty ? selection.from : selection.to;
    let target: GrammarIssue;
    if (direction === "next") {
      target = issues.find((issue) => issue.from >= cursor) ?? issues[0];
    } else {
      target = [...issues].reverse().find((issue) => issue.to < cursor) ?? issues[issues.length - 1];
    }

    view.focus();
    view.dispatch({
      // Park the cursor after the issue so the next command moves on, while
      // keeping the selection empty so the hover card still works.
      selection: { anchor: target.to },
      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
    });

    const index = issues.indexOf(target) + 1;
    const type = target.type.charAt(0).toUpperCase() + target.type.slice(1);
    const replacement = target.suggestion.trim() ? target.suggestion : "(delete)";
    new Notice(
      `OWA ${index}/${issues.length} ${type}: “${shortened(target.original)}” → “${shortened(replacement)}”`,
      6000,
    );
  }

  private scheduleAutoCheck(
    view: EditorView,
    ranges: Array<{ from: number; to: number }> = [],
  ): void {
    if (!this.settings.autoCheck) return;

    if (ranges.length > 0) {
      const existing = this.pendingAutoCheckRanges.get(view);
      let from = existing?.from ?? ranges[0].from;
      let to = existing?.to ?? ranges[0].to;
      for (const range of ranges) {
        from = Math.min(from, range.from);
        to = Math.max(to, range.to);
      }
      this.pendingAutoCheckRanges.set(view, { from, to });
    }

    if (this.autoCheckTimer !== null) window.clearTimeout(this.autoCheckTimer);
    this.autoCheckTimer = window.setTimeout(() => {
      this.autoCheckTimer = null;
      void this.runAutoCheck(view);
    }, this.settings.debounceMs);
  }

  private scheduleOpenCheck(): void {
    if (!this.settings.checkOnOpen || !this.layoutReady) return;

    if (this.openCheckTimer !== null) window.clearTimeout(this.openCheckTimer);
    this.openCheckTimer = window.setTimeout(() => {
      this.openCheckTimer = null;
      void this.runOpenCheck();
    }, 400);
  }

  private async runOpenCheck(): Promise<void> {
    if (!this.settings.checkOnOpen || !this.layoutReady) return;

    const view = this.getCheckCMView();
    if (!view) return;

    const path = this.getFilePathForView(view);
    if (!path) return;

    const now = Date.now();
    if (this.lastOpenCheck?.path === path && now - this.lastOpenCheck.at < 1500) return;
    if ((this.checkCounts.get(view) ?? 0) > 0) return;

    this.lastOpenCheck = { path, at: now };
    await this.runCheck(view, 0, view.state.doc.length, {
      mask: true,
      silent: true,
      source: "open",
      chunk: true,
    });
  }

  private getActiveCMView(): EditorView | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const cm = view ? getCMView(view) : null;
    if (cm) this.lastActiveCMView = cm;
    return cm;
  }

  private getCheckCMView(): EditorView | null {
    const active = this.getActiveCMView();
    if (active) return active;

    if (this.lastActiveCMView?.dom.isConnected) return this.lastActiveCMView;

    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const view = getCMView(leaf.view);
      if (view?.dom.isConnected) {
        this.lastActiveCMView = view;
        return view;
      }
    }
    return null;
  }

  private getFilePathForView(view: EditorView): string {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      if (getCMView(leaf.view) === view) return leaf.view.file?.path ?? "";
    }
    return this.app.workspace.getActiveFile()?.path ?? "";
  }

  private getLeafForView(view: EditorView): WorkspaceLeaf | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      if (getCMView(leaf.view) === view) return leaf;
    }
    return null;
  }

  private convertGrammarIssueToInkling(view: EditorView, issue: GrammarIssue): void {
    if (!this.isInklingEnabled()) {
      new Notice("OWA: enable the Inkling Markup plugin to use this action.");
      return;
    }

    const current = view.state.doc.sliceString(issue.from, issue.to);
    if (current !== issue.original) {
      view.dispatch({ effects: removeIssueEffect.of(issue.id) });
      this.emitGrammarIssuesChange();
      this.refreshStatusBar();
      new Notice("Suggestion is out of date and was removed.");
      return;
    }

    let markup: string;
    if (!issue.suggestion.trim()) {
      if (/[{}]/.test(issue.original)) {
        new Notice("OWA: this suggestion contains Inkling delimiters and was not converted.");
        return;
      }
      markup = `{--${issue.original}--}`;
    } else {
      if (/[{}]|~>/.test(issue.original) || /[{}]|~>/.test(issue.suggestion)) {
        new Notice("OWA: this suggestion contains Inkling delimiters and was not converted.");
        return;
      }
      markup = `{~~${issue.original}~>${issue.suggestion}~~}`;
    }

    view.dispatch({
      changes: { from: issue.from, to: issue.to, insert: markup },
      effects: removeIssueEffect.of(issue.id),
      annotations: suppressAutoCheck.of(true),
    });
    view.focus();
    this.emitGrammarIssuesChange();
    this.refreshStatusBar();
    new Notice("OWA: converted the suggestion to Inkling Markup.", 5000);
  }

  private async ignoreGrammarSuggestion(
    view: EditorView,
    issue: GrammarIssue,
    scope: GrammarIgnoreScope,
  ): Promise<void> {
    const doc = view.state.doc;
    if (doc.sliceString(issue.from, issue.to) !== issue.original) {
      view.dispatch({ effects: removeIssueEffect.of(issue.id) });
      this.emitGrammarIssuesChange();
      this.refreshStatusBar();
      new Notice("Suggestion is out of date and was removed.");
      return;
    }

    const notePath = this.getFilePathForView(view);
    if (scope === "occurrence" && !notePath) {
      new Notice("OWA: could not determine this note's path, so the occurrence rule was not saved.");
      return;
    }

    const text = doc.toString();
    const key = ignoredGrammarRuleKey(issue);
    const rules = this.settings.ignoredGrammarRules;
    let changed = false;

    if (scope === "everywhere") {
      if (
        !rules.some(
          (rule) => rule.scope === "everywhere" && ignoredGrammarRuleKey(rule) === key,
        )
      ) {
        rules.push({
          id: createGrammarRuleId(),
          scope,
          original: issue.original,
          suggestion: issue.suggestion,
          type: issue.type,
          createdAt: Date.now(),
        });
        changed = true;
      }
    } else {
      const anchor = grammarAnchor(text, issue.from, issue.to);
      const existing = rules.find(
        (rule) =>
          rule.scope === "occurrence" &&
          rule.notePath === notePath &&
          ignoredGrammarRuleKey(rule) === key &&
          grammarContextSimilarity(rule.context ?? "", anchor.context) >=
            GRAMMAR_CONTEXT_SIMILARITY,
      );

      if (existing) {
        if (existing.context !== anchor.context) {
          existing.context = anchor.context;
          changed = true;
        }
        if (existing.excerpt !== anchor.excerpt) {
          existing.excerpt = anchor.excerpt;
          changed = true;
        }
        if (existing.anchorFrom !== issue.from) {
          existing.anchorFrom = issue.from;
          changed = true;
        }
        if (existing.anchorTo !== issue.to) {
          existing.anchorTo = issue.to;
          changed = true;
        }
      } else {
        rules.push({
          id: createGrammarRuleId(),
          scope,
          original: issue.original,
          suggestion: issue.suggestion,
          type: issue.type,
          notePath,
          anchorFrom: issue.from,
          anchorTo: issue.to,
          context: anchor.context,
          excerpt: anchor.excerpt,
          createdAt: Date.now(),
        });
        changed = true;
      }
    }

    if (changed) await this.saveSettings();
    await this.filterIgnoredGrammarInOpenEditors();

    const suggestion = issue.suggestion.trim() ? issue.suggestion : "(delete)";
    new Notice(
      `OWA: ignoring “${shortened(issue.original)}” → “${shortened(suggestion)}” ${
        scope === "everywhere" ? "everywhere" : "in this occurrence"
      }.`,
    );
  }

  private async filterIgnoredGrammarInOpenEditors(): Promise<void> {
    let updated = false;

    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(leaf.view instanceof MarkdownView)) continue;
      const view = getCMView(leaf.view);
      if (!view) continue;

      const issues = getIssues(view.state);
      if (issues.length === 0) continue;

      const result = filterIgnoredGrammarIssues(
        issues,
        this.settings.ignoredGrammarRules,
        leaf.view.file?.path ?? "",
        view.state.doc.toString(),
      );
      if (result.visible.length !== issues.length) {
        view.dispatch({ effects: setIssuesEffect.of(result.visible) });
      }
      if (result.updated) updated = true;
    }

    if (updated) await this.saveSettings();
    this.emitGrammarIssuesChange();
    this.refreshStatusBar();
  }

  private async runAutoCheck(view: EditorView): Promise<void> {
    if (!this.settings.autoCheck) {
      this.pendingAutoCheckRanges.delete(view);
      return;
    }
    if (!view.dom.isConnected) return;
    if (this.getActiveCMView() !== view) return;

    const state = view.state;
    const selection = state.selection.main;
    let range: { from: number; to: number } | null = null;
    let mask = true;

    if (!selection.empty) {
      range = { from: selection.from, to: selection.to };
      mask = false;
    } else if (this.settings.autoCheckScope === "paragraph") {
      const pending = this.pendingAutoCheckRanges.get(view);
      range = pending
        ? blockRangeForChange(view, pending.from, pending.to)
        : blockRange(view, selection.head);
    } else {
      range = { from: 0, to: state.doc.length };
    }

    if (!range) {
      this.pendingAutoCheckRanges.delete(view);
      return;
    }

    if ((this.checkCounts.get(view) ?? 0) > 0) {
      this.scheduleAutoCheck(view);
      return;
    }

    this.pendingAutoCheckRanges.delete(view);
    await this.runCheck(view, range.from, range.to, {
      mask,
      silent: true,
      source: "auto",
      chunk: false,
    });
  }

  private async checkActiveView(paragraphOnly = false): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      new Notice("OWA: open a Markdown note first.");
      return;
    }
    const editor = getCMView(view);
    if (!editor) {
      new Notice("OWA: could not access the editor. Try focusing the note and running the command again.");
      return;
    }

    const state = editor.state;
    const selection = state.selection.main;

    if (paragraphOnly) {
      const range = blockRange(editor, selection.head);
      if (!range) {
        new Notice("OWA: put the cursor in a paragraph to check.");
        return;
      }
      await this.runCheck(editor, range.from, range.to, {
        mask: true,
        silent: false,
        source: "manual",
        chunk: false,
      });
      return;
    }

    if (!selection.empty) {
      await this.runCheck(editor, selection.from, selection.to, {
        mask: false,
        silent: false,
        source: "manual",
        chunk: true,
      });
      return;
    }

    await this.runCheck(editor, 0, state.doc.length, {
      mask: true,
      silent: false,
      source: "manual",
      chunk: true,
    });
  }

  /** Manually check the whole active note, ignoring the current selection. */
  async checkCurrentNote(): Promise<void> {
    const view = this.getCheckCMView();
    if (!view) {
      new Notice("OWA: open a Markdown note in editing mode first.");
      return;
    }

    const state = view.state;
    await this.runCheck(view, 0, state.doc.length, {
      mask: true,
      silent: false,
      source: "manual",
      chunk: true,
    });
  }

  private addSelectionToStoryBible(editor: Editor): void {
    const cm = this.getActiveCMView();
    if (!cm) {
      new Notice("OWA: could not access the editor.");
      return;
    }

    const from = editor.posToOffset(editor.getCursor("from"));
    const to = editor.posToOffset(editor.getCursor("to"));
    if (to <= from) {
      new Notice("OWA: select some text first.");
      return;
    }

    const doc = cm.state.doc;
    const selectedText = editor.getSelection() || doc.sliceString(from, to);
    if (!selectedText.trim()) {
      new Notice("OWA: select some text first.");
      return;
    }

    const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
    if (!sourcePath) {
      new Notice("OWA: could not determine the current note path.");
      return;
    }
    if (sourcePath === this.service.getStoryBiblePath()) {
      new Notice("OWA: this is the Story Bible. Edit it directly instead.");
      return;
    }

    const contextFrom = doc.lineAt(Math.max(0, from - 1000)).from;
    const contextTo = doc.lineAt(Math.min(doc.length, to + 1000)).to;
    const contextText = maskIgnoredRegions(doc.sliceString(contextFrom, contextTo));
    const capture: SelectionCapture = {
      selectedText,
      contextText,
      contextFrom,
      contextLine: doc.lineAt(contextFrom).number,
      sourcePath,
      from,
      to,
      line: doc.lineAt(from).number,
    };

    new AddSelectionToStoryBibleModal(this.app, this.service, capture).open();
  }

  private async runCheck(
    view: EditorView,
    from: number,
    to: number,
    options: CheckOptions,
  ): Promise<void> {
    const doc = view.state.doc;
    if (from < 0 || to > doc.length || to <= from) return;

    const rawText = doc.sliceString(from, to);
    if (rawText.trim().length < this.settings.minChars) {
      if (options.source !== "manual") return;
      new Notice(`OWA: select at least ${this.settings.minChars} characters to check.`);
      return;
    }

    const text = options.mask ? maskIgnoredRegions(rawText) : rawText;
    if (text.trim().length === 0) return;

    const hardLimit = Math.min(300_000, Math.max(50_000, this.settings.maxChars * 20));
    if (text.length > hardLimit) {
      if (!options.silent) {
        new Notice(
          `OWA: this text is ${text.length.toLocaleString()} characters, which is too long for one check. Check a selection or the current paragraph instead.`,
          9000,
        );
      }
      return;
    }

    if (!options.chunk && text.length > this.settings.maxChars) {
      if (!options.silent) {
        new Notice(
          `OWA: this text is ${text.length.toLocaleString()} characters, longer than the ${this.settings.maxChars.toLocaleString()} character limit. Select a smaller portion or raise the limit in settings.`,
          9000,
        );
      }
      return;
    }

    const chunks = options.chunk
      ? splitIntoChunks(text, this.settings.maxChars)
      : [{ start: 0, end: text.length }];
    if (chunks.length === 0) return;

    const longestChunk = chunks.reduce(
      (size, chunk) => Math.max(size, chunk.end - chunk.start),
      0,
    );

    const client = new LlmClient(this.settings.host, this.settings.model, {
      provider: this.settings.provider,
      apiKey: this.settings.apiKey,
      temperature: this.settings.temperature,
      numCtx: Math.max(4096, Math.ceil(longestChunk / 3) + 1024),
      disableThinking: this.settings.disableThinking,
    });

    // Do not pile up automatic requests against a slow model. Retry after the
    // normal debounce once the current check for this editor has finished.
    if (options.source === "auto" && (this.checkCounts.get(view) ?? 0) > 0) {
      this.scheduleAutoCheck(view, [{ from, to }]);
      return;
    }

    const epoch = (this.requestEpoch.get(view) ?? 0) + 1;
    this.requestEpoch.set(view, epoch);
    this.checkCounts.set(view, (this.checkCounts.get(view) ?? 0) + 1);

    this.inFlight++;
    this.emitGrammarState();
    this.refreshStatusBar();

    try {
      const issues: GrammarIssue[] = [];

      for (let index = 0; index < chunks.length; index++) {
        if (chunks.length > 1) {
          this.progress = `${index + 1}/${chunks.length}`;
          this.refreshStatusBar();
        }

        const chunk = chunks[index];
        const chunkText = text.slice(chunk.start, chunk.end);
        if (chunkText.trim().length === 0) continue;

        const content = await client.chat(
          buildMessages(chunkText, this.settings.extraInstructions),
          RESPONSE_SCHEMA,
        );

        // Discard results if a newer check started or the note changed while
        // the model was thinking.
        if (this.requestEpoch.get(view) !== epoch) return;
        if (!view.dom.isConnected) return;
        if (
          view.state.doc.length < to ||
          view.state.doc.sliceString(from, to) !== rawText
        ) {
          return;
        }

        const parsed = extractJson(content);
        const result = locateIssues(chunkText, from + chunk.start, parsed);
        issues.push(...result.issues);
      }

      issues.sort((a, b) => a.from - b.from);
      const deduped: GrammarIssue[] = [];
      let lastTo = -1;
      for (const issue of issues) {
        if (issue.from < lastTo) continue;
        deduped.push(issue);
        lastTo = issue.to;
      }

      const filtered = filterIgnoredGrammarIssues(
        deduped,
        this.settings.ignoredGrammarRules,
        this.getFilePathForView(view),
        view.state.doc.toString(),
      );
      if (filtered.updated) await this.saveSettings();
      const visible = filtered.visible;
      const merged = mergeGrammarIssues(getIssues(view.state), visible, from, to);

      view.dispatch({
        effects: setIssuesEffect.of(merged),
        annotations: suppressAutoCheck.of(true),
      });

      this.lastIssueCount = merged.length;
      this.emitGrammarIssuesChange();
      this.refreshStatusBar();

      if (!options.silent) {
        const wholeNote = from === 0 && to === doc.length;
        const scopeText = wholeNote ? "" : " in the checked text";
        new Notice(
          visible.length === 0
            ? `OWA: no issues found${scopeText}.`
            : `OWA: found ${visible.length} suggestion${visible.length === 1 ? "" : "s"}${chunks.length > 1 ? ` across ${chunks.length} chunks` : ""}${scopeText}.`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.reportError(message, options.silent);
    } finally {
      this.progress = null;
      const remaining = (this.checkCounts.get(view) ?? 1) - 1;
      if (remaining <= 0) this.checkCounts.delete(view);
      else this.checkCounts.set(view, remaining);

      this.inFlight--;
      this.emitGrammarState();
      this.refreshStatusBar();
    }
  }

  private reportError(message: string, silent: boolean): void {
    const now = Date.now();
    if (silent && now - this.lastErrorAt < 30000) return;
    this.lastErrorAt = now;
    new Notice(`OWA: ${message}`, 9000);
  }

  private applyAllSuggestions(): void {
    const view = this.getActiveCMView();
    if (!view) {
      new Notice("OWA: open a Markdown note first.");
      return;
    }

    const doc = view.state.doc;
    const changes: Array<{ from: number; to: number; insert: string }> = [];
    let lastTo = -1;

    const issues = getIssues(view.state)
      .slice()
      .sort((a, b) => a.from - b.from);

    for (const issue of issues) {
      if (issue.from < lastTo) continue;
      if (doc.sliceString(issue.from, issue.to) !== issue.original) continue;
      changes.push({ from: issue.from, to: issue.to, insert: issue.suggestion });
      lastTo = issue.to;
    }

    if (changes.length === 0) {
      new Notice("OWA: no applicable suggestions in this note.");
      return;
    }

    view.dispatch({
      changes,
      effects: clearIssuesEffect.of(null),
      annotations: suppressAutoCheck.of(true),
    });
    view.focus();

    this.lastIssueCount = 0;
    this.emitGrammarIssuesChange();
    this.refreshStatusBar();
    new Notice(`OWA: applied ${changes.length} suggestion${changes.length === 1 ? "" : "s"}.`);
  }

  private clearSuggestions(): void {
    const view = this.getActiveCMView();
    if (!view) {
      new Notice("OWA: open a Markdown note first.");
      return;
    }

    view.dispatch({
      effects: clearIssuesEffect.of(null),
      annotations: suppressAutoCheck.of(true),
    });
    this.lastIssueCount = 0;
    this.emitGrammarIssuesChange();
    this.refreshStatusBar();
  }
}
