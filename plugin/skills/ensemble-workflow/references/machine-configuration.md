# Machine configuration and environment variables

The optional file that holds a machine's standing Ensemble settings, the
environment variables that override some of them, and how to read and edit
the file safely. The file is the operator's; it applies to every run on the
machine.

## The file

`$XDG_CONFIG_HOME/ensemble/config.json`, normally
`~/.config/ensemble/config.json`. It is optional, and an absent file is
normal: `codex`, `claude`, `agy` and `zcode` workers need none. `opencode`
workers need their models declared in it.

**Read it by key, not whole.** A value in its `worker_environment` section
can be a credential written inline, such as a gateway key, and you cannot
tell that this machine's file holds none without reading it. Whatever a
command prints stays in your transcript, which goes to your model provider
and, when you are a worker, into the run archive. Two commands between them
show everything else in the file:

```sh
jq 'del(.worker_environment)' "${XDG_CONFIG_HOME:-$HOME/.config}/ensemble/config.json"
jq '.worker_environment // {} | map_values(map_values(if type == "string" then "<written inline>" else . end))' "${XDG_CONFIG_HOME:-$HOME/.config}/ensemble/config.json"
```

The first prints every other section. The second prints each engine's
variable names, with the file that holds a value kept in one and a marker
in place of a value written inline. Where you need an inline value whose
name shows it is no secret, such as a base URL, read that one by its own
key: `jq '.worker_environment.<engine>.<VARIABLE>'`.

**It is strict.** An unknown key, an invalid value, invalid JSON, or an
unsupported `schema_version` stops every run before any worker starts, with
an error naming the file and the key. Edit it with that in mind: change one
thing, keep the rest byte for byte, and confirm with a small run.

```json
{
  "schema_version": 1,
  "agent_ceiling": 8,
  "concurrency": { "codex": 4, "claude": 2 },
  "opencode_models": {
    "<name>": { "provider_model": "<provider>/<model>", "family": "<family>" }
  },
  "targets": {
    "<name>": { "engine": "claude", "model": "<model>" }
  },
  "fallback": {
    "codex": [{ "engine": "claude", "model": "<model>" }]
  },
  "effort": {
    "*": { "ceiling": "high" }
  }
}
```

| Key | Holds |
|---|---|
| `schema_version` | Must be `1` |
| `agent_ceiling` | The most workers running at once across every engine |
| `concurrency.<engine>` | The most workers running at once on that engine |
| `worker_scope` | `"worker"` or `"run"`: how worker processes are grouped under systemd |
| `run_record.enabled`, `run_record.dir` | Whether runs are archived, and the data home the archive goes under |
| `run_record.retention_days` | The days a finished run's record is kept, or `"off"` to keep every record; 30 when unset. See *When records expire* |
| `status.enabled`, `status.dir` | Whether runs publish a live status file, and where |
| `worker_environment.<engine>` | Environment variables given to that engine's workers and to no other engine's, each a string or `{ "file": "<path>" }` naming the file that holds the value |
| `opencode_models` | The models `opencode` workers may name |
| `targets` | Named targets; see [rerouting.md](rerouting.md) |
| `fallback` | Fallback chains keyed by `engine:model` or `engine`; see [rerouting.md](rerouting.md) |
| `effort` | Effort floors and ceilings, and per-model level maps |
| `model_families` | The family of each model name listed, for names the runtime cannot place or places wrongly |
| `zcode_providers` | Per ZCode provider, the idle minutes after which a held session is marked stale |
| `single_family_notice` | `false` silences the end-of-run notice that every worker ran on one family |

Numeric values are integers of at least 1. `run_record.retention_days` also
takes the string `"off"`.

## How a setting resolves

The agent ceiling, the per-engine caps, the worker grouping, and the run
record and status settings each resolve through four layers, highest first:
a command-line flag where one exists, an environment variable, this file,
the built-in default.

The maps, which are `worker_environment`, `opencode_models`, `targets`,
`fallback`, `effort`, `model_families` and `zcode_providers`, exist in the
file alone. They have to hold for runs that inherit no shell profile, so no
flag or variable can supply or lift them.

A workflow's own choices never belong here. Model and effort stay in the
script's `defaults`; the machine only bounds effort, binds names, and
supplies a chain where the script declares none.

## Environment variables

