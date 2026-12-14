# Ollama Writing Assistant (OWA)

A local-first writing assistant for Obsidian with two jobs:

1. **Grammar and style checking** — inline wavy underlines, a hover card with **Accept** and an **Ignore** menu, and optional checking while you type.
2. **Story-scoped continuity checking** — one canonical Story Bible for a single-story vault, or one per story folder in a multi-story vault, plus a review queue for new facts and a Continuity tab that reports only real contradictions.

Everything runs through one chat model. Ollama is the default and recommended provider; OWA can also use an OpenAI-compatible API. The plugin ID and install folder are `ollama-writing-assistant`; the display name is **Ollama Writing Assistant (OWA)**.

The default provider is Ollama, with host `http://mimir.local:11434` and model `gemma4:26b`, temperature `0` and `think: false`.

## Features

- Wavy, colour-coded underlines for spelling, grammar, punctuation, clarity, concision, style and tone.
- Hover a suggestion to see the original text, the replacement and an explanation. Accept applies one edit; the Ignore menu can suppress just this occurrence or every matching suggestion, and can convert the suggestion to Inkling Markup when that plugin is enabled.
- Inkling Markup integration is manual: convert grammar suggestions from the Ignore menu and add continuity comments from conflict evidence rows. OWA masks Inkling syntax during future checks.
- Automatic checks are debounced and scoped to the edited paragraph or the whole note.
- Optional whole-note grammar check when Obsidian starts or you open or switch to a note.
- Long text is split into paragraph-aware chunks. The status bar and the OWA panel show progress.
- Frontmatter, fenced code blocks and inline code are masked with spaces so offsets stay stable.
- The OWA side panel has four icon tabs: **Grammar**, **Continuity**, **Sources** and **Review**. Grammar lists the current note's suggestions; Continuity shows conflicts; Sources contains reference induction, scan and extract actions plus cached chapter sources; Review contains proposed Story Bible facts. Click a grammar row to jump to that issue.
- **Single-story and multi-story vaults.** Single-story mode keeps the original vault-wide Story Bible. Multi-story mode gives each designated story folder its own Story Bible, review queue, conflict list, cache and backups. The active story is inferred from the active note path; there is no story selector.
- Each multi-story folder contains `.owa/story.json` (the story manifest) and `.owa/backups/`. Runtime continuity caches stay in the plugin folder under `stories/<storyId>/`.
- Facts are classified with Obsidian callout tags: `[!canon]`, `[!secret]`, `[!planned]`, `[!belief]`, `[!lie]` and `[!intentional]`.
- Every proposal has a checkbox, a visibility dropdown, its source quote and an **Open** button that jumps to the source.
- **Preview** shows the proposed Story Bible before anything is written.
- **Accept selected** writes only after you click it. A backup of the existing Story Bible is made first, and the plugin refuses to write if the file changed underneath the review.
- The Story Bible is built from accepted facts and can be extended at any time from selected Markdown files.
- **Add Reference Facts** opens a multi-select picker, runs broad reference extraction, and puts the results in the Review tab with source links.
- Right-click selected chapter text to extract editable facts using nearby context and add them to the Story Bible.
- A remote model asks for consent **once per operation**, not once per chunk.
- A spinner runs in the status bar while work is in progress. The panel has a progress bar and a **Cancel** button. Cancel is cooperative: the current request finishes, then the loop stops.

## Requirements

- Obsidian 1.4 or newer (desktop only, because it talks to a model server).
- **Default:** Ollama reachable on this machine or your LAN, with at least one chat model:

```bash
ollama serve
ollama pull gemma4:26b
```

