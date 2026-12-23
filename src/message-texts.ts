/**
 * The text of several messages as one, for a record to keep. Each message
 * starts on a line of its own; one that already does gets no further break.
 */
export function joinMessageTexts(texts: Iterable<string>): string {
  let joined = "";
  for (const text of texts) {
    const apart = joined.length === 0 || text.length === 0 || joined.endsWith("\n") || text.startsWith("\n");
    joined += apart ? text : `\n${text}`;
  }
  return joined;
}

/** What a worker writes as its engine streams it, kept one text per message. */
export class MessageTexts {
  #messages: { id: unknown; text: string }[] = [];
  #ended = false;

  /**
   * Adds text to the message its `id` names. Text without an id continues
   * the message before it, unless that message had ended.
   */
  add(id: unknown, text: string): void {
    const last = this.#messages.at(-1);
    if (last !== undefined && (id === undefined ? !this.#ended : last.id === id)) last.text += text;
    else this.#messages.push({ id, text });
    this.#ended = false;
  }

  /** Gives a finished message's whole text, in place of what was streamed of it. */
  complete(id: unknown, text: string): void {
    const streamed = id === undefined
      ? this.#ended ? undefined : this.#messages.at(-1)
      : this.#messages.findLast((message) => message.id === id);
    if (streamed === undefined) this.#messages.push({ id, text });
    else streamed.text = text;
    this.#ended = true;
  }

  /** Says that something other than text followed, so that text without an id after it opens a message. */
  end(): void {
    this.#ended = true;
  }

  /** The latest message's text so far. */
  get latest(): string {
    return this.#messages.at(-1)?.text ?? "";
  }

  /** Every message's text, in order. */
  get all(): string {
    return joinMessageTexts(this.#messages.map(({ text }) => text));
  }
}
