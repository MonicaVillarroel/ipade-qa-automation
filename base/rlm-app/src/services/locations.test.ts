import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { engagementPaths } from "@rlm/contracts";
import { listLocations } from "./locations";

const HEADER = "ServiceStreet,ServiceCity,ServiceState,ServicePostalCode";

function engagementWith(files: Record<string, string>) {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-locations-")));
  const dir = paths.locationsDir();
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return paths;
}

test("listLocations — no data/locations is an empty answer that says so, not an error", () => {
  const paths = engagementPaths(mkdtempSync(join(tmpdir(), "rlm-locations-")));
  assert.deepEqual(listLocations(paths), { sets: [], pool: [], because: "this engagement supplies no data/locations" });
});

test("listLocations — sets ordered by SIZE with engagement-relative paths; the pool is distinct across files", () => {
  const paths = engagementWith({
    "sites-10.csv": [HEADER, "1 First St,Town,ST,00001", "2 Second St,Town,ST,00002", "3 Third St,Town,ST,00003"].join("\n"),
    "sites-100.csv": [HEADER, "1 First St,Town,ST,00001", " , , , "].join("\n"),
    "notes.txt": "ignored",
  });
  const out = listLocations(paths);
  assert.equal(out.because, undefined);
  assert.deepEqual(
    out.sets.map((s) => [s.file, s.path, s.siteCount]),
    [
      ["sites-100.csv", "data/locations/sites-100.csv", 2],
      ["sites-10.csv", "data/locations/sites-10.csv", 3],
    ],
    "by site count, not by name — string order would put 100 next to 10",
  );
  assert.deepEqual(out.sets[1]!.columns, HEADER.split(","));
  // `siteCount` is the file's row count, blanks included — what a run would be handed. The POOL is the
  // distinct addresses: the same site in two files is one entry, and a blank row is none.
  assert.equal(out.pool.length, 3);
});

test("listLocations — a malformed fixture is NAMED in the list with -1 sites, never silently dropped", () => {
  const paths = engagementWith({
    "bad.csv": [HEADER, "only,two"].join("\n"),
    "good.csv": [HEADER, "1 First St,Town,ST,00001"].join("\n"),
  });
  const out = listLocations(paths);
  const bad = out.sets.find((s) => s.file === "bad.csv")!;
  assert.equal(bad.siteCount, -1);
  assert.match(bad.columns[0]!, /^unreadable: .*row 2/);
  assert.equal(out.sets[0]!.file, "bad.csv", "-1 sorts first, so the broken set is the first thing a reader sees");
  assert.equal(out.pool.length, 1);
});
