# Configuration

Ensemble needs no configuration to run Codex, Claude, agy and zcode workers.
opencode workers need the models they may use declared in the machine
configuration file.

## How settings resolve

Worker scope grouping, the agent ceiling, each engine's concurrency cap,
the durable run record and its retention, and the live status file each resolve independently
through these layers, highest first:

1. A command-line flag (worker scope grouping, agent ceiling and concurrency
   caps; see [CLI](cli.md)).
2. An `ENSEMBLE_` environment variable.
3. The machine configuration file, `$XDG_CONFIG_HOME/ensemble/config.json`
   (normally `~/.config/ensemble/config.json`).
4. The built-in default.

The run record's manifest records the effective agent ceiling and
concurrency caps with the layer that supplied each (`flag`, `env`,
`config-file`, or `default`).

## Defaults

| Setting | Default |
|---|---|
| Concurrency cap | `codex` 12, `claude` 12, `opencode` 2, `agy` 12, `zcode` 12 workers at once |
| Worker scope grouping | `worker` |
| Agent ceiling (all engines together) | Unbounded |
| Durable run record | On, stored under `$XDG_DATA_HOME/ensemble/` (normally `~/.local/share/ensemble/`) |
| Run record retention | 30 days after the run finished |
| Live status file | On, stored under `$XDG_DATA_HOME/ensemble/status/` |
| Token budget per engine | Unbounded (set per run with `--budget`) |
| Whole-run timeout | None (set per run with `--timeout`) |

Calls beyond an engine's cap queue for that engine. With an agent ceiling set,
a worker takes both its engine slot and a ceiling slot in one admission
decision, or queues holding neither. When capacity frees, the longest-waiting
eligible worker starts; a worker whose engine is still full is skipped so it
cannot block another engine. A call keeps its slots across its retries,
worktree clean-up, and archiving; a fallback step to another engine releases
them and is admitted again on that engine. Child workflows share their
parent's ceiling. Neither `agent()` nor a script's `defaults` can change the
ceiling. When the run ends, calls still queued are rejected without
starting.

## Machine configuration file

The file is optional; an absent file is normal and silent. It uses schema
version 1:

```json
{
  "schema_version": 1,
  "agent_ceiling": 2,
  "worker_scope": "worker",
  "concurrency": {
    "codex": 4,
    "claude": 2,
    "opencode": 1
  },
  "run_record": {
    "enabled": true,
    "dir": "/path/to/records",
    "retention_days": 90
  },
  "status": {
    "enabled": true,
    "dir": "/path/to/existing/status-directory"
  },
  "worker_environment": {
    "claude": {
      "ANTHROPIC_BASE_URL": "https://gateway.example",
      "ANTHROPIC_AUTH_TOKEN": { "file": "~/.config/ensemble/keys/gateway" }
    },
    "codex": { "OPENAI_BASE_URL": "https://codex-gateway.example" }
  },
  "opencode_models": {
    "glm-5.2": {
      "provider_model": "openrouter/z-ai/glm-5.2",
      "family": "glm",
      "billing": "pay-as-you-go"
    }
  },
  "targets": {
    "doer": { "engine": "codex", "model": "gpt-6.1-sol" },
    "reviewer": {
      "engine": "claude",
      "model": "claude-opus-5-5",
      "fallback": [{ "engine": "codex", "model": "gpt-6-astra" }]
    }
  },
  "fallback": {
    "codex:gpt-6.1-sol": [{ "target": "reviewer" }],
    "codex": [{ "engine": "claude", "model": "claude-opus-5-5" }]
  },
  "model_families": {
    "house-coder": "qwen"
  },
  "zcode_providers": {
    "gateway": { "stale_after_minutes": 60 }
  },
  "single_family_notice": true
}
```

