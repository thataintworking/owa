import {
  ItemView,
  MarkdownView,
  Modal,
  Notice,
  TFile,
  setIcon,
  type App,
  type WorkspaceLeaf,
} from "obsidian";
import type OwaPlugin from "../main";
import type { GrammarSnapshot, OwaPanelTab } from "../types";
import { VISIBILITIES, type Conflict, type Fact, type Proposal, type Visibility } from "./types";
import { findQuote, sourceLabel } from "./util";

export const OWA_VIEW_TYPE = "owa-panel";

function button(
  parent: HTMLElement,
  text: string,
  onClick: () => void,
  options: { cls?: string; disabled?: boolean; icon?: string } = {},
): HTMLButtonElement {
  const el = parent.createEl("button", { cls: options.cls });
  if (options.icon) {
    el.addClass("owa-button-with-icon");
    const icon = el.createSpan({ cls: "owa-btn-icon" });
    setIcon(icon, options.icon);
  }
  el.appendText(text);
  el.disabled = Boolean(options.disabled);
  el.addEventListener("click", (event) => {
    event.preventDefault();
    if (!el.disabled) onClick();
  });
  return el;
}

function badge(parent: HTMLElement, text: string, cls = ""): HTMLElement {
  return parent.createSpan({ text, cls: `owa-badge ${cls}`.trim() });
}

function factText(parent: HTMLElement, fact: Fact): void {
  if (fact.attribute && fact.attribute !== "general") {
    const strong = parent.createEl("strong", { text: `${fact.attribute}: ` });
    strong.addClass("owa-attr");
    parent.appendText(fact.value);
  } else {
    parent.appendText(fact.value);
  }
}

class PreviewModal extends Modal {
  constructor(
    app: App,
    private readonly heading: string,
    private readonly content: string,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.heading);
    this.contentEl.addClass("owa-preview-modal");
    const pre = this.contentEl.createEl("pre", { cls: "owa-preview" });
    pre.setText(this.content);
  }
}

