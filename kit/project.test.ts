// Unit tests of where the project's knowledge is found (kit/project.ts), without an org. Each case builds a repository of
// its own in a temporary folder: <tmp>/repo/custom/client/ is the engagement, <tmp>/home is the home folder.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { expandHome, findProject, parseProjectConfig } from "./project";

function setup(project?: unknown, extra: Record<string, unknown> = {}): { tmp: string; repo: string; eng: string; home: string } {
  const tmp = mkdtempSync(join(tmpdir(), "kit-project-"));
  const repo = join(tmp, "repo");
  const eng = join(repo, "custom", "client");
  const home = join(tmp, "home");
  mkdirSync(join(eng, "org"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const json = { defaultOrg: "client-qa", clientWords: ["client"], ...extra, ...(project !== undefined ? { project } : {}) };
  writeFileSync(join(eng, "engagement.json"), JSON.stringify(json, null, 2));
  return { tmp, repo, eng, home };
}
const mk = (dir: string, files: string[] = []) => {
  mkdirSync(dir, { recursive: true });
  for (const f of files) f.endsWith("/") ? mkdirSync(join(dir, f), { recursive: true }) : writeFileSync(join(dir, f), "x");
};

test("nothing configured: a state, not an error", () => {
  const { eng, home } = setup();
  const k = findProject(eng, undefined, home);
  assert.equal(k.source, "none");
  assert.equal(k.root, null);
  assert.equal(k.exists, false);
  assert.equal(findProject(eng, "STORY-12", home).story, undefined);
});

test("no engagement.json at all is also nothing configured", () => {
  const tmp = mkdtempSync(join(tmpdir(), "kit-project-"));
  const eng = join(tmp, "custom", "client");
  mkdirSync(eng, { recursive: true });
  assert.equal(findProject(eng, undefined, tmp).source, "none");
});

test("b: the in-repository folder, with a story present and absent", () => {
  const { eng, home } = setup();
  mk(join(eng, "project", "stories", "STORY-12"), ["story.md", "design/", "decisions.md", ".DS_Store", "~$story.docx"]);
  const k = findProject(eng, "STORY-12", home);
  assert.equal(k.source, "folder");
  assert.equal(k.root, join(eng, "project"));
  assert.equal(k.exists, true);
  assert.equal(k.story?.dir, join(eng, "project", "stories", "STORY-12"));
  assert.equal(k.story?.exists, true);
  assert.deepEqual(k.story?.files, ["decisions.md", "design/", "story.md"]);
  const absent = findProject(eng, "STORY-13", home).story;
  assert.equal(absent?.exists, false);
  assert.deepEqual(absent?.files, []);
});

test("a: engagement.json comes first, and says the in-repository folder is not read", () => {
  const { eng, home } = setup({ path: "~/knowledge", stories: "jira/{key}/text", notes: "meetings are in meetings/" });
  mk(join(home, "knowledge", "jira", "STORY-12", "text"), ["README.md"]);
  mk(join(eng, "project", "stories", "STORY-12"), ["story.md"]);
  const k = findProject(eng, "STORY-12", home);
  assert.equal(k.source, "engagement.json");
  assert.equal(k.root, join(home, "knowledge"));
  assert.equal(k.configured, "~/knowledge");
  assert.equal(k.notes, "meetings are in meetings/");
  assert.equal(k.exists, true);
  assert.equal(k.shadowed, join(eng, "project"));
  assert.equal(k.story?.dir, join(home, "knowledge", "jira", "STORY-12", "text"));
  assert.deepEqual(k.story?.files, ["README.md"]);
});

test("a: stories default to stories/{key}; a relative path is taken from the repository root; an absolute one as it is", () => {
  const { tmp, repo, eng, home } = setup({ path: "docs/knowledge" });
  mk(join(repo, "docs", "knowledge", "stories", "STORY-12"));
  const k = findProject(eng, "STORY-12", home);
  assert.equal(k.root, join(repo, "docs", "knowledge"));
  assert.equal(k.stories, "stories/{key}");
  assert.equal(k.story?.exists, true);
  assert.equal(k.shadowed, undefined);
  const abs = setup({ path: join(tmp, "elsewhere") });
  assert.equal(findProject(abs.eng, undefined, home).root, join(tmp, "elsewhere"));
});

test("~ is expanded to the home folder", () => {
  assert.equal(expandHome("~", "/h"), "/h");
  assert.equal(expandHome("~/a/b", "/h"), join("/h", "a", "b"));
  assert.equal(expandHome("/abs/~x", "/h"), "/abs/~x");
  assert.equal(expandHome("rel/~", "/h"), "rel/~");
});

test("a configured folder missing on this machine is reported, not thrown, and the in-repository folder is not used instead", () => {
  const { eng, home } = setup({ path: "~/not-here" });
  mk(join(eng, "project", "stories", "STORY-12"), ["story.md"]);
  const k = findProject(eng, "STORY-12", home);
  assert.equal(k.source, "engagement.json");
  assert.equal(k.exists, false);
  assert.equal(k.root, join(home, "not-here"));
  assert.equal(k.story?.exists, false);
});

test("a wrong shape of \"project\" is refused with a message that names the problem and the shape", () => {
  const wrong: [unknown, RegExp][] = [
    ["~/knowledge", /must be an object/],
    [["~/knowledge"], /must be an object/],
    [{}, /"path" must be a non-empty string/],
    [{ path: "  " }, /"path" must be a non-empty string/],
    [{ path: "~/k", stories: "stories" }, /"\{key\}" exactly once/],
    [{ path: "~/k", stories: "{key}/{key}" }, /"\{key\}" exactly once/],
    [{ path: "~/k", stories: "/abs/{key}" }, /relative to "path"/],
    [{ path: "~/k", stories: "../up/{key}" }, /no "\.\."/],
    [{ path: "~/k", notes: 3 }, /"notes" must be a string/],
    [{ path: "~/k", stroies: "s/{key}" }, /unknown key\(s\) "stroies"/],
  ];
  for (const [value, message] of wrong) {
    const { eng, home } = setup(value);
    assert.throws(() => findProject(eng, undefined, home), (e: Error) => message.test(e.message) && e.message.includes("engagement.json") && e.message.includes('"path"'), JSON.stringify(value));
  }
  assert.deepEqual(parseProjectConfig({ path: "~/k", $doc: "a note" }, "f"), { path: "~/k" });
});

test("engagement.json that is not JSON is refused with the file's name", () => {
  const { eng, home } = setup();
  writeFileSync(join(eng, "engagement.json"), "{ not json");
  assert.throws(() => findProject(eng, undefined, home), /engagement\.json: not valid JSON/);
});

test("a story key cannot leave the project's folder", () => {
  const { eng, home } = setup();
  mk(join(eng, "project"));
  for (const key of ["../x", "a/b", "", ".hidden"]) assert.throws(() => findProject(eng, key, home), /story key/, key);
  assert.throws(() => findProject(setup().eng, "../x", home), /story key/);
});