- **Optional:** an OpenAI-compatible server with a `/v1/chat/completions` endpoint. See [Optional: use an OpenAI-compatible API](#1a-optional-use-an-openai-compatible-api).

Reasoning models such as Gemma 4 and Qwen 3.8 need `think: false`; otherwise they can spend the whole response on hidden reasoning. OWA sends this by default.

## Build and install

```bash
npm install
npm run build
```

`npm run build` runs the TypeScript type check and produces `main.js`.

To install into a vault:

```bash
mkdir -p "/path/to/YourVault/.obsidian/plugins/ollama-writing-assistant"
cp main.js manifest.json styles.css "/path/to/YourVault/.obsidian/plugins/ollama-writing-assistant/"
```

Then open Obsidian → **Settings → Community plugins**, reload the plugin list if needed, and enable **Ollama Writing Assistant**. The plugin ID and folder must both be `ollama-writing-assistant`.

If you previously installed OWA as `ollama-grammar`, copy `data.json`, `continuity-cache.json` and any `Story Bible backup *.md` files from the old plugin folder to the new one before removing the old folder. If you use multi-story mode, copy the `stories/` directory too. The enable entry is per plugin ID, so the renamed plugin must be enabled once.

After replacing `main.js` or `styles.css` in a running vault, reload OWA by toggling it off and on under **Settings → Community plugins**, or restart Obsidian. A reload is also required after updating the plugin to pick up new commands and status-bar controls.

For development, run `npm run dev` in one terminal and symlink the project folder into the vault's plugins directory:

```bash
ln -s "$PWD" "/path/to/YourVault/.obsidian/plugins/ollama-writing-assistant"
```

## Usage Guide

This is the end-to-end guide to using OWA. The [Reference](#reference) sections below cover the Story Bible format, how checking works, settings and limitations in more detail.

### 1. Before you start

1. Choose a **Provider** (Ollama by default), then confirm the server URL and model under **Settings → Ollama Writing Assistant**.
2. Set **Model** to the model you want to use. OWA uses the same model for grammar and continuity.
3. Leave **Temperature** at `0` unless you deliberately want variation.
4. Enable continuity features if you want the Story Bible and conflict checking, then choose **Continuity scope**: **Single story** or **Multiple stories**. Multi-story mode is off by default.
5. Open the OWA panel with the **book-open** ribbon icon or the **Open panel** command. The panel normally opens automatically after a scan or when pending facts or conflicts exist.

The status bar shows the active note's suggestion count and pending Story Bible facts; conflicts appear there when no suggestions or pending facts are shown. Click the status-bar text to open the OWA panel on the last tab you used. When the active note has suggestions, two chevron buttons also appear next to the count; they move to the previous or next suggestion.

### 1a. Optional: use an OpenAI-compatible API

Ollama remains the default and primary provider. If you prefer another OpenAI-compatible server, OWA can use its standard `/v1/chat/completions` endpoint. Examples include LM Studio, llama.cpp server, vLLM, LocalAI and OpenRouter.

1. Open **Settings → Ollama Writing Assistant → Provider** and choose **OpenAI-compatible**.
2. Set **API base URL** to the server's base URL, for example `http://localhost:1234/v1` or `https://openrouter.ai/api/v1`. If you enter only `http://localhost:1234`, OWA appends `/v1`; if your server uses a custom path, include it yourself.
3. Set **Model** to the exact model ID the server expects. **List models** and **Test** work when the server implements `GET /models`; if it does not, type the model name manually.
4. Add an **API key** if required. It is sent as a `Bearer` token and stored in the plugin's data file.
5. Public endpoints ask for consent once per operation. `localhost`, private IPv4 addresses and `.local`/`.lan`/`.internal`/`.home` hostnames are treated as local and do not prompt.

**YMMV.** “OpenAI-compatible” is a loose family rather than a strict standard. Structured JSON output is the main risk: OWA tries a JSON schema first, falls back to `json_object`, then falls back to plain prompted JSON, and tolerates code fences in the response. Some servers ignore JSON modes, return malformed JSON, require a different auth scheme or do not implement model listing. Model IDs, context limits, output-token limits and reasoning/thinking controls also vary. If a server returns invalid JSON or empty responses, use native Ollama or a server with reliable structured-output support. Ollama remains the recommended setup.

### 1b. Use multiple stories in one vault

Multi-story mode lets independent stories share a vault without sharing a Story Bible, review queue or conflict list.

1. Open **Settings → Ollama Writing Assistant → Story Bible and continuity** and set **Continuity scope** to **Multiple stories**.
2. Designate a story folder in either of two ways:
   - Right-click a folder in the file explorer and choose **OWA: designate as story folder**.
   - Use **Add story folder** in Settings and choose the folder.
3. Enter a story name and Story Bible filename. The defaults are the folder name and `Story Bible.md`. Designation creates `.owa/story.json` and `.owa/backups/` inside the folder, but does not create the Story Bible.
4. Open a note inside a story folder. OWA infers that story from the note path and shows its name in the panel.
5. Use **Add Reference Facts**, **Scan Story Files**, **Extract Current Note**, **Review** and **Check continuity** as usual. In multi-story mode these operations are limited to the active story folder.

There is no story selector. If the active note is outside every story folder, OWA reports **No active story** and disables story operations. Grammar checking still works. Story-folder inference uses the longest matching story folder, and OWA rejects overlapping or nested story folders.

Each story keeps its own runtime cache at `.obsidian/plugins/ollama-writing-assistant/stories/<storyId>/continuity-cache.json`. Story Bible backups are written to `.owa/backups/` inside that story folder. Removing a story designation deletes only `.owa/story.json`; the story files, backups and cache are kept.

When you first enable multi-story mode, OWA tries to migrate the current single-story setup. If the single Story Bible path points inside a folder, that folder is designated as a story and its existing cache and Story Bible backups are copied to the new locations. A Story Bible at the vault root cannot be a story folder; designate a folder or move the Story Bible and update the path first. The old single-story settings are retained so you can switch back.

### 2. Check grammar and style

- **While typing:** if **Check while typing** is enabled, OWA waits for the configured pause, then checks the edited paragraph or the whole note.
- **Opening a note:** if **Check when opening notes** is enabled, OWA runs a whole-note check when Obsidian starts and when you switch to a Markdown note. It does not run when the setting is off.
- **Stale underlines:** if you edit text inside an underline, the old suggestion disappears immediately. The edited paragraph is rechecked after the pause, while suggestions in other paragraphs remain.
- **If Check while typing is off:** editing still removes an outdated underline, but no automatic recheck runs. Run a manual grammar check to get new suggestions.
- **Manual check:** run **Check writing (selection or note)**. If text is selected, only the selection is checked; otherwise the whole note is checked.
- **Panel button:** click **Check grammar** in the OWA panel's action row to check the whole current note immediately. It switches the panel to the **Grammar** tab. It ignores any selection and does not change settings or text. While the check runs, a small **Checking grammar…** spinner appears in the panel header.
- **Grammar tab:** lists the current note's suggestions in document order. Click a row to scroll to the issue and place the cursor after it. The tab count updates as issues appear, change or disappear. The status-bar click opens the panel on the last tab used.
- **Current paragraph:** run **Check current paragraph** to check only the paragraph under the cursor.
- **Apply or ignore:** hover a wavy underline to open the card. **Accept** replaces the highlighted text. **Ignore** opens a menu:
  - **This occurrence** saves a rule for this specific spot, using the surrounding sentence as a fuzzy context anchor.
  - **Everywhere** saves a rule for this correction across all notes. It matches the changed word or short phrase, so variants such as `the Masters` → `the Master`, `Masters` → `Master` and `Yes, Masters.` → `Yes, Master.` are covered.
  - **Convert to Inkling** appears when the **Inkling Markup** plugin is enabled. It replaces the issue with CriticMarkup syntax: `{~~original~>suggestion~~}`, or `{--original--}` for a deletion. This is manual and undoable; OWA does not inject Inkling syntax automatically.

  Both options persist across future checks and reloads. Matching is case-insensitive and whitespace-normalized. **Everywhere** rules also ignore the issue type and surrounding punctuation. Use **Settings → Ignored grammar suggestions** to remove a rule or reset all of them. Context-anchored rules usually survive small edits because matching is fuzzy; if you heavily rewrite the surrounding sentence, the suggestion may return and can be ignored again. OWA masks existing Inkling/CriticMarkup annotations during checks so they are not flagged as grammar issues.
- **Apply all:** run **Apply all suggestions in the active note** to apply every displayed suggestion in one undoable step.
- **Clear:** run **Clear suggestions in the active note** to remove the underlines without changing the text.
- **Long notes:** OWA splits long text into paragraph-aware chunks and checks each chunk. The status bar and panel show progress.

### 3. Move between suggestions

Scrolling around looking for underlines is not necessary.

- **Status bar:** when the active note has suggestions, use the small **‹** and **›** buttons next to the OWA count to jump to the previous or next issue.
- **Command palette:** run **Go to next grammar suggestion** or **Go to previous grammar suggestion**.
- **Editor menu:** right-click in the note and choose **OWA: next suggestion** or **OWA: previous suggestion**.
- **Keyboard:** OWA does not assign default hotkeys for these commands. Open **Settings → Hotkeys**, search for “grammar suggestion”, and assign your own keys.

When you jump to an issue, OWA scrolls it into view, places the cursor after it so another jump advances, and shows a notice such as `OWA 3/7 Grammar: “teh” → “the”`. Navigation does not change the text. Hover the underline to accept or ignore it, or use **Apply all**.

If a note has no suggestions, OWA reports that there is nothing to move to. Run a grammar check first.

### 4. Add Reference Facts

The Story Bible is the single source of truth for continuity. You can add facts to it at any time; this is not a one-time setup step.

1. Open the OWA panel.
2. Click **Add Reference Facts**.
3. Search or browse the multi-select list and check one or more Markdown files.
4. Click **Add selected reference facts**. OWA extracts broad reference-style facts and puts them in the **Review** tab.
5. Review the facts, change visibility where needed, and click **Accept selected**. If the active Story Bible does not exist, OWA creates it. If it exists, OWA merges the new bullets and backs it up first. In multi-story mode the picker starts with the active story folder.

Every fact keeps its source file link. Duplicate facts from multiple selected files are merged, with all contributing source links retained. The old Characters and Notes note is now just another selectable source; there is no seed-note setting or special treatment.

### 5. Review proposed facts

The **Review** tab is a queue, not an autosave.

- Each proposal shows a checkbox, a visibility dropdown, its source quote and an **Open** button that jumps to the source text.
- Change a proposal's visibility before accepting if the fact is secret, planned, a belief, a lie or an intentional inconsistency.
- Use **Preview** to see the complete proposed Story Bible.
- Click **Accept selected** to write the checked facts. OWA creates a backup of the existing Story Bible first.
- **Dismiss selected** removes proposals you do not want. Dismissed facts are remembered so a later scan does not keep proposing them.
- **Select all**, **Clear** and the per-proposal checkboxes control the current batch.
- Remaining proposals keep their base revision updated after an accepted batch, so you can accept in several passes.

If the Story Bible changed after the proposals were prepared, OWA refuses to accept them and asks you to add facts or scan again. This prevents overwriting manual edits.

### 6. Scan story files and extract facts

The **Sources** tab keeps the ingestion actions together: **Add Reference Facts**, **Scan Story Files** and **Extract Current Note**. It also lists the cached chapter sources and their fact counts.

To compare the Story Bible with existing story material:

- **Scan Story Files** checks every non-excluded Markdown file in the active story folder, chunk by chunk. This is broader than the name suggests: it includes chapters, outlines, notes, ideas, reference documents and any other Markdown file in that story that is not excluded. In single-story mode it scans the whole vault. The active Story Bible, `.owa/` and `.obsidian/` are always excluded. Configure extra exclusions under **Excluded files and folders**; multi-story folders can also add their own exclusions in the story settings.
- **Extract current note** checks only the active note. Use this for a quick test or after editing one chapter. In multi-story mode the note must be inside the active story folder.
- New facts appear in the **Review** tab. Facts that conflict with an established single-valued fact are not offered as additions; they are kept for the **Continuity** tab.
- Accept or dismiss the proposals as described above.
- When you edit a chapter, its cached facts become stale. Re-extract that chapter (**Extract current note**) or rescan (**Scan Story Files**) before checking continuity, or use **Fixed — re-check** on a specific conflict.

In multi-story mode, scans and extractions never cross into another story folder. The active story is determined by the note you are working in, not by a selector.

A full scan of a long book can take tens of minutes on a 26B model. The panel shows progress, and **Cancel** stops after the current request. Completed files stay cached; the interrupted file is retried on the next scan.

### 7. Check continuity and resolve conflicts

1. Accept enough facts into the Story Bible so it has at least one fact.
2. Click **Check continuity**. OWA re-reads the Story Bible, compares it with the cached chapter facts, and asks the model to adjudicate the candidates.
3. Open the **Continuity** tab. Each card shows the entity, attribute, confidence, explanation, values, evidence quotes and **Open** buttons.

**Resolving a conflict**

- **If the prose is wrong:** edit the chapter, then click **Fixed — re-check** on the conflict card. OWA re-extracts only the changed source chapters cited by that conflict, re-parses the Story Bible and repeats the adjudication. If the contradiction is gone, the card disappears; if it remains, the card stays with refreshed evidence. This action does not add new facts to the Review queue.
- **If the Story Bible is wrong:** edit the Story Bible and save it, then click **Fixed — re-check** or **Check continuity**. Both re-parse the Story Bible first.
- **If the difference is intentional:** click **Not an issue**. This stores an ignore key so the same conflict does not reappear. If you ignored something by mistake, use **Reset ignored conflicts** under Settings → Review queue.
- **If you use Inkling Markup:** each evidence row has an **Inkling** action when the Inkling Markup plugin is enabled. It inserts `{==evidence quote==}{>>OWA continuity: explanation<<}` into the chapter and leaves the conflict in the panel until you resolve or ignore it. This is manual, undoable and never touches the Story Bible itself.
- **For a full refresh:** use **Extract current note** or **Scan Story Files**, then **Check continuity**. This also proposes new facts for review.

A conflict is a snapshot, not a permanent task. There is no separate “resolved” state to clean up: when a later check no longer finds a contradiction, the card disappears. **Not an issue** is different from **Fixed — re-check**: the former suppresses a known false positive, while the latter verifies that your edit actually removed the contradiction.

The checker only reports contradictions for single-valued attributes such as hair colour, eye colour, height, age, skin colour, build, occupation and breast size. It does not report facts that are merely missing from a chapter. Secrets, plans, beliefs, lies and intentional inconsistencies are treated as context, not automatic errors.

### 8. Edit the Story Bible by hand

The Story Bible is a normal Markdown note. You can edit values, add bullets, remove facts or change callout tags manually.

- OWA re-parses the Story Bible when you save it (the panel fact count updates) and before every continuity operation: **Add Reference Facts**, **Check continuity**, **Fixed — re-check**, **Scan Story Files**, **Extract current note** and **Accept selected**.
- Adding, removing or changing a fact in the recognized format is enough; there is no separate import step.
- **Pending proposals:** accept them before editing the Story Bible, or rescan/extract afterwards. If the file changed after the proposals were prepared, OWA refuses to accept them to avoid overwriting your edit.
- **Active operations:** do not edit the Story Bible while a scan or check is running. Wait for it to finish, save your changes, then run **Check continuity**.
- **Renaming:** in single-story mode, update **Settings → Story Bible path**. In multi-story mode, edit the story in Settings and change its **Story Bible filename**. Then run **Check continuity** or reload.
- **Backups:** OWA creates a backup only when it writes the file itself. Manual edits are not backed up by OWA; use Obsidian's file recovery. Single-story backups stay in the plugin folder; multi-story backups go to `.owa/backups/` inside the story folder.
- Fact bullets must use the documented callouts and headings. Prose outside the callouts is preserved but is not treated as canon. See [Story Bible format](#story-bible-format).

The six visibility tags are:

- `[!canon]` — true and established.
- `[!secret]` — true but hidden from the point-of-view character or not yet revealed.
- `[!planned]` — a future event or intended change.
- `[!belief]` — a sincere opinion, claim, rumour or unreliable perception.
- `[!lie]` — a deliberate false statement by a character; not objective truth. Use `[!belief]` when the character sincerely believes it, and `[!lie]` when the character knows it is false.
- `[!intentional]` — a deliberate metafictional inconsistency such as a disguise, unreliable narration or retcon.

### 8a. Add a chapter selection to the Story Bible

You can capture a fact directly from a chapter without running a full scan.

1. Select the relevant word or phrase in the note.
2. Right-click and choose **OWA: add selection to Story Bible…**.
3. OWA sends the selection and nearby context to the configured model. If the model is remote, it asks for consent once.
4. Review the editable fact cards. OWA tries to identify the entity from context; for example, selecting `flat-chested` can resolve to the nearby character.
5. Adjust the category, entity, attribute, value or visibility if needed.
6. Select the facts to add and click **Add to Story Bible**.

OWA backs up an existing Story Bible first and skips duplicates. If extraction fails or is canceled, the modal falls back to a manual form prefilled with the selected text and nearby context. Source links point to the current note.

### 9. Progress, cancellation and remote models

The status bar shows the current stage and a spinner while work is running, for example `OWA: scanning chapters 14/60`. While a grammar check is running, the OWA panel header also shows a small **Checking grammar…** spinner. The panel shows a progress bar, the current file, a message and a **Cancel** button. Cancelling stops after the current request because Obsidian's `requestUrl` cannot abort an in-flight HTTP call. Completed files stay cached; the current file is retried on the next scan.

Local models keep text on your network. If the configured model is remote, OWA asks for consent once per operation: add reference facts, scan, extract, add selection, check or re-check. Cancelling the dialog sends nothing. The provider's retention policy is outside OWA's control.

### 10. Commands and hotkeys

Search the command palette for “OWA” or the command name below.

| Command | What it does |
| --- | --- |
| Open panel | Opens the OWA side panel. |
| Check writing (selection or note) | Checks the selection if there is one, otherwise the whole note. |
| Check current paragraph | Checks only the paragraph under the cursor. |
| Apply all suggestions in the active note | Applies every displayed grammar suggestion in one undoable step. |
| Clear suggestions in the active note | Removes underlines without changing text. |
| Go to next grammar suggestion | Scrolls to the next wavy underline and shows its replacement. |
| Go to previous grammar suggestion | Same, backwards. |
| Story Bible: add reference facts | Opens the multi-select file picker for the active story and puts extracted reference facts in the Review tab. |
| Story Bible: extract facts from current note | Does the same for the active note. In multi-story mode the note must be inside the active story folder. |
| Continuity: scan story files for facts | Scans every non-excluded Markdown file in the active story folder (or the whole vault in single-story mode). |
| Continuity: check for contradictions | Compares chapter facts with the Story Bible. |

The editor right-click menu also contains **Check writing with OWA**, **OWA: next suggestion**, **OWA: previous suggestion**, **OWA: add selection to Story Bible…**, **OWA: extract facts from this note** and **Open Ollama Writing Assistant**.

No hotkeys are assigned by default for the suggestion-navigation commands or the continuity commands. Assign your own under **Settings → Hotkeys**.

## Reference

### Story Bible format

The Story Bible is a normal Markdown note. In single-story mode it is at the vault root by default (`Story Bible.md`). In multi-story mode each story folder has its own Story Bible at the filename recorded in `.owa/story.json`. Facts are bullets inside visibility callouts under category and entity headings:

```md
# Story Bible

> Canonical story reference. Edit freely.
> Classify facts with [!canon], [!secret], [!planned], [!belief], [!lie] or [!intentional] callouts.

# Characters

## Example Character

> [!canon]
> - **Hair color:** black — [[Chapter 1]]
> - **Eye color:** brown — [[Chapter 1]]

> [!secret]
> - **Hidden debt:** owes money to the antagonist — [[Chapter 4]]

> [!planned]
> - **Hair color:** becomes blonde after the dye scene — [[Chapter 7]]

> [!lie]
> - **Claimed age:** says she is 21, but the Story Bible says 19 — [[Chapter 2]]
```

Source links in the bullets are preserved. OWA strips them when comparing values but keeps them for navigation.

### How continuity checking works

1. **Reference extraction** converts selected source files into one concise fact per bullet. It includes physical description, family, background, relationships, skills, possessions, plot hooks and explicit details; selected reference files are not treated as ordinary prose.
2. **Chapter extraction** is deliberately selective. It looks for continuity-critical facts: appearance, age, family, relationships, possessions, abilities, locations, world rules and genuine changes.
3. **Deduplication** compares normalized entity, attribute, value and visibility. Existing Story Bible facts and pending proposals are skipped.
4. **Conflict candidates** are groups of facts about the same entity and the same **single-valued** attribute. Examples include hair colour, eye colour, height, age, skin colour, build, occupation and breast size. Broad buckets such as Possessions, Relationships, Skills and Backstory can legitimately contain many facts, so they are not treated as contradictory just because values differ.
5. **Adjudication** sends the evidence to the model with the relevant Story Bible section. The model returns `contradiction`, `compatible`, `explained` or `insufficient`, with a confidence. Only `contradiction` at or above **Minimum conflict confidence** (default 0.6) is shown.
6. **Evidence** in the Continuity tab lists every cited fact with its visibility, source link, quote and an **Open** button.

### Safety and privacy

- The Story Bible is written only after **Accept selected** or after confirming **Add to Story Bible** in the selection modal. The Review tab is a queue, not an autosave.
- Existing Story Bibles are backed up before OWA writes them. In single-story mode backups go to the plugin folder; in multi-story mode they go to the active story's `.owa/backups/` folder. The ten most recent backups are kept per location.
- Before writing, OWA checks that the Story Bible hash still matches the revision the proposals were prepared against. If you edited the file during review, it asks you to rescan instead of overwriting your changes.
- Manual Story Bible edits are not backed up by OWA; use Obsidian's file recovery. OWA creates a backup only when it writes the file itself.
- Source files selected for fact extraction are only read.
- Local models keep text on your network. For Ollama, a model is treated as remote when its model entry has a `remote_host` or its name contains `cloud`. For OpenAI-compatible providers, public hostnames are treated as remote; `localhost`, private IPv4 addresses and `.local`/`.lan`/`.internal`/`.home` hostnames are treated as local. A remote model shows a consent dialog once per operation: add reference facts, scan, extract, add selection, check or re-check. Cancelling the dialog sends nothing.
- The single-story continuity cache lives in `.obsidian/plugins/ollama-writing-assistant/continuity-cache.json`. In multi-story mode each story has its own cache at `.obsidian/plugins/ollama-writing-assistant/stories/<storyId>/continuity-cache.json`. Deleting a story's cache resets its proposals, dismissed facts, ignored conflicts and chapter cache without touching other stories.

### Settings

- **Provider** — Ollama (default) or OpenAI-compatible.
- **Server URL** — Ollama host or OpenAI-compatible API base URL, usually ending in `/v1`. **Model** selects the one model used for grammar and continuity. **List models** and **Test** are provided.
- **API key** — optional. Shown only for OpenAI-compatible providers, sent as a `Bearer` token and stored in the plugin's data file.
- **Disable model thinking** — Ollama only; recommended for reasoning models.
- **Temperature** — 0 by default.
- **Check while typing**, **Automatic check scope**, **Pause before checking** — grammar behaviour while editing. Automatic scope can be **Edited paragraph** or **Whole note**.
- **Check when opening notes** — runs a whole-note check when Obsidian starts or when you switch to a Markdown note. Off by default.
- **Ignored grammar suggestions** — lists saved **This occurrence** and **Everywhere** rules. Remove individual rules or reset them all; the next grammar check will show removed suggestions again.
- **Maximum characters per request** — chunk size for grammar and continuity.
- **Enable continuity features** — turns the Story Bible commands and panel behaviour on or off.
- **Continuity scope** — **Single story** keeps the original vault-wide Story Bible. **Multiple stories** turns on story-folder discovery and scopes continuity to the active story.
- **Stories** (multi-story only) — lists designated story folders with **Edit** and **Remove**, plus **Add story folder** and **Refresh stories**. Edit the story name, Story Bible filename or story-specific exclusions.
- **Story Bible path** (single-story only) — default `Story Bible.md`.
- **Excluded files and folders** — one per line. Defaults include `Templates/`, `.trash/` and `AGENTS.md`. The Story Bible, `.owa/` and `.obsidian/` are always excluded from scans.
- **Minimum conflict confidence** — default 0.6.
- **Open panel after scans** — default on.
- **Review queue** — open the panel, reset dismissed facts, reset ignored conflicts.
- **Show status bar item** — hides the spinner/status item when off.

### Notes and limitations

- The model can be wrong. Read a fact or a conflict before acting on it, especially names, titles and domain-specific terms.
- Continuity is intentionally conservative: it focuses on single-valued attributes. A contradiction buried in a broad attribute such as “Possessions” or “Relationships” may not be flagged. You can still add the fact to the Story Bible and review it by hand.
- Multi-story mode has no manual selector. The active story follows the active note. A note outside every story folder means there is no active story, and story operations are disabled until you open a note inside one. The last story is kept when no Markdown note is active, such as while the OWA panel or Settings has focus.
- Story manifests live in hidden `.owa/` folders. If you edit or create `.owa/story.json` outside OWA, use **Settings → Refresh stories** to rediscover them.
- Reference extraction is broad, but it is one model pass. If a canon detail is important, check that it appears in the Review tab before accepting; you can also add bullets to the Story Bible manually.
- Scanning a full book is slow on a 26B model. The current vault has roughly 360,000 characters of chapters, which is dozens of requests and can take tens of minutes. Use **Extract current note** for a quick check, or a smaller model for scanning.
- Automatic grammar checking is debounced and does not start a second request while one is already running for that editor. Large models may be too slow for comfortable live checking.
- **This occurrence** ignore rules use fuzzy sentence context. They normally survive small edits and update themselves when matched, but a substantial rewrite can make the rule stop matching. The saved rule remains under **Ignored grammar suggestions** until you remove it.
- Remote models — cloud models proxied through Ollama or public OpenAI-compatible endpoints — may send text outside your network. OWA asks once per operation, but the provider's retention policy is outside its control.
- OpenAI-compatible support is best-effort. Servers differ in JSON-schema support, model discovery, auth and token limits; see [Optional: use an OpenAI-compatible API](#1a-optional-use-an-openai-compatible-api).
- The plugin is desktop-only in the manifest because it talks to an external model server.

### Project layout

```
manifest.json              plugin metadata (ID: ollama-writing-assistant)
src/main.ts                lifecycle, commands, grammar orchestration, status bar
src/editor.ts              CodeMirror decorations, hover card, accept/ignore menu
src/grammar-ignore.ts      persistent grammar ignore rules and fuzzy context matching
src/grammar-merge.ts       merges scoped results without clearing other paragraphs
src/prompt.ts              grammar prompt, JSON schema, masking, chunking
src/llm.ts                 Ollama and OpenAI-compatible HTTP clients, remote detection
src/settings.ts            settings model and settings tab
src/continuity/types.ts    Story Bible, proposal, conflict and work types
src/continuity/util.ts     hashing, normalization, quote lookup, attribute keys
src/continuity/bible.ts    Story Bible parser, renderer and merge logic
src/continuity/prompts.ts  reference, chapter and adjudication prompts/schemas
src/continuity/cache.ts    hidden cache and Story Bible backups
src/continuity/service.ts  reference induction, scan, extract, accept, conflict orchestration
src/continuity/add-selection-modal.ts  editable modal for adding selected facts
src/continuity/add-files-modal.ts     multi-select file picker for reference induction
src/continuity/view.ts     Grammar/Continuity/Sources/Review side panel
src/continuity/consent.ts  cloud-model consent dialog
styles.css                 underlines, tooltip, panel, progress and modal styling
```
