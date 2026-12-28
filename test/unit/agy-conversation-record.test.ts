import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { agyConversationRecordPath, cutOfUserInput, readAgyConversationRecord } from "../../src/agy-conversation-record.js";

/** A step's content as agy 1.5.29 wrote it for a message it cut (the prompt's text abridged). */
const CUT = "<USER_REQUEST>\nReply with ok.\nBEGIN lorem ipsum\n<truncated 18445 bytes>\n\n" +
  "NOTE: The output was truncated because it was too long. Use a more targeted query or a smaller range to get the information you need.";
const WHOLE = "<USER_REQUEST>\nQuote this: \n<truncated 5 bytes>\n and explain it.\n</USER_REQUEST>\n" +
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-20T12:44:32Z.\n</ADDITIONAL_METADATA>";

const step = (type: string, content: string): string => `${JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type, status: "DONE", content })}\n`;

test("agy's record of a session sits under the home its process runs with", () => {
  assert.equal(agyConversationRecordPath({ HOME: "/home/someone" }, "/work", "abc"),
    "/home/someone/.gemini/antigravity-cli/brain/abc/.system_generated/logs/transcript_full.jsonl");
  assert.equal(agyConversationRecordPath({ HOME: "home" }, "/work", "abc"),
    "/work/home/.gemini/antigravity-cli/brain/abc/.system_generated/logs/transcript_full.jsonl");
});

test("a cut is agy's mark after the last section it closed, and a mark the prompt quotes is not one", () => {
  assert.deepEqual(cutOfUserInput(CUT), { keptBytes: Buffer.byteLength(CUT.slice(0, CUT.indexOf("\n<truncated")), "utf8"), cutBytes: 18_445 });
  assert.equal(cutOfUserInput(WHOLE), null);
  // A prompt whose kept text ends in a mark of its own, directly before agy's.
  const quotedThenCut = CUT.replace("\n<truncated 18445 bytes>", "\n<truncated 5 bytes>\n<truncated 18445 bytes>");
  assert.deepEqual(cutOfUserInput(quotedThenCut),
    { keptBytes: Buffer.byteLength(quotedThenCut.slice(0, quotedThenCut.indexOf("\n<truncated 18445")), "utf8"), cutBytes: 18_445 });
  assert.equal(cutOfUserInput("<USER_REQUEST>\nshort\n</USER_REQUEST>"), null);
});

test("a read judges only the steps past those already judged, and leaves a line still being written", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ensemble-agy-record-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const record = path.join(dir, "transcript_full.jsonl");

  assert.deepEqual(await readAgyConversationRecord(record, 0), { steps: 0, cut: null, received: false, modelMessage: null, checkpoints: 0 }, "an absent record shows nothing");

  await writeFile(record, step("USER_INPUT", CUT) + step("PLANNER_RESPONSE", "ok") + step("USER_INPUT", WHOLE).slice(0, 40));
  const first = await readAgyConversationRecord(record, 0);
  assert.equal(first.steps, 2, "the unfinished line is left for the next read");
  assert.deepEqual(first.cut, { keptBytes: Buffer.byteLength(CUT.slice(0, CUT.indexOf("\n<truncated")), "utf8"), cutBytes: 18_445, record });
  assert.equal(first.modelMessage, "ok");

  await writeFile(record, step("USER_INPUT", CUT) + step("PLANNER_RESPONSE", "ok") + step("USER_INPUT", WHOLE) + "not json\n");
  assert.deepEqual(await readAgyConversationRecord(record, 2), { steps: 4, cut: null, received: false, modelMessage: null, checkpoints: 0 }, "an earlier turn's message is not this one's");

  await writeFile(record, step("USER_INPUT", WHOLE) + step("CHECKPOINT", "A summary.") + step("USER_INPUT", WHOLE) + step("CHECKPOINT", "Another."));
  assert.equal((await readAgyConversationRecord(record, 0)).checkpoints, 2, "each checkpoint records one compaction");
  assert.equal((await readAgyConversationRecord(record, 2)).checkpoints, 1, "an earlier turn's compaction is not this one's");
  await writeFile(record, step("USER_INPUT", CUT) + step("PLANNER_RESPONSE", "ok") + step("USER_INPUT", WHOLE) + "not json\n");

  const received = async (text: string, sends = 1): Promise<boolean> => (await readAgyConversationRecord(record, 2, { text, sends })).received;
  const whole = "Quote this: \n<truncated 5 bytes>\n and explain it.";
  assert.equal(await received(whole), true, "the whole message is there");
  assert.equal(await received("explain it."), false, "part of another message is not this one");
  assert.equal(await received(whole, 2), false, "one step cannot stand for two sendings of the same text");
  assert.equal(await received("Reply with ok.\nBEGIN lorem ipsum dolor"), false, "agy cut it");
});
