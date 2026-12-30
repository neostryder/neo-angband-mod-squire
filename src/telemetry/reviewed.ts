/**
 * Reading a file of run records that somebody exported, checked and chose to share.
 *
 * The file is untrusted: a field this version does not know, or one of the wrong
 * shape, stops the whole read. A complaint names where the problem is and never
 * what was there. Only what a proposal needs is copied out, so a chronicle, a
 * backstory or a character's name goes no further than this file.
 */

import type { ConsentLevel } from "./consent.js";
import type { ReviewedBatch } from "./improve.js";

export const REVIEWED_FORMAT = "squire/reviewed-runs";
export const REVIEWED_VERSION = 1;

export type ReviewedFile = { readonly ok: true; readonly entries: readonly ReviewedBatch[] } | { readonly ok: false; readonly why: string };

const LEVELS: readonly ConsentLevel[] = ["off", "summary", "decisions", "full"];

class Unreadable extends Error {}

function fail(at: string, problem: string): never { throw new Unreadable(`${at} ${problem}`); }

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, at: string, known: readonly string[]): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(at, "is not an object");
  const extra = Object.keys(value).find((name) => !known.includes(name));
  /* A field name is somebody else's text too, so only a plain one is repeated. */
  if (extra !== undefined) fail(at, `has a field this version does not know${/^[A-Za-z_]{1,40}$/.test(extra) ? `: ${extra}` : ""}`);
  return value as Fields;
}

function list(value: unknown, at: string): readonly unknown[] {
  return Array.isArray(value) ? value : fail(at, "is not a list");
}

function text(from: Fields, name: string, at: string): string {
  const value = from[name];
  return typeof value === "string" && value.trim() !== "" ? value : fail(`${at}.${name}`, "is missing or is not text");
}

function flag(from: Fields, name: string, at: string): boolean {
  const value = from[name];
  return typeof value === "boolean" ? value : fail(`${at}.${name}`, "is not true or false");
}

function count(from: Fields, name: string, at: string): number {
  const value = from[name];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail(`${at}.${name}`, "is not a whole number of 0 or more");
}

function levelOf(from: Fields, name: string, at: string): ConsentLevel {
  return LEVELS.find((level) => level === from[name]) ?? fail(`${at}.${name}`, `is not one of ${LEVELS.join(", ")}`);
}

function entryOf(value: unknown, at: string): ReviewedBatch {
  const entry = fields(value, at, ["batch", "consent", "granted", "reviewedBy"]);
  const where = `${at}.batch`;
  const batch = fields(entry["batch"], where, ["schema", "level", "install_id", "run_id", "seq", "sent_at", "mod_version", "game_version", "summary", "decisions", "extra", "backstory_consent", "backstory"]);
  if (batch["schema"] !== 1) fail(`${where}.schema`, "is not 1");
  const level = levelOf(batch, "level", where);
  if (level === "off") fail(`${where}.level`, "is off, and nothing is exported at that level");
  if (batch["backstory"] !== undefined && batch["backstory_consent"] !== true) fail(`${where}.backstory`, "is there without its own consent");
  const sentAt = text(batch, "sent_at", where);
  if (!Number.isFinite(Date.parse(sentAt))) fail(`${where}.sent_at`, "is not a date");
  const summary = fields(batch["summary"], `${where}.summary`, ["persona", "outcome", "top_kills", "tokens", "calibration"]);
  const ending = `${where}.summary.outcome`;
  const outcome = fields(summary["outcome"], ending, ["ended", "won", "depth_max", "turns", "cause_of_death"]);
  const cause = outcome["cause_of_death"];
  if (cause !== null && typeof cause !== "string") fail(`${ending}.cause_of_death`, "is not text or null");
  const decisions = batch["decisions"] === undefined ? undefined : list(batch["decisions"], `${where}.decisions`).map((row, index) => {
    const here = `${where}.decisions[${String(index)}]`;
    const decision = fields(row, here, ["t", "kind", "question", "choice", "confidence", "probs", "outcome"]);
    const question = text(decision, "question", here);
    const choice = text(decision, "choice", here);
    /* This is the one piece of a run that is printed, so it has to be the name of a choice and nothing else. */
    if (question === "goal" && !/^[a-z_]{1,40}$/.test(choice)) fail(`${here}.choice`, "is not the name of a goal");
    return { t: count(decision, "t", here), question, choice };
  });
  const reviewer = entry["reviewedBy"];
  if (reviewer !== null && (typeof reviewer !== "string" || reviewer.trim() === "")) fail(`${at}.reviewedBy`, "is not a name or null");
  return {
    batch: {
      level, install_id: text(batch, "install_id", where), run_id: text(batch, "run_id", where), seq: count(batch, "seq", where), sent_at: sentAt, mod_version: text(batch, "mod_version", where),
      summary: { outcome: { ended: flag(outcome, "ended", ending), won: flag(outcome, "won", ending), cause_of_death: cause } },
      ...(decisions === undefined ? {} : { decisions }),
    },
    consent: levelOf(entry, "consent", at), granted: flag(entry, "granted", at), reviewedBy: reviewer,
  };
}

export function readReviewed(contents: string): ReviewedFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return { ok: false, why: "the file is not JSON" };
  }
  try {
    const file = fields(parsed, "the file", ["format", "v", "entries"]);
    if (file["format"] !== REVIEWED_FORMAT) fail("format", `is not ${REVIEWED_FORMAT}`);
    if (file["v"] !== REVIEWED_VERSION) fail("v", `is not ${String(REVIEWED_VERSION)}`);
    return { ok: true, entries: list(file["entries"], "entries").map((entry, index) => entryOf(entry, `entries[${String(index)}]`)) };
  } catch (error) {
    if (error instanceof Unreadable) return { ok: false, why: error.message };
    throw error;
  }
}
