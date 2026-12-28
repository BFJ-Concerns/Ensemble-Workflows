import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

// Claude creates the projects root, project directory and transcript asynchronously.
// A missing path at any level means the live observer should keep polling.
export async function findClaudeTranscript(projectsRoot: string, sessionId: string): Promise<string | null> {
  try {
    const directories = await readdir(projectsRoot, { withFileTypes: true });
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      const candidate = path.join(projectsRoot, directory.name, `${sessionId}.jsonl`);
      try {
        await readFile(candidate, "utf8");
        return candidate;
      } catch (error) {
        if (!isMissingPath(error)) throw error;
      }
    }
    return null;
  } catch (error) {
    if (isMissingPath(error)) return null;
    throw error;
  }
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export interface ClaudeTranscriptReference {
  attempt: number;
  path: string;
  start_byte?: number;
}

/** Read one call's attempts together. A replacement or a full snapshot starts afresh. */
export async function readClaudeCallTranscript(archive: string, transcripts: ClaudeTranscriptReference[]): Promise<Buffer> {
  const ordered = transcripts.toSorted((a, b) => a.attempt - b.attempt);
  const lastSnapshot = ordered.findLastIndex(ref => !ref.start_byte);
  const parts = ordered.slice(Math.max(0, lastSnapshot));
  return Buffer.concat(await Promise.all(parts.map(ref => readFile(path.join(archive, ref.path)))));
}