| Variable | Sets |
|---|---|
| `ENSEMBLE_AGENT_CEILING` | The agent ceiling; `null` lifts one the file sets |
| `ENSEMBLE_CONCURRENCY_CODEX`, `ENSEMBLE_CONCURRENCY_CLAUDE`, `ENSEMBLE_CONCURRENCY_OPENCODE`, `ENSEMBLE_CONCURRENCY_AGY`, `ENSEMBLE_CONCURRENCY_ZCODE` | One engine's concurrency cap |
| `ENSEMBLE_DISPATCH_REMAP` | Comma-separated dispatch remap rules; any `--remap` flag replaces the list |
| `ENSEMBLE_HOLD_SCOPE` | The scope decision holds are raised and listed under; `--hold-scope` overrides it |
| `ENSEMBLE_CALLER_IDENTITY` | An identity for the invoking session, kept in the run record; `--caller-identity` overrides it |
| `ENSEMBLE_RUN_RECORD` | Turns the durable run record on or off |
| `ENSEMBLE_RUN_RECORD_DIR` | The data home the archive goes under |
| `ENSEMBLE_RUN_RECORD_RETENTION_DAYS` | The days a finished run's record is kept, a whole number of at least 1, or `off` to keep every record |
| `ENSEMBLE_STATUS` | Turns the live status file on or off |
| `ENSEMBLE_STATUS_DIR` | The directory for live status files, which must already exist |
| `ENSEMBLE_WORKER_SCOPE` | `worker` or `run`; `--worker-scope` overrides it |

The on/off switches take `on` or `off`, `true` or `false`, `yes` or `no`,
`1` or `0`. A malformed value for a setting the run would use is refused
before the run starts.

## `opencode_models`

The whole catalogue of models `opencode` workers may use. Each key is the
name a call passes as `model`; a call may also give the entry's route.

| Field | Required | Description |
|---|---|---|
| `provider_model` | Yes | The `provider/model` route opencode takes |
| `family` | No | The entry's model family |
| `variants` | No | The raw variant names the model accepts as `effort`, beside the canonical levels |
| `stale_after_minutes` | No | The idle minutes after which a held session on the model is marked stale |
| `display_name`, `vision`, `billing` | No | A display name; whether the model takes images; `pay-as-you-go` or `self-hosted` |

Declaring a model is the operator's choice of what the machine may spend
on. When a script needs an `opencode` model that is not declared, ask the
user before adding it.

## `effort`

Bounds on reasoning effort, with no flag or variable that lifts them.

```json
"effort": {
  "*": { "ceiling": "xhigh" },
  "codex": { "floor": "low" },
  "opencode:<name>": { "levels": { "low": "<native name>", "high": "<native name>" } }
}
```

Keys are `*`, an engine, or `engine:model`. `floor` and `ceiling` each take
the most specific key that sets one. `levels`, on a model key only, maps
canonical levels to the model's native names, and replaces every other
source of that model's served levels.

A dispatch holds the requested level within the bounds, then takes the
nearest level the model serves inside them, the lower on a tie. Bounds that
admit no served level refuse the dispatch before it spawns. Where a bound
applies to a call, the call has to name a canonical effort: one with no
`effort`, or with a raw opencode variant, is refused.

## `worker_environment`

Variables declared for an engine reach that engine's workers, over any
inherited value, and reach no other engine's. Everything undeclared is
inherited from the launching process as usual. This is where a machine
points an engine at a gateway or a different credential.

A value is a string, or an object naming the file that holds it:

```json
"worker_environment": {
  "<engine>": {
    "<VARIABLE>": "<value>",
    "<OTHER_VARIABLE>": { "file": "<path>" }
  }
}
```

The path is absolute or starts with `~/`. Any other path, like any other
shape of value, stops every run before a worker starts. The worker is given
the file's text without the line endings that close it. Any variable of any
engine can be kept this way.

The file is read when a worker is dispatched, and before each later turn of
a held session, so a replaced key reaches the next worker without a new
run. Codex workers are the exception: they share one app-server for the
run, which keeps the values it was started with.

A file that is missing, unreadable, empty, not a regular file, or that
holds a NUL byte refuses the dispatch before the engine starts. The error
names the entry, as `worker_environment.<engine>.<VARIABLE>`, and the file,
and never what the file holds. The call's fallback chain then advances, as
for any engine that cannot be reached. A later turn of a held session has
no chain, so there `send()` resolves `null`. A run that dispatches
nothing to that engine never reads the file and does not need it. Such a
file is the operator's to mend, so report the entry and the file. Look at a
key file by its listing and its size (`ls -l`, `wc -c`), never by printing
it.

