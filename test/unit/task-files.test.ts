import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { deliverableMessage, taskFilePathOfLength, TaskFiles } from "../../src/task-files.js";
import { taskFilePointer } from "../../src/worker-instructions.js";

test("a task is written once to a file named for its content, private to the user, and every file goes when the store closes", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-task-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new TaskFiles(() => root);
  const first = await files.write("the task");
  const again = await files.write("the task");
  const other = await files.write("another task");
  assert.equal(again.path, first.path, "the same task points at the same file");
  assert.notEqual(other.path, first.path);
  assert.equal(path.dirname(first.path), path.dirname(other.path));
  assert.equal(path.dirname(path.dirname(first.path)), root);
  assert.equal(await readFile(first.path, "utf8"), "the task");
  assert.equal(first.bytes, 8);
  assert.equal((await stat(first.path)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(first.path))).mode & 0o777, 0o700);

  assert.equal(first.path.length, taskFilePathOfLength(root).length, "the admission judgement names a path as long as the one written");

  await files.close();
  assert.ok(!existsSync(path.dirname(first.path)), "the directory is removed");
  await assert.rejects(files.write("late"), /removed as the run ended/);
});

test("a message is assembled around the whole task where it fits, and around a pointer to the task's file where it does not", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-task-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = new TaskFiles(() => root);
  t.after(() => files.close());
  const assemble = (task: string): string => `Task:\n${task}`;
  const fitsShort = (message: string): boolean => message.length <= 20;
  assert.deepEqual(await deliverableMessage("short", assemble, fitsShort, files), { message: "Task:\nshort", taskFile: null });
  const long = "a task longer than the bound";
  const sent = await deliverableMessage(long, assemble, fitsShort, files);
  assert.ok(sent.taskFile !== null);
  assert.equal(sent.message, assemble(taskFilePointer(sent.taskFile.path)));
  assert.equal(await readFile(sent.taskFile.path, "utf8"), long);
});

test("a task file that cannot be written fails naming where, and a later write tries again", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-task-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const notADirectory = path.join(root, "file");
  await writeFile(notADirectory, "");
  let where = notADirectory;
  const files = new TaskFiles(() => where);
  t.after(() => files.close());
  await assert.rejects(files.write("task"), (error: unknown) =>
    error instanceof Error && error.message.startsWith(`no directory for task files could be made in ${notADirectory}:`));
  where = root;
  assert.equal(await readFile((await files.write("task")).path, "utf8"), "task");
});