| Key | Type | Description |
|---|---|---|
| `schema_version` | integer | Must be `1` |
| `worker_scope` | `"worker"` or `"run"` | Systemd scope grouping for workers |
| `agent_ceiling` | integer | Maximum workers running at once across every engine |
| `concurrency.<engine>` | integer | Maximum workers running at once on that engine |
| `run_record.enabled` | boolean | Whether runs write a durable run record |
| `run_record.dir` | string | The record store's data home (see below) |
| `run_record.retention_days` | integer or `"off"` | Days a finished run's record is kept before it is removed; `"off"` keeps every record (see [Run record retention](#run-record-retention)) |
| `status.enabled` | boolean | Whether runs publish a live status file |
| `status.dir` | string | Directory for live status files; must already exist while status is on |
| `worker_environment.<engine>` | object | Environment variables injected into that engine's workers, each a string or `{ "file": "<path>" }` naming the file that holds the value (see [`worker_environment`](#worker_environment)) |
| `opencode_models` | object | The models opencode workers may use |
| `effort` | object | Machine bounds and per-model native level maps (see [effort](#effort)); no flag or environment variable |
| `targets` | object | Your own names for an engine, with or without a model and a fallback chain |
| `fallback` | object | Fallback chains keyed by `engine:model` or `engine` |
| `model_families` | object of strings | The family each named model belongs to, outranking Ensemble's own grouping (see [`model_families`](#model_families)) |
| `zcode_providers` | object | What the machine declares about each zcode provider: the idle minutes after which a held worker on it is marked stale (see [`zcode_providers`](#zcode_providers)) |
| `single_family_notice` | boolean | Whether a run whose workers all resolved onto one model family says so at its end; defaults to `true` (see [`single_family_notice`](#single_family_notice)) |

Every numeric value must be an integer of at least 1. The file is strict: an
unsupported `schema_version`, an unknown key, an invalid value, an unreadable
file, or invalid JSON stops the run before any worker starts, naming the file
and the key where applicable. A newer `schema_version` is reported as a file
written for a newer Ensemble, with a recommendation to upgrade Ensemble; this
check precedes unknown-key validation.

### `worker_environment`

Declares environment variables to inject into the workers Ensemble dispatches,
per engine: a variable declared for `claude` reaches Claude workers only.
Injected values override inherited ones for that engine's workers, apart from
two variables Ensemble sets on every Claude worker itself
(`CLAUDE_CODE_SANDBOXED` and `ENSEMBLE_CLAUDE_WORKER`) and the SSH
variables it withholds from [agy workers](workflow-scripts.md#agy-workers)
where agy finds its sign-in only without them. Everything undeclared
is still inherited from the launching process, apart from the run settings
withheld from Claude processes (below). A value is a string, or an object
naming the file that holds it; unknown engines and any other value fail the
run. This section exists only in the configuration file — there is no
environment variable or flag for it — so that it holds even for runs whose
parent environment cannot be relied on.

#### Keep a key in a file of its own

An agent that prints the configuration to read a setting sends whatever the
file holds to its model provider, and the run record keeps the transcript. So
write no key in it. Give the variable the path of a file that holds the key:

```json
"worker_environment": {
  "claude": { "ANTHROPIC_AUTH_TOKEN": { "file": "~/.config/ensemble/keys/gateway" } }
}
```

The path is absolute or starts with `~/`; any other path fails the run. The
value is the file's text without the line endings that close it. Any variable
can be kept this way, for any engine.

Ensemble reads the file when it dispatches a worker, so a replaced key reaches
the next worker without a new run. Codex workers are the exception: they share
one app-server, which keeps the values it was started with. The files are also
read before each later turn of a
[held session](workflow-scripts.md#multi-turn-sessions). A file that is
missing, unreadable, empty, not a regular file or holds a NUL byte refuses the
dispatch before the engine starts. The error names the entry and the file, and
never the contents. The refusal advances the call's fallback chain, as for any
engine that cannot be reached. A later turn of a held session has no chain, so
there the refusal spends the turn's attempts and `send()` resolves `null`. A run that never uses that engine
does not need the file.

To move a key that is written inline without printing it, put your own engine
and variable in both `jq` commands. They are written for a configuration in its
default place, `~/.config/ensemble`; where `XDG_CONFIG_HOME` moves yours, change
that directory in the `cd` and in the `file` value:

```sh
cd ~/.config/ensemble && (
  umask 077
  set -C
  mkdir -p keys &&
  jq -er '.worker_environment.claude.ANTHROPIC_AUTH_TOKEN | strings' config.json > keys/gateway &&
  jq '.worker_environment.claude.ANTHROPIC_AUTH_TOKEN = {"file": "~/.config/ensemble/keys/gateway"}' config.json > config.json.new &&
  mv config.json.new config.json
)
```

The commands stop, with the configuration unchanged, where the key file already
exists or the entry is not a value written inline. A key file that was already
there may hold the only copy of a key moved earlier, so look before removing
one; a stop on the entry leaves a new, empty file to remove.

Every copy of Ensemble on the machine reads this one file, and one too old to
know the `file` form refuses every run over it, so upgrade the others first.
Replace, as well as move, a key that has already been printed into a
transcript.

A key written inline goes on working. While one is there, each run says so on
stderr, naming the entry and never the value:

```text
[configuration] <path> holds what looks like a credential in worker_environment.claude.ANTHROPIC_AUTH_TOKEN, so printing the file shows it; …
```

An entry is taken for a credential when its name ends in `KEY`, `TOKEN`,
`SECRET` or `PASSWORD` and its value is at least 16 characters with no space,
and does not start like a path.

#### When a declared key is refused

A declared key is given to the worker whatever account the engine is signed in
to, so signing in does not mend a wrong one. Where the provider refuses a
worker's credentials and the engine has a credential declared here, the
`authentication-failure` names the entry first, with the file for a value kept
in one:

```text
claude authentication failed. Its workers are given the credential declared in Ensemble's configuration as worker_environment.claude.ANTHROPIC_AUTH_TOKEN (read from ~/.config/ensemble/keys/gateway). Correct it there: signing in does not change it. …
```

For Claude these variables count as its credential: `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_FOUNDRY_API_KEY`,
`ANTHROPIC_FOUNDRY_AUTH_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK`. Claude Code sends
the headers in `ANTHROPIC_CUSTOM_HEADERS` beside whatever it signs with. The
failure names that entry too, after any of the others, since a gateway can read
a credential from a header. Where it is the only entry named, the sign-in step
follows.

On the other engines the model provider's configuration chooses the variable and
can call it anything. The failure names every entry that could be a credential,
those named like one or kept in a file first, and the engine's sign-in step
follows in case the provider reads none of them. Left out are an entry declared
as an empty string and, unless its name has a credential's word in it or its
value is kept in a file, one whose value is `true`, `false`, a path that exists
or starts with `~/`, `./` or `../`, or a URL with no `@` or `?` in it.

For a [lean](workflow-scripts.md#lean-workers) opencode worker the step that
follows the entries is to drop `lean`, and no sign-in step is named: the lean
start withholds credentials that signing in would not restore. Such a worker's
failure can be an `authentication-failure` where the provider did not refuse the
credential itself, as on any 403. It then names no entry and says only to drop
`lean`.

Ensemble's own words never hold the value. A provider can quote the key it
refuses, and its diagnostic is kept as it was written: in the error and in the
[run record](run-records.md), which is unredacted. A retried worker is given
neither that diagnostic nor the step that mends it.

#### How the values reach a worker

Claude workers are served by Claude Code's per-user background daemon, whose
environment predates the run. Ensemble therefore delivers their declarations
through a private per-dispatch settings file (`claude --bg --settings`) whose
`env` block Claude Code layers over your own settings: declared keys win,
nothing else is touched, and the file is removed when the session stops. The
file's directory also holds the launcher's owner evidence (`owner.json`). The
next run that dispatches a Claude worker removes a directory whose owner
evidence shows its launcher is gone; a live launcher's directory, or one whose
owner cannot be judged, is never touched.

When `CLAUDE_CONFIG_DIR` is set, transcript discovery reads its `projects/`
directory. A declared worker value overrides the launcher's inherited value,
matching the directory used by the Claude processes; otherwise discovery uses
`~/.claude/projects/`.

Follow-up turns to a held Claude session use its external prompt editor through
a private tmux attachment. The attach client receives the declared variables
from a tmux server started for that one injection, so declared values never
appear on a command line, where other local users could read them. Its
`VISUAL` and `EDITOR` point at a private copy helper for that delivery; the
worker and your editor settings keep their configured values.

Any `claude` process Ensemble launches can start the per-user daemon when it
is not already running, and that daemon then serves every later Claude session
on the machine. So that one run's settings do not leak into later sessions,
the run's own `ENSEMBLE_` settings (`ENSEMBLE_RUN_RECORD`,
`ENSEMBLE_RUN_RECORD_DIR`, `ENSEMBLE_RUN_RECORD_RETENTION_DAYS`,
`ENSEMBLE_STATUS`, `ENSEMBLE_STATUS_DIR`,
`ENSEMBLE_AGENT_CEILING`, `ENSEMBLE_CONCURRENCY_*`, `ENSEMBLE_HOLD_SCOPE`, and
`ENSEMBLE_CALLER_IDENTITY`, `ENSEMBLE_WORKER_SCOPE`) are withheld from every `claude` process Ensemble
launches; a `worker_environment` declaration of one of those names is still
injected. Codex, opencode, agy and zcode workers end with the run and inherit those
variables normally. A nested `ensemble` invocation inside a Claude worker
therefore resolves those settings from the machine configuration and the
defaults. The hold scope is the exception: it is passed to the worker session
through the settings file, so nested invocations still share it.

Each session's settings file remains available until Ensemble stops the
session, including when dispatch returns before `claude --bg` finishes.
Stopping the session removes its settings file.

For the same reason the daemon must not live in the launcher's own cgroup: a
memory limit or an ending there would take every Claude session on the
machine with it. Where a systemd user manager is reachable, Ensemble runs
each `claude` (and `tmux`) process it launches in a transient scope of its
own (`systemd-run --user --scope`) in the parent of the slice that holds the
launcher — a launcher in `agents-run1.slice` launches into `agents.slice`, one
in `agents.slice` or `app.slice` into the user manager's root — so a daemon
one of them starts sits outside the box the launcher's slice draws. The
process keeps its streams, environment, working directory and exit status.
Without a reachable user manager the process is launched directly. A reachable manager
that refuses the control-command scope fails that command; Ensemble does not
retry inside the launcher's box, where it could start the shared supervisor.
The best-effort worker placement below concerns adoption of existing processes.

Cancelling a control command — a Claude dispatch whose caller gave up
waiting, or a run ending while a dispatch waits for its session — signals
that command's own process alone: SIGTERM, then SIGKILL two seconds later,
with a further second for its output to close. Its process group, its
descendants and its scope are left alone, so a supervisor the command started
keeps serving every other session. A dispatch cancelled before its session
was accepted leaves Ensemble owning the dispatch's name until the run ends:
a session the supervisor registers under that name is then stopped and
removed with its settings file. Where the run's end cannot confirm that —
the roster cannot be read, the session's teardown is not confirmed, or no
session had registered when it looked — stderr says so:

```text
[claude] launch <name> not reclaimed: <reason>; a session under that name is left for the operator
```

A dispatch cancelled before registration holds no prompt, since Ensemble
submits the opening only after registration. A registered tool-surface probe
holds only its nonce marker. Probe cleanup phases use independent deadlines;
unconfirmed probe-session teardown reports this same event and retains the
settings rather than claiming the session was reclaimed. `claude agents`
lists it by that name, and `claude stop` and `claude rm` end it. Its settings
file is left for the next launcher's sweep,
which removes it once this launcher has ended. Library event listeners
receive `claude/launchUnreclaimed` with the dispatch name and the reason.

Claude sessions and the Codex app-server are placed in transient scopes in
the slice that holds the launcher. `worker_scope` chooses one scope per Claude
worker and one for the run's shared Codex app-server (`worker`, the default),
or a scope shared across engines in the run (`run`). Codex workers are
threads of one process, so they share a scope even in `worker` mode. `ENSEMBLE_WORKER_SCOPE`
overrides the file; `--worker-scope worker|run` overrides both.

A launcher directly in the user manager's root slice (`-.slice`) keeps its
workers in that root slice. Its control commands also use root-slice scopes
separate from the launcher's own scope; the root slice has no higher user
slice.

The daemon forks each Claude session in its own cgroup, and the roster
(`claude agents --json`) names that process by `pid` shortly after registration.
Ensemble moves the process and its descendants when the pid appears, and
moves a session the daemon restarts under a new pid through a run-owned roster
watch, including while the session is idle between turns or after its last
turn. One roster read serves all owned Claude sessions on each watch cycle;
the watch ends when their sessions stop. Turn polling also checks placement.
Unexpected watch failures produce a bounded stderr notice and are retried.
Codex
placement is attempted before the app-server's protocol handshake. Placement
is best-effort: without a reachable user manager workers run where they
started; manager refusals do not fail dispatch, and a manager that has not
answered a request within five seconds counts as refusing it. A scope it was
asked to create and may have made anyway is still stopped with the rest.
A placement is reported only once the user manager reports its scope active.
When a process exits while the manager is moving a new scope's processes, the manager fails that scope with the
others already inside; Ensemble then creates a replacement scope, named as the
first with `:<n>` before `.scope`, around the processes still running. Claude
placement refusals are retried within the registration settle window and on
subsequent roster polls, even when the PID has not changed. A changed refusal and its recovery are
reported on stderr; library event listeners receive
`claude/workerScopePlacement` with the session ID, name, PID and outcome
(`refused` with a bounded reason, or `placed` with the scope unit). Repeated
identical refusals do not repeat the notice. Linux keeps memory already charged
before a move in the original cgroup. Run teardown stops the scopes Ensemble owns;
Claude control-command scopes and the shared supervisor are outside that
ownership.

Under `worker`, each opencode command, ZCode command and agy ACP worker
takes its own scope. Under `run`, each takes a subgroup of the shared scope.
Descendants inherit that placement, so an attempt can stop its commands
while other workers continue. If the manager cannot provide a scope or subgroup, the
command uses a process group. A stop
an attempt makes before the run ends discloses unconfirmed reach on the attempt
record and stderr, without changing the attempt's or run's outcome. A command
the run's own ending cuts short there produces a teardown failure because
descendants that left the group cannot be confirmed stopped.

The `git worktree add` that makes an isolated worktree takes a scope of its own
under either setting, apart from the workers' scopes. It is stopped only when
the worktree is given up; what a hook started for a worktree that was made
keeps running. Without a scope, Ensemble ends the processes it can trace to
that git and reports the worktree as not certainly gone, since one it could
not trace may still write it back.

Stopping a scope ends every process in it, including one a worker started in
a session of its own or one reparented away from the worker. Each scope but a
given-up worktree's gets SIGTERM, then SIGKILL two seconds later, and three
more seconds to be seen empty. An opencode 2 worker is first given up to five seconds to cancel its
turn (see
[Stopped opencode 2 workers](workflow-scripts.md#stopped-opencode-2-workers)).
The run reads the scope's own cgroup to confirm that nothing is left.
A scope still holding processes after that, or one the user manager would not
report on, is a teardown failure: stderr names the unit and what was
observed, and the run ends `failed` (see
[How a run ends](cli.md#how-a-run-ends)).

The scope of a worktree that is given up gets SIGTERM, then SIGKILL two seconds
later, and one more second to be seen empty. One that is not is no teardown
failure: the error that says the worktree could not be made gives it among
what was left behind.

> [!WARNING]
> Relocate the run record with `ENSEMBLE_RUN_RECORD_DIR`, not by pointing
> `XDG_DATA_HOME` at another directory. Claude Code keeps its own data under
> `XDG_DATA_HOME` too, and a Claude dispatch that starts the daemon under a
> changed value leaves the daemon using it for every later background session.

### `opencode_models`

Declares the models opencode workers may name. It is the whole catalogue:
Ensemble ships no models, so without this section every opencode call is
refused before its worker spawns, with an error naming `opencode_models` and
the resolved configuration file path. Like `worker_environment`, it exists
only in the file. An unregistered model's refusal names the rejected model,
the registered choices and this same configuration location.

Each key is the name an `agent()` call passes as `model`; a call may also name
the entry by its route. A key or route that would name two entries is invalid.

| Field | Required | Description |
|---|---|---|
| `provider_model` | Yes | The `provider/model` route that `opencode run --model` takes |
| `display_name` | No | Display name; defaults to the key |
| `family` | No | The entry's model family. It outranks [`model_families`](#model_families) and Ensemble's grouping of the key and route |
| `vision` | No | Whether the model accepts image input; defaults to `false` |
| `billing` | No | `pay-as-you-go` or `self-hosted` |
| `variants` | No | The served variants the model accepts as `effort` |
| `stale_after_minutes` | No | A whole number of idle minutes after which a held worker on this model is marked stale (see [Sessions](workflow-scripts.md#multi-turn-sessions)). Prompt-cache lifetimes differ from provider to provider, so Ensemble assumes none: without this its held workers are never marked |

A request for a variant the entry does not declare is
[not sent](workflow-scripts.md#unsupported-options): the worker runs at the
model's default. Take variants from the provider's own listing: opencode 1
forwards one the provider does not know without complaint, and opencode 2 fails
the run, which Ensemble records as an effort rejection and tries again at the
model's default.

### `targets`

Binds names of your choosing to an engine, with or without a model, and
optionally a fallback chain. A workflow names one through `target` in place
of `engine` and `model` (see
[Named targets](workflow-scripts.md#named-targets)), and `ensemble agent`
through `--target`. One edit here moves every workflow on the machine that
uses the name: onto another model, or off a misbehaving model family, with no
script edited. Ensemble ships no names. Machine-level bindings live only in
the file; a library caller can pass `namedTargets: { bindings, source }` to
`createRuntime`, where `bindings` has this section's shape and `source` names
the configuration source for errors and records. These bindings meet the
same validation rules before the runtime builds its engine registry.

Each key is a name; the value is its binding:

| Field | Required | Description |
|---|---|---|
| `engine` | Yes | `codex`, `claude`, `opencode`, `agy` or `zcode` |
| `model` | No | The model to dispatch. Without it, the call takes the script's `defaults` model for the bound engine, else the engine's own default on Codex, Claude and agy, as a call that pins no model does. opencode and zcode have no default, so there the call is refused before it spawns |
| `fallback` | No | A fallback chain array. An entry may name another target in this section and takes only its engine and model |

A name may spell an engine's name: names are their own namespace, reached only
through `target`. A binding to an engine other than `codex`, `claude`,
`opencode`, `agy` or `zcode`, a blank model, a malformed chain, or an unknown field stops every
run before any worker starts, naming the key and the file, as does a chain
entry naming a target this section does not bind. An opencode
binding's model is checked against `opencode_models` when a call dispatches on
it, as for a call naming opencode directly.

The binding's chain applies only where neither the call nor the script's
`defaults` block for the bound engine declares one. For a session, that chain
applies only to its first turn; later turns stay on the worker that answered
the first turn.

### `fallback`

Sets machine defaults for calls and session creation. Each key is an engine
name or `engine:model` with the model from the resolved dispatch options. Each
value is a non-empty [fallback chain](workflow-scripts.md#fallback-chains).
Entries may name bindings in `targets`. Ensemble validates every chain when
it reads the file, including chains the run never selects.

A model-specific chain takes precedence over the engine's chain. The call,
script defaults and named-target binding all take precedence over the map.
Use `fallback: false` in a call or in script defaults to stop inheritance.

An entry here, or in a binding's chain, whose effort the
[machine's bounds](#effort) rule out, whether a call brings it or the entry
names it, is [left out for that call](workflow-scripts.md#fallback-chains) and never fails it.

### `model_families`

Assigns models to families by name. Each key is a model name as a call, a
binding or an engine names it — a requested model, an opencode key or route,
or a model an engine reported serving — and each value is the family it
belongs to. An assignment outranks Ensemble's own grouping of model names,
so it places a model the grouping cannot, such as a gateway's own alias, or
moves one it groups wrongly. Keys match exactly. Write a value in the same
spelling as the built-in family it should join (`claude`, `gpt`, `glm`, and
the rest listed under
[Model families](workflow-scripts.md#model-families)); any other value is a
family of its own. Like `targets`, it exists only in the file. A library
caller passes the same map as `modelFamilies`.

### `zcode_providers`

Declares what the machine knows about each zcode provider, keyed by the
provider id `zcode models` lists (`gateway`, `nanogpt`). Each entry may carry
`stale_after_minutes`, a whole number of idle minutes after which a held
zcode worker on that provider's models is marked stale (see
[Sessions](workflow-scripts.md#multi-turn-sessions)). Each provider keeps its
own prompt cache, so Ensemble assumes no threshold: a provider without one
leaves its held workers unmarked. Like `targets`, it exists only in the file.
A library caller passes the thresholds as `zcodeSessionStaleAfterMs`, in
milliseconds keyed by provider.

```json
"zcode_providers": {
  "gateway": { "stale_after_minutes": 60 },
  "nanogpt": { "stale_after_minutes": 5 }
}
```

### `single_family_notice`

When every worker in a run resolved onto one model family, the run says so
at its end: a `[single-family]` line on stderr (see
[CLI output](cli.md#output)) and `single_family` in the run record's
manifest (see [Run records](run-records.md#manifest)). Named targets put a
doer and its reviewer on one family a single binding edit away, and nothing
in the launch would show it. Set `single_family_notice` to `false` on a
machine that runs one family by choice; the manifest then records the switch
as off and the run says nothing.

## Environment variables

| Variable | Description |
|---|---|
| `ENSEMBLE_AGENT_CEILING` | Agent ceiling across all engines. `null` restores an unbounded run over a value in the file; other values must be positive integers |
| `ENSEMBLE_CONCURRENCY_CODEX` | Codex concurrency cap |
| `ENSEMBLE_CONCURRENCY_CLAUDE` | Claude concurrency cap |
| `ENSEMBLE_CONCURRENCY_OPENCODE` | opencode concurrency cap |
| `ENSEMBLE_CONCURRENCY_AGY` | agy concurrency cap |
| `ENSEMBLE_CONCURRENCY_ZCODE` | zcode concurrency cap |
| `ENSEMBLE_RUN_RECORD` | Turns the durable run record on or off |
| `ENSEMBLE_RUN_RECORD_DIR` | The record store's data home |
| `ENSEMBLE_RUN_RECORD_RETENTION_DAYS` | Days a finished run's record is kept, at least 1; `off` keeps every record (see [Run record retention](#run-record-retention)) |
| `ENSEMBLE_STATUS` | Turns the live status file on or off |
| `ENSEMBLE_STATUS_DIR` | Directory for live status files; must already exist while status is on |
| `ENSEMBLE_CALLER_IDENTITY` | Opaque identity of the invoking session, recorded in the manifest's `caller_identity`; `--caller-identity` overrides it |
| `ENSEMBLE_WORKER_SCOPE` | `worker` or `run`; systemd worker grouping, overridden by `--worker-scope` |
| `ENSEMBLE_DISPATCH_REMAP` | Comma-separated [dispatch remap](workflow-scripts.md#dispatch-remap) rules for this launch. Use `--remap` for a glob containing a comma. The flags replace the environment list |
| `ENSEMBLE_HOLD_SCOPE` | Scope for decision holds, inherited by nested invocations; `--hold-scope` overrides it (see [Holds](workflow-scripts.md#holds)) |

The on/off switches accept `on`/`off`, `true`/`false`, `yes`/`no`, or `1`/`0`.
A malformed ceiling, cap, switch, retention period, or directory value that the run would use is
refused before the run starts, naming the variable, the accepted form, and the
value it received; a variable that a flag overrides, or a status directory
while status is off, is not read. `0` is not a valid ceiling or cap. An empty
`ENSEMBLE_CALLER_IDENTITY` or `ENSEMBLE_HOLD_SCOPE` counts as unset.

`ENSEMBLE_CALLER_IDENTITY` does not affect the manifest's `meta.task` grouping
key. With neither the variable nor the flag set, `caller_identity` is `null`.

## Run record and status locations

The run record store's data home defaults to `$XDG_DATA_HOME/ensemble`
(normally `~/.local/share/ensemble`). `ENSEMBLE_RUN_RECORD_DIR` and
`run_record.dir` name that data home — the store root — not its `runs/`
subdirectory: archives land under `<dir>/runs/cwd/…`, so a value ending in
`runs` produces a `runs/runs/` path. Leaving the variable unset falls back to
`run_record.dir`, then to the default location; it never disables
recording. Disable recording with
`ENSEMBLE_RUN_RECORD=off` or `run_record.enabled: false`.
Relative store paths resolve from the launcher process's working directory,
independently of the workflow directory; preflight, the archive and the
completion sentinel use that same absolute path.

The live status file defaults to
`$XDG_DATA_HOME/ensemble/status` (normally
`~/.local/share/ensemble/status`), creating the directory automatically.
This location is independent of the working directory, any `.claude` entry
and archive-directory overrides. Each run publishes
`ensemble.<run-uuid>.local.json`; concurrent runs have separate files.
The CLI announces the exact path on stderr as
`[status-file] {"run_id":…,"status_path":…}` after the first successful write and before workflow execution.
Read that file while the run is active; normal shutdown removes it. Startup
removes leftovers only when owner evidence proves their process has gone.
Directory creation failure produces one `[status]` diagnostic and leaves
publication off for that run. A failed initial write also produces one diagnostic and leaves publication
off for that run, so later activity cannot create an unannounced status file.
Failures after publication produce a diagnostic without stopping the run. If a published directory
is removed, the run continues quietly and resumes publication when the
directory exists again. Disable publication with
`ENSEMBLE_STATUS=off` or `status.enabled: false`.
While status is on, a status directory set by `ENSEMBLE_STATUS_DIR` or
`status.dir` must already exist and allow writing and directory traversal.
Otherwise the run stops before executing the workflow, with one diagnostic
naming the setting, the path as written and as resolved against the calling
cwd, and how to fix it or disable status. A relative explicit path also gets
a note explaining that resolution and how to make it independent of cwd.

See [Run records and live status](run-records.md) for what these files
contain.

### Run record retention

Records of finished runs are removed 30 days after the run finished. Set
another period in whole days, or `off` to keep every record, with
`ENSEMBLE_RUN_RECORD_RETENTION_DAYS` or `run_record.retention_days`. The
variable covers one launch and whatever inherits it; the file covers every
run on the machine, so a longer period belongs there: any run without the
setting clears the store by the default. To keep a few records for good, copy
them out of the store.

Each run started with the `ensemble` command clears the store it writes to,
for every project in it, while its own work goes on. A store moved with
`ENSEMBLE_RUN_RECORD_DIR` or `run_record.dir` is cleared in the same way. A run
with recording off clears it too, since it still leaves a completion sentinel
there. The run does not wait for the clearing: what is left when it ends is
left to the next run. When records were removed, one line on stderr says how
many (see [CLI output](cli.md#output)). A failure to remove one is reported
there and never fails the run. A caller that uses the library without
`runEnsembleCli()` clears nothing.

A run that is still open is never removed, however old it is. The period of a
run that was killed starts when a later run finds it dead. See
[How records expire](run-records.md#how-records-expire) for how a run is
judged finished.

An Ensemble too old to know `run_record.retention_days` refuses every run over
a configuration file that has it, so upgrade every copy on the machine before
adding it.

### Publishing status from a library caller

`resolveStatusDir(env, cwd)` returns the selected path or `null` when disabled.
The automatic data-home directory may not exist yet. `StatusFileWriter` takes
`createDirectory: true` to create it, and `ready()` reports whether the first
snapshot was published. A caller that owns directory creation can use:

```js
const dir = resolveStatusDir(process.env, process.cwd());
const writer = dir === null ? null : new StatusFileWriter({
  progress: runtime.progress, dir, createDirectory: true
});
if (writer !== null) await writer.ready();
// Close the writer when the caller stops publishing.
```

The writer leaves directories untouched unless creation is requested. Explicit
missing directories are rejected by `resolveStatusDir` before writer creation.
Call `await writer.close()` when publication ends. For layer-aware handling,
`resolveAmbientSettings({ env, cwd }).statusDir` exposes both `value` and `layer`;
the CLI creates only its automatic data-home directory.


## Library runtime options

Ensemble can also be used as a library from a source checkout
(`createRuntime()` and the rest of the API exported by `src/index.ts`). The
standalone launcher exports nothing.

These options mirror a CLI run flag, and take the value that flag sets. The
library reads no machine configuration for them, and only one environment
variable: with `holdScope` unset, it applies `ENSEMBLE_HOLD_SCOPE` from its
own environment.

| Option | CLI flag | Default | Description |
|---|---|---|---|
| `budgetCeilings` | `--budget` | Unbounded | Per-engine token budgets, `{ codex?, claude?, opencode?, agy?, zcode? }` |
| `concurrencyCaps` | `--concurrency` | As in [Defaults](#defaults) | Per-engine concurrency caps, `{ codex?, claude?, opencode?, agy?, zcode? }` |
| `agentCeiling` | `--agent-ceiling` | Unbounded | Run-wide agent ceiling; `null` leaves it unbounded |
| `strip` | `--strip` | None | Capabilities stripped from every worker, added to each call's own `strip` |
| `lean` | `--lean` | `false` | Start every worker without the operator's interactive context; per-call `lean: false` cannot lift it |
| `holdScope` | `--hold-scope` | `ENSEMBLE_HOLD_SCOPE`, else the shared scope | Hold scope for the runtime's runs |
| `dispatchRemap` | `--remap` | None | A fresh `DispatchRemap` instance for this run, constructed with an array of rule strings |
| `workerScope` | `--worker-scope` | `worker` | Systemd scope grouping (`worker` or `run`); the library uses the explicit option or its default |

The CLI alone writes the per-dispatch remap line and end-of-run report to
stderr. Library callers can listen for `dispatch/remapped` through
`runtime.onEvent()` and get unmatched rules from `DispatchRemap#unmatched()`.
The instance retains its matches for its lifetime. Use a fresh instance to
track matches for each run independently.

These options have no flag or environment variable:

| Option | Default | Description |
|---|---|---|
| `retryPromiseSilenceTimeoutMs` | 15 minutes | Codex and opencode 2. How long a turn may stay silent after the engine promises to retry before the turn is ended (see [Retry promises](workflow-scripts.md#retry-promises)) |
| `firstOutputTimeoutMs` | 15 minutes | Codex only. How long a started turn may wait for its first output-bearing frame |
| `requestTimeoutMs` | 30 seconds | Codex app-server transport request timeout, and the bound on every agy request but a prompt |
| `claudeSessionStaleAfterMs` | 60 minutes | When a held Claude session is marked stale (see [Sessions](workflow-scripts.md#multi-turn-sessions)) |
| `codexSessionStaleAfterMs` | 60 minutes | When a held Codex session is marked stale |
| `agySessionStaleAfterMs` | 5 minutes | When a held agy session is marked stale |
| `zcodeSessionStaleAfterMs` | None | When a held zcode session is marked stale, in milliseconds keyed by the model's provider; a provider absent from it leaves its sessions unmarked. Pass the resolved [`zcode_providers`](#zcode_providers) thresholds explicitly |
| `workerEnvironment` | None | Per-engine variables injected above inherited values, each a string or `{ file }` naming a file Ensemble reads when it dispatches; pass the resolved `worker_environment` map explicitly |
| `openCodeModels` | None | The models opencode workers may name, in the registry entry shape; the library reads no machine configuration, so without this option every opencode call is refused. An entry's `staleAfterMs` is when a held worker on that model is marked stale; without it the worker is never marked |
| `effortPolicy` | None | Machine effort policy `{ section, source }`, with the [effort](#effort) section and the file it came from; pass it explicitly because the library reads no machine configuration |
| `modelFamilies` | None | The [`model_families`](#model_families) map, outranking Ensemble's grouping of model names wherever a family is judged |
| `namedTargets` | None | The names calls may give as `target`: `{ bindings, source }`, where `bindings` is the `targets` map and `source` the file it came from, which every refusal names. Without it, every named target is refused as unbound |
| `machineFallback` | None | `{ chains, source }`, where `chains` has the shape of the machine `fallback` map and `source` names its source in validation errors |
| `openCodeModelSource` | `{ kind: "caller" }` | Where `openCodeModels` were declared: `{ kind: "machine-config", file }` for models taken from a machine configuration file, `{ kind: "caller" }` otherwise. An opencode refusal draws on it to say where models are declared |

`firstOutputTimeoutMs` is satisfied by any output-bearing turn frame, not only
an agent-message delta; the run record's `first_delta_ms` still measures the
time to the first agent-message delta.

The library inherits the launching process's environment. It reads no machine
configuration automatically: setting `HOME` or `XDG_CONFIG_HOME` alone does not
inject variables declared in `worker_environment`. To use those declarations,
resolve them and pass the map to the runtime:

```js
import { createRuntime, resolveAmbientSettings } from "./dist/src/index.js";

const cwd = process.cwd();
const ambient = resolveAmbientSettings({ env: process.env, cwd });
const runtime = await createRuntime({
  cwd,
  workerEnvironment: ambient.workerEnvironment
});
try {
  const reply = await runtime.agent("Reply with one sentence.", { engine: "codex" });
  console.log(reply);
} finally {
  await runtime.close();
}
```

Run this example from a built source checkout. The CLI forwards this map
itself. A library worker reporting a missing credential variable while the
CLI succeeds from the same home can indicate that the library caller omitted
`workerEnvironment`. Resolve and forward the map without logging its contents: a value written
inline is in it, while one kept in a file appears only as the file's path.

## `effort`

The optional machine-only `effort` section bounds reasoning effort and can
supply a model's served levels. It has no flag or environment override, and
Ensemble supplies no default ceiling or floor.

```json
{
  "schema_version": 1,
  "effort": {
    "*": { "ceiling": "xhigh" },
    "codex": { "floor": "low" },
    "opencode:local-coder": {
      "levels": { "low": "quiet", "high": "think" }
    }
  }
}
```

Keys are `*`, an engine, or `engine:model` (opencode uses its registry key).
Each may set `floor` and `ceiling` to `none`, `minimal`, `low`, `medium`,
`high`, `xhigh` or `max`. Each bound independently takes the most specific
key that sets it: model, then engine, then `*`. A model floor therefore does
not remove a wider ceiling. `levels` belongs only to a model key, and maps
canonical levels to native names. Both its keys and native values exclude
`ultra`. The map replaces every other source for that model, whole.

Served levels come from that machine map, then Ensemble's built-in table by
model identity (including a routed model's identity), then the engine's
per-model report. The table outranks a listing that omits a served level:
`gpt-6-luna` accepts `none` with no configuration. Codex reads `model/list`,
including hidden models and subsequent pages; Claude reports its CLI's
native levels. On zcode the built-in table is never consulted: zcode's
listing of the model on its provider is what the gateway serves, so it
alone stands after the machine map. If no source knows the model, the bounded canonical level
passes through for the engine to judge. With no model pin, discovery uses
the engine's default model where it can identify it.

The requested level is held within the bounds, then the nearest served
level inside them is selected; ties choose the lower level. Bounds that
admit no served level refuse before the worker starts, naming the model,
file and each bound's key. Where bounds apply, a call must explicitly name
a canonical effort: an omitted effort or opencode raw variant cannot be
compared with those bounds and is refused. Without bounds, an omitted
effort leaves the engine's default in force.

Library callers may pass `effortPolicy: { section, source }` to
`createRuntime`; it meets the same section validation. The manifest records
this policy, and each agent and attempt records its resolution separately
from the effort the engine reports serving.
