# Ensemble

Ensemble runs JavaScript workflow scripts that coordinate many AI coding
agents across several engines: **Codex**, **Claude Code**, **opencode**,
Google's **Antigravity CLI** (`agy`), and **ZCode**.
A script fans work out to agents, collects their structured answers, and
combines them. Each agent call names the engine it runs on, so one model
family can check another's work within a single run.

- Codex runs over `codex app-server`, Claude runs as Claude Code background
  sessions (`claude --bg`), opencode runs through `opencode run`, agy runs
  each worker as an `agy acp` session, and ZCode runs one headless `zcode`
  run per turn, resuming its session. Every
  call names its engine, or a named target the machine configuration binds to
  one; there is no default.
- A call given a JSON Schema returns a value that validates against it, or
  `null` on worker failure. Pre-spawn rejections and run endings throw; see
  [Failures](docs/workflow-scripts.md#failures).
- `parallel()` and `pipeline()` fan work out, `session()` keeps a worker's
  context across turns, `workflow()` runs saved workflows inline, and
  `hold()` pauses a run for an outside decision.
- Per-engine concurrency caps, an optional run-wide agent ceiling, per-engine
  token budgets, and per-call deadlines and retry bounds keep a run in check.
- A fallback chain moves a call to another engine or model when its target is
  unavailable.
- `isolation: "worktree"` gives a worker its own git worktree, so parallel
  workers can edit the same repository.
- A run can publish a live status file while it runs, and by default leaves
  a durable archive of its prompts, attempts, transcripts, and token counts.

## Requirements

- Node.js 24.14.0 or later.
- The CLI for each engine you use, installed and able to reach its models
  however it is configured (signed in, with an API key, or through its own
  model provider): `codex` for Codex, `claude` (Claude Code) for Claude,
  `opencode` (1.19 or 2) for opencode, and `agy` for agy.
  opencode models must also be declared in the
  [machine configuration](docs/configuration.md#opencode_models). The
  `zcode` engine needs a ZCode that takes a run's provider, model and
  reasoning level and prints its model listing; see
  [zcode](docs/workflow-scripts.md#zcode).
- For Claude, accept its bypass-permissions disclaimer once interactively
  before dispatching workers; see [Claude dispatch](docs/workflow-scripts.md#claude-dispatch).
- `tmux`, for opening prompts, follow-up turns and in-session corrections on Claude.
- `git`, for worktree isolation.

Ensemble is developed and tested on Linux.

> [!WARNING]
> Workers run unrestricted. Each one can read and write anywhere the user
> running Ensemble can, and can reach the network. Run Ensemble only where
> that is acceptable.

## Getting started

The launcher, `ensemble.mjs`, is a single self-contained file that runs with
`node` and needs no install step. Each
[release](https://github.com/BFJ-Concerns/Ensemble-Workflows/releases)
publishes it beside a `SHA256SUMS` file. Download both from the latest
release, check the launcher against the checksum, and run it:

```sh
base=https://github.com/BFJ-Concerns/Ensemble-Workflows/releases/latest/download
curl -fL -O "$base/ensemble.mjs" -O "$base/SHA256SUMS"
sha256sum --check SHA256SUMS
node ensemble.mjs agent --engine codex --model gpt-6-luna 'Say hello in one sentence.'
```

`sha256sum --check` prints `ensemble.mjs: OK` when the file matches, and
fails otherwise. To fetch a particular version instead, replace
`latest/download` with `download/<tag>`, for example `download/v0.1.0`. A
version marked *Pre-release* on the releases page has not been made the latest
yet: `latest/download` passes over it, and its tag fetches it.

The answer is printed on stdout as JSON. Illustrative output:

```json
"Hello!"
```

The rest of this README writes the launcher as `ensemble`. An alias gives it
that name:

```sh
alias ensemble='node /path/to/ensemble.mjs'
```

The launcher can live anywhere. A checkout of this repository carries the
same file at `plugin/skills/ensemble-workflow/scripts/ensemble.mjs`, built from
the checkout's own source; see [Building from source](#building-from-source).

### Installing the skill for a coding agent

Ensemble is most often driven by a coding agent. This repository is a plugin
marketplace offering one plugin, `ensemble`, whose `ensemble-workflow` skill
teaches an agent to write and run workflows and to dispatch a single worker.
The plugin carries its own copy of the launcher, which the skill runs by
path; it puts no command on `PATH`.

On **Claude Code**, from a shell:

```sh
claude plugin install ensemble --marketplace BFJ-Concerns/Ensemble-Workflows
```

The skill is then `/ensemble:ensemble-workflow`.

On **Codex**:

```sh
codex plugin marketplace add BFJ-Concerns/Ensemble-Workflows
codex plugin add ensemble@ensemble-workflows
```

A new session lists the skill as `ensemble:ensemble-workflow`.

**opencode** loads skills from directories and has no plugin format that
carries one, so link the skill out of a checkout:

```sh
git clone https://github.com/BFJ-Concerns/Ensemble-Workflows.git
mkdir -p ~/.config/opencode/skills
ln -s "$PWD/Ensemble-Workflows/plugin/skills/ensemble-workflow" ~/.config/opencode/skills/
```

A new session lists the skill as `ensemble-workflow`.

Every route gives the agent the skill and the launcher from one revision of
this repository, so the skill describes the launcher it runs. The
[requirements](#requirements) above apply to the machine the agent runs on.

## A first workflow

This script asks Codex for likely bugs in a file, then has Claude check each
claim independently. It returns each confirmed claim with its file and line,
and Claude's verdict and reason:

```js
export const meta = {
  name: "find-and-verify",
  description: "Find likely bugs with Codex, then confirm each with Claude",
};

const file = args[0];

phase("Find");
const found = await agent(`Read ${file} and list the likely bugs in it.`, {
  engine: "codex",
  model: "gpt-6.1-sol",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["bugs"],
    properties: {
      bugs: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["line", "claim"],
          properties: {
            line: { type: "integer" },
            claim: { type: "string" },
          },
        },
      },
    },
  },
});
if (found === null) throw new Error("the finder failed");

phase("Verify");
const verdicts = await parallel(
  found.bugs.map((bug, index) => () =>
    agent(
      `In ${file} at line ${bug.line}, someone claims: "${bug.claim}". ` +
        `Read the code and decide whether this is a real bug.`,
      {
        engine: "claude",
        model: "opus",
        label: `finding ${index + 1}, line ${bug.line}`,
        schema: {
          type: "object",
          required: ["real", "reason"],
          properties: {
            real: { type: "boolean" },
            reason: { type: "string" },
          },
        },
      },
    ),
  ),
);

return found.bugs
  .map((bug, i) => ({ file, ...bug, verdict: verdicts[i] }))
  .filter(finding => finding.verdict?.real === true);
```

Run it with the file to check as its argument, keeping the result and the log
apart:

```sh
ensemble find-and-verify.js src/parser.ts > result.json 2> run.log
```

A script begins with its `meta` export and runs as the body of an async
function in ordinary Node, so it can use the filesystem, the network, and any
Node module. The hooks it can call:

| Hook | Purpose |
|---|---|
| `agent(prompt, options)` | Run one worker; return its answer or `null` on worker failure. Pre-spawn rejections and run endings throw (see [Failures](docs/workflow-scripts.md#failures)) |
| `lookupDispatch(options)` | Find the first dispatch target without starting a worker (see [Dispatch lookup](docs/workflow-scripts.md#dispatch-lookup)) |
| `session(options)` | Create a multi-turn worker that keeps its context between turns |
| `parallel(thunks)` | Run calls concurrently |
| `pipeline(items, ...stages)` | Run each item through a series of stages |
| `workflow(name, args)` | Run a saved workflow inline |
| `hold(options)` | Pause until someone outside the run makes a decision |
| `phase(title)`, `log(message)` | Write to the run log |
| `tally(name, value)` | Record a named count in the run record |
| `budget`, `worktrees`, `args` | Token accounting, isolated worktrees, and the script's arguments |

[Workflow scripts](docs/workflow-scripts.md) covers every hook and option,
the differences between engines, and how failures are reported. For fan-out,
pass `identity: true` to agent calls and inspect each result's `failure` field
to distinguish a failed worker from a genuine `null` answer; see
[`parallel()` and `pipeline()`](docs/workflow-scripts.md#parallel-and-pipeline).

## Command line

```text
ensemble [run options] <script.js> [args...]          run a workflow script
ensemble agent --engine <engine> [options] [prompt]   run a single agent
ensemble agent --target <name> [options] [prompt]     run one on a named target
ensemble workflows                                    list saved workflows
ensemble holds [--json] [--scope <scope> | --all]     list open decision holds
ensemble holds answer <hold-id> --verdict <verdict>   answer a decision hold
```

Workflow and agent results go to stdout as JSON, and logs go to stderr. A
run that fails or is interrupted exits non-zero and prints a partial result
holding every completed worker's output. Run options set per-engine token budgets
(`--budget codex=200000`), concurrency caps, a whole-run timeout, and more;
see [CLI](docs/cli.md).

## Configuration

Codex, Claude, agy and ZCode workers need no Ensemble configuration file. Claude
needs the [one-time bypass-permissions consent](docs/workflow-scripts.md#claude-dispatch)
before its first dispatch. An optional file at
`~/.config/ensemble/config.json` sets concurrency caps, a run-wide agent
ceiling, worker scope grouping (`worker_scope`), where run records and status
files go, extra environment variables for workers, and the models
opencode may use. `ENSEMBLE_*` environment variables override the caps, the
ceiling, and the run record and status settings; `ENSEMBLE_WORKER_SCOPE`
overrides scope grouping. `--worker-scope worker|run` overrides both.
See [Configuration](docs/configuration.md).

## Run records and live status

While a run is active it writes a JSON status file — phase, per-engine counts
and token spend, every queued, running and finished worker, open holds — by
default under `$XDG_DATA_HOME/ensemble/status/` (normally
`~/.local/share/ensemble/status/`). The CLI announces the exact path on stderr
before workflow execution; workers stay listed until the run ends. By default
every run also leaves an archive under `~/.local/share/ensemble/runs/` holding the workflow
source and arguments, each agent's prompt, attempts, outputs, transcripts,
and token usage, and a manifest with integrity hashes. Records of finished runs
are removed after 30 days unless you
[set another period](docs/configuration.md#run-record-retention). A completion sentinel
file tells a supervising process when, and how, the run ended. See
[Run records and live status](docs/run-records.md). Its
[Token usage and cost](docs/run-records.md#token-usage-and-cost) section defines
the usage token classes and how each engine's native counts map to them.

## Documentation

- [Workflow scripts](docs/workflow-scripts.md): the script format, hooks,
  `agent()` options, sessions, holds, and failure handling.
- [CLI](docs/cli.md): commands, options, output, and exit codes.
- [Configuration](docs/configuration.md): the configuration file, environment
  variables, and defaults.
- [Run records and live status](docs/run-records.md): the status file,
  completion sentinel, and run record formats.

## Building from source

Run these commands from the checkout root, with Node as required above and
npm on `PATH`. The build needs development dependencies (TypeScript and
esbuild), npm's executable links, and optional dependencies (esbuild's
platform binary). Use one install/build at a time per checkout:

```sh
npm ci
npm run build
```

The build compiles the TypeScript in `src/` to `dist/` and rebuilds the
launcher at `plugin/skills/ensemble-workflow/scripts/ensemble.mjs`.

If `tsc` is missing, let any other install in that checkout finish first:
[`npm ci`](https://docs.npmjs.com/cli/v11/commands/npm-ci/) removes
`node_modules` before installing. If your npm settings omit development or
optional dependencies, or disable executable links, reinstall explicitly:

```sh
npm ci --include=dev --include=optional --bin-links
npm run build
```

Some npm versions warn that esbuild's `postinstall` is not covered by
`allowScripts`. The build works with that script skipped when the matching
optional platform package is installed. The script checks the binary version
and optimises the executable shim; see
[esbuild's installation notes](https://esbuild.github.io/getting-started/#installing-esbuild).
No script approval is needed for this build route; `npm ci --ignore-scripts`
also works with development and optional dependencies installed.

The current lockfile also has unresolved audit advisories: denial of
service findings in the lint toolchain's `minimatch`, `brace-expansion` and
`js-yaml`, all development dependencies that the launcher does not include.
`npm audit` gives the affected versions and advisory links;
`npm audit --omit=dev` shows that the runtime dependencies carry none.
A successful build does not resolve these advisories. Review dependency
changes separately rather than applying `npm audit fix --force`, which can
change the declared tooling versions.

## Licence

Copyright (C) 2026 BFJ Concerns.

Ensemble is licensed under the GNU Affero General Public License, version 3
or (at your option) any later version. See [LICENSE](LICENSE). The launcher
file opens with this copyright and licence notice, so a copy carried on its
own keeps it. It also bundles third-party packages under their own licences,
listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) and included at the end
of the launcher file itself.
