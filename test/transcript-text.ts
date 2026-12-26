import { readFileSync } from "node:fs";

import type { EngineTranscriptArtifact } from "../src/types.js";

/** An attempt's transcript, whether its engine gave the text or the stretch of a file that holds it. */
export function transcriptText(transcript: EngineTranscriptArtifact | undefined): string {
  const content = transcript?.content ?? null;
  if (content === null) throw new Error("the attempt holds no transcript");
  return typeof content === "string" ? content : readFileSync(content.path).subarray(0, content.bytes).toString("utf8");
}
