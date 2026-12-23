/**
 * opencode 2 carries on without a configuration file it cannot parse. No
 * command's output or exit code shows it: what the file defines is only
 * missing, and a worker then fails on its model. opencode names the file in
 * its server's log alone (read on 2.6.7).
 */

/** The command that has opencode 2 read the configuration a worker in `cwd` gets, with its server's log on standard error. */
export function configurationLogArguments(cwd: string): string[] {
  return ["--standalone", "--print-logs", "api", "get", configurationRequest(cwd)];
}

/** opencode 2's API path for the configuration a worker in `cwd` gets. */
export function configurationRequest(cwd: string): string {
  return `/api/config?${new URLSearchParams({ "location[directory]": cwd })}`;
}

/** opencode's warning on a whole document (`path=$`), where one setting it skips has a longer path. */
const REJECTED_DOCUMENT = /\bsource=("(?:[^"\\]|\\.)*"|\S+) path=\$ kind=\S+ action="rejected /;

/** The files a log says opencode rejected whole, each once. `OPENCODE_CONFIG_CONTENT` stands for the variable of that name. */
export function passedOverConfigurations(log: string): string[] {
  const sources = log.split(/\r?\n/).flatMap((line) => {
    const source = REJECTED_DOCUMENT.exec(line)?.[1];
    return source === undefined ? [] : [unquoted(source)];
  });
  return [...new Set(sources)];
}

function unquoted(value: string): string {
  if (!value.startsWith('"')) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value;
  }
}

/** What a missing model is put down to where opencode passed files over. */
export function passedOverAccount(files: readonly string[]): string {
  return `opencode could not parse ${files.join(" or ")} and carried on without what is defined there, ` +
    "which can include the model's provider; correct that configuration first";
}
