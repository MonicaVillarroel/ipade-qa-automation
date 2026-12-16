// ══════════════════════════════════════════════════════════════════════
// ── The reference examples are never loaded as a client or an org ─────
// ══════════════════════════════════════════════════════════════════════
//
// `custom/_examples/` holds a worked example of a client, and every engagement's `org/example.json` is the
// annotated template of an org config. They are there to be read and copied from. Their values are well-formed
// on purpose, so a loader would take them; this file is the one rule that refuses them, and the LOADERS call it
// (the engagement's, the org config's), as well as the guard in front of every npm command. A path is judged
// as the file system reads it (`canonical`: links followed where they stand, then `..`), so `custom/./_examples/…`,
// `org/./example.json`, a symbolic link, a link followed by `..` and a relative walk are the same path as the
// plain one; and the loaders READ the canonical path that was judged (`referencePath`). Plain JavaScript with no dependency (`reference.d.mts` gives the types).

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, sep } from "node:path";

/**
 * The path as the FILE SYSTEM reads it: absolute, every link followed where it stands, and only then `..`
 * applied, to the real folder. `path.resolve` does it the other way round (it removes `link/..` as text before
 * any link is followed), and a path judged that way is not the path that is then opened. A part that does not
 * exist yet is kept as written, after everything that does exist was made real.
 */
export function canonical(path, cwd = process.cwd()) {
  const raw = isAbsolute(String(path)) ? String(path) : `${cwd}${sep}${path}`;
  const { root } = parse(raw);
  let cur = realpathSync.native(root);
  let missing = false; // from the first part that does not exist, the rest is plain text
  for (const part of raw.slice(root.length).split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, part);
    if (missing) {
      cur = next;
      continue;
    }
    try {
      cur = lstatSync(next).isSymbolicLink() ? realpathSync.native(next) : next;
    } catch {
      missing = true;
      cur = next;
    }
  }
  return cur.replace(/\\/g, "/");
}

/** The older name of `canonical`. */
export const resolved = canonical;

/** Why a client's name is not one, or null: one folder directly under custom/, never a path, never a reference folder. */
export function engagementNameRefusal(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name === "." || name === "..") {
    return `"${name}" is not the name of a folder directly under custom/: it names one client's folder, never a path`;
  }
  return null;
}

/**
 * Judge a path and return the path to USE: `{ canonical, refusal }`. A loader reads `canonical`, the very path
 * that was judged, so the check and the read cannot differ. `refusal` is why the path names a reference
 * example, or null. `path` may be a file or a folder, existing or not.
 */
export function referencePath(path, cwd = process.cwd()) {
  const p = canonical(path, cwd);
  let refusal = null;
  if (/\/custom\/_[^/]*(\/|$)/i.test(p)) refusal = `"${path}" is under a reference folder of custom/ (the worked examples): it is there to be read and copied from, never to be run against`;
  else if (/\/custom\/[^/]+\/org\/example\.json$/i.test(p)) refusal = `"${path}" is the annotated template of an org config, not an org: copy it, or let  npm run org:add  write the real one`;
  return { canonical: p, refusal };
}

/** Why this path names a reference example, or null. */
export function referencePathRefusal(path, cwd = process.cwd()) {
  return referencePath(path, cwd).refusal;
}

/** Why `path` is not a client's folder directly under `<root>/custom/`, or null. Judged on resolved paths. */
export function engagementDirRefusal(path, root, cwd = process.cwd()) {
  const p = resolved(path, cwd);
  const custom = resolved(join(root, "custom"), cwd);
  if (dirname(p).replace(/\\/g, "/") !== custom) return `"${path}" is not a folder directly under custom/: a client is one folder there, never a deeper path`;
  return engagementNameRefusal(basename(p)) ?? referencePathRefusal(p, cwd);
}
