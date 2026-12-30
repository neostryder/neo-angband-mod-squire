/**
 * Prints proposals for a maintainer to look at, from run records that players chose to share and a person has reviewed.
 *
 *   pnpm propose reviewed.json [more.json ...] [--mod-version 0.2.0]
 *
 * It reads the files it is given and writes only to the terminal. The package script runs it under Node's permission model with reading allowed and nothing else, so it cannot send, save or start anything. Nothing it prints reaches Squire: a proposal somebody accepts becomes an ordinary code change in a new version.
 *
 * It exits with 2 when an argument or a file cannot be used, and prints no proposals then. src/telemetry/reviewed.ts holds the file's format.
 */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { proposeImprovements } from "../src/telemetry/improve.ts";
import { readReviewed } from "../src/telemetry/reviewed.ts";

function stop(why) {
  process.stderr.write(`${why}\n`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { "mod-version": { type: "string" } } });
} catch (error) {
  stop(error.message);
}
if (args.positionals.length === 0) stop("Give at least one file of reviewed runs.");

const entries = args.positionals.flatMap((path, index) => {
  let contents;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    stop(`File ${index + 1} cannot be read (${error.code}).`);
  }
  const file = readReviewed(contents);
  return file.ok ? file.entries : stop(`File ${index + 1} cannot be used: ${file.why}.`);
});

const version = args.values["mod-version"] ?? JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")).data.version;
process.stdout.write(`${JSON.stringify({ modVersion: version, ...proposeImprovements(entries, version) }, null, 2)}\n`);
