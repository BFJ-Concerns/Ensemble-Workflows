import type { CodexModelProvider } from "./types.js";

/**
 * Whether Codex writes a compaction's summary to the session's own prompt.
 * For some model providers it hands the conversation to the service, which
 * compacts it with no prompt of the client's, and Codex says nothing of the
 * prompt it was given. Which providers those are was read off the requests
 * codex-cli 0.177.1 and 0.180.0 send.
 */

/** Codex's built-in providers whose service writes the summary, by id. A configuration cannot change that. */
const SERVICE_COMPACTS = new Set(["openai", "amazon-bedrock", "amazon-bedrock-runtime"]);
/** Its built-in providers that are sent the prompt. */
const PROMPT_IS_SENT = new Set(["ollama", "lmstudio"]);

/** What Codex takes for an Azure address, wherever it stands in a provider's base URL and in either case. */
const AZURE_ADDRESSES = ["openai.azure.", "cognitiveservices.azure.", "aoai.azure.", "azure-api.", "azurefd.", "windows.net/openai"];

const PROVIDER_DECLARATION = "declare remote_compaction = \"unsupported\" in the provider's capabilities in Codex's configuration to have the prompt used";

/**
 * Why a compaction prompt goes unused on `provider`, or null where Codex
 * sends it. `provider` is null where Codex did not say which one it is.
 */
export function unusedCompactionPrompt(provider: CodexModelProvider | null): string | null {
  if (provider === null) return "Codex did not say which model provider the session runs on, so whether it uses the prompt is not known";
  const { id, name, baseUrl, remoteCompaction } = provider;
  if (SERVICE_COMPACTS.has(id)) return `the service behind Codex's ${id} provider writes the summary, and Codex sends it no prompt`;
  if (PROMPT_IS_SENT.has(id) || remoteCompaction === "unsupported") return null;
  if (remoteCompaction !== null) {
    return `the ${id} provider is declared to compact by itself (remote_compaction = ${JSON.stringify(remoteCompaction)}), and Codex sends it no prompt`;
  }
  // Codex requires a name of every provider a configuration adds, so one without is built in.
  if (name === null) return `whether Codex sends its ${id} provider a compaction prompt is not known`;
  const address = baseUrl?.toLowerCase() ?? "";
  if (name === "OpenAI" || name.toLowerCase() === "azure" || AZURE_ADDRESSES.some((part) => address.includes(part))) {
    return `Codex takes the ${id} provider for OpenAI's or Azure's service, by its name or address, and has it write the summary with no prompt; ${PROVIDER_DECLARATION}`;
  }
  return null;
}
