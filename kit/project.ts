// Where the project's knowledge is: the stories, the design the expected values come from, decisions, meeting notes.
//
// A test task starts by reading what the project knows about the story. That knowledge lives outside the org and,
// for most clients, outside this repository. It is found in this order, and nowhere else (decided 2026-12-03):
//
//   a. "project" in custom/<client>/engagement.json:
//        { "path": "<folder>", "stories": "stories/{key}", "notes": "<free words for the reader>" }
//      `path` is absolute, `~/…`, or relative to the repository root. `stories` is where one story's folder is,
//      relative to `path`, with `{key}` for the story's key; "stories/{key}" when absent. `notes` is optional.
//   b. else the folder custom/<client>/project/ inside the repository, when it exists (stories under stories/<key>/).
//   c. else nothing is configured. That is a state, not an error: the person is asked, and the answer is written down.
//
// Nothing here guesses a location, creates a folder or writes a file. A folder that is configured but missing on this
// machine is reported as missing (a colleague's machine may not have it), never thrown.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Where one story's folder is, relative to the project's root, when the configuration does not say. */
export const DEFAULT_STORIES = "stories/{key}";
/** The in-repository folder of project knowledge, relative to the engagement's root. */
export const PROJECT_DIR = "project";

/** The `"project"` key of `engagement.json`. */
export interface ProjectConfig {
  path: string;
  stories?: string;
  notes?: string;
}

export interface StoryFolder {
  key: string;
  dir: string;
  exists: boolean;
  /** The names in the story's folder, one level, folders ending in "/". Empty when the folder is missing. */
  files: string[];
}

export interface ProjectKnowledge {
  /** Which rule gave the answer: `engagement.json` (a), the in-repository `folder` (b), or `none` (c). */
  source: "engagement.json" | "folder" | "none";
  /** The project's root as an absolute path; null when nothing is configured. */
  root: string | null;
  /** Whether the root is a folder on this machine. */
  exists: boolean;
  /** The pattern of a story's folder under the root, with `{key}`. */
  stories: string;
  /** The configuration's free words, when it has any. */
  notes?: string;
  /** The path as written in `engagement.json`, for messages. */
  configured?: string;
  /** The in-repository folder, when it exists but is not read because `engagement.json` names another one. */
  shadowed?: string;
  /** The story asked for, when a key was given and a root is known. */
  story?: StoryFolder;
}

/** A story key as a folder name: letters, digits, dot, dash, underscore; no separators, so it cannot leave the root. */
export const STORY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `~` and `~/…` become the home folder. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(home, path.slice(2));
  return path;
}

/**
 * The shape of `"project"`, checked. Throws one message that names every problem, the file, and the shape expected.
 * Keys that start with `$` are notes for the reader and are allowed.
 */
export function parseProjectConfig(value: unknown, file: string): ProjectConfig {
  const shape = `expected "project": { "path": "<absolute, ~/…, or relative to the repository root>", "stories": "${DEFAULT_STORIES}", "notes": "<optional>" }`;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file}: "project" must be an object; ${shape}`);
  const v = value as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof v["path"] !== "string" || !v["path"].trim()) problems.push(`"path" must be a non-empty string`);
  const stories = v["stories"];
  if (stories !== undefined) {
    if (typeof stories !== "string" || !stories.trim()) problems.push(`"stories" must be a non-empty string`);
    else {
      if ((stories.match(/\{key\}/g) ?? []).length !== 1) problems.push(`"stories" must hold "{key}" exactly once (where the story's key goes)`);
      if (isAbsolute(stories) || stories.startsWith("~")) problems.push(`"stories" is relative to "path", not an absolute path`);
      if (stories.split(/[\\/]/).includes("..")) problems.push(`"stories" must stay inside "path" (no "..")`);
    }
  }
  if (v["notes"] !== undefined && typeof v["notes"] !== "string") problems.push(`"notes" must be a string`);
  const unknown = Object.keys(v).filter((k) => !["path", "stories", "notes"].includes(k) && !k.startsWith("$"));
  if (unknown.length) problems.push(`unknown key(s) ${unknown.map((k) => `"${k}"`).join(", ")}`);
  if (problems.length) throw new Error(`${file}: "project" is not right: ${problems.join("; ")}; ${shape}`);
  return { path: (v["path"] as string).trim(), ...(typeof stories === "string" ? { stories: stories.trim() } : {}), ...(typeof v["notes"] === "string" ? { notes: v["notes"] } : {}) };
}

const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();

function storyFolder(root: string, pattern: string, key: string): StoryFolder {
  if (!STORY_KEY.test(key)) throw new Error(`story key "${key}": letters, digits, dot, dash and underscore only (for example STORY-12)`);
  const dir = join(root, pattern.replace("{key}", key));
  const exists = isDir(dir);
  // Hidden files and an office program's lock files (`~$…`) are the machine's, not the story's.
  const files = exists
    ? readdirSync(dir, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && !e.name.startsWith("~$"))
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort()
    : [];
  return { key, dir, exists, files };
}

/**
 * Where the project's knowledge is, by the rules above. `engagementRoot` is the client's directory
 * (`custom/<client>/`); the repository root is the folder two levels above it. `home` is for tests.
 */
export function findProject(engagementRoot: string, storyKey?: string, home: string = homedir()): ProjectKnowledge {
  const repoRoot = resolve(engagementRoot, "..", "..");
  const file = join(engagementRoot, "engagement.json");
  const inRepo = join(engagementRoot, PROJECT_DIR);
  let raw: unknown;
  if (existsSync(file)) {
    try {
      raw = (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)["project"];
    } catch (e) {
      throw new Error(`${file}: not valid JSON (${(e as Error).message})`);
    }
  }
  const withStory = (k: ProjectKnowledge): ProjectKnowledge => (storyKey !== undefined && k.root ? { ...k, story: storyFolder(k.root, k.stories, storyKey) } : k);
  if (raw !== undefined) {
    const cfg = parseProjectConfig(raw, file);
    const expanded = expandHome(cfg.path, home);
    const root = isAbsolute(expanded) ? resolve(expanded) : resolve(repoRoot, expanded);
    return withStory({
      source: "engagement.json",
      root,
      exists: isDir(root),
      stories: cfg.stories ?? DEFAULT_STORIES,
      configured: cfg.path,
      ...(cfg.notes ? { notes: cfg.notes } : {}),
      ...(isDir(inRepo) && resolve(inRepo) !== root ? { shadowed: inRepo } : {}),
    });
  }
  if (isDir(inRepo)) return withStory({ source: "folder", root: inRepo, exists: true, stories: DEFAULT_STORIES });
  if (storyKey !== undefined && !STORY_KEY.test(storyKey)) throw new Error(`story key "${storyKey}": letters, digits, dot, dash and underscore only (for example STORY-12)`);
  return { source: "none", root: null, exists: false, stories: DEFAULT_STORIES };
}
