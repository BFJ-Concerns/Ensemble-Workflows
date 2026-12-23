import assert from "node:assert/strict";
import test from "node:test";
import { cleanedCharacters, cleanedPromptAccount, holdsUnseenCharacter } from "../../src/claude-prompt-cleaning.js";

test("the characters Claude Code took out are read from what arrived", () => {
  const read = (sent: string, received: string) =>
    cleanedCharacters(sent, received)?.map(({ at, character, becameLineFeed }) => [at, character, becameLineFeed]) ?? null;
  for (const character of ["\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u00ad", "\u202e", "\u0007", "\u{e0041}"]) {
    assert.deepEqual(read(`zero${character}width`, "zerowidth"), [[4, character, false]]);
  }
  // Kept in one place and taken in another, as 2.1.357 does with a joiner.
  const family = "\u{1f468}\u200d\u{1f469}";
  assert.deepEqual(read(`${family} a\u200db`, `${family} ab`), [[7, "\u200d", false]]);
  // Turned into a line feed, beside line ends that arrived as they were.
  assert.deepEqual(read("a\fb\r\nc\rd", "a\nb\r\nc\nd"), [[1, "\f", true], [6, "\r", true]]);
  assert.deepEqual(read("a\r\nb", "a\nb"), [[1, "\r", false]]);
  // Cleaning turns CRLF into a line feed throughout, which is not what set it off.
  assert.deepEqual(read("a\r\nzero\u200bwidth\r\nend", "a\nzerowidth\nend"), [[7, "\u200b", false]]);
  assert.deepEqual(read("a\r\nb\r\r\nc\fd", "a\nb\n\nc\nd"), [[4, "\r", true], [8, "\f", true]]);
  assert.deepEqual(read("\r\n\u200bword\u200b\r\n", "word"), [[2, "\u200b", false], [7, "\u200b", false]]);
  // Space a removed character kept off an end is trimmed with it.
  assert.deepEqual(read("\u200b word \u200b", "word"), [[0, "\u200b", false], [7, "\u200b", false]]);
});

test("a text that differs in any other way was not cleaned", () => {
  for (const [sent, received] of [
    ["same", "same"], ["zero\u200bwidth", "zero\u200bwidth"], ["wanted", "warped"], ["a\u200bb", "ac"], ["a\u200bb", "abc"],
    ["a\u200bb and more", "ab"], [" padded ", "padded"], ["a  \u200bb", "ab"], ["a\nb\u200b", "ab"], ["", "added"]
  ] as const) {
    assert.equal(cleanedCharacters(sent, received), null, JSON.stringify([sent, received]));
  }
});

test("only a text that holds an unseen character is worth looking for one", () => {
  for (const text of ["plain", "tabs\tand\nlines\r\n", "caf\u00e9 \u4e2d\u6587 \u{1f600}"]) assert.equal(holdsUnseenCharacter(text), false, text);
  for (const text of ["zero\u200bwidth", "\u26a0\ufe0f", "lone\rreturn", "\u0085", "\u2028", "\ue000"]) assert.equal(holdsUnseenCharacter(text), true, JSON.stringify(text));
});

test("the account names the first character taken and its place in the caller's prompt", () => {
  const prompt = "first line\n\u{1f600}\u4e2d zero\u200bwidth and\u{e0041} more";
  const clean = (text: string): string => text.replace(/[\u200b\u{e0041}]/gu, "");
  const sent = `Carry out the task.\n<task>${prompt}</task>`;
  assert.match(cleanedPromptAccount({ what: "the opening prompt", sent, received: clean(sent), prompt }) ?? "",
    /^the opening prompt holds U\+200B \(zero-width space\) at line 2, column 8 of the prompt, and Claude Code removed it .*\(the first of 2 characters it took out\)/);

  const windows = "Answer heron.\r\n\r\nzero\u200bwidth\r\nend";
  const account = cleanedPromptAccount({
    what: "the opening prompt", sent: windows, received: windows.replace("\u200b", "").replaceAll("\r\n", "\n"), prompt: windows
  }) ?? "";
  assert.match(account, /^the opening prompt holds U\+200B \(zero-width space\) at line 3, column 5 of the prompt/);
  assert.doesNotMatch(account, /the first of/);

  const added = `${prompt.replaceAll(/[\u200b\u{e0041}]/gu, "")}\n\nschema: "a\u{e0041}b"`;
  assert.match(cleanedPromptAccount({ what: "the correction", sent: added, received: clean(added), prompt: "first line" }) ?? "",
    /^the correction holds U\+E0041 at line 4, column 11 of the message Ensemble sent, outside the prompt itself, and Claude Code removed it instead of giving it to the worker\. /);

  assert.match(cleanedPromptAccount({ what: "the opening prompt", sent: "a\fb", received: "a\nb", prompt: "a\fb" }) ?? "",
    /U\+000C \(form feed\) at line 1, column 2 of the prompt, and Claude Code turned it into a line feed/);
  assert.equal(cleanedPromptAccount({ what: "the opening prompt", sent: "wanted", received: "warped", prompt: "wanted" }), null);
});
