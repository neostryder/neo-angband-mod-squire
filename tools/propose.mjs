/**
 * Prints proposals for a maintainer to look at, from run records that players chose to share and a person has reviewed.
 *
 *   pnpm propose reviewed.json [more.json ...] [--mod-version 0.2.0]
 *
 * It reads the files it is given and writes only to the terminal. The package script runs it under Node's permission model with reading allowed and nothing else, so it cannot send, save or start anything. Nothing it prints reaches Squire: a proposal somebody accepts becomes an ordinary code change in a new version.
 *
 * It exits with 2 when an argument or a file cannot be used, and prints no proposals then. A complaint never repeats an argument or anything from a file. src/telemetry/reviewed.ts holds the file's format.
 */

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";

/* The source names its imports .js for the bundler, and Node looks for exactly the file named. */
const source = new URL("../src/", import.meta.url).href;
registerHooks({
  resolve: (name, context, next) => next(context.parentURL?.startsWith(source) && /^\.\.?\/.*\.js$/.test(name) ? name.replace(/\.js$/, ".ts") : name, context),
});
const { proposeImprovements } = await import("../src/telemetry/improve.ts");
const { readReviewed } = await import("../src/telemetry/reviewed.ts");

function stop(why) {
  process.stderr.write(`${why}\n`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { "mod-version": { type: "string" } } });
} catch {
  stop("The arguments cannot be used. Give files, and --mod-version with a version if you need one.");
}
if (args.positionals.length === 0) stop("Give at least one file of reviewed runs.");

const given = args.values["mod-version"];
/* The version is printed with the proposals, so it has to be a version and nothing else. */
if (given !== undefined && !/^\d{1,6}\.\d{1,6}\.\d{1,6}(-(alpha|beta|rc)\.\d{1,6})?$/.test(given)) stop("--mod-version is not a version such as 0.2.0 or 0.3.0-beta.1.");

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

const version = given ?? JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")).data.version;
process.stdout.write(`${JSON.stringify({ modVersion: version, ...proposeImprovements(entries, version) }, null, 2)}\n`);
