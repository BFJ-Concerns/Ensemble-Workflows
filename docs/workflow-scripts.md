# Workflow scripts

A workflow script is a JavaScript file that dispatches agents and combines
their results. Run it with `ensemble <script.js> [args...]` (see
[CLI](cli.md)); its return value is printed on stdout as JSON.

```js
export const meta = {
  name: "summarise-changes",
  description: "Summarise each changed file, then write one overview",
};

const files = args;

phase("Summarise");
const summaries = await parallel(
  files.map((file) => () =>
    agent(`Summarise the purpose of ${file} in two sentences.`, {
      engine: "codex",
      model: "gpt-6-luna",
      label: file,
    }),
  ),
);

phase("Overview");
return agent(
  `Write a one-paragraph overview from these summaries:\n\n${summaries
    .filter((summary) => summary !== null)
    .join("\n\n")}`,
  { engine: "claude", model: "opus" },
);
```

## Script shape

A script must begin with an `export const meta = { … }` object literal,
normally carrying the workflow's `name` and `description`. Anything before it, a comment included, is rejected before any
worker spawns. It may be followed by an optional `defaults` export (see
[Script defaults](#script-defaults)). Blank lines, `//` comments, and
`/* … */` comments may separate the two exports; a `defaults` export declared
later in the body is rejected with a placement error.

The `meta` object may include `task: { id, family? }`, with a string `id`
and an optional string `family`. Ensemble copies the task identity verbatim
into the run record for grouping benchmark runs. Reuse the same identity
across runs of the same task. Runs without it are still recorded.

The rest of the file is the workflow body. It runs as the body of a single
async function, so `return` produces the run's result and top-level `await`
works. The body is ordinary, unsandboxed Node: every Node global (`process`,
`Buffer`, `fetch`, timers), the filesystem and network, `require(...)` and
dynamic `import()` resolving from the script's own path, and `import.meta`
are all available alongside the hooks below. Static `import` statements do
not work, because the body is a function body rather than a module's top
level. `meta` is bound read-only.

The runtime declares the hooks below, `meta` and `require` in the body's own
scope, so the body cannot declare any of those names again at its top level:
`const log = …` there fails at load, before any worker spawns, with an error
at the author's line saying the name is one the runtime provides and listing
them all. A `var` fails the same way wherever it is written outside a nested
function, because it belongs to the whole body. A `let`, `const`, `function`
or `class` in a nested block, or any declaration inside a nested function, may
still take one of those names and shadows the runtime's within it.

A free identifier that is neither a Node global, a hook, nor a binding in the
script fails at load, before any worker spawns, and the error names it. A
`typeof X` probe is fine. Syntax errors name the script's own line and column
with a source excerpt and a caret. Line positions recognise LF, CRLF, CR
and the JavaScript Unicode line separators. An extra closing brace points to
the brace even when more body code follows; an unfinished body points to its
end after its last non-whitespace character.

The script is a trusted program run by the user who launched it. Ensemble
dispatches and records workers only through `agent()` and `session()`; prompts
constrain what a worker does, not what it can do.

## Hooks

| Hook | Purpose |
|---|---|
| `agent(prompt, options)` | Run one worker and return its answer |
| `session(options)` | Create a multi-turn worker that keeps its context between turns |
| `lookupDispatch(options)` | Say where `agent()` given these options would run, without dispatching (see [Dispatch lookup](#dispatch-lookup)) |
| `parallel(thunks)` | Run calls concurrently and collect the results |
| `pipeline(items, ...stages)` | Run each item through a series of stages independently |
| `workflow(nameOrRef, args?)` | Run a saved workflow inline and return its result |
| `hold(options)` | Pause for an outside decision |
| `phase(title)`, `log(message)` | Write to the run log; `phase` also updates the live status |
| `tally(name, value)` | Record a named count in the run record |
| `budget.spent(engine)`, `budget.remaining(engine)` | Per-engine token accounting |
| `worktrees` | Worktrees left by `isolation: "worktree"` calls |
| `args` | The script's arguments |

### `agent()`

`agent(prompt, options)` runs one worker on `options.engine` — `"codex"`,
`"claude"`, `"opencode"`, `"agy"` (Google's Antigravity CLI), or `"zcode"` —
or on the engine a named target binds
(`options.target`, see [Named targets](#named-targets)). There is no default
engine. The prompt must be a non-empty string.

- With `options.schema`, it returns a value that validates against the
  schema, or `null` once its attempts are exhausted.
- Without a schema, it returns the worker's final text (trimmed, non-empty),
  or `null` on the same terms.

Either is read from the last message the worker's model wrote. A worker that
writes its report and then a closing note is answered by the note; the
report is in its transcript.

A worker failure returns `null`; pre-spawn rejections and run endings throw.
See [Failures](#failures). A Claude call with no `model` is flagged on stderr.

### Fallback chains

`fallback` declares an ordered chain of other targets for a call —
`[{ engine, model, effort? }, …]`, with each entry naming a Codex, Claude,
opencode, agy or zcode target, or `{ target, effort? }` naming a
[named target](#named-targets). A named entry
takes its binding's engine and model — never the binding's own chain — and a
binding without a model takes the script's `defaults` model for that engine,
else the engine's own default where it has one. An opencode entry must
resolve to a registered model, and its effort may name a variant that model
declares. Ensemble moves the call to the next target on an **availability**
failure: the allowance is exhausted, the provider is overloaded, answering
with server errors or out of reach past the engine's own retries, the engine refused the call for want of a valid sign-in,
the engine's process died or never started, or the launch environment denied
a resource the engine needs. Output failures (empty, unparseable, or off-schema
answers) are retried on the same target. Once a target has been asked, only an
availability failure advances the chain. The run-record reference lists every
[failure classification rule](run-records.md#failure-classification-rules)
and its class.

Ensemble uses the first declaration it finds in this order.

1. The call's `fallback`.
2. The script's `defaults` for the engine the call dispatches on, after any
   [dispatch remap](#dispatch-remap).
3. The named target's binding, if the call names a target.
4. The machine's [fallback map](configuration.md#fallback), checking
   `engine:model` for the pair after remapping, then `engine`. A
   dispatch that leaves the model to the engine checks the engine key.

Each declaration supplies the whole chain. Set `fallback: false` on a call or
in an engine's `defaults` block to stop the search and disable fallback. A
call's own chain still takes precedence over `fallback: false` in defaults.

- Each step re-dispatches the same prompt, schema, placement, strip and
  lean settings on the next target. Each target is judged for itself, as the
  chain reaches it: an entry whose engine cannot honour the strip, the lean
  start or the effort runs [without it](#unsupported-options), and the targets
  before and after it keep it where they can. An opencode entry that cannot
  keep provider settings isolated for a lean call refuses the dispatch.
- An entry with no `effort` takes the call's, held to the levels its own
  model serves.
- An entry whose effort the [machine's bounds](configuration.md#effort) rule
  out never takes the call down with it. The entry is left out, and the call
  goes on as if the chain did not hold it. A `[fallback]` line on stderr names
  the entry, once a run for a chain from the script's `defaults` or the
  machine's configuration, and the record lists it in `fallback_left_out`.
  Where only the entry's engine can tell what its model serves, as with an
  agy or zcode model, the entry is found out when the chain reaches it. The
  refusal is recorded as an attempt and the call moves to the entry after
  it, spending none of its bound. The last entry's refusal is the call's own
  failure.
- `maxAttempts` counts, across the whole chain, every attempt that did not
  move the call on to its next entry. One that timed out, or whose worker
  was lost on the last target, counts as an answered one does. An
  availability failure that moves the call on costs none.
- A step to the same engine keeps its concurrency slot; a step to another
  engine releases it and is admitted again under that engine's cap and
  budget.
- Codex targets share one app-server for the run. Ensemble does not restart
  it after it dies: a later Codex entry cannot answer that failure, even if
  it names another model or follows an intervening engine. A declaration
  that repeats Codex warns on stderr. Same-engine fallback can still recover
  from a model's allowance or provider refusal while the app-server lives;
  use another engine for recovery from its death.
- A chain whose every target refuses fails with the last target's own
  failure. Where no target had a worker, that refusal is thrown; otherwise
  the call resolves `null` (see [Failures](#failures)).
- An empty or malformed chain, or an engine the run does not have, throws
  `FallbackTargetRejectedError` before any worker spawns. A named entry the
  configuration does not bind, or one naming a `target` beside an `engine`
  or `model`, throws `NamedTargetRejectedError`. Static `defaults` chains
  are checked before the script body runs.
- Every entry of a held session's chain needs an engine that supports
  `session()`. All five do.

Every step is a dispatch Ensemble makes and records itself. The run record
shows each attempt's target and which entry answered, and stderr says when a
fallback entry answered for a refused target.

### Named targets

`target` names a binding in the machine configuration's
[`targets`](configuration.md#targets) section in place of `engine` and
`model`:

```js
const review = await agent(prompt, { target: "reviewer", effort: "high" });
```

Ensemble resolves the name before any worker spawns. The call runs on the
binding's engine, with the binding's model where it names one; a binding
without a model takes the script's `defaults` model for that engine, else the
engine's own default on Codex, Claude and agy (opencode and zcode have no
default model and refuse the call before it spawns). The `defaults` block for
the bound engine supplies
`effort` and `fallback` where the call leaves them unset, exactly as for a
call naming that engine. See [Fallback chains](#fallback-chains) for the
full order.

These throw `NamedTargetRejectedError` before any worker spawns, naming the
name and the configuration file:

- a name the file does not bind (the error lists the names it does bind);
- a `target` beside an `engine` or `model` — a call names one or the other.

A `target` that is not a non-empty string throws
`InvalidAgentOptionValueError`. `session()` takes `target` on the same terms.

Ensemble ships no names, so a script meant for machines whose bindings you
cannot assume should name its engines and models directly. The run record
keeps the name beside what it resolved to (see
[Run records](run-records.md#agent-records)).

### Dispatch remap

Launch a workflow on different models with `--remap` before the script path.

```sh
ensemble --remap 'label:review-*=claude:sonnet' --remap codex=claude workflow.js
```

Repeat `--remap` to give multiple rules. The flags replace the entire
comma-separated list from `ENSEMBLE_DISPATCH_REMAP`. Remaps apply to one
launch and are configured through the flag or environment variable.

For each dispatch, the first matching rule in the highest-ranked category
wins:

1. `label:<glob>` matches the call's label.
2. `phase:<glob>` matches the call's explicit phase or the current workflow
   phase.
3. `engine:model` matches the engine and model after resolving any named
   target and filling in its model from the script's defaults.
4. `engine` matches the engine alone.

Globs match the whole label or phase. `*` matches any number of characters,
and `?` matches one character. Quote glob rules on the shell command line.

A rule's destination is an `engine:model` pair or an `engine` alone. A
destination without a model takes that engine's model from the script's
`defaults`, or uses the engine's own default on Codex, Claude and agy if the
script has none (opencode and zcode require a model and refuse the call before
it spawns when neither the rule nor `defaults` gives one). The
requested canonical effort carries over and is resolved under the
destination's effort policy. If an opencode call requests a raw variant as
its effort and a rule moves the call to another engine, which takes only
canonical levels, the worker runs at its model's default
(see [Unsupported options](#unsupported-options)). A named target keeps its place in the fallback search order.

Ensemble applies the rules to the first dispatch and to each reached
fallback entry. A session uses its label and phase at `session()` creation.
Once established, its worker keeps the engine and model for subsequent
turns. Stderr names the winning key for each remapped dispatch and reports
rules that matched no dispatch at the end of the run. Every matching rule
counts as matched, even when another rule wins the dispatch.
[Run records](run-records.md#run-record-schema) preserve the effective
rules and the requested and dispatched targets.

### Dispatch lookup

`lookupDispatch(options)` answers where `agent()` given the same options would
send its first dispatch under the active [dispatch remap](#dispatch-remap),
without starting a worker or counting a rule as matched.

```js
const doer = lookupDispatch({ target: "doer" });
const reviewer = lookupDispatch({ target: "reviewer" });
if (!reviewer.bound) {
  throw new Error("this workflow needs a reviewer target");
}
if (doer.family !== null && doer.family === reviewer.family) {
  log(`doer and reviewer both run on ${doer.family}`);
}
```

It answers `{ target, bound, engine, model, family }`:

| Field | Value |
|---|---|
| `target` | The name the options asked for, or `null` for a literal `engine` |
| `bound` | `false` for a `target` the machine does not bind; the other fields are then `null` |
| `engine` | The engine the call would run on |
| `model` | The model the first dispatch requests, or `null` when the selected engine uses its default |
| `family` | The [model family](#model-families) of `model`, whatever engine runs it; `null` where Ensemble cannot place the model, including where `model` is `null` |

For a literal call, `lookupDispatch({ engine: "claude" })` reports the
model a Claude request would dispatch to. A lookup for an unbound `target`
answers `bound: false`. Any other option the call would refuse before spawning — a
`target` beside an `engine` or `model`, a missing or unknown engine, an
opencode or zcode call with no model, a fallback entry naming an unbound target,
a schema that cannot compile, or
a `cwd` that is not an existing directory — throws the same error from the
lookup, judged on the whole fallback chain in force as well as the first
target. Omitting the options is the same as passing `{}`: it throws the
missing-engine error. An explicit `cwd` is checked relative to the run
working directory; the lookup creates no worktree.

### Script defaults

```js
export const defaults = {
  codex: { model: "gpt-6.1-sol", effort: "low" },
  claude: { model: "opus", fallback: [{ engine: "codex", model: "gpt-6.1-sol" }] },
};
```

The optional second export sets per-engine `model`, `effort`, and `fallback`
values that every `agent()` call and `session()` on that engine inherits;
options given at the call win. A chain in one engine's block may name targets on another engine.

### `parallel()` and `pipeline()`

`parallel(thunks)` runs every thunk concurrently and returns all the results
in order. `pipeline(items, ...stages)` runs each item through each stage —
`stage(previous, originalItem, index)` — with no barrier between stages, so a
fast item moves on without waiting for slow ones.

A failed worker is already its call's `null`. A thunk or stage that throws for
any other reason also becomes `null` in the results, and is logged. Check
fan-in results for `null`.

Pre-spawn validation errors and dispatch refusals propagate instead. These
include errors in how the script was written: a rejected `agent()` option, a
malformed schema, an unresolvable `workflow()` reference or non-JSON `workflow()`
arguments, a nesting violation, and a child workflow's load-time error (when
several of a call's options fail the option check, one error names them all).
They also include environmental dispatch refusals met before the call has had
a worker, such as `ResourcePreflightRefusedError`,
`WorktreePlacementRejectedError`, or an engine substrate refusal; see
[Failures](#failures).

Validation is per call. An invalid `agent()` option in `parallel()` can be
rejected after siblings have already started. If the error is uncaught, the
run fails and cuts those siblings short; their spend and side effects are
not undone.

A worktree that could not be made for an `isolation: "worktree"` call
(`WorktreeCreationError`) propagates too, whatever stopped it: a failing
checkout hook, a repository with no commit, a full disk.

A budget refusal (`BudgetExceededError`) also propagates when a dispatch or
session turn is not admitted. If uncaught, it fails the run; the manifest and
completion sentinel record the refusal as the run's error. The message names
the refused call, spend, ceiling and remaining amount (zero when exhausted).
A refused session turn also names its turn number, label when set, and
explicit phase or the run’s current phase when available.
When a fallback engine's budget refuses re-admission, the error also names every earlier
refused target, its classification rule and a bounded diagnostic. These
accounts reach the partial envelope and stderr, so the budget refusal stays
legible beside the failures that advanced the chain.

The run's own ending — an interrupt, the whole-run timeout, the launcher
closing the run under a leg still in flight — propagates through a leg that
rejects with it. An `agent()` call or session turn the ending cuts short,
whether queued or running, rejects with the ending, and so does any `agent()`
call or session turn made after the run began ending. `parallel()` and
`pipeline()` rethrow that rejection as a bare `await` would, rather than
collapsing it to `null`, so a body awaiting the combinator does not resume
past it to run further code (commit, push, write a results file).

The combinator rejects only through such a leg. One whose legs had all
resolved before the ending, or whose legs catch the ending themselves or do
no `agent()`, session or `hold()` work, resolves as usual and the body
resumes. A `hold()` raised after the run began ending is refused with
`HoldRejectedError`, which propagates through a combinator as the other
pre-spawn errors do. Only a worker's own failure is a value.

To tell a failed call from one that legitimately answered `null`, pass
`identity: true`. The call then resolves `{ label, phase, output, failure, answeredBy }`.
`phase` is the call's explicit phase, or the run's current `phase()` title
when the call enters the queue; it is `null` when neither was set.
`failure` is `null` exactly when the worker completed — so
`output: null` with `failure: null` is a genuine answer — and a `{ kind, message }`
account when it failed. `kind` is the recorded failure class, such as
`TurnTimeoutError` or `empty-output`; `message` is its account without a
class prefix. Inside `parallel()` and `pipeline()`, an identified
call that collapses resolves this shape too, never a bare `null`.

The envelope also carries `answeredBy`: `{ engine, model, family }` for the
target that answered — the chain entry, after a fallback step — or `null`
when the worker failed. `model` is the model the engine reported serving,
else the one the call asked for, else `null`; `family` is the
[model family](#model-families) of the model asked for and the model served.

### Model families

A model family is the group a model belongs to by the name it commonly goes
by. It belongs to the model, never to the engine: a Claude model is in the
`claude` family whether Claude Code, agy, opencode, zcode or a gateway behind
Codex runs it. The dispatch lookup, an identified call's `answeredBy` and the run's
[single-family notice](configuration.md#single_family_notice) all report the
same family.

Ensemble takes the last `/`-separated segment of the model name, ignores
case and discards any tag starting with `:`. It tries the bare name first,
then tries again after removing a single dotted vendor prefix, such as
`anthropic.` in `anthropic.claude-sonnet-5-5`. A listed name matches on its
own or before a hyphen. Qwen and Llama match by prefix, GLM also accepts
version digits immediately after `glm` (as in `glm4:9b`), and Claude names
and aliases also accept a bracketed context suffix such as `[1m]`.

| Family | Recognised names |
|---|---|
| `claude` | `claude`, and Claude Code's aliases `opus`, `sonnet`, `haiku` and `fable` |
| `gpt` | `gpt`, `chatgpt`, `codex`, and OpenAI's `o1` to `o9` series |
| `gemini` | `gemini` |
| `glm` | `glm` |
| `kimi` | `kimi` |
| `qwen` | `qwen` |
| `deepseek` | `deepseek` |
| `grok` | `grok` |
| `llama` | `llama` |
| `mistral` | `mistral`, `mixtral`, `codestral`, `devstral`, `magistral`, `ministral` |
| `minimax` | `minimax` |

The machine can assign a model its family in
[`model_families`](configuration.md#model_families), and an opencode entry's
own [`family`](configuration.md#opencode_models) outranks that; an assignment
can name any family, including one not in this table. A model neither places
has the family `null`: unknown.

The model judged is the one the call asked for and, once a worker has served
it, the model the engine reported serving. A call that names no model is
judged by the model its engine's default resolved to, which Ensemble learns
only when a worker reports it, so the dispatch lookup answers `null` for
such a call.

### `workflow()` and saved workflows

`workflow(nameOrRef, args)` runs another workflow inline and returns its
result. `nameOrRef` is a workflow name or `{ scriptPath }`:

- A name is looked up first in the project registry,
  `.claude/ensemble/workflows/` under the run's working directory, then in the
  user registry, `${XDG_DATA_HOME:-~/.local/share}/ensemble/workflows/`.
  Lookup reads each file's `meta.name`, so filenames are only storage.
- `{ scriptPath }` resolves like the script path on the command line:
  relative to the run's working directory unless absolute.

A literal `workflow("name")` is checked against the saved registries when the
script loads, including calls in branches and callbacks. A missing name
reports the script's line and column before the body can dispatch a worker.
Names computed at runtime and `{ scriptPath }` references are resolved when
their calls execute. A call through a local binding named `workflow`, such as
a nested function parameter or a block-local variable, is an ordinary
JavaScript call.

The child shares the parent's runtime: the same concurrency caps, budgets,
worktrees, and run record. Nesting is one level only; calling `workflow()`
inside a child throws. Both registries start empty; saved workflows in the
project registry are ordinary source files you can commit. `ensemble
workflows` lists them.

### `phase()`, `log()`, and `tally()`

`phase(title)` and `log(message)` write to the run log on stderr; `phase()`
also sets the current run phase. Each agent or session turn captures it when
it queues, for both the live status file and the archived agent record, unless
the agent/session has an explicit `phase` option.

`tally(name, value)` records a named number in the run record's manifest,
beside the usage totals — how many findings a check accepted, or how many fix
rounds ran: `await tally("fix rounds", 3)`. Ensemble cannot know which worker
checked which, but the script can, and a tally is how it records that. Values
must be finite numbers; recording a name again replaces its value; a blank
name or a non-finite value throws. A rejected value includes its type; strings
are quoted so `"3"` cannot be mistaken for the number `3`.

### `budget`, `worktrees`, and `args`

`budget.spent(engine)` and `budget.remaining(engine)` report per-engine token
spend; `remaining` is `Infinity` with no ceiling. Spend, and so a `--budget`
ceiling, counts every token class an engine reports, cached input included:

- **Codex** counts the app-server's own `totalTokens` for each usage update:
  input, which includes cached input, plus output, which includes reasoning.
- **Claude** counts uncached input, cache reads, cache writes and output,
  summed over the turn's API calls. Cache reads usually dominate: every call
  re-reads Claude Code's system prompt and tool definitions, so even a
  one-line answer from a fresh worker spends tens of thousands of budget
  tokens.
- **opencode** counts input, cache reads and writes, output and reasoning,
  summed over the worker's steps, each of which is a call to the provider
  charged for its own input, plus any total a step reports without a
  breakdown. The calls of a worker's own subagents, and of theirs, are added
  when its attempt ends, one stopped at its deadline or by the run's ending
  included; until then a
  worker that delegates has spent more than `spent()` shows. Where some of
  them could not be read, the attempt's
  [`subagent_sessions`](run-records.md#agent-records) says
  so. An independent session a worker opens on opencode 2, one that is no
  subagent of its own, is not counted. To keep subagents out of a budget
  altogether, [strip `agents`](#permissions-and-strip).
- **agy** uses the `totalTokens` reported in each turn's
  `session/prompt` reply.
- **zcode** counts the run's own `totalTokens`: input, which includes cached
  input, plus output, which includes reasoning. Each model request's usage
  is counted as the request completes. Where the run's closing result reports
  more than those requests sum to, the attempt's total is the closing result's;
  otherwise the sum stands.

Set a Claude ceiling with that in mind. The run record's
[token usage](run-records.md#token-usage-and-cost) shows each class
separately. opencode spend is read from
the session export when one can be read, and otherwise from token-bearing step
events in the output stream. Either way, input, cached input, output and
reasoning are each summed over every step of the turn. A
stream with no usable token data records no spend.

`worktrees` lists the finished worktrees from `isolation: "worktree"` calls on
any engine. Each entry has the worktree's `path`, `branch`, and `baseCommit`,
and a `state` saying where its work is:

| `state` | Meaning |
|---|---|
| `"unchanged"` | No commit and no uncommitted file; the worktree and its branch were removed |
| `"uncommitted"` | The work is only in the worktree's files (staged, unstaged, or untracked); the branch still points at `baseCommit` |
| `"committed"` | `tipCommit` holds all of the work |
| `"committed-and-uncommitted"` | `tipCommit` holds commits, and the worktree also has uncommitted files |
| `"unknown"` | Nothing is claimed about the worktree's contents. Either clean-up failed after the worker, and the worktree is kept; or the worktree could not be made, and part of it is left or a process a hook started may still write it back |

`tipCommit` is the commit the worktree ended on, or `null` when the state is
`"unknown"`. `branch` names the branch checked out at finalisation, or is
`null` for detached HEAD; use `tipCommit` to recover detached commits. On
failed inspection (`"unknown"`), the branch is the original dispatch branch
and its current contents are unestablished. Every turn of a held session
receives this final worktree block when the session closes. `changed` is `true` for every state except `"unchanged"`, and
`removed` is `true` only for `"unchanged"`.

Two more fields say whose work the worktree holds, each as
`{ agentId, label, engine, model, attempt }`:

- `madeBy` is the first attempt placed in the worktree. Its `attempt` is `null`
  where the call recorded none there, as for a worktree that could not be made.
- `answeredBy` is the attempt in this worktree that gave the call's answer, or
  `null` where none did.

A call that moves to a [fallback](#fallback-chains) works in a new worktree for
each target, and keeps every one that changed. The entry whose `answeredBy` is
not `null` holds the answer's work; the others hold what a refused target left.
After a retry in the same worktree, `answeredBy` is a later attempt than
`madeBy`. The turns of a held session share one worktree, whose `answeredBy` is
the latest turn that answered. `model` is the one the attempt was dispatched on,
or the one it reported where the call named none, or `null`; `agentId` is the
agent record's `id`, which each turn of a session has of its own.

`args` is the array of positional string arguments from the command line, or
the parsed value of `--json-args` (a JSON `null` arrives as an empty array).

## `agent()` options

`engine` is required — `"codex"`, `"claude"`, `"opencode"`, `"agy"`, or `"zcode"` — unless
`target` names a binding instead. A call with neither, or with an unknown
engine, throws before any worker spawns.

| Option | Description |
|---|---|
| `engine` | Engine to run on |
| `target` | A named target the machine configuration binds, in place of `engine` and `model` (see [Named targets](#named-targets)) |
| `model` | Model to run (see per-engine notes below) |
| `effort` | Reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`, or on opencode a variant the model declares. One the engine or model does not take is [dropped](#unsupported-options) |
| `schema` | JSON Schema the answer must satisfy |
| `fallback` | Ordered chain of `{ engine, model, effort? }` or `{ target, effort? }` targets, or `false` to disable fallback (see [Fallback chains](#fallback-chains)) |
| `cwd` | Worker working directory; must exist. Defaults to the run's working directory |
| `isolation` | `"worktree"` to run in a fresh git worktree (see [Worktree isolation](#worktree-isolation)) |
| `timeoutMs` | Per-attempt deadline, a positive integer up to 2147483647. Unbounded when omitted |
| `maxAttempts` | Attempt bound, a positive integer. Default 3 |
| `strip` | Capabilities to remove from the worker: `"skills"`, `"agents"` (see [Permissions](#permissions-and-strip)) |
| `lean` | `true` to start the worker without the operator's interactive context (see [Lean workers](#lean-workers)) |
| `identity` | `true` to resolve `{ label, phase, output, failure, answeredBy }` (see [`parallel()`](#parallel-and-pipeline)) |
| `label`, `phase` | Bookkeeping shown in progress output and the run record. An omitted `phase` takes the current `phase()` title when queued, or `null` if unset |

An unrecognised option, or an invalid value for `target`, `effort`, `isolation`,
`timeoutMs`, `maxAttempts`, `identity`, `strip`, or `lean`, throws before the
worker spawns. `model`, `label`, and `phase` pass through unchecked. A `timeoutMs`
above the maximum is rejected rather than silently shortened. A valid option
that the call's engine does not support stops nothing: see
[Unsupported options](#unsupported-options).

Schemas are JSON Schema draft-07 (the default when `$schema` is omitted) or
draft 2020-12 (declare `"$schema": "https://json-schema.org/draft/2020-12/schema"`).
Any other dialect is rejected before a worker spawns. A schema object that
refers to itself is refused with the cycle's location; recursive `$ref`
schemas that compile are accepted. Malformed schema keywords are refused before
dispatch with their JSON Pointer location and a correction: an invalid `type`
lists the accepted type names, and invalid `properties` asks for a JSON object.

### Per-engine behaviour

| | Codex | Claude | opencode | agy | zcode |
|---|---|---|---|---|---|
| `model` | Optional; without one the engine's default is used and noted on stderr | Optional; without one a warning is printed on stderr | **Required**: a key or route declared in [`opencode_models`](configuration.md#opencode_models) | Optional: a base name agy lists (`gemini-4-hydrogen`, not `gemini-4-hydrogen-low`); without one, agy's own default | **Required**: a provider and one of its models as `zcode models` lists them, spelt `provider/model` (see [zcode](#zcode)) |
| `effort` | Resolved per model before thread creation | Resolved before session creation (`none` and `minimal` become `low`) | Canonical level resolved per model, or a declared raw `variant` | Resolved per model against the levels agy lists for it, then set as the session's thought level | Resolved per model against the reasoning levels zcode lists for it |
| `schema` | Enforced by the Codex backend and checked again by Ensemble | Sent in the prompt and checked by Ensemble | Sent in the prompt and checked by Ensemble | Sent in the prompt and checked by Ensemble | Sent in the prompt and checked by Ensemble |
| `timeoutMs` | Ends the turn | Ends the wait for the session | Kills the subprocess | Cancels the turn, including any background follow-up. Ensemble stops the worker unless agy confirms within ten seconds with a prompt reply or, after the original reply, a failed update for the last outstanding background command | Kills the subprocess |
| `strip` | Enforced through Codex's per-thread configuration | Enforced through permission deny rules | Enforced through permission deny rules | Enforced through a custom agent and agy's skill exclusions, confirmed before the worker spawns | Enforced by withholding zcode's tools for the run |
| `lean` | [Not supported](#unsupported-options) | Custom context disabled with safe mode at dispatch | Isolated configuration with provider settings and permissions | [Not supported](#unsupported-options) | [Not supported](#unsupported-options) |
| `fallback` entry | Yes | Yes | Yes | Yes | Yes |
| `session()` | Yes | Yes | Yes | Yes | Yes |

Effort resolves for each dispatch target, including a fallback entry and a
held session's first turn. Capability discovery passes the engine's resource
preflight before it may start a substrate; a denial is an availability
refusal, so a remaining fallback entry can run without starting that engine.
The order is `none < minimal < low < medium < high < xhigh < max`; `ultra` is refused even when an engine advertises it.
Machine ceilings and floors apply before selection of the nearest served
level inside those bounds; equal-distance ties choose the lower level. No
served level inside the bounds means a pre-spawn refusal naming the model,
bound keys and machine file. [Machine effort policy](configuration.md#effort)
describes the settings and source precedence. A level or variant the model
does not take is [dropped](#unsupported-options), and so is one its provider
explicitly refuses: that attempt is recorded as `effort-rejected`, with no
claim that the rejected level was served, and spends none of the bound.

The run record shows what each engine actually served: `resolved_model` and
`resolved_effort` come from the engine's own report — Codex's answer when the
thread starts, Claude Code's transcript — and are `null` when it reports none.
opencode reports no served model or effort, so its `resolved_model` is the
configured `provider_model` and its `resolved_effort` is `null`. An attempt the
run's ending cut short before opencode named its session has a `resolved_model`
of `null` as well. agy reports the model and thought level its session is set
to; a model with a single level offers no level setting, and its
`resolved_effort` is that level where the model's name spells it
(`gpt-oss-120b-medium`) and `null` otherwise. zcode names the provider and
model each model request went to, recorded as `provider/model`, and its
`resolved_effort` is the level a request reports as effective, `null` while
every request reports it as `unknown`.

A Codex worker gets Ensemble's standing instructions apart from its task, as
developer instructions (`thread/start`'s `developerInstructions`), once for its
thread, so a held session's later turns and its retries on that thread do not
repeat them. They are [the ones a Claude worker gets](#claude-opening-delivery).
Any `developer_instructions` that Codex's own configuration sets for the
worker's directory, the project's included where Codex trusts it, come first and
still hold. Ensemble reads them from Codex (`config/read`) before it opens the
thread, and a configuration Codex cannot read fails the attempt.

Ensemble sends Codex a copy of the schema as `turn/start.outputSchema`.
In that copy, Ensemble adds every key from `properties` to `required`,
including in nested objects. Ensemble validates the reply against the
authored schema.

Use `type: "object"` at the root and set `additionalProperties: false`
on every object, including objects inside arrays. To represent a missing
value, use a nullable property such as `type: ["string", "null"]` and
return `null` for that property. Runs through Codex CLI 0.170.0 with
OpenAI Structured Outputs accepted this shape. They rejected a root array,
a root `anyOf`, omission of `additionalProperties: false` at the root or
in a nested object, and `allOf` and `oneOf` inside a property. The app-server
protocol schema describes `outputSchema` as a per-turn constraint. For the
provider's schema rules, see [OpenAI's Structured Outputs guide](https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas).

A backend schema rejection ends the call before generation. `agent()`
returns `null` after one thread start, without retrying or advancing a
fallback chain. The error names `claude`, `opencode`, `agy` and `zcode`
as engines that check the full JSON Schema themselves.

On Claude, opencode, agy and zcode, the worker is asked for a conforming JSON value and
may surround it with prose or a Markdown fence. A candidate value is the whole
reply, any balanced `{…}` or `[…]` region in it, or a line holding nothing but
one JSON scalar (`null`, `false`, `0`, `""`, fenced or not); a scalar
mentioned mid-sentence is prose. When a reply offers more than one candidate,
the last one that validates is the answer.

### Unsupported options

Not every engine supports every option. `ensemble --help` prints this table
for the version you have:

| | Codex | Claude | opencode | agy | zcode |
|---|---|---|---|---|---|
| `strip skills` | Yes | Yes | Yes | Yes | Yes |
| `strip agents` | Yes | Yes | Yes | Yes | Yes |
| `lean` | No | Yes | Yes | No | No |
| `effort variants` | No | No | Yes | No | No |
| `compaction.atTokens` | Yes | Yes | Yes | No | No |
| `compaction.prompt` | Yes | Yes | Yes | No | No |
| `compact()` | Yes | Yes | Yes | Yes | Yes |
| `compact(focus)` | No | Yes | Yes | Yes | Yes |

Effort variants are a model's own effort names, beside Ensemble's canonical
levels. The last four are asked of a held session: see
[compaction](#multi-turn-sessions).

Asking for something the engine does not support never stops the run. The
worker runs without it, and Ensemble says so in two places, so that you or the
agent that launched the run can decide whether to let it finish:

- a line on stderr as the worker is dispatched, such as
  `[unsupported] agent 3 (scan) on codex runs without the lean start it asked
  for: <reason>`;
- the agent record's
  [`unhonoured_options`](run-records.md#agent-records), which names the
  option, the target it was asked of and the reason.

An opencode worker asked to start lean must always exclude the project's
provider settings. If the isolated configuration still loads extra context,
Ensemble warns and records the unmet request. If the configuration cannot
be prepared or cannot reach the model, the target refuses the dispatch
(see [Lean workers](#lean-workers)).

Otherwise the same holds where support turns out to be missing only at dispatch or after it:

- a `strip` or `lean` the engine normally honours, but that Ensemble finds
  does not hold on this machine, because of an operator's own configuration
  for instance. Of two strips, only the one that does not hold is dropped;
- an `effort` the target's model does not take: a canonical level on a model
  that names none, a variant the model does not declare, a variant on an
  engine that takes only canonical levels, or a level the engine or the
  provider refuses. The worker runs at its model's default;
- a `compaction` setting or a focus the engine normally takes, but that the
  session's worker turns out not to apply.

These are found before a worker is given the task, with three exceptions. A
compaction setting or focus is given up as the worker is found not to apply
it, and the turn goes on. A provider can refuse a level, and an agy `skills`
strip can stop holding, as the worker runs: each of those fails the attempt,
and the next one, on a fresh worker, asks without the option; the failed
attempt spends none of `maxAttempts`.
A [held session](#multi-turn-sessions) whose worker has already answered a
turn cannot be given a fresh one. A strip that stops holding there fails the
turn, except on opencode, where the turn goes on without it.

These are still refused before a worker spawns:

- a value that is wrong on every engine: an unknown option, an `effort` of
  `ultra`, a blank one or one that is not a string, a `strip` of an unknown
  capability, a `lean` that is not a boolean;
- a missing or unknown engine, a model the engine requires and was not given
  or does not have declared, and a fallback chain that is malformed or names
  an engine the run lacks;
- an effort the [machine's bounds](configuration.md#effort) rule out on the
  call's own target, since the bounds are the operator's limits.

### zcode

The `zcode` engine drives a ZCode that can be told one run's provider, model
and reasoning level (`--provider`, `--model`, `--reasoning-level`) and that
prints its model listing (`zcode models`). Upstream ZCode, as of 0.17.1,
does neither, so the engine needs a ZCode built with both. Before its first dispatch in a run,
Ensemble reads `zcode --help` and `zcode models`; a ZCode that cannot be run
or lacks either ability is refused before any worker spawns
(`ZCodeSubstrateRefusedError`), the error naming what it lacks. The refusal
is an availability failure, so a remaining fallback entry runs instead.

- `model` names a provider and one of its models as `zcode models` lists
  them, spelt `provider/model` and split at the first `/`:
  `gateway/claude-opus-5-5[1m]`, `nanogpt/z-ai/glm-5.3-flash`. zcode, not
  Ensemble, refuses a name it does not list; a model naming no provider is
  refused before the worker spawns. Ensemble keeps no list of zcode models.
- `effort` clamps to the levels zcode lists for the model, keeping only
  canonical levels (a gateway's `ultra` is left out). The listing outranks
  Ensemble's built-in table, whose rows describe what other routes serve
  (Codex serves `none` on `gpt-6-luna`; the gateway, through zcode, does
  not); only a machine `levels` map for the `zcode:provider/model` key
  outranks the listing. A call with no
  `effort` runs at the model's highest canonical listed level, zcode's own
  choice for a model picked without one; a model listing only `disabled` and
  `enabled` runs at the last of those. Where the listing lacks the model,
  because its provider did not answer, the call is sent at `medium`; if the
  model does not serve that level, zcode refuses before any request, naming
  the levels it does, and the call runs at zcode's own choice among those
  without spending an attempt. A held worker given no `effort` keeps the level
  its first model request ran at.
- Each attempt is one headless run, `zcode --prompt=<text> --output-format
  stream-json`, in the worker's `cwd`. zcode takes a prompt only as that one
  command-line argument, which Linux bounds at 128 KiB. A message whose task
  would take it past that sends the task as a file instead (see
  [Long tasks](#long-tasks)). A call whose schema alone, with the worker
  preamble and room for a retry's correction (which repeats at most 2000
  characters of the failure's message), passes the bound is refused before
  the worker spawns (`AgentPromptRejectedError`), the error naming the limit
  and the schema's size. A held worker's later turns resume
  the ZCode session its first run created (`--resume`); if zcode no longer
  finds that session, the session is lost. A retry sends only the correction
  if an earlier attempt at that turn made a model request in the session it
  resumes, which zcode does only once it has stored the task. Otherwise it
  sends the task again, with the opening instructions where the session has
  none.
- A zcode run in which no model was asked for anything gives no answer. zcode
  ends one so, as finished, where a `UserPromptSubmit` hook of its
  configuration blocks the prompt; the attempt fails as
  `zcode-no-model-request`, with the hook's reason in its message, and is
  retried within the attempt bound.
- zcode closes every run it handles with a `result` line, so a run whose
  process ends without one — killed, or crashed — is a dead worker: an
  availability failure that advances a remaining fallback entry.
- zcode prints its listing and exits 1 when one provider's listing fails (a
  NanoGPT listing that timed out, say); that listing still serves, and serves
  the rest of the run: Ensemble reads the listing once per run, so a provider
  that did not answer costs that wait once. It is read again only to learn why
  zcode called a run's provider or model unknown, which corrects what the run
  knows of every provider's failures and leaves the levels as first read. That
  read is bounded by the attempt's remaining `timeoutMs` when set; when it
  cannot finish within the deadline, any failure already recorded in the run's
  listing stands. A
  provider listing failure from a server error (`HTTP 5xx` or `408`), rate
  limit (`HTTP 429`), timeout, failed request, or `HTTP 401` is classified as
  availability.
- A `zcode` or `opencode` command that cannot be started (its executable
  gone or not executable, or the system refusing the spawn), or an `opencode`
  whose `--version` fails, is refused as its substrate
  (`SubstrateRefusedError`): an availability failure that spends no attempt
  and advances a remaining fallback entry.
- zcode finds its settings, providers and sessions under `.zcode` in
  `ZCODE_DATA_BASE_DIR`, else the home directory; declare either in the
  [worker environment](configuration.md#worker_environment) to move them.

### Long tasks

agy and zcode bound the message a worker is sent: agy shows a worker at most
192,000 bytes of one message and cuts the rest without an error, and zcode
takes its prompt as one command-line argument, which Linux bounds at 128 KiB.
On both, a message whose task would take it past the bound carries the task
as a file instead:

- The task, exactly as the call gave it, is written to a file in a directory
  of the run's own under the launcher's temporary directory (`TMPDIR`, then
  `TMP`, `TEMP`, else `/tmp`), readable only by the user running Ensemble.
  Every worker runs as that user and can read it.
- The worker is sent the message it would otherwise get, with a short
  pointer to the file standing where the task would: the worker's
  instructions, the turn's schema contract and any notice of an earlier
  failure stay in the message.
- Each message is judged on its own. A retry or a later turn of a held
  session with a task too long to send points at the same file, which is
  named for its content; an in-session correction is short and never needs
  one. On agy, a message that points at a file is still checked against
  agy's own record for a cut (`agy-prompt-cut`).
- The attempt's `diagnostics.agy` or `diagnostics.zcode` names the file
  (`task_file`), and the agent record's `prompt` holds the whole task.
- The files are removed when the run ends. A run killed before its ending
  leaves its directory (`ensemble-tasks-*`) for the system's temporary-file
  clean-up.
- What is still refused before any worker spawns is a call whose schema is
  too long to send even with the task in a file. That judgement counts the
  pointer with a path as long as the file's will be, which follows from the
  launcher's temporary directory, so a longer `TMPDIR` leaves a little less
  room for the schema.

opencode workers take the task on standard input, which bounds neither its
length nor how it begins. Codex and Claude workers are sent the task as given.

### Permissions and `strip`

Every worker runs unrestricted: it can read and write anywhere the user
running Ensemble can, and can reach the network. Codex workers are given this
full-access mode explicitly on every turn, and Ensemble does not turn off
Codex's backend web search; Claude, opencode, agy and zcode workers run
without any containment from Ensemble. zcode runs a headless prompt in its
own `yolo` permission mode, which approves every tool call.

Ensemble starts opencode with `--auto`, approving permissions that opencode
would otherwise ask about, including shell access outside the worker's cwd.
On opencode 2 every command but `opencode --version` also carries
`--standalone`: the worker gets a private server in its own environment, and
neither uses the background service you may have running nor starts one.
Explicit denies in the operator's opencode configuration still apply.

agy asks its client to approve every tool call, and Ensemble grants each one,
once where agy offers that, so no turn waits on an approval nobody will give.

`strip` is the one opt-in restriction. It removes a named tool-surface
capability — `"skills"` (skill loading: the skill tool on Claude, opencode and
zcode; the skill listing on Codex and agy, plus `$name` loading on Codex) or
`"agents"` (subagent and agent-messaging tools) — and nothing else: stripping
`agents` does not stop a worker running processes from a shell. A run-wide
`--strip` and a call's own `strip` combine; a call can add strips but never
lift a run-wide one.

- **Codex** applies both through a per-thread configuration overlay when the
  thread starts. For `agents`, the overlay sets `agents.enabled` to `false`
  and turns off the `multi_agent_v2` feature, which would otherwise override
  that setting when the operator's configuration enables it. Codex then
  withholds the tools that spawn, message and manage agents, and
  `list_agent_models`, which only lists the models a spawned agent can use.
  Every other tool stays. An administrator's managed Codex configuration
  (`requirements.toml` or `managed_config.toml`) can outrank the overlay, so
  before the thread is given the task Ensemble reads back from Codex whether
  either setting still leaves it the agent tools, and gives the task to a
  worker without the strip where
  one does. For `skills`, Ensemble first discovers the installed skills,
  sampling up to ten times one second apart until the set stops changing, and
  then disables bundled skills and denies each discovered skill by name. The
  first stripped worker in a working directory pays that wait. Each later
  stripped worker there lists the skills again as it starts, so a skill added
  during the run is denied too. Where its listing shows a new skill, it waits
  and samples again, to the same limits. If discovery errors or never
  settles, the attempt fails before the worker is given its task rather than
  run unstripped. Codex has no skill tool: the strip removes the skill
  listing from the worker's context and stops a `$name` mention loading a
  skill, and the worker keeps every tool. Codex does not report which skills
  a thread has, so a `skills` strip is set and not read back.
- **Claude** applies deny rules through the per-dispatch settings file, and
  derives them from the tools the served Claude Code actually offers. Before
  the first stripped worker in a working directory dispatches, Ensemble
  starts a probe session through the same route as a worker. That session's
  model provider is a local stand-in that answers every request with an
  error, so no model is called. Ensemble reads the session's tools from the
  requests it sends. `agents` denies `Agent`, `Task`, `ListAgents`,
  `SendMessage` and `Workflow` (whose scripts can spawn agents), and
  `advisor`, a tool the model provider runs by handing the conversation to
  another model; `skills` denies `Skill`. Either strip also denies every
  built-in tool that Ensemble has not classified, so a new agent tool is
  denied as soon as a Claude Code release adds it. MCP tools from the
  operator's configuration are left in place. Deny rules do not reach
  `advisor`, so the settings file's `env` block also sets
  `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`, over any value the machine declares
  for workers. A second probe under the derived settings must show none of
  the denied tools, no unclassified tool, and every unrelated one. If either
  surface cannot be read or the confirmation fails, the worker runs
  [without the strip](#unsupported-options). A probe substrate that cannot start or answer within
  the 90-second preparation deadline is recorded as an availability failure:
  a remaining fallback target is tried, otherwise the refusal propagates.
  Opening delivery and polling share that deadline. Each cleanup phase has
  a separate reclamation deadline (30 seconds by default), plus the
  command's cancellation grace. Unconfirmed probe-session cleanup is
  [reported with the session name](configuration.md#worker_environment).
  A provider-side tool that remains available under its removal settings
  also means the worker runs without the strip. The result is reused for the rest of the run, for
  each working directory,
  model and strip, until a worker reports serving a different Claude Code
  version. Unstripped workers are never probed.
  A `skills` strip denies the `Skill` tool, and a stripped worker's opening
  task always arrives inside boundary tags, so a leading `/skill` line in it
  does not expand. Follow-up slash-command expansion is not covered: a
  follow-up whose text begins with a `/skill` line can still load that skill
  through Claude Code's native command handling. Avoid forwarding such text
  verbatim when skill loading is unwanted.
  The agent record's enforcement detail names the deny rules and `env`
  variables, the Claude Code version that was probed, and which tools were
  denied or left in place. For `skills`, it also states this follow-up boundary.
- **opencode** denies `skill` for `skills`. For `agents`, it denies `task`
  on opencode 1; on opencode 2 it denies `subagent`, the
  `opencode_session_create`, `opencode_session_prompt` and
  `opencode_session_interrupt` tools that drive other sessions, and the
  `automation_create`, `automation_update` and `automation_resume` tools that
  schedule prompts.
  At the opencode target's dispatch, Ensemble checks every agent's resolved
  permission rules before launching the worker, and drops the strip if a
  rule overrides a deny. opencode 1 resolves them before its external plugins
  load, so there an active external plugin also has the strip dropped.
- **agy** loads a stripped worker's restrictions from a private directory
  in the system's temporary directory, passed with `--add-dir` and removed
  when the run ends.
  - An `agents` strip runs the worker as a custom agent (`--agent`) whose
    built-in tools are `read_file`, `write_file`, `edit_file`,
    `run_command`, `manage_task`, `schedule`, `update_steps`, `search_web`
    and `ask_question`. That leaves out every tool that starts or messages
    a subagent, `browser_subagent` included. The worker keeps the
    operator's rules, skills and MCP servers. It loses the skills agy itself ships and the parts of agy's
    own prompt about subagents and slash commands.
  - A `skills` strip excludes every skill agy lists, by directory name, in
    a `skills.json`. agy has no skill tool: it lists skills for the model
    to read, so a stripped worker is told of none, and could still read a
    `SKILL.md` it came upon. agy's exclusions do not reach skills in
    `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills` or a plugin. If
    agy still lists one, the worker runs without the strip, and the warning
    names the skill.

  Before the first such worker in a directory starts, Ensemble opens up to
  three short agy sessions whose model provider is a stand-in on this
  machine, reads the tools and skills agy would have sent a model, and
  drops the strip if one it should have removed is there. No model is
  called. Later calls in that directory with the same strips share the
  restrictions. If agy cannot start or is signed out, that is an
  availability failure and a remaining fallback entry is tried. Every
  stripped worker is checked as it opens, and is stopped before its prompt
  if agy did not load the restrictions; a worker without them takes the task.

  agy reads its skills afresh at the start of every turn, so a `skills`
  strip is confirmed again in the same way each time: for a message, for
  agy's automatic follow-up to a background command or timer, and for a
  subagent's turn. The private directory carries an agy hook that holds the
  turn, before agy calls its model, until Ensemble has looked. This adds
  about a second to a turn. If a skill has been added, Ensemble excludes it
  and agy starts the turn again without it. Where agy does not start it
  again by itself, Ensemble sends a blank message, which the transcript
  shows; the task is not sent twice. A strip is dropped where agy does not
  run the hook or does not heed it, which is tried before the first worker
  starts. agy lets a turn go ahead when its hook does not run, so Ensemble
  also checks before it takes an answer: agy's own record of the
  conversation, and of each subagent, `swarm` worker or workflow agent it
  started, must show no model call the hook did not ask about.

  A strip that cannot be arranged before the worker is sent its prompt
  is dropped. One found not to hold after that fails the attempt. Except where
  the kinds below say otherwise, the attempt is
  retried within the attempt bound like any other, and the call resolves
  `null` when the attempts are spent. The worker's text is kept on the
  attempt's record and is never the answer:

  - `agy-strip-refused` (`agy.strip-refused`, unclassified): as a turn
    started, agy still offered what the strip removes, such as a skill added
    while the worker ran that agy cannot hide. The turn was stopped, and the
    message names what was offered. The next attempt goes to a fresh worker
    without the `skills` strip, and this one spends none of the bound. A held
    session's later turn is retried with the strip still in force.
  - `agy-strip-unread` (`agy.strip-unread`, availability): the check could
    not be completed as a turn started, because agy's skills could not be
    read, agy did not load the restrictions or a skill could not be written
    to `skills.json`. The turn was stopped. The call moves to its next chain
    entry where one remains.
  - `agy-strip-unchecked` (`agy.strip-unchecked`, unclassified): the worker
    answered, but agy's record shows a turn that ran without the check,
    cannot be read, or does not yet show the answer's model call. Ensemble
    waits a second for agy to write it.

  A turn that ran without the check stays in the conversation, so a held
  session cannot be answered after one. Ensemble stops its worker. Where that
  turn belonged to the session's first message, the next attempt or message
  opens another worker. Any later one loses the session (see
  [Multi-turn sessions](#multi-turn-sessions)). A turn that gave no answer,
  such as one that met a reached quota, fails for its own reason.

  The worker sees the private directory as a second workspace, whose top
  level is read-only. Its shell can still run `agy` itself.
- **zcode** withholds whole tools for the run with `--disallowed-tools`: a
  `skills` strip withholds the `Skill` tool, an `agents` strip the `Agent`
  subagent tool and the `CreateWorkflow` dynamic-workflow tool. A withheld
  tool is not offered to the model; on zcode 0.17.1 a run's offered tool
  count fell from 47 to 45 with `Skill` and `Agent` withheld. A stripped
  worker's shell can still run `zcode` itself. The worker runs without the
  strip if the installed ZCode does not advertise
  `--disallowed-tools` in its help.

Each agent record lists the requested strips and how each was enforced. One
that was not is in `unhonoured_options`, with the reason.

### Lean workers

`lean: true` on a call or session, or `--lean` for the whole run, starts a
worker without the operator's user-level rules and instructions, installed
skill listing, and configured MCP tools. It keeps filesystem and network
reach and the engine's built-in tool surface. Lean is opt-in: workers that
need the operator's conventions keep them unless explicitly started lean. A
call cannot lift a run-wide `--lean` by setting `lean: false`.

- **Claude** uses `claude --bg --safe-mode`. Safe mode disables custom
  instructions (project `CLAUDE.md` included), installed skills and plugins,
  hooks and configured MCP servers. Claude's built-in tools and skills,
  authentication, permissions and Ensemble's per-dispatch settings remain
  enabled. This route is measured on Claude Code 2.1.322. Capability strips
  prepare against the same context mode as their worker.
- **opencode** uses an isolated configuration with the resolved permissions,
  your own provider settings, the original data home and built-in tools.
  Providers and models defined in the project's own opencode configuration are
  left out, so a checkout cannot send your credentials to an address it chose.
  This holds on retries, later turns and compactions. The project's
  permissions, and its limits on which providers may be used, still apply.
  It loads none of your external plugins and skips discovery of project
  configuration and instructions. At the opencode target's dispatch, Ensemble checks
  that the registered model is still listed and that the isolated
  configuration loads no instructions, skills or MCP servers. A provider
  supplied only by an external plugin may be unavailable to a lean worker.
  If managed settings add context back, the worker keeps its isolated
  configuration and Ensemble [warns](#unsupported-options). If Ensemble cannot
  prepare that configuration or confirm the model is listed, it reports why
  and tries the next fallback. With no fallback and no worker yet started,
  the call throws `SubstrateRefusedError`. Once a worker has run, the usual
  attempt bound applies. An explicit ordinary launch still reads the project
  configuration.
  A refusal saying the isolated configuration cannot reach the registered
  model means that opencode listed
  its models there and yours was not among them: only the project's
  configuration or an external plugin supplies its provider, definition or
  credential, or no opencode worker can reach it, because the provider no
  longer offers it, has no credential or is turned off, or because opencode
  could not read the configuration file that defines it.
  opencode 1 stops at a configuration file it cannot parse. opencode 2 carries
  on without it, and without any provider in it, and says so only in its log.
  Ensemble reads that log where opencode 2 lacks a worker's model, so on both
  releases the refusal of a lean start, or the failed attempt of any other
  worker, names the file. Correct the file. It is named whether or not it is the
  one that defines the model, so where only the project's configuration supplies
  the model, a lean start still cannot be arranged once the file is mended. A failed
  attempt on an ordinary worker moves the call to its next fallback entry
  (`opencode.configuration-error`).
  Where the command that shows opencode 2's log fails, the refusal or failed
  attempt instead says that whether opencode passed over a file is not known,
  and names the command and how it ended.
  When a configuration command fails, the lean refusal or strip warning
  names the command and its exit code, signal or deadline. A worker running
  without its strip can meet the same fault. If the command was the log
  lookup, the refusal still concerns the missing model.
  Where the command's standard error begins with an opening known to
  hold nothing from your configuration, such as the file that is not valid
  JSON, Ensemble shows that opening and omits any text after it.
  Any other text there is withheld whole, since opencode can print a
  configuration, keys included. Ensemble then says so and names the
  directory to run the command in where that would meet the same configuration.
  The commands a lean worker runs see the `XDG_CONFIG_HOME` an ordinary
  worker's would, so `git`, `gh` and the like find your settings and sign-ins.
  A lean worker reaches its provider with the credential an ordinary worker
  would use: a key in your opencode configuration, one kept by
  `opencode auth login`, or one the provider finds in your environment or home
  directory, such as an AWS profile or Google application credentials. A
  credential that only the project's opencode configuration or an external
  plugin supplies does not reach it. A recognised credential refusal is recorded
  as `authentication-failure` with advice to drop `lean`. Every other failed
  lean run, one stopped at its deadline included, keeps its kind and ends with
  the same advice, since a provider can word a missing credential in any way
  and opencode retries some refusals until the deadline. A failed tool, a
  refused variant, a [whitespace stream](#whitespace-streams), and an answer
  that is empty or fails its schema carry none.
  opencode 1.19 masks keys in the configuration it prints, so Ensemble reads
  yours from an `opencode serve` it starts for the purpose on 127.0.0.1,
  behind a password made for that one read, and ends straight after. A lean
  start cannot be arranged if that read fails, or if a key in it is still
  masked.
  On both releases the provider settings, keys included, reach the worker's
  private profile through a file that has no name on disk: only your user can
  read it, while Ensemble has it open, and it is gone once Ensemble ends,
  even by SIGKILL. That needs Linux's `/proc`. Without it, a lean start
  cannot be arranged where your opencode configuration has provider settings (on
  opencode 2, `identities` too), and works where it has none.
  Ensemble removes the private profile when the worker ends. A later opencode
  dispatch also removes profiles in the same temporary directory whose
  recorded launcher can be proved gone.
- **Codex**, **agy** and **zcode** cannot start a worker lean. One asked to
  starts as usual, as the initial target and as a fallback entry alike, and
  Ensemble [says so](#unsupported-options).

Each agent record carries `lean` naming the route the dispatching engine
used, `unsupported` where the worker did not start lean, or `null` when no
lean start was requested.

### Worktree isolation

`cwd` places edits in the requested directory on every engine. Claude
background sessions receive a per-session `worktree.bgIsolation: "none"`
setting, so Claude Code does not require a second worktree before editing.
This leaves the operator's project and user settings unchanged. If a Claude
session explicitly enters a worktree, its agent record retains the observed
paths and branches in each attempt's `diagnostics.worktrees`; Ensemble does
not manage or remove those native worktrees.

With `isolation: "worktree"` the worker runs in a fresh linked git worktree on
a temporary branch. With `cwd` as well, `cwd` selects the source repository; a
`cwd` that is not in a git repository fails before the worker spawns.
The `git` executable must be on `PATH`; if it is missing, the request fails
before the worker spawns with advice to install git or put it on `PATH`.
The branch starts at the source checkout's `HEAD`. All checkouts of one
repository share a `<repo>.ensemble-workflows-worktrees/` container. Its
location comes from shared Git metadata, independently of the dispatch
checkout:

- A recorded `core.worktree` places the container beside that main checkout.
- Otherwise, a common Git directory named `.git` places it beside that
  directory's parent, as in a conventional repository.
- Any other common Git directory places it beside that directory. For example,
  a bare repository at `/code/repo.git` uses
  `/code/repo.git.ensemble-workflows-worktrees/`; a separate Git directory at
  `/code/meta` uses `/code/meta.ensemble-workflows-worktrees/`.

Separate Git directories need no `core.worktree` setting for shared placement.
An external directory named `.git` follows the same parent rule from every
checkout, including the original one.
Placement is decided once per target and kept across that target's retries; a
fallback step to another target opens its own.

When the worker finishes, an unchanged worktree and its branch are removed.
Changed work is kept and reported, never merged automatically: committed work
is on the reported branch, while uncommitted changes remain only in the kept
worktree. That includes the work of a target the call moved on from; the report
says which attempt made each worktree and which one holds the answer (see
[`worktrees`](#budget-worktrees-and-args)). If clean-up itself fails, the call fails, the error is reported,
and the branch is kept and recorded as changed with the state `"unknown"`,
since it was not proven unchanged. Git has two minutes for each step of
opening or cleaning up a worktree, and an hour to write out the checkout; a
step that takes longer is stopped and counts as failed. One that outlives even
SIGKILL is left behind, and the step fails without waiting for it. A worktree that could not
be made, whether git or a `post-checkout` hook failed or the run ended first,
is removed whatever a hook put in it, with its branch. Where part of it cannot
be removed, a hook committed to the branch, or a process a hook started may
still write it back, stderr says so, and the worktree is recorded with the state `"unknown"`. A linked
worktree shares its repository's objects and refs, so isolation separates checkouts; it does not contain the
worker.

## Failures

### What a call returns

Once a worker has spawned, every failure is a value: the call resolves `null`
(or an identified result with `failure` set). This covers bad output that
exhausts the attempt bound, an availability failure no fallback entry answers,
a transport error during an attempt, a deadline, and a Codex schema
rejection. The failure's class and details are on the agent's run record, and
stderr shows a line for each failed worker:

```text
[codex] agent 3 (scan) failed after 3 attempts — <cause>
```

An attempt that failed and is tried again on the same target has a line of its
own, whether or not a later attempt answers, since what it spent and any change
it made stand:

```text
[codex] agent 3 (scan) attempt 1 failed and is being tried again — <kind>: <message>
```

A message too long for its line is cut in the middle, at ` […] `, and the line
then ends with the path of the agent record that holds the whole message. Where
no record holds it, as with `ENSEMBLE_RUN_RECORD=0`, the line carries the
message whole, however long.

A script that wants a failed call to stop the run checks for `null`.

Two kinds of failure still throw, so that a broken script or a stopped run
cannot pass silently:

- Errors raised before a worker exists: an invalid option, a placement that
  could not be opened (`WorktreeCreationError` for a worktree that could not
  be made), an engine refusing the dispatch itself
  (`ClaudeDispatchError`, `CodexSubstrateRefusedError`,
   `AgySubstrateRefusedError`, `AgyProviderUnreachableError`,
   `ZCodeSubstrateRefusedError`), or a budget refusal (`BudgetExceededError`). A budget refusal
  propagates through `parallel()` and `pipeline()` too, including a refused
  session turn; if uncaught, the run fails and the manifest and completion
  sentinel record it as the run's error. Before an engine's first attempt in a
  run, the runtime also checks that it can use the directories that engine
  needs, resolved from the environment that engine is launched with:
  Codex's `CODEX_HOME` (else `$HOME/.codex`); Claude's `CLAUDE_CONFIG_DIR`
  (else `$HOME/.claude`), global configuration and daemon sockets;
  opencode's data, configuration, state and cache homes under the matching
   `XDG_*_HOME` variables, plus its temporary directory; agy's
   `$HOME/.gemini/antigravity-cli`; and zcode's `.zcode` under
   `ZCODE_DATA_BASE_DIR` (else `$HOME/.zcode`), plus its temporary
   directory. Claude's dispatch
  settings scratch files and agy's and zcode's task files use the
  launcher's `TMPDIR` (then `TMP`, `TEMP`, `/tmp`), and reply valve sockets
  use its `TMUX_TMPDIR` (else `/tmp`), independently of worker overrides. Claude's own scratch files use
  `CLAUDE_CODE_TMPDIR` or its temporary directory, under `claude-<uid>`.
  Relative `CLAUDE_CONFIG_DIR` values resolve from the launcher's working
  directory so dispatch and roster commands share one home.
  Claude's daemon sockets use `/tmp/cc-daemon-<uid>/<config hash>` on Linux,
  independently of `TMPDIR`. Other relative worker paths resolve from the
  worker's actual directory, including a per-agent `cwd` or isolated
  worktree; Codex homes resolve from the shared app-server's run base.
  Each distinct resolved resource set is checked once per run, before its
  first attempt, so a new placement with different relative homes is checked
  separately. Unused engines are not checked. A denied
  resource refuses dispatches needing that resource with
  `ResourcePreflightRefusedError`, naming the directory, the setting it came
  from and the error, with a direct remedy such as “set XDG_DATA_HOME to a
  writable directory”. Relative values appear as written alongside the
  directory they were resolved against. Defaults name the setting that
  moves the directory; fixed locations such as Claude daemon sockets ask
  for access to that directory because no setting moves them. Socket
  remedies require a directory that permits Unix socket binding. Evidence
  identifying a Codex sandbox adds its name and the `danger-full-access`
  mode that lifts it; otherwise the refusal mentions no sandbox. These checks
  exercise current access and cannot guarantee later writes will succeed. A probe
  that cannot finish its own cleanup raises a substrate refusal with the
  cause retained; that failed check is not cached as a resource verdict.
- The run's own ending — an interrupt or a whole-run timeout — which throws
  through any call or session turn it cut short or that starts after it, and
  through `parallel()` and `pipeline()` around a leg that rejects with it.

A refusal throws only while the call has had no worker. Once any attempt of a
call, on any chain entry, or any turn of a held session has had one, a later
attempt that an engine, a resource check or a placement refuses is
a failed attempt: it is recorded with its account, and the call moves along
its chain or resolves `null`. An engine or resource refusal is retried within
`maxAttempts`. A refusal of what the call asked for, such as a task too long
to send, settles the call, since a retry would ask
the same again. The agent record keeps each refusal. A call that resolves
`null` after one also has its line on stderr and its place in the sentinel's
count of failed workers. A budget refusal always throws, and so does
`send()` on a session that is closed or still mid-turn.

A schema value of JSON `null` that validates is a successful answer, not a
failure.

### Claude opening delivery

Claude dispatch requires tmux. Ensemble starts an empty native `claude --bg`
session, waits for the dispatch command to finish and the roster to name its
process, then loads the complete UTF-8 opening through Claude Code's external
prompt editor. The first native user turn must equal the text sent. The prompt
stays in a private file rather than Claude's launch arguments or dispatch
payload; no bootstrap model turn is added. The same background session serves
follow-ups and corrections.

A launch failure retains the command's exit code, signal, stdout and stderr,
the last observed session identity and PID, native logs and any transcript in
the attempt's `diagnostics.claudeLaunch` and transcript references. The
dispatch command's status is separate from `worker_exit`, which names the
worker process itself. If the Claude executable cannot execute, the refusal
names its resolved path and suggests checking the installation or PATH before
the sandbox declaration. A PID-less roster seed is insufficient for registration.
A refused launch, or one that never acquires a process, is an availability
failure and advances a declared fallback after its session and tagged
processes have been removed. If cleanup cannot be confirmed, dispatch keeps
the session owned rather than rejecting it, with the original failure under
`diagnostics.claudeLaunch` when the engine reports its outcome.

Claude Code opens the prompt in the editor named by the terminal that attached
to the session last. When that terminal names none, the worker's own `VISUAL`
or `EDITOR` decides, and then an editor Claude Code finds installed. Another
terminal that attaches while Ensemble is delivering a message can therefore
take the prompt to its own editor. Ensemble sees that its copy helper was not
the editor opened, whether the other one is still open, has already exited or
could not be started. It closes one that is still open and attaches once more,
which delivers the message. If the second attachment goes the same way, or Ensemble
cannot close the other editor and so does not attach again, the opening fails
as `claude-prompt-editor`, an availability failure, without waiting out the
thirty-second bound on the copy. The message names the command of an editor
that was still open. For one that had exited or never started it says that
Claude Code came back without Ensemble's helper having run, and quotes the
reason Claude Code showed, such as `Couldn't open Vim: ENOENT…`, where it
showed one. Otherwise it says that Claude Code found no editor to open. A
follow-up, correction or nudge fails as `claude-valve-error` with the same
account.

An editor already open on the prompt before the delivery is somebody's draft,
and Ensemble never closes it. While it holds the session's terminal, or Claude
Code shows that it is waiting for it to close, no message can reach the
prompt. The delivery then fails at once, with nothing typed, as
`claude-valve-error` on a message into a live session. The failure names the
editor's command and says that closing it lets the message through. Each retry
looks again, so the message goes once the editor is closed, but the attempts
do not wait for that: with the editor still open they are spent within
seconds, and the call or turn resolves `null`. An editor that names the prompt
file while the prompt itself is free does not hold a delivery up.

If no other terminal is attached to the session, restart Claude Code's daemon:
that cleared the fault when it was last seen. A restart ends every background
session the daemon serves.

Two cases still wait out the thirty-second bound, after which an opening fails
as `claude-registration-timeout` with the message "prompt editor did not
finish copying" and what the terminal showed. One is another editor that stays
open where `/proc` cannot be read. The other is an editor that stays open
while neither reading the session's terminal nor naming the prompt file on its
command line, such as a wrapper that starts its editor with input from
elsewhere.

Once the opening has been submitted, the engine checks its receipt at the
session's first transcript. A missing or differing receipt is
`claude-delivery-error`, so it retries on the same target and never advances
fallback. One-shot retries stop the old session before relaunching. A held
session follows an altered turn to its end before resending the complete
opening through the valve; it is never relaunched. An opening that differs
only because Claude Code took out
[characters that do not show](#characters-claude-code-takes-out-of-a-prompt)
settles the call instead. A worker that never writes
a transcript normally fails as `claude-first-life-timeout`, an availability
failure. A retained launch whose cleanup is unconfirmed remains an
unclassified delivery failure even without a transcript, so it cannot advance
fallback.

An exact receipt shows what Claude Code accepted. The model may see only
part of it. If the request exceeds the model's context window, Claude Code
can save a long message to a file and retry within the same Ensemble
attempt. This applies to opening and later turns. In Claude Code 2.1.353
with Haiku 5.5, this recovery starts at 333,334 UTF-16 code units in the
submitted message, including any framing. That is a threshold for recovery
after a context error. A longer message that fits can still go through
whole.

On retry the model sees the file path and the first and last 2,000 UTF-16
code units. It must use tools to read the middle. The archived Claude
transcript contains a `prompt_as_file` attachment and a notice that the
message was saved. A reply can still give a `complete` record even if the
worker never opened the file. Keep instructions short and pass a path to
large inputs.

If a context rejection reaches Ensemble after exact delivery, the failed
attempt retains the diagnostic
under failure kind `claude-worker-diagnostic`. With API error evidence in
the transcript, its classification is `unclassified` with rule
`claude.api-refusal` unless the status or code matches an availability rule.
Without API error evidence, the rule is `claude.client-diagnostic`.
Claude client rejections, including rejected credentials and context limits,
end the request without a blocked-worker nudge, even when the roster reports
that the worker is awaiting input.

A Claude worker receives, in this order:

1. **System prompt:** Claude Code's default system prompt, with Ensemble's
   standing instructions appended at launch (`--append-system-prompt`, on
   lean starts too). They tell the worker that it is an automated worker
   dispatched by the Ensemble orchestration harness and must work fully
   autonomously, without asking for confirmation or pausing for questions.
   The session keeps them for every later turn.
2. **Opening message:** the task itself, first. A task that begins
   `/<skill> <arguments>` runs that skill, as a message typed into Claude Code
   would, user-invocable skills included. See
   [Commands at the head of a task](#commands-at-the-head-of-a-task) for
   which openings Claude Code takes as a command.
3. **After the task, when present:** a blank line, then the schema contract
   (the instruction to end with a JSON value and the schema itself), then a
   note naming the previous attempt's failure on a retry that relaunches,
   where the failure is one [the worker can mend](#retries).
   A task that ends in whitespace with neither to follow it is followed by a
   blank line and one closing line saying where the task ends, so Claude's
   trimming of the message's end leaves the task's own whitespace in place.

Claude trims a message at both ends, so the task goes inside boundary tags,
chosen to be absent from its text and introduced by a line saying they mark
its boundaries, when it is empty, begins with whitespace, or the worker is
stripped of `skills`.
The caller's text stays literal inside them, and a framed task does not
expand a leading `/skill` line. The complete opening still requires an exact
receipt, so any input transformation fails delivery explicitly. A message
Claude expands as a command is held to its command name and arguments byte
for byte; Claude does not record the whitespace between the two, so any run
of it there is accepted. Host memory,
storage and model context still bound prompt size.

#### Commands at the head of a task

Claude Code takes a message as a command when it opens with `/`, then a name
made of letters, digits, `_`, `:` and `-` that begins with a letter, digit or
`_`, then whitespace or the end of the message. Everything after the name is
the command's arguments. Any other opening reaches the worker as text: a path
such as `/etc/hostname is a file …` is not a command, because the name stops
at a character a command name cannot hold. The same rule applies to a
`session()` follow-up that opens with the task. A task framed in boundary
tags, and a correction or redelivery, which open with Ensemble's own text,
never begin with a command.

When the name is a skill, the skill runs. When it is not, no skill runs and
the task never reaches the model, so the call fails at once as
`claude-command-not-skill` (rule `claude.command-not-skill`) and is not
retried: every retry would send the same opening to the same Claude Code. The
failure names the command and says no skill by that name ran, for either of
two reasons:

- Claude Code knows no skill or command by that name where the worker runs.
  The usual cause is a skill that is not installed for the worker's Claude
  Code. A lean worker loads none of the operator's installed skills, so a
  skill a script names at the head of a lean worker's task does not run.
- The name is one of Claude Code's built-in commands, such as `/config` or
  `/resume`. Claude Code runs it in place of a model turn. A built-in command
  that opens an interactive panel, such as `/help` or `/login`, writes
  nothing to the transcript and leaves the worker waiting on the panel; the
  call fails once the worker has waited on it for five seconds (or the
  receipt deadline, when that is shorter). A built-in command that replaces
  the conversation, such as `/clear`, moves the worker to a new native
  session and records itself there; Ensemble reads that session's
  transcript for it. In a `session()`, the session that follows such a
  command is no longer the one Ensemble holds, so later turns fail too.

In a `session()`, only the turn that opened with the command fails; the
session stays open for its next turn. To send text that begins with a slash
as text, put something before it.

### Retries

Failed attempts are retried up to `maxAttempts`. Only a failure the worker
can mend by doing its work differently is described to it:

- an answer that was empty, was not JSON or did not fit the schema
- a turn that streamed only whitespace, or ran past `timeoutMs`
- an opencode turn that ended with no answer after a tool of the worker's
  failed, which names the tool without its diagnostic
- a Claude worker left waiting for input
- an agy turn that ended in a refusal, at a token or request limit or
  cancelled, or that waited 15 minutes on a silent background command

After any other failure, such as a refused credential, a spent allowance, a
provider out of reach or a worker that was lost, the retry is not told what
went wrong. A fresh worker gets its task as a first attempt does, and one asked
again in its own session is told only that its last turn did not complete. The
[run record](run-records.md) keeps the whole account, with the step that mends
it. The error on stderr gives the same account, a long one cut in the middle
and ending with the path of the record that holds it
(see [What a call returns](#what-a-call-returns)).

These failures settle the call immediately:

- Codex rejects the output schema.
- The provider rejects the reasoning level (`effort-rejected`) on a held
  session's later turn, or where the machine's bounds apply to it. Elsewhere
  the call [goes on without it](#unsupported-options).
- A held session loses its worker (`session-lost`).
- The whitespace bound stops a held Claude worker (`ClaudeHeldWhitespaceStreamError`).
- A Claude task opens with a command that runs no skill (`claude-command-not-skill`).
- Claude Code takes characters that do not show out of a message (`claude-prompt-altered`).

Claude corrects in the same session through the prompt editor while the
session and tmux are available. For a one-shot worker, Ensemble dispatches
a fresh session if the worker has stopped or tmux is unavailable for the
correction. A held worker's turn fails with `ClaudeValveError` if tmux is
unavailable for the correction. Opening delivery also requires tmux.

One-shot Codex, opencode, agy and zcode calls retry with the task and any
note of the failure together: the note follows the task on Codex and comes
before it on the others. A held Codex session retries on its own thread. It is
sent a correction alone, in words addressed to the worker that made the
attempt, once Codex has recorded the turn's prompt there, and the prompt with
any note of the failure appended until then, as when the thread failed to open
or Codex refused the turn. Where a turn is given up while Codex had yet to answer the request that
started it, Codex is asked to stop it before the retry is sent. Ensemble does
not wait to hear that it has, so the two can overlap, but nothing the given-up
turn still does counts towards a later one: not its text, its spend, nor its
ending. A held agy session corrects in place while
its worker lives (see [agy workers](#agy-workers)). A held zcode worker
retries in its resumed session. On both, the retry includes the task and its
schema, if any, unless the session is known to hold them. A held opencode
worker retries in its own session. It is sent the correction alone where the
session holds the turn's prompt, and otherwise the prompt with any note of the
failure before it.

A worker whose own turn ran past `timeoutMs`, and which is asked again in the
session that already holds its task, is told so: that the limit passed before
it answered, that its work stands, that a command it started may still be
running, and that the new turn has the same limit, which the message gives.
Ensemble ends a Codex, agy or zcode turn at the limit. On Claude it only stops
waiting, so the message can reach the worker while it is still at work.

An opencode model absent from the machine registry, or a missing model, is
refused before worker admission: the call throws, leaves no agent record, and
adds nothing to the worker tally. An effort the registry does not declare for
the model stops nothing: the worker runs at the model's default (see
[Unsupported options](#unsupported-options)).

Missing or rejected credentials advance the chain if an entry remains. If
agy refuses to open a session because it is signed out and the chain is
exhausted, a call that has had no worker throws `AgySubstrateRefusedError`,
which fails the run if uncaught, and one that has had a worker resolves
`null`. If agy refuses a prompt for lack of sign-in, it records
`agy-sign-in-required` and the usual attempt bound applies when the chain
is exhausted. Both errors carry agy's diagnostic and direct the operator
to sign in through `agy`. A sign-in that agy could not renew in an outage
is a provider [out of reach](#agy-workers) instead. A credential the model provider refuses is
recorded on every engine as `authentication-failure`, with the engine's
diagnostic and a recovery step: `codex login` or checking the credentials
configured for the model provider on Codex, `claude auth login`,
`opencode auth login`, signing in through `agy` or correcting its model
gateway's key, or configuring the provider's credentials in ZCode. For a lean
opencode worker the step is to drop `lean`, since signing in may not supply
what the lean start withheld.
Where Codex finds the variable its model provider takes a key from unset, the
message names that variable. Where the machine configuration declares a credential for the engine's workers,
the message names [that entry](configuration.md#when-a-declared-key-is-refused)
ahead of any other step.
These credential failures follow the
usual attempt bound when the chain is exhausted.
A malformed agy prompt reply is an output failure and stays on the current
chain entry.

Ensemble reads the provider's HTTP status and error codes on every engine.
A 401 means authentication failed, a 402 means the allowance ran out and a
429 means a rate limit or exhausted quota. A specific code can identify a
bad key (`invalid_api_key`), an exhausted quota (`insufficient_quota`), a
lost connection or a bad request even inside a generic error. A 408 or 5xx
otherwise counts as a provider outage. A retry bound still reports a
recognised credential refusal.

When the cause is unclear (including a bare 400, 403, 407 or 422), Ensemble
looks for a few known messages such as `Invalid API key`, `OpenAI API key is
missing` and `Your access token has expired`. Google's `INVALID_ARGUMENT`
also carries its bad-key message. The match can miss unfamiliar wording or
pick up quoted text. The attempt keeps the diagnostic and the fallback
decision.
A dead or unstartable substrate retains its
own availability rule if its diagnostic merely quotes a credential error.
Codex `modelNotFound` errors, and zcode's refusal of a provider or model its
listing lacks, record `model-not-found` with a hint to choose an available
model and retain the normal attempt bound. zcode lists nothing for a provider
that refuses its key, and so calls it unknown: when zcode refuses a run in that
way, Ensemble reads `zcode models` again, and a listing refused with an HTTP
401 makes the failure an `authentication-failure`. zcode's refusal of a reasoning
level it does not hold for the model settles the call like any provider
refusal of a level.

Operational failures — a Claude session that never registered or died, a
transcript that could not be read, an opencode or zcode subprocess killed at
its deadline or exiting non-zero, a Codex turn deadline, first-output deadline, or
failed thread — are failed attempts like any other. They consume an attempt
and keep the worker's partial text, exit status, and the engine's diagnostic
on the attempt record. A call whose deadline should end it outright sets
`maxAttempts: 1`.

Opencode and zcode commands enter the run's containment before they can
start descendants. Cancellation, an attempt deadline, and the command's
own exit stop that command's process tree, including shell commands that
start another session or become reparented. Stop uses SIGTERM, a two-second
grace, then SIGKILL with three seconds to confirm the containment is empty. Output
pipes drain for at most one further second after the stop attempt; a descendant
holding a pipe cannot indefinitely delay the run's teardown report.
An opencode 2 worker is first given time to cancel its turn (see
[Stopped opencode 2 workers](#stopped-opencode-2-workers)).

Without a reachable user manager, or when scope placement is refused, the
command runs in its own process group. An unreadable process-membership list
does not prevent escalation to SIGKILL after the grace period; if the group's
end still cannot be observed, the stop reports the observation error as
unconfirmed. A process that leaves that group is outside Ensemble's reach.
An attempt that stops a command there, including at its turn deadline, records that uncertainty in `diagnostics.unestablishedStops`
and reports it on stderr. Run and export commands share that attempt account,
including when an export fails or throws. The attempt still returns its answer
or consumes a retry as usual; a script that handles its null or a successful
retry and returns ends `complete` at exit 0.

A command cut short by the run ending is the run's teardown account instead:
stderr and the completion sentinel's `teardown_error` name an end the run could
not establish. A command an attempt left running within reach is stopped again
at run close; failure to confirm that second stop also fails teardown.

An opencode subprocess stopped by its per-attempt deadline records a turn
timeout, retaining its engine diagnostic, streamed usage, transcript, and
subprocess exit signal on the attempt. The execution deadline stops when the
subprocess exits, even if its output streams are still draining. A subprocess
that exits non-zero for another reason records an opencode run error.
An engine error reported with exit status zero also records an opencode run
error. If a worker ends empty after a failed tool call, the failure names
the tool and its diagnostic instead of reporting only `empty-output`.
A tool error followed by a recovered answer does not fail the attempt.

An opencode worker's answer is the text of the message that ended its turn.
What it wrote beside its tool calls is narration: a worker whose final
message has no text gave an empty answer, and the attempt fails as
`empty-output`. A message with nothing to add after a finished answer
leaves that answer standing. An attempt that ends without an answer,
however it ends, keeps in its `raw_output` all the text opencode reported
the worker had written, narration included, with a line break between one
message and the next.

A model that reaches its output limit part-way through an answer ends its
message there. opencode 1 ends the turn with it, and the cut text is the
answer. opencode 2 asks the model to go on in a further message, up to twice:
the answer is then the last of those messages, which may hold only the end of
the work or start it again, and the transcript holds them all. A turn still cut
after that, or one that then stays empty, is an opencode run error.

A message Ensemble sends into a live Claude session — a follow-up turn, a
correction, a nudge to a blocked worker — counts as delivered only when the
session's transcript shows it received exactly the text sent. Each receipt
is read from the transcript boundary before its own submission; an earlier
opening, follow-up or nudge cannot acknowledge a later message.

Claude Code queues a message sent while the worker is busy. It hands the
message to the turn that is running, or opens a turn with it once that one
ends, and the transcript shows either as a receipt. A queued message has
arrived, so the receipt deadline does not apply to it: the attempt waits for
the worker to take it in, bounded by the call's `timeoutMs`. What the worker
writes before it takes in a follow-up or a correction answers earlier work,
and only what follows is collected as that message's answer. A nudge asks
nothing new, so the answer to the turn it freed counts whenever it comes. An attempt that times out with its
message still queued says so, and in a session the retry waits for the same
message rather than sending another.

Three failures are told apart:

- `claude-prompt-altered`: Claude Code took characters that do not show out
  of the message. No attempt follows it; see
  [below](#characters-claude-code-takes-out-of-a-prompt).
- `claude-valve-error`: the message was never submitted. Nothing reached the
  worker. While the session and valve remain available, the retry sends the
  refused message again in the same session, within the call's
  `maxAttempts` limit: a follow-up turn, a correction or a nudge alike. Each
  goes unchanged, so a correction still describes the failure it was written
  for, not the valve error. Where the worker has finished its turn since a
  correction or nudge was refused, the retry sends nothing and collects that
  turn's answer or failure. A one-shot call redispatches its task if the old
  session is gone or the valve is unavailable; a held
  session is never restarted.
- `claude-delivery-error`: the message was submitted, but the transcript
  shows the worker received different text, or shows no trace of it within
  the receipt deadline, or shows it queued and then dropped, or left in the
  queue of a session that has settled. For different text, the message names the UTF-8 size
  and SHA-256 digest of what was sent and of what arrived; for the others, of
  what was sent alone. A submission that turns up after its turn has
  settled fails the attempt with a message saying so: one that arrived as
  sent names neither text, and one that arrived as different text names the
  size and digest of both. In a session, once a turn's text has been
  submitted without a verified receipt, the retry sends it again behind a
  preface telling the worker that an earlier copy did not arrive as sent
  and is void. A one-shot call's retry dispatches its task afresh in a new
  session. A reply to altered text is never returned as the turn's value.

Ensemble verifies the opening prompt's receipt before nudging a Claude worker.
For a worker awaiting native input, it cancels the input dialog and waits for
the daemon to clear its input request.
This exposes the normal prompt so Claude Code's external editor can load the
nudge. An ordinary empty prompt needs no cancellation. If the input request
does not clear, the valve refuses the message without submitting it.
Claude Code answers a tool call held at a cancelled dialog as though the user
had refused it. So when the valve itself cancelled a dialog on its way to
the prompt, the nudge it types says that Ensemble closed the prompt because
nobody is present to answer it, names what the daemon reported it waiting
for, and says that nobody refused the action, before telling the worker to
carry on without asking. When the valve cancelled nothing, the worker is
told only to proceed without asking. Any other message the valve delivers by
cancelling a dialog, such as a follow-up turn, a correction or a
redelivery, goes behind the same account of the close, except a message
that opens with a command, which goes as written so that it stays a
command. If the valve sends Escape and then refuses delivery, the resend
puts the message behind the account of the close, even if the roster still
showed the request when delivery timed out. If the resend finds the request
still waiting, the valve closes it again before submitting the message.

In a `session()`, a turn the worker took on altered text runs to its end
before the attempt fails, with its text kept on the attempt record, so the
session is between turns when the retry begins. A turn that ends with no
reply ends the wait too. For `claude-prompt-altered`, which has no retry,
the turn is interrupted instead. Work from an earlier turn
cannot be returned as a later turn's value: the later turn's prompt must
verify first. A recovery nudge's matching receipt never verifies altered task
or correction text. That delivery failure
survives nudges; a fresh task or correction submission must verify before
its reply can succeed. Resuming a nudge still waits for the
task's outstanding background work; an interim reply is not a final answer.
The retry never sends the follow-up a second time as though it were new: a
submission that turns out to have landed late is collected as the answer, and otherwise the follow-up goes
again with a preface telling the worker it replaces the earlier copy. Because
of that preface a leading `/skill` line is not expanded on the retry.

The prompt a Claude worker is launched with is held to the same rule: the
worker holds it only when the first message its transcript records is exactly
the prompt sent. Otherwise the attempt fails as a `claude-delivery-error`.
One-shot retries stop the old session and launch a fresh one on the same
target; held-session retries stay in the session and resend the whole opening
through the valve after the altered turn ends. A
delivery failure is never an availability failure, so it does not move the
call down its fallback chain: the worker took something and may have begun
work, and launching the prompt on another target would start that work a
second time. A failed launch moves down the chain only when no worker held
the prompt: the launch was refused, no session registered, or the session
never wrote a transcript.

### Characters Claude Code takes out of a prompt

Claude Code removes characters that do not show from a prompt before it
submits it, however the prompt was entered: the zero-width space (U+200B),
the byte-order mark (U+FEFF), the word joiner (U+2060), soft hyphens,
direction marks, control characters and others like them. It turns a form
feed, a vertical tab or a lone carriage return into a line feed. It decides
by the characters around each one and by its version. Claude Code 2.1.357
keeps the joiners inside an emoji or a Persian word and the zero-width space
between Khmer letters, and those reach the worker.

Ensemble never alters a prompt to get it through, so a call whose prompt
loses a character this way fails at once as `claude-prompt-altered` (rule
`claude.prompt-altered`). It is not retried and does not move down its
fallback chain, because every copy would be cleaned alike. The failure names
the first character taken, its line and column in the prompt, and how many
were taken. Claude Code also turns every CRLF line ending of a prompt it
cleans into a line feed; it leaves them alone otherwise, so the failure
neither names nor counts them. Lines and columns count from 1, and a column is one character.
Where the character sits in text Ensemble added, such as the output schema,
the place given is in the whole message, and the failure says so.

Ensemble judges this by what Claude Code did with the prompt, not by a list
of characters. Some versions submit the cleaned text, and the worker has
begun on it by the time the transcript shows it: a one-shot worker is
stopped, and a session's turn is interrupted. Others keep the cleaned text
in the prompt for a person to review, so nothing is submitted, and Ensemble
clears it. To tell the two apart, Ensemble looks at the prompt again after
submitting a message that holds such a character, unless the worker has
visibly started on it. That can add a few seconds to the delivery. In a
`session()`, only the turn whose message was cleaned fails, on its one
attempt. The same worker takes the next message, with everything it was told
before. What it had begun to write on the cleaned text stays in its
conversation, marked as interrupted; if it had written nothing yet, Claude
Code drops the cleaned message from the conversation as well. If the turn
cannot be interrupted, Ensemble waits for it to end, within the turn's time
limit. A turn still running then holds up the session's next message, whose
first attempt waits for it and fails, and whose retry is sent.

To get such text to a Claude worker, write the characters as escapes, or put
the text in a file and have the worker read it.

When a single `ensemble agent` run times out, the error says which deadline
expired, because the remedies differ: the call's own `timeoutMs` (raise it or
narrow the work), or the Codex transport's request deadline (where raising
`timeoutMs` will not help).

### Stopped opencode 2 workers

Ensemble creates opencode 2 sessions with `--archived` so they stay out of
interactive history. They remain available by ID for later turns and export.
The `session list` command below includes archived sessions.

opencode 2 keeps a mark on a session whose turn was cut off, and its
background service resumes every marked session when it next starts: it tells
the model to carry on, and the model can run commands again. A worker Ensemble
stops must not come back that way. So a stop first sends SIGTERM to
`opencode run` alone and gives it up to five seconds to cancel its turn and
its subagents' turns, which clears the mark; the stop described under
[Retries](#retries) then ends whatever is left. The cancelled session stays
in opencode's archive.

If opencode does not cancel in that time, or its process was killed from
outside, Ensemble deletes the session from opencode's store, subagents'
sessions included. It does the same after a run that failed by itself, unless
the session records the failure the run reported: `opencode run` also exits
with an error when its private server alone is killed, for want of memory say,
and that leaves the worker's or a subagent's turn open. A run that ends on a
provider's error keeps its session only where Ensemble could read the
session's export and found that error recorded there; otherwise its session
is deleted too. The attempt keeps the text, stream and any
export it had already read. If the deletion fails,
`diagnostics.unestablishedStops` and stderr name the session and the command
that clears it.

A worker held by `session()` keeps its session after an attempt that left a
turn open, since the next turn continues it. Ensemble treats an opencode 2
session as possibly active if the wait for an accepted compaction failed or
the export after the request was unreadable. It deletes the session when the
worker closes because a background service can resume an open turn. If the
deletion fails, stderr names the session and the command that clears it.
A held worker whose every turn ended cleanly leaves its session archived,
as a one-shot worker does.

Ensemble cannot do this when it is itself killed outright, by SIGKILL or a
power cut. A worker whose own processes survive runs on to the end of its
turn. One that dies with Ensemble, or whose scope is later ended by force,
leaves a marked session for the background service to resume. To clear it,
before opencode next starts its service, run these in the worker's directory:

```sh
opencode --standalone session list          # Ensemble's are titled ensemble-worker
opencode --standalone session delete <id>
```

Keep `--standalone`: without it, the command itself starts the background
service. opencode 1 has no such service and resumes nothing.

### Whitespace streams

Once a turn streams whitespace, Ensemble ends the attempt if two minutes
have passed since the turn began or last produced non-whitespace text, tool
activity or reasoning. This fixed bound applies to Codex app-server events,
Claude transcript entries, opencode run events, agy session updates and
zcode's streamed run events. On agy a tool call, a tool call's update, a
thought or a plan is activity. On zcode streamed reasoning, a tool event or
a tool update is activity. agy ends a stuck stream by cancelling the turn.
A held session remains usable if agy confirms cancellation within ten seconds
with a prompt reply or, after the original reply, a failed update for the
last outstanding background command. Otherwise Ensemble stops the worker
and marks a held session lost for later turns.
The interrupted turn records the whitespace failure, spends one attempt
and retains its partial text. A turn that has emitted nothing does not
start a whitespace stream.

Ensemble stops a Claude worker to end a stuck stream. If the worker belonged
to a held session, that session is lost and the attempt settles immediately.
Later sends to that session return the usual `session-lost` failure.

### Failure classes

Every failed attempt is classified from its failure evidence, usually the
engine's own diagnostic:

- **availability** — the engine refused or lost the worker before it
  answered: Codex's `usageLimitExceeded`, `rateLimitExceeded`, or
  `serverOverloaded`, a refused connection, Codex running out of its own
  retries (`responseTooManyFailedAttempts`) on a 429 or 5xx, or an app-server
  that died or never started; a Claude API refusal carrying a 429
  or a 5xx whose error has no name that puts the fault on the request, a dispatch
  Claude Code refused, a dispatch the daemon never registered, or a session
  that never showed life, or a one-shot Claude worker that left the roster
  before answering (`claude.worker-lost`), or an opencode worker whose process
  was ended by a signal before its turn completed, or whose private opencode 2
  server died under it, whatever text it had written (`opencode.worker-lost`).
  So is a provider that answers with a server error, or is still out of
  reach, once the engine has spent its own retries
  (`<engine>.provider-internal-error`, `<engine>.provider-unreachable`), and a
  configuration file that keeps opencode from the worker's model
  (`opencode.configuration-error`). opencode 1 never reports a provider out of
  reach: it goes on trying, and only the call's `timeoutMs` ends
  that wait.
  A held worker's loss after it has shown life is `session-lost`, listed below. On any engine, availability
  includes missing or rejected
  credentials (`<engine>.authentication-failure`) and a directory the engine
  needs that the launching process cannot use (`preflight.resource-denied`).
  Only this class advances a fallback chain, apart from an entry that
  [the machine's effort bounds rule out](#fallback-chains).
- **output** — the worker gave empty, unparseable or off-schema output, or
  streamed only whitespace past the bound.
- **unclassified** — anything else, including a deadline, a Codex schema
  rejection, a provider request rejection, and a client error about a bad
  model name. Codex forwards a provider JSON `invalid_request_error` as
  `other`; this is recognised by `codex.provider-request-rejected`, retried
  in place within `maxAttempts`, and never advances a chain. A recognised
  schema rejection instead keeps `codex.schema-rejected` and settles without
  retrying, including when forwarded in this envelope. A session turn whose
  engine found the session's worker gone records `session-lost` under
  `session.lost` on every engine: one attempt, no retry, and no chain step,
  since no other target holds the session's context. A diagnostic that no
  rule recognised is recorded with `rule: null`.

With a chain declared, a failure that matches no rule leaves the chain
unconsulted, and stderr says so.

### Claude dispatch

Claude workers use `--dangerously-skip-permissions`. Before the first
dispatch, run `CLAUDE_CONFIG_DIR='/absolute/claude-home' claude
--dangerously-skip-permissions` interactively and accept the bypass-permissions
disclaimer. Use the resolved configuration home the workers will use:
`CLAUDE_CONFIG_DIR`, resolved from the launcher's working directory if relative,
or `$HOME/.claude` from the worker environment when unset or empty. This is a
one-time prerequisite for that home; a fresh or
isolated Claude configuration home needs its own acceptance. Ensemble does
not accept the disclaimer on your behalf. A dispatch refused for missing
consent names that resolved home and gives only an interactive repair command
scoped to it; the native unscoped suggestion stays in the launch diagnostics.

Every Claude worker is launched with `CLAUDE_CODE_SANDBOXED` set, which tells
Claude Code to skip its per-directory trust prompt. Once the bypass disclaimer
is accepted, workers placed in a fresh directory, a sibling checkout, or a
new worktree need no further directory-trust prompt or configuration change.
The variable does not bypass the one-time disclaimer.

If Claude Code still refuses a dispatch before the session exists — a daemon
that will not start, a directory it cannot resolve, a version that ignores the
setting — the refusal is an availability failure. It advances a fallback chain
where one remains, spending no attempt. With none, and no worker yet, `agent()`
throws `ClaudeDispatchError` with Claude Code's own refusal text, which fails
the run unless the script catches it. A call that has had a worker spends an
attempt on the refusal instead, and resolves `null` once its attempts are
gone.

Codex has the same rule: an app-server that never started, or is already gone
when a thread is opened, refuses the dispatch with
`CodexSubstrateRefusedError`. A `config/read` or `thread/start` that the
running server rejects, such as for a configuration file it cannot read or an
unknown model, is the attempt's own failure.

### Claude background tasks

Claude Code may refuse long foreground commands, such as `sleep 240`. Ask the
worker to run long commands as background tasks; Ensemble waits for their
completion as described below.

A Claude worker's answer is its final reply, never an interim one. Claude Code
can run a long command, a Monitor or a native `Workflow` task in the
background and let the model end its turn with a "waiting" message, then wake
the session when the task ends. Ensemble does not collect that interim reply:
it waits for the reply that follows the task's delivered notification. A Monitor stays outstanding
until its own ending (expired, timed out, or stopped) or the end of its
watched source is delivered and answered. For a task the model stops with
`TaskStop`, the successful `TaskStop` result stands in for the notification.
While it waits, the live status shows the worker's `waitingOn` task, and the
attempt records the wait in `background_waits`. The call's `timeoutMs` bounds
the wait, so a task that never wakes the session times the attempt out;
without a `timeoutMs`, the wait lasts until the session itself ends.

In a `session()`, a turn waits for every task the session still has running,
whichever attempt or turn started it, and the wait is recorded on the attempt
that waited. A command left running by an attempt that ran out of time holds
the retry open, and the reply that follows the command's end answers it. A task
an earlier turn left running holds a later turn open too, but does not answer
it: the later turn's answer is the worker's reply to its own prompt, and what
the worker writes when the earlier task ends is not returned, even where a
nudge had to free the worker to write it. A turn that asks
for the result of such a task can therefore be answered with word that it is
still running. The task is over by the time that turn returns, so ask again. A
process that never ends, such as a development server, holds every later turn
until the worker stops it. A one-shot call that runs out of time has its worker
stopped, and its retry starts a fresh one.

### Retry promises

An engine can say that it will retry a failed request itself. Ensemble then
leaves the turn open, within two bounds: how long the engine may go silent
after a promise, and how many promises it may make in a row without progress.
A turn that breaks either is a retryable availability failure, keeping the
last error's diagnostic. The silence bound is `retryPromiseSilenceTimeoutMs`
(15 minutes by default; see
[Library runtime options](configuration.md#library-runtime-options)).

opencode 2 emits a `retry` event for each retry it is about to make, and any
output from it starts the silence clock again. It makes at most 10 retries of
one step and then fails the run itself, so Ensemble allows 10 in a row and
stops the worker at the eleventh. Text, reasoning, tool use or a finished step
resets the count. opencode 1 says nothing while it retries, so neither bound
applies to it: set `timeoutMs` where such a wait must end.

The Codex app-server can report an error with `willRetry: true`, promising to
retry the turn itself. Thread activity such as a tool server finishing startup
leaves both the retry deadline and the first output deadline in force. Output
from the active turn, including a tool request, ends the wait. Turn progress
(`turn/started`, a turn diff or plan update, or an `item/*` notification other
than `item/mcpToolCall/progress`) resets the count of such promises. A sixth
consecutive promise without progress ends the turn as a retryable failure,
keeping the last error's diagnostic. Backpressure while starting a turn, and a
terminal `serverOverloaded` error, are retried within the attempt bound. A `thread/status/changed` notification
with `status.type: "systemError"` ends the turn as an app-server failure,
retried within the attempt bound like other failures. That notification
carries no diagnostic; Ensemble uses an error notification that follows it
closely, or the error on the turn's completion notice, and otherwise says that
none was supplied.

Codex names how a turn ended in its completion notice. A turn it names
`failed` or `interrupted` is a failed attempt even where no error notification
came first: its text is kept in `raw_output` and never returned as the answer,
the failure says which ending Codex named, and any error the notice holds is
classified as an error notification's is. A turn interrupted from outside
Ensemble has no error, and fails as `AppServerTurnEndedError`.

### agy workers

Each agy worker is an `agy acp` process — Antigravity's Agent Client
Protocol server — holding one session, started in the worker's directory
inside the run's command containment. The model and thought level are set
on the session before the first prompt. agy runs on the account it is
signed in to, and the `agy` binary is found on the worker environment's
`PATH`.

agy keeps its sign-in in the desktop's keyring or, where it can use none, in
a file of its own, and in a session over SSH it looks in the file alone.
Where a run started over SSH (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` is
set) finds no sign-in there, Ensemble starts agy again without those three
variables, and agy then looks in the keyring too. The rest of the run's agy
workers start without them, so commands those workers run do not see them
either. `SSH_AUTH_SOCK` is always passed on.

- **Before any prompt:** agy's list can leave out a model it serves for some
  seconds. Where the model a call names is missing, Ensemble reads the list
  again in fresh sessions that it never prompts, and starts the worker once
  the model is there. A name still missing after four readings, about 20
  seconds, is an `InvalidAgentOptionValueError` naming what agy offers.
  Where agy listed that model earlier in the run, or its list is short of
  another model it listed earlier, the readings go on for about a minute in
  all, and the call is then refused as an `AgyProviderUnreachableError`,
  below. agy is asked only as
  the worker opens, so it throws where the call has had no worker; on a
  fallback entry reached after an earlier entry had one, it is a failed attempt
  and the call resolves `null`. A server that
  will not start or initialise, a missing sign-in, or a session agy will
  not open is an `AgySubstrateRefusedError`, whose message says so where the
  keyring gave agy no answer, as a locked one gives none. It is a substrate refusal recorded
  as `agy.substrate-refused` (availability), which advances a remaining
  chain entry without spending an attempt. With none, it throws where the
  call has had no worker. agy opens a session even where it could not fetch
  its model list. A call that names a model or an effort is then refused in
  the same way, as an `AgyProviderUnreachableError` under
  `agy.provider-unreachable`. A call that names neither is sent, and agy
  ends its turn in a notice, below. agy also says that a sign-in is required
  where its own has expired and agy could not renew it because the provider
  was out of reach or answered with an error. Where nothing answers at all,
  agy can take longer than Ensemble waits for a session. Its log tells these
  from a sign-in the provider refused, and the refusal is an
  `AgyProviderUnreachableError` too, whatever the call names: signing in
  again is not what mends it.
- **Effort:** when agy's listing supplies the model's canonical levels
  for [effort resolution](#per-engine-behaviour), Ensemble clamps the
  request to the nearest listed level within the machine bounds. It
  reads the listing from an agy session it never prompts. Before sending
  the prompt, Ensemble validates the resolved level against the worker's
  session. If the model offers no level, or the session cannot use the resolved
  level, the worker runs at the
  [model's default](#unsupported-options). A model with
  one level encoded in its name can clamp to that level.
- **The answer** is the last message with any text in it that the worker
  writes after the turn's last tool call. A line it wrote before that message,
  such as a status report as a subagent finishes, is no part of it. If
  agy returns `end_turn` while its shell commands are running, Ensemble keeps
  the worker open until agy reports that those commands have ended and the
  automatic follow-up has settled. The follow-up is the answer. The
  attempt's delta text includes the interim messages, and an attempt whose
  turn fails or is cut short keeps every message in its `raw_output`, each
  starting on a line of its own. A turn that completes with nothing written
  after its last tool call fails as `empty-output`, and its `raw_output` keeps
  what came before in the same way. If agy sends no
  session updates for 15 minutes during this wait, Ensemble cancels the
  attempt and records `agy.background-silence`. The call's own deadline
  still applies.
- **Retries:** a one-shot call's worker is stopped when each attempt
  ends, so what that stop could not establish rides the attempt's
  `unestablishedStops`; a retry opens a fresh worker whose opening prompt
  says what failed where [the worker can mend it](#retries). A held session's
  retry corrects in the same session while its process lives. It sends the
  correction alone where the session is
  known to hold the turn's task and the model was shown it: agy answered the
  turn after working on it, or, for a turn stopped before that, agy's own
  record of the conversation shows that very message. Otherwise it sends the
  task again, as when the record cannot be read, when agy cut the message, or
  when a stripped worker's turn ended before its check let the model see it.
  Either way the worker is told what failed only where it can mend it, which
  it cannot for a cut message or a strip that did not hold. A prompt agy
  refused or answered with an error is always sent again, even where the
  refusal came after the turn's deadline.
- **The deadline and whitespace bound** apply through the automatic
  follow-up. When either expires, Ensemble cancels the turn. It waits up
  to ten seconds for a prompt reply, or, after the original reply, a failed
  update for the last outstanding background command. If agy does not
  confirm cancellation, Ensemble stops the worker and any held session
  is lost. A deadline records `agy.deadline` (unclassified). A whitespace
  stop records `WhitespaceStreamError` with class and rule `output`.
- **Failures agy returns:** a prompt refused for want of a sign-in
  (`agy-sign-in-required`, `agy.sign-in-required`), or for one an
  outage kept agy from renewing (`agy-provider-unreachable`,
  `agy.provider-unreachable`), and a worker process
  that ended mid-turn (`agy-worker-lost`, `agy.worker-lost`) are
  availability; a turn agy itself ended other than normally — a refusal, a
  token or request limit (`agy-stop-reason`, `agy.stop-reason`) — is
  unclassified. Any other JSON-RPC error on a prompt (`agy-prompt-error`)
  is recorded with `rule: null`. In a held session, a worker that is gone
  is `session-lost`. A strip found not to hold while the worker runs has
  kinds of its own (see [Permissions](#permissions-and-strip)).
- **A reached quota, and agy's other notices:** when a model request fails,
  agy ends the turn normally and sends a notice of its own where the answer
  would be: a line opening with `⚠`, such as `⚠ Individual quota reached. …
  Resets in 3h12m5s.` or `⚠ You have exhausted your quota on this model.`
  The attempt fails with the notice in its message, on text and schema
  calls alike, and the notice is never the call's answer. A worker that
  writes a line of the same form has answered: after a worker's message agy
  reports the model's usage or records the message as the model's, and it
  does neither for a notice of its own. agy sends the notice at once even
  while the worker's shell commands still run. The attempt fails then too,
  without waiting for them or for a follow-up, and Ensemble cancels them.
  - A quota or prepaid balance used up (`agy-quota-reached`,
    `agy.quota-reached`) is availability, so the call moves to its next
    chain entry. The allowance notices include `Individual quota reached`
    and `You have exhausted your quota on this model`. With no
    entry left it retries within the attempt bound and resolves its failure
    value.
  - A rate limit that outlasted agy's own retries (`agy-rate-limited`,
    `agy.rate-limit`) is availability too, where agy's log or notice gives the
    provider's 429. agy 1.6.3 retried one for over two minutes, inside the
    turn.
  - An overloaded provider (`agy-overloaded`, `agy.overloaded`), one that
    answers with any other server error (`agy-provider-error`,
    `agy.provider-internal-error`) and one agy cannot reach
    (`agy-provider-unreachable`, `agy.provider-unreachable`) are
    availability too. An overload is a 503 under the exact name
    `UNAVAILABLE`, whether agy gives the two in its log or in its notice, or
    agy's own words for high traffic where no provider error was parsed.
  - A credential the provider refuses (`authentication-failure`,
    `agy.authentication-failure`) is availability, and the message gives the
    step that mends it. The same status, error code and message rules
    apply as on the other engines.
  - Any other notice (`agy-turn-error`) is unclassified
    (`agy.turn-error`) and retried on agy, unless its words show a failure
    the runtime knows on every engine, such as a refused sign-in.

  A notice can leave out the provider's status and the name of its error, as
  it does for a model gateway's JSON error. Ensemble reads both from the log
  agy's server keeps and adds them to the failure's message, as in `⚠ Slow
  down (in agy's log: RESOURCE_EXHAUSTED (code 429))`. The attempt's
  `diagnostics.agy.logged_error` holds them too. Where the log shows
  nothing, the notice is read by itself. A held session's retry sends the whole turn again, since agy never answered it.
- **Prompt size:** agy (1.5.29 and 1.6.1) takes a prompt's text as one
  user request, wraps it in sections of its own (the local time, and the
  model on a first turn) and shows the worker at most 192,000 bytes of the
  result. Past that it cuts the end off, raises no error, and the worker
  answers from what it was shown. Sending the text as several blocks or as
  embedded resources does not escape the bound. Ensemble keeps 4,096 of
  those bytes for agy's wrapper, which measured 411 to 414 bytes, and
  judges each message against the rest. A message whose task would take
  it past the bound (on a first turn with no schema, more than 187,666
  bytes of task) sends the task as a file instead (see
  [Long tasks](#long-tasks)). A call whose schema alone, with the worker
  preamble and room for a retry's correction (which repeats at most 2000
  characters of the failure's message), passes the bound is refused
  before the worker spawns (`AgentPromptRejectedError`), the error naming
  the bound and the schema's size. The check runs for every chain entry
  on `agy`, as it does for `zcode`. Every message is checked again as it
  is sent. A call that has grown past the
  bound since it was admitted, as when the script enlarges its schema
  object after making the call, fails that attempt without sending it
  (`agy-message-too-long`, `agy.message-too-long`, unclassified). The
  attempt retries within the bound, and the call resolves its failure
  value. agy records
  each message it took in its own record of the conversation
  (`$HOME/.gemini/antigravity-cli/brain/<session id>/.system_generated/logs/transcript_full.jsonl`
  under the worker's home), and marks a cut there with `<truncated N bytes>`.
  After a turn replies, Ensemble reads that record. If it shows the turn's
  message cut, the attempt fails as `agy-prompt-cut` (`agy.prompt-cut`,
  unclassified) instead of answering. The message gives the bytes kept and
  cut and names the record. The attempt retries within the bound like any
  other failure. A one-shot retry is a fresh worker sent the whole prompt;
  a held session's retry sends the whole turn again rather than a
  correction, since the session never held the turn whole. The same holds
  for a held turn that agy cut and that then ended without a reply, at a
  deadline for instance: the cut is found when the retry is prepared, and
  shapes the retry's message without being added to the earlier attempt's
  record. Each retry's message is judged on its own. Where
  the record is absent or unreadable, the turn's answer stands.
- **What agy leaves behind:** agy creates a conversation database under
  `~/.gemini/antigravity-cli/conversations/`, even for a session that only
  lists models or checks a strip. Ensemble removes the conversation from
  history once the worker has stopped and any run record has captured all
  its turns. A failed transcript write leaves the conversation in place.
  Ensemble warns on stderr if it cannot confirm ownership or removal.
  Each process also leaves a presence lock, which agy never removes.

### Budgets

A call checks its engine's token ceiling (`--budget`) before it joins the
concurrency queue, and again when a fallback step moves it to another engine.
A session turn checks the ceiling at each `send()`, before queueing. Once
spend reaches the ceiling, admission throws a budget-exhausted error; a
ceiling of 0 admits no dispatch and says so.

The refusal names the dispatch, fallback dispatch (with its agent id), or
numbered session turn it blocked. An ordinary dispatch includes its label
and phase when available; the phase comes from the call's `phase` option or
the current `phase()` title. Calls with neither retain `refused dispatch`.
A session's first `send()` is `session turn 1`, even when admission refuses
it before the worker opens; a refused send does not advance the turn number.
Earlier targets or session turns may already have run and caused side effects.

Every call admitted below the ceiling still runs, including calls waiting
in the concurrency queue when spend reaches the ceiling. Admission is not
checked again when a queued call starts or retries on the same engine, so
the whole admitted backlog can overshoot the ceiling, with each call
running up to its retry bound.

### Whole-run timeout and interrupts

When `--timeout` expires or SIGINT, SIGTERM or SIGHUP arrives, the run exits
non-zero (1, 130, 143, or 129) and prints the partial-result envelope with every completed
worker's output. See [How a run ends](cli.md#how-a-run-ends).

## Multi-turn sessions

`session(options)` creates a persistent worker on any engine and returns a
handle whose `send(prompt, { schema? })` runs one turn against the same worker
each time. A follow-up turn reaches a worker that still holds the
context of its earlier turns, rather than a fresh worker that has to be
briefed again.

```js
const builder = session({ engine: "claude", model: "opus", label: "builder" });
await builder.send("Implement the parser described in docs/parser.md.");
const report = await builder.send("Run the tests and report any failures.", {
  schema: { type: "object", properties: { failures: { type: "array" } } },
});
await builder.close();
```

- **Fixed at creation:** `engine` or `target`, `model`, `effort`, `fallback`, `cwd`,
  `isolation`, `timeoutMs`, `maxAttempts`, `label`, `phase`, `strip`, `lean`,
  `stalenessMark`, `compaction`, and `identity`. `session()` refuses any other key, `schema`
  included, before the worker spawns. The fallback chain applies to the first turn
  only: the target that answers it fixes the session's engine and model for its life
  (`handle.engine` reports it), and a later turn's availability failure fails
  that turn. Changing model or effort would invalidate the session's prompt
  cache, so a change of model means a new session.
- **Per turn:** only `schema`. Each turn has the same contract as a one-shot
  `agent()` call — a validated value, the reply text, or `null` — and a failed
  turn leaves the session usable unless its worker was lost. Creating a session spawns nothing; the
  worker starts at the first `send()`.
- **Identified turns:** `identity: true` at creation makes every `send()`
  resolve `{ label, phase, output, failure, answeredBy }`. `failure` is `null` for a
  successful answer, including a valid JSON `null`; a failed turn carries
  its recorded failure message. A budget refusal retains the explicit session
  phase, or the current `phase()` title at `send()` when no phase was set,
  without creating a queued worker or an agent record. The option cannot vary
  per turn.
- **Turns are sequential:** calling `send()` while a previous send is
  unsettled throws, as does `send()` after `close()` or after the run ends.
- **Concurrency and budget are per turn:** a turn holds its engine slot from
  dispatch to settlement, an idle session holds no execution slot, and each turn's
  budget check happens at its own dispatch.
- **Prompt caching:** Claude Code fixes the subscription prompt-cache TTL at
  one hour. Ensemble does not request a TTL for Claude workers. That lifetime
  does not guarantee a cache read on the next turn. Claude Code places cache
  breakpoints in the continued request; observed follow-ups with different
  breakpoint placements have re-created different amounts of the prefix,
  even when sent to the same held session immediately. The request records
  do not expose the provider's cache decisions. Judge a held worker's cost
  from the run record's per-turn `cacheReadTokens` and `cacheCreationTokens`
  figures, which reflect the engine's reported reads and writes.
- **Staleness:** `handle.stale` becomes `true` once the idle time since the
  last turn reaches the threshold — one idle hour on Claude, 60 idle minutes on
  Codex, five idle minutes on agy, the prompt-cache lifetime its operator
  reports, and on opencode and zcode the threshold the machine configuration
  declares, for the model in
  [`opencode_models`](configuration.md#opencode_models) or for the model's
  provider in [`zcode_providers`](configuration.md#zcode_providers), with no
  mark where it declares none — and `handle.idleMs` gives the idle time. It is advisory: a send to a
  stale session still runs, and the script decides whether to pay for the
  re-read or start a fresh worker. `stalenessMark: false` turns the mark off
  for that session. `handle.stalenessMark` reports whether the mark is enabled,
  including before the first turn. `handle.staleAfterMs` gives the active
  threshold, or `null` when marking is disabled or the engine has no
  threshold for the session's model. A Claude session below this
  idle threshold may still miss the prompt cache.
- **How full the context is:** `handle.contextTokens` is the number of tokens
  the worker's context held at its last model call, as its engine reported it,
  and so about what the next turn starts from. It is one call's figure, never
  a sum over a turn's calls, and `handle.contextWindow` is the size of the
  window it fills. Both follow the turn as it runs, and a failed or retried
  turn updates them too. Either is `null` while the engine has not told it:

  | Engine | `contextTokens` | `contextWindow` |
  |---|---|---|
  | Codex | Yes | Yes, as Codex counts it |
  | agy | Yes | Yes |
  | Claude | Yes, from the worker's own calls, not its subagents' | `null` |
  | opencode | Yes, from the worker's own steps | `null` |
  | zcode | Yes, from the worker's own requests | Yes, as `zcode models` lists it for the session's model |

  Each turn's agent record keeps its last figure in
  [`context`](run-records.md#agent-records).
- **Compaction:** an engine compacts a conversation by replacing it with a
  summary, so later turns no longer pay to read all of it. `compaction` at
  creation sets how the engine's own automatic compaction runs, and
  `handle.compact(focus?)` compacts the session now:

  ```js
  const builder = session({
    engine: "codex",
    compaction: { atTokens: 120_000, prompt: "Summarise the plan, the open questions and every file changed." },
  });
  await builder.send("Implement the parser described in docs/parser.md.");
  if (builder.contextTokens > 80_000) await builder.compact();
  ```

  `atTokens` is how full the context gets before the engine compacts it.
  `prompt` is what every summary of the session is written to, and `focus`
  says what this one summary should keep. Each engine does what it can:

  | Engine | `atTokens` | `prompt` | `compact()` | `focus` |
  |---|---|---|---|---|
  | Codex | Yes, at the latest as the next turn starts | Yes, in place of Codex's own, except where the model provider's service writes the summary | Yes | No: the session's `prompt` applies |
  | Claude | Yes | Yes, added to Claude Code's own, up to 10,000 characters. Not on a `lean` session | Yes | Yes |
  | opencode | Yes | Yes, in place of opencode 1's own and added to opencode 2's | Yes | Yes |
  | agy | No: it has no setting for it | No: it has no setting for it | Yes | Yes |
  | zcode | No: it compacts at a point it works out from the model's limits, with no setting for it | No: its instructions are fixed, with no setting for them | Yes | Yes |

  A threshold brings compaction forward. It never puts it off past the point
  the engine keeps to by itself, which is about 90% of the model's window on
  Codex and is set by the model's own limits on Claude and opencode. On
  opencode that point keeps a reserve free: opencode's own, or the one your
  opencode configuration sets. Where opencode does not show the limits or the
  reserve, the run says so and leaves the threshold off for the rest of
  that session, even if the turn that tried to read them fails. On an
  engine without one, compare `contextTokens` and call `compact()`.

  Codex has the provider's service write the summary, with no prompt of the
  session's, on its own `openai` and Amazon Bedrock providers, and on a
  provider of your own named `OpenAI` or `azure`, at an Azure address, or
  declared with `capabilities = { remote_compaction = "v2" }` in Codex's
  configuration. Declaring `"unsupported"` there instead makes the `prompt`
  apply, on a provider of your own. Where Ensemble cannot tell which kind a
  provider is, it says that the `prompt` may go unused.

  Claude Code takes the `prompt` from a `PreCompact` hook in the settings of
  the worker's own session, and opencode 2 from a plugin written for each
  launch. Where hooks or plugins are turned off in the operator's settings,
  the session's first compaction shows it, and the run then says that the
  `prompt` is not applied. On opencode 2 a `focus` goes the same way, and its
  loss is said too, while `compact()` still resolves `true`.

  On opencode 1, an `OPENCODE_CONFIG_CONTENT` that is JSONC only once opencode
  has expanded its `{env:...}` and `{file:...}` references, as with an
  unquoted number, leaves the settings nothing to join. They are then not
  applied, and the run says so. A `compact(focus)` there resolves `false`.

  Asking an engine for something it cannot do never stops the session. It is
  warned of and recorded as any other
  [unsupported option](#unsupported-options) is: a setting or `compact()`
  itself once, on the turn where it is found, with every later turn's record
  repeating it, and a `focus` on each compaction made without it. The
  settings are judged on the engine that takes the session, so after a
  fallback step they are judged again on the next one.

  `compact()` resolves `true` once the engine shows that it compacted the
  conversation. On agy a checkpoint confirms the request even if the
  follow-up fails. That failure remains in the attempt record. A checkpoint
  found before submission belongs to the earlier turn.
  If opencode's export after the request is unreadable, `compact()` returns
  `false`, clears `contextTokens` and reports the unknown outcome on stderr.
  The first readable export becomes the new baseline. Any completed summary
  it shows for the first time counts once on the attempt that finds it.
  Only the summary message's own spend counts. Anything it leaves unknown
  stays unmeasured. A late summary cannot confirm a request opencode declined.

  `compact()` also resolves `false` where the engine did not compact, and before the
  session's first turn. An engine can refuse, as opencode 2 does while there
  is little to summarise. A compaction runs as one of the session's turns:
  `send()` throws until it settles, it holds an engine slot, the spend the
  engine reports for it counts towards the budget, the session's `timeoutMs`
  bounds it, `handle.turns` counts it, and it has an agent record of its own.
  It is attempted once, whatever `maxAttempts` says. It throws where `send()`
  would: while another turn is unsettled, after `close()` and past the budget.
  Claude Code can still be compacting after a timeout. The next `send()` or
  `compact()` waits for that command to finish before submitting anything.
  On Codex, Ensemble asks the worker to interrupt a timed-out compaction.
  The next request waits until Codex reports completion, a terminal error
  or a refusal to start. The run records any summary the worker completed
  in the meantime.
  If either wait times out, the new request stays unsent. On Claude the wait,
  delivery and collection share the attempt's deadline. The last transcript
  read on failure still counts towards context and compaction reporting.
  A turn without a fresh measurement leaves its record's context empty, even
  where the handle still has a measurement from a previous turn.
  The budget does not count what a summary cost on Claude, whose transcript
  does not tell it, or on Codex where the provider's service writes it.

  After a compaction `contextTokens` is what the engine says is left, or
  `null` until the next turn where it does not say: on Claude, opencode and
  zcode, and on agy without a `focus`. A comparison such as
  `handle.contextTokens > 80_000` is then false, so it does not ask again at
  once. An engine can keep the latest messages, or part of them, beside the
  summary, so a session whose bulk is one long prompt gets little smaller.
- **Claude idle lifetime:** Ensemble keeps a private, input-free attach
  client for the held worker's lifetime and repairs that attachment if the
  client exits. Repair failures are reported per session and do not stop
  observations or repairs for other held workers. It sends no keep-alive
  model turns. Claude Code 2.1.322
  retires eligible unattached, settled background sessions after a one-hour
  grace, checked once a minute; memory pressure can reduce the grace to one
  minute. Attached clients exempt the worker from that retirement. A daemon
  crash, external removal or another native failure can still lose the
  session; an attachment preserves the live conversation, not a backup of it.
- **Lost workers:** `handle.lost` becomes `true` once the session's engine
  has found its worker gone for good — not closed by the script or the run.
  The run says so on stderr when the engine observes it and records a
  `lost` entry in the manifest's `session_events`, whether or not a turn was
  running. A send to a lost session still dispatches, fails on one
  `session-lost` attempt without a retry, and resolves `null`; the context
  the worker held is gone, so start a fresh session and brief it again.
  `false` means only that no loss has been observed.
  On Claude, loss watching starts when the opening transcript appears. A worker
  that disappears before producing its opening transcript retains
  `claude-first-life-timeout`, so the creating send can retry or use its
  fallback chain.
  On Claude, the roster watch confirms loss after three consecutive
  successful reads without the worker, then reports it immediately,
  including between turns. A failed query is not absence, a returning
  worker resets the count, and intentional close is not loss. The same
  confirmation applies when a send discovers the missing worker first.
  On Codex, the transport observes app-server process exit or terminal pipe
  failure and immediately loses every open session with an established
  thread, including idle sessions. The app-server is shared, so one death
  can lose several sessions. A turn interrupted by that death, and each
  later send, fails under `session.lost` on one `session-lost` attempt,
  without retry or fallback. Failure before a thread is established remains
  a substrate availability refusal. Intentional close is not loss. If the
  script is left waiting on nothing live, the run ends failed with
  `WorkflowUnsettledError`; neither a lost session nor `--timeout` keeps it
  alive. The archive is settled and the completion sentinel is written.
  On zcode, a session is lost when a turn's resume finds it gone (`Session
  not found`); nothing runs between turns, so loss is observed at a send.
  opencode runs nothing between turns either. Ensemble reads the worker's
  session before each later turn, and the session is lost when opencode no
  longer has it.
- **opencode turns:** each turn is an `opencode run` that continues the
  session the first one opened. Ensemble exports the session before a later
  turn as well as after it, which adds about a second a turn on opencode 1 and
  less on opencode 2. If opencode cannot export the session beforehand, for a
  reason other than its being gone, the turn is not sent and the attempt fails
  as an opencode run error, or, where opencode could not be started, as the
  engine being unavailable. The export passes through a file in the launcher's
  temporary directory (`TMPDIR`) whose name is removed before anything is
  written to it. If the opening export cannot be read as JSON or lacks
  an identifiable list of messages, a send still runs. Its answer and usage
  come from the run's own output stream. A compaction needs that list to
  distinguish a new summary from an earlier one, so it stays unsent.
- **Lifetime:** `await handle.close()` ends a session early, once any turn in
  flight has settled, and every session is closed when the run ends. A session cannot outlive its run or be reattached
  by a later run.
- **Records:** each turn is its own agent record with a
  `session: { id, turn }` field. A session using `isolation: "worktree"` works
  in one worktree for its whole life, finalised when the session closes.
- **Claude follow-ups need tmux:** a private attach client loads the complete
  UTF-8 message through Claude Code's external prompt editor, then submits it
  once. The payload stays in a private file, avoiding command-line size and
  per-character input limits. Tasks with leading or trailing whitespace use
  the opening's collision-free task tags, preserving the caller's text inside
  the message boundary. Redelivery repeats that framed copy. Tasks without
  edge whitespace arrive as ordinary typed text, so a leading `/skill` line
  expands, including under a `skills` strip. The delivery pane runs
  `claude attach` directly with `VISUAL` and `EDITOR` set to Ensemble's
  copy helper, so login shell settings cannot change its editor. If the wait
  for a native input dialog to close or for the editor to copy the prompt
  expires, the failure includes a short excerpt of the visible pane or says
  why it could not be captured. Ensemble removes the delivery files and tmux
  server when the attempt ends. The separate lifetime attachment
  remains until the held session closes. It types nothing but the Escape that
  interrupts a turn on a [cleaned message](#characters-claude-code-takes-out-of-a-prompt).
  It loads no tmux configuration and does not appear among your own sessions.
  Delivery requires a new native user row equal to the message sent (or the
  matching command name and arguments for a slash command). Roster activity
  and model output do not prove delivery. Missing or differing text fails with
  `claude-delivery-error`, including UTF-8 lengths and SHA-256 digests for a
  mismatch. Ensemble applies no whitespace conversion to the caller's task;
  delivery compares the complete framed message where tags are needed. Any
  other transformation by native submission still fails equality, and
  [one that only takes out characters that do not show](#characters-claude-code-takes-out-of-a-prompt)
  settles the turn.
  Claude Code can [retry a long message by file](#claude-opening-delivery)
  after a context error. If the rejection reaches Ensemble, the failed
  attempt retains the model's diagnostic.
  Without tmux, follow-ups and corrections fail rather than starting a fresh worker.

## Holds

`await hold({ content, verdicts, timeoutMs? })` pauses the script until
someone outside the run makes a decision, and resolves `{ verdict, note }`.

```js
const { verdict, note } = await hold({
  content: "Three findings survived verification. Open a PR with the fixes?",
  verdicts: ["approve", "reject"],
});
```

### Raising a hold

`content` is what the decider reads (a non-empty string), and `verdicts` the
non-empty list of accepted answers. The hold is published as a JSON file in
its scope's directory under the shared holds root,
`$XDG_DATA_HOME/ensemble/holds/` (normally `~/.local/share/ensemble/holds/`). The file carries everything a
decider needs: the content, the verdicts, a fresh nonce, the path to write the
decision to, and the raiser's liveness evidence. Open holds also appear in the
run's live status file. An optional `timeoutMs` bounds the wait; when it
expires, `hold()` rejects with `HoldTimeoutError`, which the script can catch.

### Scopes

A scope is an opaque key that keeps cooperating sessions on one machine from
seeing, and accidentally answering, each other's holds. Set it once with
`ENSEMBLE_HOLD_SCOPE` and every nested invocation inherits it; the
`--hold-scope` flag or the `holdScope` library option overrides it for one
run. An orchestrating session's own id is a natural value. A run with no scope
raises holds in the default shared scope, which scoped listings never show and
the machine-wide listing always does. The scope is never inferred from the
working directory or process ancestry, and the nonce, not the scope, is what
makes an answer valid.

The raising CLI announces each hold on stderr as a `[hold]` JSON line with
`hold_id`, `event: "raised"`, the accepted `verdicts`, and `answer_commands`
(one shell command per verdict). Each rejected answer produces another
`[hold]` line with `event: "answer-rejected"`, the hold id, rejection reason,
attempted verdict and its availability state, and `answered_by` (or `null`
when the decision file does not name an answerer). Stdout remains the run's
result envelope. Read command strings as JSON before executing them.

### Answering a hold

`ensemble holds answer <hold-id> --verdict <verdict> [--note <note>]` is the
simplest way; see [CLI](cli.md#decision-holds) for its exit codes.

Any process can also answer by hand. Write this JSON to a temporary file
beside the hold's `decision_path`, then rename it into place:

```json
{ "nonce": "<the hold's nonce>", "verdict": "<one of the verdicts>", "note": "optional", "answered_by": "optional" }
```

A stale nonce, an unlisted verdict, or a malformed file is rejected: the file
is consumed, the hold record gains the rejection reason (and the verdict, if
one could be read), and the hold keeps waiting. An invalid answer never
reaches the script.

Feedback appears only once the raiser has polled and judged the answer. Until
then the listing is as it was before the answer: `open` with no rejection
fields for a first answer, and still `bounced` with the earlier rejection for
one that corrects a rejected answer. Neither says that the new answer was
accepted or rejected. The rejection's time — on the listing's `rejected:`
line, and `answer_rejection.rejected_at` in `ensemble holds --json` — has
millisecond precision, so a rejection made in the same millisecond as the
answer can carry the same timestamp: the time is a clue, and a changed
`answer_rejection` record (a different timestamp, reason, or verdict) is what
shows the new answer was judged. An accepted answer removes the hold. A hold can
also go because its `timeoutMs` ran out, because the run ended, or because its
raiser was found dead and the hold retired. Where the difference matters, read
`hold_events` in the run's archive: an accepted answer has an `answered` entry
for the hold, with its verdict. The live status file only stops listing a hold
that has gone, whatever the reason. With recording off, nothing on disk records
the acceptance, so answer with `ensemble holds answer`, whose exit code reports
what became of the answer.

### Listing holds

`ensemble holds` lists the holds in the inherited scope (or every scope when
none is set), `--scope <scope>` names a scope, and `--all` lists every scope.
Each entry shows the hold's id, state, scope, verdicts, a ready
`holds answer` command for each verdict, the JSON and decision path for
answering by hand, content, the latest rejection's reason and time, and the
raising run's workflow name, phase, archive path, and agent counts as of the
raise. The archive path is left out where the run has none, as with recording
off. A listed hold is `open` or `bounced` (a rejected answer is waiting to be
corrected). A hold whose raiser is provably dead is retired by whichever
listing or run observes it and reported as `retired`, so the listing only
shows holds that can still be answered.

Every raise, answer, rejected answer, and timeout is recorded in the raising
run's `hold_events`, including who answered; accepted answers also carry their note. A retirement is
recorded by the run whose startup sweep observed it; one observed by a
listing is not recorded.
