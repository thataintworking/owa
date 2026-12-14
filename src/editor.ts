import { Annotation, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, hoverTooltip, type DecorationSet } from "@codemirror/view";
import { Menu, Notice } from "obsidian";
import type { GrammarIgnoreScope, GrammarIssue } from "./types";

export const setIssuesEffect = StateEffect.define<GrammarIssue[]>();
export const removeIssueEffect = StateEffect.define<string>();
export const clearIssuesEffect = StateEffect.define<null>();

/** Marks changes made by this plugin so auto-check does not immediately re-run. */
export const suppressAutoCheck = Annotation.define<boolean>();

const issueField = StateField.define<GrammarIssue[]>({
  create: () => [],
  update(value, tr) {
    let next = value;
    let replaced = false;

    for (const effect of tr.effects) {
      if (effect.is(setIssuesEffect)) {
        next = effect.value;
        replaced = true;
      } else if (effect.is(removeIssueEffect)) {
        next = next.filter((issue) => issue.id !== effect.value);
      } else if (effect.is(clearIssuesEffect)) {
        next = [];
      }
    }

    if (tr.docChanged && !replaced && next.length > 0) {
      next = next.flatMap((issue) => {
        const from = tr.changes.mapPos(issue.from, 1);
        const to = tr.changes.mapPos(issue.to, -1);
        if (to <= from) return [];
        // Drop stale suggestions as soon as their original text changes.
        if (tr.state.doc.sliceString(from, to) !== issue.original) return [];
        return [{ ...issue, from, to }];
      });
    }

    return next;
  },
});

export function getIssues(state: EditorState): GrammarIssue[] {
  return state.field(issueField, false) ?? [];
}

export function getIssueAt(state: EditorState, pos: number): GrammarIssue | undefined {
  return getIssues(state).find((issue) => pos >= issue.from && pos < issue.to);
}

function applyIssue(view: EditorView, issue: GrammarIssue, onChange?: () => void): void {
  const current = view.state.doc.sliceString(issue.from, issue.to);
  if (current !== issue.original) {
    // The document moved under us; drop the stale suggestion rather than corrupt text.
    view.dispatch({ effects: removeIssueEffect.of(issue.id) });
    new Notice("Suggestion is out of date and was removed.");
    onChange?.();
    return;
  }

  view.dispatch({
    changes: { from: issue.from, to: issue.to, insert: issue.suggestion },
    effects: removeIssueEffect.of(issue.id),
    annotations: suppressAutoCheck.of(true),
  });
  view.focus();
  onChange?.();
}

function buildTooltip(
  view: EditorView,
  issue: GrammarIssue,
  onChange?: () => void,
  onIgnore?: (issue: GrammarIssue, scope: GrammarIgnoreScope) => void,
  onInkling?: (issue: GrammarIssue) => void,
  showInkling = false,
): HTMLElement {
  const root = document.createElement("div");
  root.className = "owa-tooltip";

  const header = document.createElement("div");
  header.className = "og-tooltip-header";
  const badge = document.createElement("span");
  badge.className = `og-badge og-${issue.type}`;
  badge.textContent = issue.type;
  header.appendChild(badge);
  root.appendChild(header);

  if (issue.explanation) {
    const explanation = document.createElement("div");
    explanation.className = "og-tooltip-explanation";
    explanation.textContent = issue.explanation;
    root.appendChild(explanation);
  }

  const change = document.createElement("div");
  change.className = "og-tooltip-change";

  const original = document.createElement("div");
  original.className = "og-original";
  original.textContent = issue.original;
  change.appendChild(original);

  const suggestion = document.createElement("div");
  suggestion.className = "og-suggestion";
  suggestion.textContent = issue.suggestion || "(delete)";
  change.appendChild(suggestion);

  root.appendChild(change);

  const actions = document.createElement("div");
  actions.className = "og-tooltip-actions";

  const accept = document.createElement("button");
  accept.type = "button";
  accept.className = "mod-cta";
  accept.textContent = "Accept";
  accept.addEventListener("click", (event) => {
    event.preventDefault();
    applyIssue(view, issue, onChange);
  });
  actions.appendChild(accept);

  const ignore = document.createElement("button");
  ignore.type = "button";
  ignore.className = "og-ignore-button";
  ignore.textContent = "Ignore";
  ignore.title = "Ignore this suggestion";
  ignore.setAttribute("aria-haspopup", "menu");
  ignore.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();

    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("This occurrence")
        .setIcon("map-pin")
        .onClick(() => onIgnore?.(issue, "occurrence")),
    );
    menu.addItem((item) =>
      item
        .setTitle("Everywhere")
        .setIcon("globe")
        .onClick(() => onIgnore?.(issue, "everywhere")),
    );
    if (showInkling) {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("Convert to Inkling")
          .setIcon("highlighter")
          .onClick(() => onInkling?.(issue)),
      );
    }
    menu.showAtMouseEvent(event);
  });
  actions.appendChild(ignore);

  root.appendChild(actions);
  return root;
}

function buildDecorations(issues: GrammarIssue[]): DecorationSet {
  const marks = issues
    .slice()
    .sort((a, b) => a.from - b.from)
    .map((issue) =>
      Decoration.mark({
        class: `og-issue og-${issue.type}`,
        attributes: { "data-og-issue": issue.id },
      }).range(issue.from, issue.to),
    );

  // Decoration.set with sort=true drops overlapping/invalid ranges safely.
  return Decoration.set(marks, true);
}

export interface GrammarExtensionOptions {
  onDocumentChanged?: (
    view: EditorView,
    ranges: Array<{ from: number; to: number }>,
  ) => void;
  onIssuesChanged?: (view: EditorView) => void;
  onIgnore?: (view: EditorView, issue: GrammarIssue, scope: GrammarIgnoreScope) => void;
  onInkling?: (view: EditorView, issue: GrammarIssue) => void;
  isInklingEnabled?: () => boolean;
}

export function grammarExtension(options: GrammarExtensionOptions = {}): Extension {
  const decorations = EditorView.decorations.compute([issueField], (state) =>
    buildDecorations(state.field(issueField)),
  );

  const tooltips = hoverTooltip(
    (view, pos) => {
      // Do not fight with text selection.
      if (!view.state.selection.main.empty) return null;

      const issue = getIssueAt(view.state, pos);
      if (!issue) return null;

      return {
        pos: issue.from,
        end: issue.to,
        above: true,
        create: () => ({
          dom: buildTooltip(
            view,
            issue,
            () => options.onIssuesChanged?.(view),
            (target, scope) => {
              if (options.onIgnore) {
                options.onIgnore(view, target, scope);
              } else {
                view.dispatch({ effects: removeIssueEffect.of(target.id) });
                options.onIssuesChanged?.(view);
              }
            },
            (target) => options.onInkling?.(view, target),
            Boolean(options.onInkling && options.isInklingEnabled?.()),
          ),
        }),
      };
    },
    { hideOnChange: true, hoverTime: 250 },
  );

  const listeners = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    const suppressed = update.transactions.some((tr) => tr.annotation(suppressAutoCheck));
    if (!suppressed) options.onIssuesChanged?.(update.view);
    if (suppressed) return;

    const ranges: Array<{ from: number; to: number }> = [];
    update.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      ranges.push({ from: fromB, to: toB });
    });
    options.onDocumentChanged?.(update.view, ranges);
  });

  return [issueField, decorations, tooltips, listeners];
}

export { applyIssue };
