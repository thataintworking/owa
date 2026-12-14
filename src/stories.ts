import { normalizePath, TFolder, type App, type ListedFiles } from "obsidian";

export interface StoryManifest {
  version: number;
  id: string;
  name: string;
  bibleFile: string;
  excludes: string;
}

export interface StoryProfile extends StoryManifest {
  folder: string;
  manifestPath: string;
}

export function storyBiblePath(story: Pick<StoryProfile, "folder" | "bibleFile">): string {
  const file = normalizePath(story.bibleFile);
  return normalizePath(story.folder ? `${story.folder}/${file}` : file);
}

export function isPathInStory(path: string, story: Pick<StoryProfile, "folder">): boolean {
  const value = normalizePath(path);
  const folder = normalizePath(story.folder);
  return value === folder || value.startsWith(`${folder}/`);
}

function storyFolderName(folder: string): string {
  const parts = normalizePath(folder).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

function normalizeStoryFolder(folder: string): string {
  const value = normalizePath(folder.trim()).replace(/^\/+|\/+$/g, "");
  if (!value || value === ".") throw new Error("Choose a folder inside the vault.");
  if (value.split("/").some((part) => part.startsWith("."))) {
    throw new Error("Hidden folders cannot be story folders.");
  }
  return value;
}

function normalizeBibleFile(value: string): string {
  const file = normalizePath(value.trim() || "Story Bible.md").replace(/\\/g, "/");
  if (file.startsWith("/") || file.split("/").some((part) => part === ".." || part === ".")) {
    throw new Error("The Story Bible path must stay inside the story folder.");
  }
  if (file.split("/").some((part) => part.startsWith("."))) {
    throw new Error("The Story Bible cannot live inside a hidden folder.");
  }
  if (!file.toLowerCase().endsWith(".md")) {
    throw new Error("The Story Bible filename must end in .md.");
  }
  return file;
}

function newStoryId(): string {
  return `story-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function isSafeStoryId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) && !value.includes("..");
}

function overlaps(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

export class StoryManager {
  private stories: StoryProfile[] = [];
  private active: StoryProfile | null = null;

  constructor(
    private readonly app: App,
    private readonly pluginDir: string,
  ) {}

  getStories(): StoryProfile[] {
    return [...this.stories];
  }

  getActiveStory(): StoryProfile | null {
    return this.active;
  }

  setActiveStory(story: StoryProfile | null): void {
    this.active = story;
  }

  inferFromPath(path: string): StoryProfile | null {
    const value = normalizePath(path);
    const matches = this.stories
      .filter((story) => isPathInStory(value, story))
      .sort((left, right) => right.folder.length - left.folder.length);
    return matches[0] ?? null;
  }

  getCacheDir(story: StoryProfile): string {
    return normalizePath(`${this.pluginDir}/stories/${story.id}`);
  }

  getBackupDir(story: StoryProfile): string {
    return normalizePath(`${story.folder}/.owa/backups`);
  }

  getManifestPath(folder: string): string {
    return normalizePath(`${normalizeStoryFolder(folder)}/.owa/story.json`);
  }

  async discover(): Promise<StoryProfile[]> {
    const found: StoryProfile[] = [];
    const seenIds = new Set<string>();

    const walk = async (folder: string): Promise<void> => {
      const manifestPath = normalizePath(
        folder ? `${folder}/.owa/story.json` : ".owa/story.json",
      );
      if (folder && (await this.app.vault.adapter.exists(manifestPath))) {
        try {
          const parsed = JSON.parse(
            await this.app.vault.adapter.read(manifestPath),
          ) as Partial<StoryManifest>;
          const id = typeof parsed.id === "string" ? parsed.id.trim() : "";
          const name =
            typeof parsed.name === "string" && parsed.name.trim()
              ? parsed.name.trim()
              : storyFolderName(folder);
          const bibleFile =
            typeof parsed.bibleFile === "string"
              ? normalizeBibleFile(parsed.bibleFile)
              : "Story Bible.md";
          if (isSafeStoryId(id) && !seenIds.has(id)) {
            seenIds.add(id);
            found.push({
              version: 1,
              id,
              name,
              bibleFile,
              excludes: typeof parsed.excludes === "string" ? parsed.excludes : "",
              folder,
              manifestPath,
            });
          }
        } catch (error) {
          console.error(`OWA: invalid story manifest at ${manifestPath}`, error);
        }
      }

      let listed: ListedFiles;
      try {
        listed = await this.app.vault.adapter.list(folder || "");
      } catch {
        return;
      }
      for (const child of listed.folders) {
        const childPath = normalizePath(child);
        const name = childPath.split("/").pop() ?? "";
        if (name.startsWith(".") || name === "node_modules") {
          continue;
        }
        await walk(childPath);
      }
    };

    await walk("");
    const accepted: StoryProfile[] = [];
    for (const story of found.sort(
      (left, right) => left.folder.length - right.folder.length ||
        left.folder.localeCompare(right.folder),
    )) {
      if (accepted.some((existing) => overlaps(existing.folder, story.folder))) {
        console.warn(`OWA: ignoring overlapping story folder ${story.folder}`);
        continue;
      }
      accepted.push(story);
    }
    this.stories = accepted.sort((left, right) => left.folder.localeCompare(right.folder));
    if (this.active) {
      this.active =
        this.stories.find((story) => story.id === this.active?.id) ?? null;
    }
    return this.getStories();
  }

  async designate(
    folder: string,
    name: string,
    bibleFile: string,
    excludes = "",
  ): Promise<StoryProfile> {
    const folderPath = normalizeStoryFolder(folder);
    const tfolder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(tfolder instanceof TFolder)) {
      throw new Error("Choose an existing folder in the vault.");
    }
    if (this.stories.some((story) => overlaps(story.folder, folderPath))) {
      throw new Error("This folder overlaps an existing story folder.");
    }

    const profile: StoryProfile = {
      version: 1,
      id: newStoryId(),
      name: name.trim() || storyFolderName(folderPath),
      bibleFile: normalizeBibleFile(bibleFile),
      excludes,
      folder: folderPath,
      manifestPath: this.getManifestPath(folderPath),
    };

    await this.ensureFolder(`${folderPath}/.owa/backups`);
    await this.app.vault.adapter.write(
      profile.manifestPath,
      JSON.stringify(
        {
          version: profile.version,
          id: profile.id,
          name: profile.name,
          bibleFile: profile.bibleFile,
          excludes: profile.excludes,
        },
        null,
        2,
      ),
    );
    await this.discover();
    return this.stories.find((story) => story.id === profile.id) ?? profile;
  }

  async updateStory(
    story: StoryProfile,
    name: string,
    bibleFile: string,
    excludes = "",
  ): Promise<StoryProfile> {
    const profile: StoryProfile = {
      ...story,
      name: name.trim() || storyFolderName(story.folder),
      bibleFile: normalizeBibleFile(bibleFile),
      excludes,
    };
    await this.app.vault.adapter.write(
      profile.manifestPath,
      JSON.stringify(
        {
          version: 1,
          id: profile.id,
          name: profile.name,
          bibleFile: profile.bibleFile,
          excludes: profile.excludes,
        },
        null,
        2,
      ),
    );
    await this.discover();
    return this.stories.find((item) => item.id === profile.id) ?? profile;
  }

  async removeStory(story: StoryProfile): Promise<void> {
    await this.app.vault.adapter.remove(story.manifestPath);
    await this.discover();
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
}
