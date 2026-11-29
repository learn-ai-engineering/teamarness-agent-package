#!/usr/bin/env node
// Fails when a Provider contract copy no longer matches its recorded provenance.
//
// `backend/catalog/*.ports.json` are verbatim copies of Provider `ports.json` files, recorded in
// `backend/catalog/provenance.json` by digest. The Backend compiles them in, so an edited copy
// would silently describe a contract no Provider offers. `backend/catalog/headroom/*.ports.json`
// are the test-only real contracts that measure tool-preparation headroom, recorded per file in
// `backend/catalog/headroom/provenance.json`. Refresh either set with
// `node scripts/refresh-catalog.mjs` instead of editing them.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const catalogDirectory = join(projectRoot, "backend/catalog");

/** Checks one directory against `recorded` (file name → `sha256:<hex>`). */
async function verify(label, directory, recorded) {
  const present = (await readdir(directory)).filter((name) => name.endsWith(".ports.json"));
  let matched = Object.keys(recorded).length > 0;
  for (const name of new Set([...Object.keys(recorded), ...present])) {
    if (!present.includes(name)) {
      process.stderr.write(`${label} ${name} is recorded but missing\n`);
      matched = false;
      continue;
    }
    const bytes = await readFile(join(directory, name));
    const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (recorded[name] !== actual) {
      process.stderr.write(`${label} ${name} differs from provenance.json\n`);
      matched = false;
    }
  }
  return matched;
}

const bundled = JSON.parse(await readFile(join(catalogDirectory, "provenance.json"), "utf8"));
const bundledMatched = await verify("catalog", catalogDirectory, bundled.files ?? {});

const headroomDirectory = join(catalogDirectory, "headroom");
const headroom = JSON.parse(await readFile(join(headroomDirectory, "provenance.json"), "utf8"));
const headroomFiles = headroom.files ?? {};
const headroomRecorded = Object.fromEntries(
  Object.entries(headroomFiles).map(([name, entry]) => [name, entry?.sha256]),
);
const headroomMatched = await verify("headroom catalog", headroomDirectory, headroomRecorded);

if (bundledMatched && headroomMatched) {
  process.stdout.write(`bundled catalog matches provenance (${bundled.teamarnessRevision})\n`);
  const revisions = [...new Set(Object.values(headroomFiles).map((entry) => entry.teamarnessRevision))];
  process.stdout.write(`headroom catalog matches provenance (${revisions.join(", ")})\n`);
} else {
  process.stderr.write("A catalog file was edited. Refresh it with scripts/refresh-catalog.mjs.\n");
  process.exitCode = 1;
}
