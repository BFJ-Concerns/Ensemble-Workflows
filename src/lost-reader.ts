/**
 * Lets a process outlive whoever reads what it writes to `stream`. A write
 * whose reader has gone raises an `error` event, which ends the process where
 * nothing listens: a pipe's reader that stopped early, the SSH connection that
 * carried the output, the terminal that was closed. The text is lost and
 * nothing else is. Any other failure, such as a full disc, is still thrown.
 */
export function outliveLostReader(stream: NodeJS.WriteStream): void {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (!readerIsGone(stream, error)) throw error;
  });
}

/** A closed terminal answers a write with EIO, which on anything else is a real fault. */
export function readerIsGone(stream: NodeJS.WriteStream, error: NodeJS.ErrnoException): boolean {
  return error.code === "EPIPE" || error.code === "ECONNRESET" || (error.code === "EIO" && stream.isTTY);
}
