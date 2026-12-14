import { normalizePath, type App } from "obsidian";
import { EMPTY_CACHE, type ContinuityCache } from "./types";

function freshCache(): ContinuityCache {
  return JSON.parse(JSON.stringify(EMPTY_CACHE)) as ContinuityCache;
}

export class ContinuityCacheStore {
  private readonly cachePath: string;
  private readonly backupPrefix = "Story Bible backup ";

  constructor(
    private readonly app: App,
    private readonly dataDir: string,
    private readonly backupDir: string = dataDir,
  ) {
    this.cachePath = normalizePath(`${dataDir}/continuity-cache.json`);
  }

  async load(): Promise<ContinuityCache> {
    try {
      const text = await this.app.vault.adapter.read(this.cachePath);
      const parsed = JSON.parse(text) as Partial<ContinuityCache>;
      const cache = freshCache();
      if (Array.isArray(parsed.bibleFacts)) cache.bibleFacts = parsed.bibleFacts;
      if (Array.isArray(parsed.proposals)) cache.proposals = parsed.proposals;
      if (Array.isArray(parsed.conflicts)) cache.conflicts = parsed.conflicts;
      if (Array.isArray(parsed.ignored)) cache.ignored = parsed.ignored;
      if (Array.isArray(parsed.dismissed)) cache.dismissed = parsed.dismissed;
      if (parsed.files && typeof parsed.files === "object") cache.files = parsed.files;
      if (typeof parsed.bibleHash === "string") cache.bibleHash = parsed.bibleHash;
      return cache;
    } catch {
      return freshCache();
    }
  }

  async save(cache: ContinuityCache): Promise<void> {
    await this.ensureFolder(this.dataDir);
    await this.app.vault.adapter.write(this.cachePath, JSON.stringify(cache, null, 2));
  }

  async backupStoryBible(content: string): Promise<void> {
    if (!content.trim()) return;
    await this.ensureFolder(this.backupDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", " ").slice(0, 19);
    const name = normalizePath(`${this.backupDir}/${this.backupPrefix}${stamp}.md`);
    await this.app.vault.adapter.write(name, content);
    await this.pruneBackups(10);
  }

  private async ensureFolder(folder: string): Promise<void> {
    const parts = normalizePath(folder).split("/").filter(Boolean);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(current))) {
        await this.app.vault.adapter.mkdir(current);
      }
    }
  }

  private async pruneBackups(keep: number): Promise<void> {
    try {
      const listing = await this.app.vault.adapter.list(this.backupDir);
      const backups = listing.files
        .filter((path) => path.includes(this.backupPrefix))
        .sort();
      const excess = backups.slice(0, Math.max(0, backups.length - keep));
      for (const path of excess) {
        await this.app.vault.adapter.remove(path);
      }
    } catch {
      // Pruning is best-effort.
    }
  }
}