export class OwaView extends ItemView {
  private tab: OwaPanelTab = "review";
  private unchecked = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private unsubscribeGrammar: (() => void) | null = null;
  private unsubscribeGrammarIssues: (() => void) | null = null;
  private grammarIndicator: HTMLElement | null = null;
  private grammarTabCount: HTMLElement | null = null;
  private grammarSignature = "";

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: OwaPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return OWA_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Ollama Writing Assistant (OWA)";
  }

  getIcon(): string {
    return "book-open";
  }

  async onOpen(): Promise<void> {
    this.tab = this.plugin.getLastPanelTab();
    this.unsubscribe = this.plugin.service.onChange(() => this.render());
    this.unsubscribeGrammar = this.plugin.onGrammarStateChange(() => {
      this.updateGrammarIndicator();
    });
    this.unsubscribeGrammarIssues = this.plugin.onGrammarIssuesChange(() => {
      this.refreshGrammar();
    });
    this.render();
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubscribeGrammar?.();
    this.unsubscribeGrammar = null;
    this.unsubscribeGrammarIssues?.();
    this.unsubscribeGrammarIssues = null;
    this.grammarIndicator = null;
    this.grammarTabCount = null;
  }

  private get service() {
    return this.plugin.service;
  }

  private selectedIds(proposals: Proposal[]): string[] {
    return proposals.filter((proposal) => !this.unchecked.has(proposal.id)).map((proposal) => proposal.id);
  }

  private renderGrammarAction(parent: HTMLElement): void {
    const buttonEl = button(
      parent,
      "Check grammar",
      () => {
        this.plugin.setLastPanelTab("grammar");
        if (this.tab !== "grammar") {
          this.render("grammar");
        }
        void this.plugin.checkCurrentNote();
      },
      { icon: "spell-check" },
    );
    buttonEl.title = "Check the whole current note";
  }

  private setTab(tab: OwaPanelTab): void {
    this.tab = tab;
    this.plugin.setLastPanelTab(tab);
    this.render(tab);
  }

  private grammarSnapshotSignature(snapshot: GrammarSnapshot | null): string {
    if (!snapshot) return "";
    return [
      snapshot.path,
      ...snapshot.issues.map((issue) =>
        [
          issue.id,
          issue.type,
          issue.original,
          issue.suggestion,
          issue.explanation,
        ].join("\u0001"),
      ),
    ].join("\u0000");
  }

  private refreshGrammar(): void {
    const snapshot = this.plugin.getGrammarSnapshot();
    const count = snapshot?.issues.length ?? 0;
    this.grammarTabCount?.setText(String(count));

    if (this.tab !== "grammar") return;
    if (this.grammarSnapshotSignature(snapshot) === this.grammarSignature) return;
    this.render();
  }

  private tabButton(
    parent: HTMLElement,
    icon: string,
    label: string,
    count: number | undefined,
    tab: OwaPanelTab,
    onClick: () => void,
  ): HTMLElement | null {
    const buttonEl = parent.createEl("button", {
      cls: `owa-tab${this.tab === tab ? " is-active" : ""}`,
      attr: { title: label, "aria-label": label },
    });
    const iconEl = buttonEl.createSpan({ cls: "owa-tab-icon" });
    setIcon(iconEl, icon);
    let countEl: HTMLElement | null = null;
    if (count !== undefined) {
      countEl = buttonEl.createSpan({ cls: "owa-tab-count", text: String(count) });
    }
    buttonEl.addEventListener("click", onClick);
    return countEl;
  }

  private render(forceTab?: OwaPanelTab): void {
    const scroll = this.contentEl.scrollTop;
    this.contentEl.empty();
    this.contentEl.addClass("owa-view");

    const settings = this.plugin.settings;
    if (forceTab) {
      this.tab = forceTab;
      this.plugin.setLastPanelTab(forceTab);
      this.service.consumePanelFocus();
    } else {
      const focus = this.service.consumePanelFocus();
      if (focus) {
        this.tab = focus;
        this.plugin.setLastPanelTab(focus);
      }
    }
    if (!settings.continuityEnabled && this.tab !== "grammar") {
      this.tab = "grammar";
      this.plugin.setLastPanelTab("grammar");
    }

    const proposals = this.service.getProposals();
    const conflicts = this.service.getConflicts();
    const work = this.service.getWork();
    const grammar = this.plugin.getGrammarSnapshot();
    const activeStory = this.service.getActiveStory();
    const hasStory = !settings.multiStory || Boolean(activeStory);
    const cachedSources = this.service.getCachedChapterSources();
    this.grammarSignature = this.grammarSnapshotSignature(grammar);

    const ids = new Set(proposals.map((proposal) => proposal.id));
    for (const id of [...this.unchecked]) {
      if (!ids.has(id)) this.unchecked.delete(id);
    }

    this.renderHeader(work, proposals, conflicts);
    if (settings.multiStory) {
      this.contentEl.createDiv({
        cls: "owa-story-summary",
        text: activeStory
          ? `Story: ${activeStory.name}`
          : "No active story — open a note inside a story folder.",
      });
    }
    if (work.working) this.renderProgress(work);

    const tabs = this.contentEl.createDiv({ cls: "owa-tabs" });
    this.grammarTabCount = this.tabButton(
      tabs,
      "spell-check",
      "Grammar suggestions",
      grammar?.issues.length ?? 0,
      "grammar",
      () => this.setTab("grammar"),
    );

    if (settings.continuityEnabled) {
      this.tabButton(
        tabs,
        "git-compare",
        "Continuity conflicts",
        conflicts.length,
        "continuity",
        () => this.setTab("continuity"),
      );
      this.tabButton(tabs, "files", "Sources", undefined, "sources", () =>
        this.setTab("sources"),
      );
      this.tabButton(
        tabs,
        "inbox",
        "Review proposals",
        proposals.length,
        "review",
        () => this.setTab("review"),
      );
    }

    if (!settings.continuityEnabled) {
      const actions = this.contentEl.createDiv({ cls: "owa-actions" });
      this.renderGrammarAction(actions);
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "Continuity features are disabled. Grammar checking still works; enable continuity under Settings → Ollama Writing Assistant → Story Bible and continuity.",
      });
      this.renderGrammar(grammar);
      this.contentEl.scrollTop = scroll;
      return;
    }

    if (this.tab === "grammar") {
      const actions = this.contentEl.createDiv({ cls: "owa-actions" });
      this.renderGrammarAction(actions);
      this.renderGrammar(grammar);
    } else if (this.tab === "continuity") {
      this.renderContinuityActions(work.working, hasStory);
      this.renderConflicts(conflicts, work.working, hasStory);
    } else if (this.tab === "sources") {
      this.renderSources(cachedSources, work.working, hasStory);
    } else {
      this.renderReview(proposals, work.working, hasStory);
    }

    this.contentEl.scrollTop = scroll;
  }

  private renderContinuityActions(working: boolean, hasStory: boolean): void {
    const actions = this.contentEl.createDiv({ cls: "owa-actions" });
    button(actions, "Check continuity", () => void this.service.checkContinuity(), {
      disabled: working || !hasStory,
      icon: "list-checks",
    });
  }

  private renderSources(
    cachedSources: Array<{ path: string; facts: number }>,
    working: boolean,
    hasStory: boolean,
  ): void {
    const actions = this.contentEl.createDiv({ cls: "owa-actions" });
    button(actions, "Add Reference Facts", () => this.plugin.openAddFactsModal(), {
      disabled: working || !hasStory,
      icon: "file-plus",
    });
    button(actions, "Scan Story Files", () => void this.service.scanVault(), {
      disabled: working || !hasStory,
      icon: "search",
    });
    button(actions, "Extract Current Note", () => void this.service.extractCurrentNote(), {
      disabled: working || !hasStory,
      icon: "file-search",
    });

    const help = this.contentEl.createDiv({ cls: "owa-source-help" });
    help.createEl("p", {
      text: "Add Reference Facts: broad extraction from selected reference or canon files. Results go to Review.",
    });
    help.createEl("p", {
      text: "Scan Story Files: chapter extraction from every non-excluded Markdown file in the active story. Results go to Review.",
    });
    help.createEl("p", {
      text: "Extract Current Note: chapter extraction from the active note. Results go to Review.",
    });

    this.contentEl.createEl("h4", {
      cls: "owa-source-heading",
      text: "Cached chapter sources",
    });

    if (!hasStory) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No active story. Open a note inside a story folder.",
      });
      return;
    }

    if (cachedSources.length === 0) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No cached chapter sources yet. Scan Story Files or Extract Current Note to populate this list.",
      });
      return;
    }

    const list = this.contentEl.createDiv({ cls: "owa-source-list" });
    for (const source of cachedSources) {
      const row = list.createDiv({ cls: "owa-source-row" });
      row.createSpan({ cls: "owa-source-path", text: source.path });
      row.createSpan({
        cls: "owa-source-count",
        text: `${source.facts} fact${source.facts === 1 ? "" : "s"}`,
      });
    }
  }

  private renderGrammar(grammar: GrammarSnapshot | null): void {
    if (!grammar) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "Open a Markdown note to see grammar suggestions.",
      });
      return;
    }

    if (grammar.path) {
      this.contentEl.createEl("div", {
        cls: "owa-grammar-note",
        text: grammar.path,
      });
    }

    if (grammar.issues.length === 0) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No grammar suggestions in this note. Click Check grammar to run a check.",
      });
      return;
    }

    for (const issue of grammar.issues) {
      const item = this.contentEl.createDiv({
        cls: "owa-grammar-item",
        attr: {
          role: "button",
          tabindex: "0",
          title: "Go to this suggestion",
        },
      });

      const head = item.createDiv({ cls: "owa-grammar-head" });
      badge(head, issue.type, `owa-grammar-type owa-grammar-${issue.type}`);

      const change = item.createDiv({ cls: "owa-grammar-change" });
      change.createSpan({ cls: "owa-grammar-original", text: issue.original });
      change.createSpan({ cls: "owa-grammar-arrow", text: "→" });
      change.createSpan({
        cls: "owa-grammar-suggestion",
        text: issue.suggestion || "(delete)",
      });

      if (issue.explanation) {
        item.createEl("div", {
          cls: "owa-grammar-explanation",
          text: issue.explanation,
        });
      }

      const activate = () => {
        if (!this.plugin.focusGrammarIssue(issue.id)) {
          new Notice("OWA: this suggestion is out of date.");
          this.refreshGrammar();
        }
      };
      item.addEventListener("click", activate);
      item.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        activate();
      });
    }
  }


  private renderHeader(
    work: ReturnType<OwaView["service"]["getWork"]>,
    proposals: Proposal[],
    conflicts: Conflict[],
  ): void {
    const header = this.contentEl.createDiv({ cls: "owa-header" });
    const titleRow = header.createDiv({ cls: "owa-title-row" });
    titleRow.createEl("h2", { text: "Ollama Writing Assistant" });

    const status = titleRow.createSpan({ cls: "owa-status-pill" });
    if (work.working) {
      status.addClass("is-working");
      const icon = status.createSpan({ cls: "owa-spinner" });
      setIcon(icon, "loader-2");
      status.appendText(" Working");
    } else if (proposals.length > 0) {
      status.appendText(`${proposals.length} pending`);
    } else if (conflicts.length > 0) {
      status.appendText(`${conflicts.length} conflicts`);
    } else {
      status.appendText("Ready");
    }

    header.createEl("div", {
      cls: "owa-summary",
      text: `${this.plugin.settings.model} at ${this.plugin.settings.host}`,
    });

    const grammar = header.createDiv({ cls: "owa-grammar-indicator is-hidden" });
    const spinner = grammar.createSpan({ cls: "owa-spinner" });
    setIcon(spinner, "loader-2");
    grammar.createSpan({ text: "Checking grammar…" });
    this.grammarIndicator = grammar;
    this.updateGrammarIndicator();
  }

  private updateGrammarIndicator(): void {
    this.grammarIndicator?.classList.toggle(
      "is-hidden",
      !this.plugin.isGrammarChecking(),
    );
  }

  private renderProgress(work: ReturnType<OwaView["service"]["getWork"]>): void {
    const box = this.contentEl.createDiv({ cls: "owa-work" });
    const row = box.createDiv({ cls: "owa-work-row" });
    const spinner = row.createSpan({ cls: "owa-spinner" });
    setIcon(spinner, "loader-2");
    row.createSpan({ cls: "owa-work-stage", text: work.stage });
    if (work.total > 1) {
      row.createSpan({
        cls: "owa-work-count",
        text: `${Math.min(work.current, work.total)}/${work.total}`,
      });
    }

    const progress = box.createDiv({ cls: "owa-progress" });
    const fill = progress.createDiv({ cls: "owa-progress-fill" });
    const percent = work.total > 0 ? Math.min(100, Math.round((work.current / work.total) * 100)) : 0;
    fill.style.width = `${percent}%`;

    const detail = [work.file, work.message].filter(Boolean).join(" · ");
    if (detail) box.createEl("div", { cls: "owa-work-detail", text: detail });

    button(box, "Cancel", () => this.service.cancel(), {
      cls: "owa-cancel",
      icon: "x",
    });
  }

  private renderReview(proposals: Proposal[], working: boolean, hasStory: boolean): void {
    if (!hasStory) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No active story. Open a note inside a story folder.",
      });
      return;
    }
    if (proposals.length === 0) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No pending facts. Add Reference Facts, or Scan Story Files to propose facts from chapters.",
      });
      return;
    }

    const selected = this.selectedIds(proposals);
    const bar = this.contentEl.createDiv({ cls: "owa-review-actions" });
    button(
      bar,
      `Accept selected (${selected.length})`,
      () => void this.service.acceptProposals(selected),
      { cls: "mod-cta", disabled: working || selected.length === 0, icon: "check" },
    );
    button(
      bar,
      "Dismiss selected",
      () => void this.service.dismissProposals(selected),
      { disabled: working || selected.length === 0, icon: "x" },
    );
    button(
      bar,
      "Select all",
      () => {
        this.unchecked.clear();
        this.render();
      },
      { disabled: working },
    );
    button(
      bar,
      "Clear",
      () => {
        for (const proposal of proposals) this.unchecked.add(proposal.id);
        this.render();
      },
      { disabled: working },
    );
    button(
      bar,
      "Preview",
      () => {
        void this.preview(selected);
      },
      { disabled: working || selected.length === 0, icon: "eye" },
    );

    const grouped = new Map<string, Proposal[]>();
    for (const proposal of proposals) {
      const key = `${proposal.fact.category}|${proposal.fact.entity}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(proposal);
    }

    for (const [key, items] of grouped) {
      const [category, entity] = key.split("|");
      const details = this.contentEl.createEl("details", { cls: "owa-group" });
      details.open = true;
      const summary = details.createEl("summary", { cls: "owa-group-summary" });
      summary.createSpan({ cls: "owa-group-entity", text: entity });
      summary.createSpan({ cls: "owa-group-count", text: `${items.length} · ${category}` });

      for (const proposal of items) {
        const item = details.createDiv({ cls: "owa-proposal" });
        const checkbox = item.createEl("input", { type: "checkbox", cls: "owa-checkbox" });
        checkbox.checked = !this.unchecked.has(proposal.id);
        checkbox.disabled = working;
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) this.unchecked.delete(proposal.id);
          else this.unchecked.add(proposal.id);
          this.render();
        });

        const body = item.createDiv({ cls: "owa-proposal-body" });
        const text = body.createDiv({ cls: "owa-proposal-text" });
        factText(text, proposal.fact);

        const meta = body.createDiv({ cls: "owa-meta" });
        const visibility = meta.createEl("select", {
          cls: `owa-vis-select owa-vis-${proposal.fact.visibility}`,
        });
        visibility.title = "Fact visibility";
        for (const option of VISIBILITIES) {
          visibility.createEl("option", { value: option, text: option });
        }
        visibility.value = proposal.fact.visibility;
        visibility.disabled = working;
        visibility.addEventListener("change", () => {
          void this.service.setProposalVisibility(proposal.id, visibility.value as Visibility);
        });
        badge(meta, proposal.fact.kind, "owa-kind");
        badge(meta, proposal.origin, "owa-origin");
        const source = proposal.fact.sources[0];
        if (source) {
          meta.createSpan({ cls: "owa-source", text: sourceLabel(source) });
        }

        const quote = source?.quote;
        if (quote) {
          body.createEl("div", { cls: "owa-quote", text: `“${quote}”` });
        }
        if (source) {
          button(body, "Open", () => void this.openSource(proposal.fact), {
            cls: "owa-link-button",
            icon: "arrow-up-right",
          });
        }
      }
    }
  }

  private renderConflicts(conflicts: Conflict[], working: boolean, hasStory: boolean): void {
    if (!hasStory) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No active story. Open a note inside a story folder.",
      });
      return;
    }
    if (conflicts.length === 0) {
      this.contentEl.createEl("p", {
        cls: "owa-empty",
        text: "No contradictions found. Scan Story Files and accept some facts into the Story Bible, then run Check continuity.",
      });
      return;
    }

    for (const conflict of conflicts) {
      const card = this.contentEl.createDiv({ cls: "owa-conflict" });
      const head = card.createDiv({ cls: "owa-conflict-head" });
      head.createSpan({ cls: "owa-conflict-entity", text: conflict.entity });
      head.createSpan({ cls: "owa-conflict-attribute", text: conflict.attribute });
      badge(head, `${Math.round(conflict.confidence * 100)}%`, "owa-confidence");
      card.createEl("div", { cls: "owa-conflict-explanation", text: conflict.explanation });
      card.createEl("div", {
        cls: "owa-conflict-values",
        text: `Values: ${conflict.values.join("  ·  ")}`,
      });

      const evidence = card.createDiv({ cls: "owa-evidence" });
      for (const fact of conflict.evidence) {
        const row = evidence.createDiv({ cls: "owa-evidence-row" });
        const body = row.createDiv({ cls: "owa-evidence-body" });
        badge(body, fact.visibility, `owa-vis-${fact.visibility}`);
        badge(body, fact.kind, "owa-kind");
        const text = body.createDiv({ cls: "owa-evidence-text" });
        factText(text, fact);
        const source = fact.sources[0];
        if (source) {
          body.createEl("div", { cls: "owa-source", text: sourceLabel(source) });
          if (source.quote) {
            body.createEl("div", { cls: "owa-quote", text: `“${source.quote}”` });
          }
          button(body, "Open", () => void this.openSource(fact), {
            cls: "owa-link-button",
            icon: "arrow-up-right",
          });
          if (
            this.plugin.isInklingEnabled() &&
            source.path &&
            source.quote &&
            source.path !== this.service.getStoryBiblePath()
          ) {
            button(body, "Inkling", () => void this.addEvidenceToInkling(fact, conflict), {
              cls: "owa-link-button",
              icon: "highlighter",
            });
          }
        }
      }

      const actions = card.createDiv({ cls: "owa-conflict-actions" });
      button(
        actions,
        "Fixed — re-check",
        () => void this.service.recheckConflict(conflict.id),
        { disabled: working, icon: "refresh-cw", cls: "mod-cta" },
      );
      button(
        actions,
        "Not an issue",
        () => void this.service.ignoreConflict(conflict.id),
        { disabled: working, icon: "check" },
      );
    }
  }

  private async preview(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      new Notice("OWA: select at least one fact to preview.");
      return;
    }
    const content = await this.service.previewProposals(ids);
    new PreviewModal(this.app, "Proposed Story Bible changes", content).open();
  }

  private async addEvidenceToInkling(fact: Fact, conflict: Conflict): Promise<void> {
    if (!this.plugin.isInklingEnabled()) {
      new Notice("OWA: enable the Inkling Markup plugin to use this action.");
      return;
    }

    const source = fact.sources.find(
      (item) =>
        item.path &&
        item.quote &&
        item.path !== this.service.getStoryBiblePath(),
    );
    if (!source) {
      new Notice("OWA: this evidence has no chapter source to annotate.");
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(source.path);
    if (!(file instanceof TFile)) {
      new Notice(`OWA: source file not found: ${source.path}`);
      return;
    }

    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;

    const content = view.editor.getValue();
    const candidates = [source.quote, fact.value]
      .filter((value): value is string => Boolean(value && value.trim()))
      .map((value) => value.replace(/^\*\*[^*]+\*\*\s*:?\s*/, "").trim());

    let location: { from: number; to: number } | null = null;
    for (const candidate of candidates) {
      location = findQuote(content, candidate);
      if (location) break;
    }
    if (!location) {
      new Notice("OWA: could not find the evidence quote in the source note.");
      return;
    }

    const quote = content.slice(location.from, location.to);
    const explanation = conflict.explanation.replace(/\s+/g, " ").trim();
    if (/[{}]/.test(quote) || explanation.includes("<<}")) {
      new Notice("OWA: this evidence contains Inkling delimiters and was not converted.");
      return;
    }

    const safeExplanation = explanation.replace(/<</g, "‹‹").replace(/[{}]/g, "");
    const markup = `{==${quote}==}{>>OWA continuity: ${safeExplanation}<<}`;
    const from = view.editor.offsetToPos(location.from);
    const to = view.editor.offsetToPos(location.to);
    view.editor.replaceRange(markup, from, to);
    const end = view.editor.offsetToPos(location.from + markup.length);
    view.editor.setCursor(end);
    view.editor.scrollIntoView({ from, to: end }, true);
    new Notice(`OWA: added an Inkling comment to ${source.path}.`);
  }

  private async openSource(fact: Fact): Promise<void> {
    const source = fact.sources.find((item) => item.path);
    if (!source) return;

    const file = this.app.vault.getAbstractFileByPath(source.path);
    if (!(file instanceof TFile)) {
      new Notice(`OWA: source file not found: ${source.path}`);
      return;
    }

    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    const view = leaf.view;
    if (!(view instanceof MarkdownView)) return;

    const content = view.editor.getValue();
    const candidates = [source.quote, fact.value]
      .filter((value): value is string => Boolean(value && value.trim()))
      .map((value) => value.replace(/^\*\*[^*]+\*\*\s*:?\s*/, "").trim());

    let from: number | undefined;
    let to: number | undefined;
    for (const candidate of candidates) {
      const location = findQuote(content, candidate);
      if (location) {
        from = location.from;
        to = location.to;
        break;
      }
    }
    if (from === undefined || to === undefined) {
      from = source.from;
      to = source.to;
    }
    if (from === undefined || to === undefined) return;

    const anchor = view.editor.offsetToPos(from);
    const head = view.editor.offsetToPos(to);
    view.editor.setSelection(anchor, head);
    view.editor.scrollIntoView({ from: anchor, to: head }, true);
  }
}
