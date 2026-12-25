import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

try {
  const [tag, ...extra] = process.argv.slice(2);
  if (!tag || extra.length > 0) throw new Error("usage: node scripts/release-notes.mjs v<x.y.z>");
  const field = (format) =>
    execFileSync("git", ["for-each-ref", `--format=${format}`, `refs/tags/${tag}`], { cwd: root, encoding: "utf8" }).trim();
  const type = field("%(objecttype)");
  if (!type) throw new Error(`there is no tag ${tag} in this checkout`);
  // For a lightweight tag git would answer with the commit's message instead.
  if (type !== "tag") throw new Error(`${tag} is not an annotated tag, so it carries no release notes`);
  // The body leaves out the subject line and any signature. The closing
  // paragraph of Verified: and Not-verified: lines is evidence about the
  // commit, not a note to the people who use the release.
  const paragraphs = field("%(contents:body)").split(/\n{2,}/);
  if (/^(?:(?:Not-verified|Verified):.*(?:\n[ \t].*)*(?:\n|$))+$/.test(paragraphs.at(-1))) paragraphs.pop();
  const notes = paragraphs.join("\n\n").trim();
  if (!notes) throw new Error(`the message of ${tag} has no release notes below its subject line`);
  process.stdout.write(`${notes}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