One consequence for nested runs: the run's own settings
(`ENSEMBLE_AGENT_CEILING`, the five concurrency variables,
`ENSEMBLE_RUN_RECORD`, `ENSEMBLE_RUN_RECORD_DIR`,
`ENSEMBLE_RUN_RECORD_RETENTION_DAYS`, `ENSEMBLE_STATUS`,
`ENSEMBLE_STATUS_DIR`, `ENSEMBLE_CALLER_IDENTITY`, `ENSEMBLE_WORKER_SCOPE`)
are withheld from Claude workers. A launcher that a Claude worker starts
resolves them from this file and the defaults. The hold scope is passed
through, so nested runs still share it.

### When a declared key is refused

A declared variable is given to the worker whatever account the engine is
signed in to, so signing in does not change a key declared here. Where a
provider refuses a worker's credentials and the engine has an entry
declared here that is its key or could be, the `authentication-failure`
names the declaration before any other step. It takes one of two forms:

```text
claude authentication failed. Its workers are given the credential declared in Ensemble's configuration as worker_environment.claude.<VARIABLE> (read from <path>). Correct it there: signing in does not change it. Engine diagnostic: …
codex authentication failed. Its workers are given worker_environment.codex.<VARIABLE> (written inline) by Ensemble's configuration. If your model provider reads a credential from there, correct it there: signing in does not change it. Otherwise: Run `codex login`, or check the credentials configured for your model provider. Engine diagnostic: …
```

The message names each entry with the file its value is read from, or
`written inline` for a value in the configuration itself, and never with
the value. A wrong key is the operator's to correct, so give the user each
entry and where it is kept, as the message has them. A key does not show
why it was refused, so do not print the file or the inline value to look.

Only Ensemble's own words leave the value out. A provider can quote the
key it refuses, and its words follow `Engine diagnostic:` as it wrote
them. Do not copy into anything you write a value that a diagnostic
gives as a key.

Which entries the message names, and what follows them, depends on the
engine:

- **`claude`:** Claude Code fixes the names of the variables it signs
  with: `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`,
  `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_FOUNDRY_API_KEY`,
  `ANTHROPIC_FOUNDRY_AUTH_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK`. A
  declared one of those is what the worker signed with, so the message
  takes the first form, names it and offers no sign-in. Do not offer one
  either. The message also names a declared `ANTHROPIC_CUSTOM_HEADERS`,
  after any of those, since a gateway can read a credential from a
  header. Claude Code sends those headers beside whatever it signs
  with, so the headers may not be what the provider refused. Where the
  headers are the only entry named, the message takes the second form,
  and Claude Code's sign-in step follows after `Otherwise:`. Give the
  user both in the message's order: the headers entry, as a place a
  credential may be declared and not as one known to be wrong, then the
  sign-in step, since Claude Code's own sign-in went with the headers
  and may be what was refused.
- **Every other engine:** the model provider's own configuration chooses
  the variable it reads and can call it anything, and the runtime cannot
  see which. The message names every declared entry that is not plainly
  another setting, such as a switch, a path that exists or a URL with no
  `@` or `?` in it. Those named like a credential or kept in a file come
  first. Being named does not make an entry a key.
  It may be for a worker's tools or an ordinary setting, and the provider
  may read none of them, so the engine's sign-in step follows after
  `Otherwise:`. Give the user both in the message's order: the entries,
  as the places a key may be declared and not as keys known to be wrong,
  then the sign-in step for a provider that reads none of them. A name
  that says nothing can still be the key's, so leave no entry out.
- **A lean `opencode` worker:** what follows `Otherwise:` is to drop
  `lean`, and no sign-in step is named. The entries still come first,
  and are named only where the provider refused a key itself. A
  declared variable reaches a worker lean or not, so dropping `lean`
  mends nothing where the provider reads its key from one of them: that
  key is the user's to correct, and the call stays lean. Drop `lean`
  where the provider reads none of them, or where nobody can say. The
  call then answers, or fails with a message that names the entries and
  the sign-in step, and both of those are for the user.

A corrected key kept in a file reaches the next worker dispatched, as
above. A key written inline is read when a run starts, and Codex workers
keep the values their run started with, so either takes a new run.

### Keep a key in a file of its own

A key kept in a file of its own shows in the configuration only as the
file's path, so the whole configuration can be printed without showing one.

