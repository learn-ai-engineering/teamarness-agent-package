#!/usr/bin/env node
// Refreshes the Provider contract copies in `backend/catalog/` from a Teamarness checkout.
//
// Usage:
//   node scripts/refresh-catalog.mjs --from <teamarness-checkout>
//   node scripts/refresh-catalog.mjs --headroom --from <teamarness-checkout> --revision <rev> <provider>...
//
// The first form refreshes the bundled snapshot: each Provider's `ports.json` in the checkout's
// working tree is copied byte for byte, and `provenance.json` records the checkout's revision,
// whether it had local changes, and the SHA-256 of every copied file.
//
// The second form refreshes named Providers in `backend/catalog/headroom/`, the test-only set
// that measures tool-preparation headroom against real contracts. It copies the committed bytes
// of `packages/<provider>-package/ports.json` at `<rev>`, so each file can come from a different
// revision, and records that revision and digest per file in `headroom/provenance.json`.
//
// `npm run check:catalog` recomputes every recorded digest.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/** The Providers whose contracts the Agent bundles, by catalog name. */
const PROVIDERS = Object.freeze(["conversations", "documents", "exhibits"]);
/** The Providers the headroom set may hold. */
const HEADROOM_PROVIDERS = Object.freeze(["backlog", "conversations", "documents", "exhibits"]);

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const catalogDirectory = join(projectRoot, "backend/catalog");
const headroomDirectory = join(catalogDirectory, "headroom");

const USAGE =
  "usage: node scripts/refresh-catalog.mjs --from <teamarness-checkout>\n" +
  "       node scripts/refresh-catalog.mjs --headroom --from <teamarness-checkout> --revision <rev> <provider>...\n";

function fail() {
  process.stderr.write(USAGE);
  process.exit(2);
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    fail();
  }
  args.splice(index, 2);
  return value;
}

const args = process.argv.slice(2);
const headroomIndex = args.indexOf("--headroom");
const headroom = headroomIndex !== -1;
if (headroom) {
  args.splice(headroomIndex, 1);
}
const from = option(args, "--from");
const revision = option(args, "--revision");
if (from === undefined) {
  fail();
}
const checkout = resolve(from);

function git(...gitArgs) {
  return execFileSync("git", ["-C", checkout, ...gitArgs]);
}

function digest(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

if (headroom) {
  const providers = args;
  if (revision === undefined || providers.length === 0) {
    fail();
  }
  for (const provider of providers) {
    if (!HEADROOM_PROVIDERS.includes(provider)) {
      process.stderr.write(`unknown headroom provider ${provider}\n`);
      process.exit(2);
    }
  }
  const commit = git("rev-parse", "--verify", `${revision}^{commit}`).toString("utf8").trim();
  const provenancePath = join(headroomDirectory, "provenance.json");
  const provenance = JSON.parse(await readFile(provenancePath, "utf8").catch(() => '{"files":{}}'));
  for (const provider of providers) {
    const bytes = git("show", `${commit}:packages/${provider}-package/ports.json`);
    const name = `${provider}.ports.json`;
    await writeFile(join(headroomDirectory, name), bytes);
    provenance.files[name] = { teamarnessRevision: commit, sha256: digest(bytes) };
  }
  provenance.files = Object.fromEntries(
    Object.entries(provenance.files).sort(([a], [b]) => a.localeCompare(b)),
  );
  await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
  process.stdout.write(`headroom ${providers.join(", ")} refreshed from ${commit}\n`);
} else {
  if (revision !== undefined || args.length > 0) {
    fail();
  }
  const files = {};
  for (const provider of PROVIDERS) {
    const bytes = await readFile(join(checkout, "packages", `${provider}-package`, "ports.json"));
    const name = `${provider}.ports.json`;
    await writeFile(join(catalogDirectory, name), bytes);
    files[name] = digest(bytes);
  }
  const provenance = {
    teamarnessRevision: git("rev-parse", "HEAD").toString("utf8").trim(),
    teamarnessRevisionDirty: git("status", "--porcelain").toString("utf8").trim() !== "",
    files,
  };
  await writeFile(join(catalogDirectory, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  process.stdout.write(`catalog refreshed from ${provenance.teamarnessRevision}\n`);
}
