import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ClaudeTranscriptFollower } from "../../src/claude-transcript-follower.js";
import { finalAssistantText, parseTranscriptText, TranscriptDigest } from "../../src/claude-transcript.js";
import { ClaudeTranscriptError } from "../../src/errors.js";

import type { FollowedTranscript } from "../../src/claude-transcript-follower.js";
import type { FileHandle } from "node:fs/promises";

const row = (value: unknown): string => `${JSON.stringify(value)}\n`;
const asked = (text: string): string => row({ type: "user", message: { content: text } });
const said = (text: string, id = text): string => row({ type: "assistant", version: "2.1.358", effort: "high", message: {
  id, model: "claude-fixture", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 }
} });
const worked = (bytes: number): string => row({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", content: "x".repeat(bytes) }] } });

async function following(body: (file: string, follower: ClaudeTranscriptFollower) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "transcript-follower-"));
  try { await body(path.join(dir, "session.jsonl"), new ClaudeTranscriptFollower()); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

/** What was followed says what the whole file, read afresh, says. */
async function assertReadsAs(file: string, { digest, content }: FollowedTranscript): Promise<void> {
  const bytes = await readFile(file);
  const whole = new TranscriptDigest(parseTranscriptText(bytes.toString("utf8")));
  assert.deepEqual(digest.rows, whole.rows);
  assert.deepEqual([digest.usage, digest.model, digest.effort, digest.version, digest.outstandingTasks, digest.lastAssistantRow],
    [whole.usage, whole.model, whole.effort, whole.version, whole.outstandingTasks, whole.lastAssistantRow]);
  assert.deepEqual(content, { path: file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
}

test("a look reads what the transcript gained, however long it already is", async (t) => {
  await following(async (file, follower) => {
    await writeFile(file, asked("begin") + worked(5_000_000) + said("first"));
    await follower.look(file);

    const probe = await open(file, "r");
    const reads = t.mock.method(Object.getPrototypeOf(probe) as FileHandle, "read");
    await probe.close();
    const gained = asked("next") + said("second");
    let read = 0;
    const count = async (): Promise<FollowedTranscript> => {
      const before = reads.mock.callCount();
      const followed = await follower.look(file);
      for (const call of reads.mock.calls.slice(before)) read += (await (call.result as Promise<{ bytesRead: number }>)).bytesRead;
      return followed;
    };
    await count();
    assert.equal(read, 0, "a look at an unchanged transcript read it");
    await appendFile(file, gained);
    const followed = await count();
    assert.ok(read <= gained.length + 4096, `${gained.length} bytes were added and ${read} were read`);
    await assertReadsAs(file, followed);
  });
});

test("a transcript caught part-way through a line is read as it stands, and rightly once the line is whole", async () => {
  await following(async (file, follower) => {
    const whole = Buffer.from(asked("begin") + said("naïve — 🙂", "one") + worked(20) + said("done", "two"));
    await writeFile(file, "");
    for (let at = 0; at < whole.length; at += 7) {
      await appendFile(file, whole.subarray(at, at + 7));
      const followed = await follower.look(file);
      await assertReadsAs(file, followed);
    }
    assert.equal(finalAssistantText((await follower.look(file)).digest.rows), "done");
  });
});

test("a last line that is whole without its newline is an entry, once", async () => {
  await following(async (file, follower) => {
    await writeFile(file, asked("begin") + said("done").trimEnd());
    assert.equal(finalAssistantText((await follower.look(file)).digest.rows), "done");
    await assertReadsAs(file, await follower.look(file));
    await appendFile(file, `\n${asked("next")}`);
    const followed = await follower.look(file);
    assert.equal(followed.digest.rows.length, 3);
    await assertReadsAs(file, followed);
    // What looked whole goes on: the line is not JSON after all.
    await appendFile(file, said("again").trimEnd());
    await follower.look(file);
    await appendFile(file, " and more\n");
    await assertReadsAs(file, await follower.look(file));
  });
});

const replacements: Array<[string, (file: string) => Promise<void>]> = [
  ["replaced by a longer file", async (file) => { await writeFile(`${file}.next`, asked("other") + worked(10_000) + said("other", "other")); await rename(`${file}.next`, file); }],
  ["replaced by a shorter file", async (file) => { await writeFile(`${file}.next`, said("other", "other")); await rename(`${file}.next`, file); }],
  ["shortened where it stands", async (file) => { await truncate(file, asked("begin").length); }],
  ["emptied and written again, longer", async (file) => { await writeFile(file, asked("other") + worked(10_000) + said("other", "other")); }],
  ["written again at the same length", async (file) => { await writeFile(file, (await readFile(file, "utf8")).replaceAll("first", "other")); }]
];
for (const [name, replace] of replacements) {
  test(`a transcript ${name} is read from its start`, async () => {
    await following(async (file, follower) => {
      await writeFile(file, asked("begin") + worked(100) + said("first"));
      await follower.look(file);
      await replace(file);
      await assertReadsAs(file, await follower.look(file));
    });
  });
}

test("rows let go of stay let go when the transcript is read again, and the session's totals still count them", async () => {
  await following(async (file, follower) => {
    const text = asked("begin") + said("first") + asked("next") + said("second");
    await writeFile(file, text);
    await follower.look(file);
    follower.letGo(2);
    await writeFile(`${file}.next`, text + said("third"));
    await rename(`${file}.next`, file);
    const { digest } = await follower.look(file);
    assert.deepEqual(digest.rows.slice(0, 2), [{}, {}]);
    assert.equal(digest.rows.length, 5);
    assert.equal(digest.usage.outputTokens, 3);
    assert.equal(finalAssistantText(digest.repliesTo(2, new Set()), 2), "third");
  });
});

test("a missing transcript is an unreadable one", async () => {
  await following(async (file, follower) => {
    await assert.rejects(follower.look(file), ClaudeTranscriptError);
    await writeFile(file, said("here"));
    await assertReadsAs(file, await follower.look(file));
  });
});
