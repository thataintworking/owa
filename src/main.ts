import { MarkdownView, Notice, Plugin, setIcon } from "obsidian";
import { EditorView } from "@codemirror/view";
import {
  clearIssuesEffect,
  getIssues,
  grammarExtension,
  setIssuesEffect,
  suppressAutoCheck,
} from "./editor";
import { LlmClient } from "./llm";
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
import type { GrammarIssue } from "./types";
import { confirmCloudConsent } from "./continuity/consent";
import { ContinuityService } from "./continuity/service";
import { OWA_VIEW_TYPE, OwaView } from "./continuity/view";

interface CheckOptions {
  mask: boolean;
  silent: boolean;
  source: "auto" | "manual";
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

  private statusBar: HTMLElement | null = null;
  private statusIcon: HTMLElement | null = null;
  private statusText: HTMLElement | null = null;
  private statusNav: HTMLElement | null = null;
  private autoCheckTimer: number | null = null;
  private inFlight = 0;
  private lastIssueCount = 0;
  private lastErrorAt = 0;
  private progress: string | null = null;
  private requestEpoch = new WeakMap<EditorView, number>();
  private checkCounts = new WeakMap<EditorView, number>();
  private lastActiveCMView: EditorView | null = null;
  private grammarListeners = new Set<() => void>();

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new OwaSettingTab(this.app, this));

    const pluginDir = this.manifest.dir ?? ".obsidian/plugins/ollama-grammar";
    this.service = new ContinuityService({
      app: this.app,
      pluginDir,
      getSettings: () => this.settings,
      notify: (message, duration) => new Notice(message, duration),
      confirmCloud: (action, detail) =>
        confirmCloudConsent(this.app, action, detail, this.settings.model, this.settings.host),
      openPanel: () => void this.openPanel(),
    });
    await this.service.init();
    this.register(this.service.onChange(() => this.refreshStatusBar()));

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
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (
          file.path === this.service.getStoryBiblePath() ||
          oldPath === this.service.getStoryBiblePath()
        ) {
          refreshStoryBible();
        }
      }),
    );

    this.registerView(OWA_VIEW_TYPE, (leaf) => new OwaView(leaf, this));

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.syncIssueCount();
        this.refreshStatusBar();
      }),
    );

    this.registerEditorExtension(
      grammarExtension({
        onDocumentChanged: (view) => this.scheduleAutoCheck(view),
        onIssuesChanged: (view) => {
          this.lastIssueCount = getIssues(view.state).length;
          this.refreshStatusBar();
        },
      }),
    );

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu) => {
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
      id: "seed-story-bible",
      name: "Story Bible: seed from canon note",
      callback: () => void this.service.seedStoryBible(),
    });

    this.addCommand({
      id: "extract-current-note",
      name: "Story Bible: extract facts from current note",
      callback: () => void this.service.extractCurrentNote(),
    });

    this.addCommand({
      id: "scan-vault",
      name: "Continuity: scan vault for facts",
      callback: () => void this.service.scanVault(),
    });

    this.addCommand({
      id: "check-continuity",
      name: "Continuity: check for contradictions",
      callback: () => void this.service.checkContinuity(),
    });

    this.addCommand({
      id: "open-story-bible",
      name: "Story Bible: open",
      callback: () => void this.service.openStoryBible(),
    });

    this.app.workspace.onLayoutReady(() => {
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
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshStatusBar();
  }

  isGrammarChecking(): boolean {
    return this.inFlight > 0;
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
    this.app.workspace.revealLeaf(leaf);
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

  private scheduleAutoCheck(view: EditorView): void {
    if (!this.settings.autoCheck) return;

    if (this.autoCheckTimer !== null) window.clearTimeout(this.autoCheckTimer);
    this.autoCheckTimer = window.setTimeout(() => {
      this.autoCheckTimer = null;
      void this.runAutoCheck(view);
    }, this.settings.debounceMs);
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

  private async runAutoCheck(view: EditorView): Promise<void> {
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
      range = blockRange(view, selection.head);
    } else {
      range = { from: 0, to: state.doc.length };
    }

    if (!range) return;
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
      if (options.source === "auto") return;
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
      this.scheduleAutoCheck(view);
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

      view.dispatch({
        effects: setIssuesEffect.of(deduped),
        annotations: suppressAutoCheck.of(true),
      });

      this.lastIssueCount = deduped.length;
      this.refreshStatusBar();

      if (!options.silent) {
        new Notice(
          deduped.length === 0
            ? "OWA: no issues found."
            : `OWA: found ${deduped.length} suggestion${deduped.length === 1 ? "" : "s"}${chunks.length > 1 ? ` across ${chunks.length} chunks` : ""}.`,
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
    this.refreshStatusBar();
  }
}
