import assert from "node:assert/strict";
import test from "node:test";
import { joinMessageTexts, MessageTexts } from "../../src/message-texts.js";

test("joined messages each start on a line of their own, with no break added where there is one", () => {
  assert.equal(joinMessageTexts(["one", "two\n", "three", "\n\nfour", "", "five"]), "one\ntwo\nthree\n\nfour\nfive");
});

test("a finished message's text replaces what streamed of it and leaves the others", () => {
  const texts = new MessageTexts();
  texts.add("a", "Looki");
  texts.complete("a", "Looking.");
  texts.add("b", "Writing");
  assert.equal(texts.all, "Looking.\nWriting");
  assert.equal(texts.latest, "Writing");
  texts.complete("c", "Never streamed.");
  assert.equal(texts.all, "Looking.\nWriting\nNever streamed.");
});

test("text without ids is one message until it is finished", () => {
  const texts = new MessageTexts();
  texts.add(undefined, "one ");
  texts.add(undefined, "two");
  texts.complete(undefined, "one two.");
  texts.add(undefined, "three");
  assert.equal(texts.all, "one two.\nthree");
});