A value written inline is given to the worker as it stands. While one that
looks like a credential is in the file, each run prints one line on stderr
that starts `[configuration] ` and names the file and the entries, never a
value. That line judges by the variable's name and the value's length, so a
run that prints none has not shown the file to be free of keys.

The file is the operator's. When a run prints that line, or you find a key
written inline, tell the user which entries, and move one when they ask.
Before a key moves, tell them that every Ensemble installed on the machine
reads this one file, each tool's copy of the plugin and any npm
installation included, and that one too old to know the `file` form refuses
every run over a configuration that uses it. Those are updated first.

These commands move one key without printing it, for a configuration in its
usual place. `<name>` is the key file's name, yours to choose:

```sh
cd ~/.config/ensemble && (
  umask 077
  set -C
  mkdir -p keys &&
  jq -er '.worker_environment.<engine>.<VARIABLE> | strings' config.json > keys/<name> &&
  jq '.worker_environment.<engine>.<VARIABLE> = {"file": "~/.config/ensemble/keys/<name>"}' config.json > config.json.new &&
  mv config.json.new config.json
)
```

They leave the key in a file only its owner can read, and change the
configuration's layout and no other value in it. They stop, with the
configuration untouched, where the key file already exists or the entry is
not a value written inline. Find out which before removing anything: a key
file that was already there may hold the only copy of a key moved earlier,
while a stop on the entry leaves a new, empty one to remove. Afterwards,
confirm with a small run that dispatches to that engine, since no other run
reads the key file.

Moving a key does not recall one already printed. A key that has reached a
transcript, by your own command or another agent's, has reached a model
provider and any archive of that session, and needs replacing with its
provider as well as moving. Say so to the user when you know of one.

## Where runs are recorded

The data home is `$XDG_DATA_HOME/ensemble/`, normally
`~/.local/share/ensemble/`. It holds the run archives under `runs/`, live
status files under `status/`, hold files under `holds/`, and the user's
saved workflows under `workflows/`.

- `ENSEMBLE_RUN_RECORD_DIR` or `run_record.dir` moves the archive. The value
  names the data home, not its `runs/` directory. Use this, never a changed
  `XDG_DATA_HOME`: Claude Code keeps its own data under `XDG_DATA_HOME`, and
  a Claude dispatch made under a changed value can leave Claude Code's
  background service using it for every later session.
- `ENSEMBLE_RUN_RECORD=off` turns archiving off. The completion sentinel is
  still written.
- `ENSEMBLE_STATUS_DIR` or `status.dir` moves the status files to a
  directory that already exists; `ENSEMBLE_STATUS=off` turns them off.

The archive is unredacted: prompts, transcripts and outputs are stored as
they were. Keep it, and any copy of it, out of any directory the task will
delete or publish.

### When records expire

A finished run's directory, which holds its archive and its completion
sentinel, is deleted once nothing has been written to it for 30 days, or for
the period the machine sets. Where a run ended longer ago than that and its
archive is missing, the archive has expired and nothing is broken. To keep
one run's evidence for longer, copy its directory out of the store once the
run has ended; that needs no change of setting.

A run that is still open, one waiting on a hold included, is never removed,
and neither is one that cannot be shown to have ended. An old record still
in the store is therefore no fault either.

Every run started with the launcher clears the whole store it writes to,
every project's records alike, whether or not it is archived itself and
wherever the store has been moved. It does this beside its own work and
leaves what it does not reach to the next run.

`run_record.retention_days` or `ENSEMBLE_RUN_RECORD_RETENTION_DAYS` sets
another number of days, or `off` to keep every record.

- **To keep records longer, or for good,** set it in the file. The variable
  reaches only the launch it is set on and what inherits it, which Claude
  workers do not, and any run without it clears the store by the file's
  period or the default. An Ensemble too old to know the key refuses every
  run over a file that has it, so before adding it have every copy on the
  machine updated, each tool's copy of the plugin and any npm installation
  included.
- **A shorter period** deletes records for good, from the first run that has
  it, even when set on a single launch: that run clears every project's
  records by it. Set one only when the user asks for it.

A run that removed records, or failed to, says so on stderr:

```text
[run-record-expiry] removed <n> records of finished runs, older than <period>, from <store>; …
[run-record-expiry] could not clear <path> while removing records older than <period>: <reason>
```

Neither line affects the run's outcome or its result. The first is routine,
and the settings named at its end are there for a user who wants records
kept longer, not a step to take. The second names the first thing that could
not be removed or read. Later runs try it again, so tell the user the path
and the reason if it keeps coming back.
