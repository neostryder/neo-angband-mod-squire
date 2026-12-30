import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * tools/propose.mjs is the one supported way to turn shared runs into proposals. These tests run the package script's own command line on made-up runs.
 */

const root = fileURLToPath(new URL(".", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
const command = manifest.scripts["propose"]!.split(" ").slice(1);
const VERSION = "9.9.9";

type Json = Record<string, unknown>;

function entry(install: number, over: { readonly batch?: Json; readonly entry?: Json } = {}): Json {
  const goals = [...Array<string>(20).fill("explore"), ...Array<string>(5).fill("fight")];
  return {
    consent: "full", granted: true, reviewedBy: "PRIVATE reviewer",
    batch: {
      schema: 1, level: "full", install_id: `PRIVATE-install-${String(install)}`, run_id: "PRIVATE-run", seq: 0, sent_at: "2026-01-01T00:00:00Z", mod_version: VERSION, game_version: "PRIVATE game",
      summary: { persona: { name: "PRIVATE name", race: "PRIVATE race", class: "PRIVATE class" }, outcome: { ended: true, won: false, depth_max: 3, turns: 100, cause_of_death: "PRIVATE cause" }, top_kills: [], tokens: { input: 0, output: 0, calls: 0 }, calibration: {} },
      decisions: goals.map((choice, t) => ({ t, kind: "x", question: "goal", choice, confidence: null, probs: null, outcome: "PRIVATE outcome" })),
      extra: { chronicle: ["PRIVATE chronicle"] }, backstory_consent: true, backstory: "PRIVATE backstory", ...over.batch,
    },
    ...over.entry,
  };
}

const many = (count: number): Json[] => Array.from({ length: count }, (_, install) => entry(install));
const file = (entries: readonly unknown[], over: Json = {}): string => JSON.stringify({ format: "squire/reviewed-runs", v: 1, entries, ...over });

/** Run the package script's command on files with this text, and return what it printed and what it left behind. */
function propose(files: readonly string[], args: readonly string[] = ["--mod-version", VERSION], entryPoint: readonly string[] = command) {
  const dir = mkdtempSync(join(tmpdir(), "squire-propose-"));
  try {
    const paths = files.map((text, index) => { const path = join(dir, `${String(index)}.json`); writeFileSync(path, text); return path; });
    const run = spawnSync(process.execPath, [...entryPoint, ...paths, ...args], { cwd: root, encoding: "utf8", windowsHide: true });
    return { code: run.status, out: run.stdout, err: run.stderr, left: readdirSync(dir).length - files.length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the propose command", () => {
  it("prints proposals from reviewed runs, with nothing private in them", () => {
    const run = propose([file(many(5))]);
    expect(run).toMatchObject({ code: 0, err: "", left: 0 });
    expect(JSON.parse(run.out)).toMatchObject({ modVersion: VERSION, used: 5, refused: [], proposals: [{ choice: "fight", installs: 5, needsReview: true }] });
    expect(run.out).not.toContain("PRIVATE");
  });

  it("prints the same text whatever order the runs and files come in", () => {
    const runs = [...many(6), entry(9, { entry: { reviewedBy: null } }), entry(10, { entry: { consent: "off" } })];
    const one = propose([file(runs)]);
    const split = propose([file([...runs.slice(4)].reverse()), file(runs.slice(0, 4))]);
    expect(split.out).toBe(one.out);
    expect(JSON.parse(one.out)).toMatchObject({ used: 6, refused: [{ count: 1 }, { count: 1 }] });
  });

  it("accepts decisions-level runs under consent for decisions", () => {
    const only = { batch: { level: "decisions", extra: undefined, backstory: undefined, backstory_consent: undefined }, entry: { consent: "decisions" } };
    const run = propose([file(Array.from({ length: 5 }, (_, install) => entry(install, only)))]);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(JSON.parse(run.out)).toMatchObject({ used: 5, refused: [], proposals: [{ choice: "fight" }] });
  });

  it("refuses each run that lacks consent, a grant, a review or a known goal, and prints no strange goal", () => {
    const runs = [
      ...many(5), entry(5, { entry: { consent: "decisions" } }), entry(6, { entry: { granted: false } }), entry(7, { entry: { reviewedBy: null } }),
      entry(8, { batch: { decisions: Array.from({ length: 20 }, (_, t) => ({ t, kind: "x", question: "goal", choice: "private_words" })) } }),
    ];
    const run = propose([file(runs)]);
    expect(JSON.parse(run.out)).toMatchObject({
      used: 5, proposals: [{ choice: "fight" }],
      refused: [
        { why: "it holds more than the player agreed to send", count: 1 }, { why: "it names a goal Squire does not have", count: 1 },
        { why: "nobody has reviewed it", count: 1 }, { why: "the player had not agreed to send it", count: 1 },
      ],
    });
    expect(run.out + run.err).not.toContain("private_words");
  });

  it.each([
    ["accepted runs", file(many(5))], ["a refused file", file([entry(1, { batch: { level: "summary" } })])],
  ])("answers the same for %s when the tool is started without the package script's flags", (_name, text) => {
    const version = ["--mod-version", VERSION];
    expect(propose([text], version, command.filter((part) => !part.startsWith("--")))).toEqual(propose([text], version));
  });

  it.each([
    ["an unknown option", ["--PRIVATE"]], ["a version that is prose", ["--mod-version", "PRIVATE words"]], ["a version with a name in it", ["--mod-version", "1.0.0-PRIVATE"]],
  ])("refuses %s without repeating it", (_name, args) => {
    const run = propose([file(many(5))], args);
    expect(run).toMatchObject({ code: 2, out: "" });
    expect(run.err).not.toBe("");
    expect(run.err).not.toContain("PRIVATE");
  });

  it("uses this mod's own version when none is given", () => {
    const run = propose([file(many(5))], []);
    const { version } = (JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as { data: { version: string } }).data;
    expect(JSON.parse(run.out)).toMatchObject({ modVersion: version, used: 0, proposals: [], refused: [{ why: "it came from another version", count: 5 }] });
  });

  it("runs with no right to write, start a process or use the network", () => {
    const flags = command.filter((part) => part.startsWith("--"));
    expect(flags).toEqual(["--permission", "--allow-fs-read=*"]);
    const probe = `const p = process.permission; process.stdout.write(JSON.stringify(["fs.read", "fs.write", "child", "worker", "net"].map((scope) => p.has(scope))));`;
    const run = spawnSync(process.execPath, [...flags, "--input-type=module", "-e", probe], { encoding: "utf8", windowsHide: true });
    expect(JSON.parse(run.stdout)).toEqual([true, false, false, false, false]);
  });

  it.each([
    ["text that is not JSON", "PRIVATE {", "not JSON"],
    ["another format", file([], { format: "PRIVATE" }), "format is not squire/reviewed-runs"],
    ["a newer version", file([], { v: 2 }), "v is not 1"],
    ["a memory file", file([{ ...entry(1), memories: ["PRIVATE"] }]), "entries[0] has a field this version does not know."],
    ["an unknown field in a batch", file([entry(1), entry(2, { batch: { lineage: "PRIVATE" } })]), "entries[1].batch has a field this version does not know."],
    ["a plain field name that is private", file([{ ...entry(1), PRIVATE: 1 }]), "entries[0] has a field this version does not know."],
    ["decisions at the summary level", file([entry(1, { batch: { level: "summary" } })]), "entries[0].batch.decisions is there at a level that exports none"],
    ["an extra log at the summary level", file([entry(1, { batch: { level: "summary", decisions: undefined } })]), "entries[0].batch.extra is there at a level that exports none"],
    ["an extra log at the decisions level", file([entry(1, { batch: { level: "decisions" } })]), "entries[0].batch.extra is there at a level that exports none"],
    ["a backstory at the decisions level", file([entry(1, { batch: { level: "decisions", extra: undefined } })]), "entries[0].batch.backstory is there at a level that exports none"],
    ["a strange field name", file([{ ...entry(1), "PRIVATE words": 1 }]), "entries[0] has a field this version does not know."],
    ["a backstory without its consent", file([entry(1, { batch: { backstory_consent: undefined } })]), "entries[0].batch.backstory is there without its own consent"],
    ["prose where a goal belongs", file([entry(1, { batch: { decisions: [{ t: 1, kind: "x", question: "goal", choice: "PRIVATE words" }] } })]), "entries[0].batch.decisions[0].choice is not the name of a goal"],
    ["no consent recorded", file([entry(1, { entry: { consent: undefined } })]), "entries[0].consent is not one of"],
    ["a missing install", file([entry(1, { batch: { install_id: undefined } })]), "entries[0].batch.install_id is missing"],
    ["a date that is none", file([entry(1, { batch: { sent_at: "PRIVATE" } })]), "entries[0].batch.sent_at is not a date"],
  ])("refuses %s, says where, and repeats none of it", (_name, text, why) => {
    const run = propose([file(many(5)), text]);
    expect(run).toMatchObject({ code: 2, out: "", left: 0 });
    expect(run.err).toContain("File 2 cannot be used");
    expect(run.err).toContain(why);
    expect(run.err).not.toContain("PRIVATE");
  });

  it("asks for a file, and says which one it could not read", () => {
    expect(propose([])).toMatchObject({ code: 2, out: "", err: "Give at least one file of reviewed runs.\n" });
    expect(propose([file([])], [join(root, "no-such-file.json")])).toMatchObject({ code: 2, out: "", err: "File 2 cannot be read (ENOENT).\n" });
  });
});
