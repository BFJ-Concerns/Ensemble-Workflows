# Command-line interface

The launcher is a single self-contained file,
`plugin/skills/ensemble-workflow/scripts/ensemble.mjs`. Run it with Node.js
24.14.0 or later; an older Node exits 1 with a version error. This page writes
it as `ensemble`, as if a shell alias or a symlink on `PATH` gave it that name:

```sh
alias ensemble='node /path/to/Ensemble-Workflows/plugin/skills/ensemble-workflow/scripts/ensemble.mjs'
```

## Synopsis

Unknown agent or run options are refused in one line naming the launcher by its
absolute invoked path (preserving a symlink’s name).

Running the launcher with no arguments prints this usage text on stderr. It
names the launcher by the absolute path it was invoked through, preserving a
symlink path. Script paths include `node`; executable shims name themselves.
Blank-prompt errors name the same absolute launcher path. A near-miss run or
agent option such as `--modle` suggests `--model`. At run level, agent-only
options point to `agent` and to `agent()` calls for script models. Other
unknown agent options explain how to pass a dash-leading prompt after `--`,
quoting the complete argument for a POSIX shell so that variables and command
substitutions stay literal.

There is no `run` subcommand: give the script path directly after run options.
If no file named `run` exists, a leading `run` is rejected with that explanation
and the invocation form. A real workflow file named `run` remains usable.
Misplaced run options, a missing agent option value, and an invalid `--cwd`
name the invoked launcher and explain how to repair the call. Run options for
`agent` go after the word `agent`, before the prompt.

Paths containing shell metacharacters are quoted for a POSIX shell. The
launcher path stays whole even when it exceeds 80 columns; the remaining
usage wraps to that width. For a launcher at `/opt/ensemble.mjs`:

```text
Usage: node /opt/ensemble.mjs [run options] <script.js> [args...]
       node /opt/ensemble.mjs agent --engine <engine>|--target <name>
                        [agent options] [prompt]
       node /opt/ensemble.mjs workflows
       node /opt/ensemble.mjs holds [--json] [--scope <scope> | --all]
       node /opt/ensemble.mjs holds answer <hold-id> --verdict <verdict>
                        [--note <note>]

Run options (before the script path):
  --json-args '<json>|@file'  --budget engine=N  --concurrency engine=N
  --agent-ceiling N|null  --timeout ms  --strip capability
  --caller-identity <identity>  --hold-scope <scope>  --remap key=engine[:model]
  --worker-scope worker|run  --lean
Agent options (after agent, before the prompt):
  --model <model>  --effort <effort>  --label <label>  --phase <phase>
  --cwd <path>  --isolation worktree  --identity  --schema '<json>|@file'
  --fallback '<json>|@file'  --timeout-ms ms  --max-attempts N
  --task <identity>  --strip capability  --budget engine=N
  --agent-ceiling N|null  --concurrency engine=N  --timeout ms
  --caller-identity <identity>  --hold-scope <scope>  --remap key=engine[:model]
  --worker-scope worker|run  --lean
The prompt is the one positional argument, or stdin when omitted.
Run `node /opt/ensemble.mjs --help` for orientation;
  each subcommand answers --help.
```

`--help` and `--version` print text on stdout, and each subcommand answers its
own `--help`. `--help` and `agent --help` also print which engine supports
`strip`, `lean` and effort variants, the table under
[Unsupported options](workflow-scripts.md#unsupported-options).

## Running a workflow

```sh
ensemble [run options] <script.js> [args...]
```

Runs a workflow script (see [Workflow scripts](workflow-scripts.md)). The
script's arguments reach it as
[`args`](workflow-scripts.md#budget-worktrees-and-args): the positional
strings, or the parsed value of `--json-args`. Run options must come before the script path. To pass
a script argument spelled like a run option, put `--` before the script path:
`ensemble -- script.js --json-args`.

| Option | Description |
|---|---|
| `--json-args '<json>'`, `--json-args @file` | Replace the positional arguments with a parsed JSON value, inline or read from a file. At most 256 levels of nested arrays or objects |
| `--budget engine=N` | Token-spend ceiling for one engine, checked before queueing each call or session turn. Spend counts every token class the engine reports, cache reads included (see [`budget`](workflow-scripts.md#budget-worktrees-and-args)). Already-admitted calls still run and can overshoot the ceiling (see [Budgets](workflow-scripts.md#budgets)). Repeatable, one engine each |
| `--concurrency engine=N` | Maximum parallel workers on one engine. Repeatable, one engine each |
| `--agent-ceiling N` | Maximum parallel workers across every engine. `--agent-ceiling null` lifts a ceiling set in the environment or configuration file for this run |
| `--timeout ms` | Whole-run deadline, at most 2147483647. Distinct from an `agent()` call's own `timeoutMs` |
| `--strip capability` | Remove a tool-surface capability (`skills` or `agents`) from every worker in the run (see [Permissions](workflow-scripts.md#permissions-and-strip)). Repeatable |
| `--caller-identity <identity>` | Opaque identity of the invoking session, recorded in the run record. Overrides `ENSEMBLE_CALLER_IDENTITY` |
| `--worker-scope worker\|run` | Systemd scope grouping for workers. Overrides environment and configuration (see [Configuration](configuration.md)) |
| `--hold-scope <scope>` | Scope for decision holds raised during the run. Overrides `ENSEMBLE_HOLD_SCOPE` |
| `--remap key=engine[:model]` | Repeatable [dispatch remap](workflow-scripts.md#dispatch-remap) rule. The flag list overrides `ENSEMBLE_DISPATCH_REMAP` |
| `--lean` | Start every worker in the run without the operator's interactive context (see [Lean workers](workflow-scripts.md#lean-workers)). On an engine that [cannot arrange it](workflow-scripts.md#unsupported-options) the worker starts as usual, with a warning |

`--budget`, `--concurrency`, `--strip` and `--remap` may be repeated.
Every other option may appear once. `--worker-scope`, `--concurrency` and `--agent-ceiling` sit on top of the
environment and configuration-file layers described in
[Configuration](configuration.md).

A malformed dispatch remap rule rejects the invocation with exit code 2
before the run starts. The stderr diagnostic names the rule's source,
`--remap` or `ENSEMBLE_DISPATCH_REMAP`.

## Running a single agent

```sh
ensemble agent --engine <engine>|--target <name> [agent options] [prompt]
```

Dispatches one worker without a script. Give the prompt as the final argument,
or omit it and pipe the prompt on stdin; options go after `agent` and before
the prompt.

| Option | Description |
|---|---|
| `--engine <engine>` | `codex`, `claude`, `opencode`, `agy`, or `zcode`. Required unless `--target` is given |
| `--target <name>` | A named target from the machine configuration's [`targets`](configuration.md#targets) section, in place of `--engine` and `--model`. Given beside either, it fails the run before the worker spawns, naming the configuration file, as does a name the file does not bind |
| `--model <model>` | Model to run. Required for opencode, and for zcode as `provider/model` |
| `--effort <effort>` | Reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; resolved against known served levels and [machine bounds](configuration.md#effort). On opencode, a declared raw variant is also taken when no machine bound applies. An effort the engine or model does not take is [dropped with a warning](workflow-scripts.md#unsupported-options) |
| `--schema '<json>'`, `--schema @file` | JSON Schema the answer must satisfy; the validated value is printed. A schema Ensemble cannot compile is a usage error (exit 2), naming the inline argument or resolved file path, the invalid location and a correction |
| `--identity` | Print the identified result `{ label, phase, output, failure, answeredBy }` instead of the bare output |
| `--fallback '<json>'`, `--fallback @file` | An ordered array of `{ engine, model, effort? }` or `{ target, effort? }` entries, or `false` to disable fallback. Invalid values are refused before any worker starts |
| `--timeout-ms ms` | Per-agent deadline, as `timeoutMs` in a script; a positive integer at most 2147483647, separate from the whole-run `--timeout` |
| `--max-attempts N` | Attempt bound (default 3), as `maxAttempts` in a script |
| `--cwd <path>` | Working directory for the worker; must be an existing directory |
| `--isolation worktree` | Run the worker in a fresh git worktree |
| `--label <label>`, `--phase <phase>` | Annotate the worker in progress output and its run record |
| `--task <identity>` | Grouping identity copied into the run record |

The run options `--budget`, `--concurrency`, `--agent-ceiling`, `--timeout`,
`--strip`, `--lean`, `--caller-identity`, `--hold-scope`, `--remap`, and
`--worker-scope` apply here too.

The option semantics match `agent()` in a script; see
[`agent()` options](workflow-scripts.md#agent-options). For example,
`--fallback '[{"engine":"claude","model":"sonnet"}]'` retries an availability
failure on that target; `--fallback @chain.json` reads the same array from a
file relative to the invocation directory. Use `--fallback=false` to disable
fallback for this invocation.

With `--isolation worktree`
stderr reports `[worktree] <phrase> <path> (<branch>)`. The phrase is
`uncommitted` when the branch still points at its base, `committed` when
all work is committed, `committed with uncommitted edits` when files still
need committing, or `unchanged and removed` when nothing was left to keep.
Branches containing changed work are kept. A detached checkout reports
`(detached at <commit>)` in place of the branch. The line goes on to say whose
work the worktree holds: `: made by agent <id> (<label>) attempt <n> on
<engine>/<model>`, and for a kept one `; holds the answer` or `; does not hold
the answer`. A call that fell back to another target can keep a worktree for
each. Where a later attempt or session turn in the same worktree gave the
answer, the line names it: `; holds the answer, from attempt <n> on
<engine>/<model>`. Workflow runs report the same
lines for changed worktrees, omitting unchanged ones. A finalisation failure
reports `[worktree] finalisation failed for <path> (<branch>): <message>`;
the retained result's state is `unknown`. A worktree whose making failed or was
interrupted is removed with its branch; where part of it could not be, stderr
reports `[worktree] left behind <path> (<branch>): <what remains and why>`, and
the worker's result state is `unknown`. On a machine where git could not be
given a systemd scope, a process one of its hooks or filters started may be
running unseen, so stderr reports
`[worktree] not certainly gone: <path> (<branch>): <why>` with the same state,
though nothing is there: look again before relying on it. These three lines
end with whose worktree it was in the same words, or with `; made for agent <id>
(<label>) on <engine>/<model>, which recorded no attempt in it`. Cleanup also retains a created
branch holding commits absent from its base, even when the worker checked
out the base again; the diagnostic names that branch and its commit.

A failed worker exits 1 with the partial-result envelope (below) rather than
printing a bare `null`. Its `error.kind` and `error.message` carry the last
attempt's failure, including the engine diagnostic and any recovery step.
Authentication failures name the
[credential the machine configuration declares](configuration.md#when-a-declared-key-is-refused)
for the engine's workers, where there is one, and otherwise the engine's
sign-in command; for zcode they say to configure the provider's credentials
there. A [lean](workflow-scripts.md#lean-workers) opencode worker's says to drop
`lean` in place of any sign-in, since that start withholds credentials a sign-in
would not restore. Codex
`modelNotFound` errors explain how to choose an available model. If the schema accepts JSON `null`
and the worker returns it, the command exits 0 and prints `null`.

## Listing saved workflows

```sh
ensemble workflows
```

Lists the saved workflows in the project registry
(`.claude/ensemble/workflows/`) and the user registry
(`$XDG_DATA_HOME/ensemble/workflows/`, normally
`~/.local/share/ensemble/workflows/`), printing each workflow's `meta.name`
and `meta.description` as prose on stdout. Files whose metadata cannot be
parsed are noted on stderr and skipped, so one bad file does not hide the
rest. A user workflow whose name is also used by a project workflow is
labelled `user (shadowed by project)`, because name resolution selects the
project entry.

## Decision holds

```sh
ensemble holds [--json] [--scope <scope> | --all]
ensemble holds answer <hold-id> --verdict <verdict> [--note <note>]
```

`ensemble holds` lists open decision holds as prose on stdout, each with the
`holds answer` command for every verdict, ready to run; `--json` prints the
full records as JSON instead. Without options it shows the inherited
scope's holds (`ENSEMBLE_HOLD_SCOPE`), or every scope when none is set.
`--scope` names a scope explicitly, and `--all` shows every scope, including
the default shared one.

`ensemble holds answer` answers one open hold: it copies the hold's nonce,
writes the decision file safely, records the answerer
(`ENSEMBLE_CALLER_IDENTITY`, or `host:pid`), and watches the hold for a few of
the raiser's poll intervals. It prints one JSON object on stdout and exits:

| Exit code | Meaning |
|---|---|
| 0 | The answer was consumed: the answer file and the hold both disappeared, which normally means the run accepted the answer and resumed |
| 3 | The answer bounced; the output includes the rejection reason, allowed verdicts and ready answer commands, and the hold keeps waiting |
| 4 | The raiser has not read the answer yet; the answer file stays in place |
| 5 | No open hold has that id |
| 6 | The hold settled without judging this answer; the stale decision file is removed |

An off-list verdict returns `rejection.allowed_verdicts`. Every bounced answer
includes `verdicts` and `answer_commands` in its JSON output and repeats the
choices and commands on stderr.

See [Holds](workflow-scripts.md#holds) for how holds are raised, scoped, and
answered by hand.

## Output

Workflow and single-agent runs print their result as JSON on stdout, whatever
its type. A schema agent's object prints as a JSON object. A plain-text answer
prints as a JSON string with enclosing double quotes, so `jq -r .` recovers the
original text. Illustrative output:

```sh
$ ensemble agent --engine codex --model gpt-6-luna 'Say hello in one sentence.'
"Hello!"
```

A script with no `return` prints `null`. The return value, and any arguments
passed to `workflow()`, must be JSON values: a function, a symbol, a cycle, or
a BigInt fails the run with the offending path named (one line, exit 1). JSON's
own mappings still apply — `undefined` properties vanish, and `Infinity` (from
`budget.remaining()` on an unbounded engine) prints as `null`. A `toJSON`
method is honoured, but a return value that can be structured-cloned is cloned
first, which drops a `toJSON` defined on a class prototype; return plain
data.

Logs and diagnostics go to stderr. These lines are written there:

- `[sentinel] will write <path> when the run ends` — where the completion
  sentinel will appear (see [Run records](run-records.md#completion-sentinel)).
- `[configuration] <path> holds what looks like a credential in <entries>, …` —
  the machine configuration has a key written inline; see
  [Keep a key in a file of its own](configuration.md#keep-a-key-in-a-file-of-its-own).
- `[status-file] {"run_id":…,"status_path":…}` — the exact live status path,
  announced after initial publication and before workflow execution. Creates
  `$XDG_DATA_HOME/ensemble/status/` (normally
  `~/.local/share/ensemble/status/`), independently of `<cwd>/.claude`;
  see [status settings](configuration.md#run-record-and-status-locations) for
  overrides and disablement. The file is removed at shutdown.
- `[run-record-archive] {"run_id":…,"archive_path":…}` — the run's archive,
  when recording is enabled.
- `[run-record-expiry] removed <n> records of finished runs, older than <period>, from <store>; …`
  — this run removed records past their
  [retention period](configuration.md#run-record-retention). `could not clear
  <path> …` names the first thing it could not remove or read. Neither affects
  the run's outcome.
- `[<engine>] agent <id> (<label>) failed after N attempts — <cause>` — a
  workflow worker that failed, with its cause. A single `ensemble agent` run
  reports its failure in its own final diagnostic instead, and has this line
  only where its chain's last target refused before a worker started. When a fallback chain was used, the line
  reads `failed after N attempts (<count> <ending>, …) across M chain
  targets — the first target's failure, on <engine>/<model>: <cause>; the last
  target's failure: <cause>`. Each attempt is counted by how it ended:
  `answered` where a model gave an answer the call could not use, `ended with
  no answer`, `lost` where the worker or its engine's process was gone before
  it answered, `refused` where the engine or its provider would not run it,
  `timed out`, or `failed` for anything else. N counts every attempt in the
  run record, the refusals that `maxAttempts` leaves out included. A last
  target that failed before its first attempt is in M and not in N.
- `[<engine>] agent <id> (<label>) answered by fallback entry <n> …` — a
  fallback entry answered. Each refused target is named with its engine,
  model, classification rule and diagnostic; quoted engine stderr is labelled
  as context.
- `[<engine>] agent <id> (<label>) fallback chain not consulted — …` —
  an unclassified failure (including a recognised client refusal), or a final
  output failure, left declared entries untried. The line names the failure's
  class and matching rule, if any. Neither kind of failure advances the chain.
- `[unsupported] agent <id> (<label>) on <engine>/<model> runs …: <reason>` —
  the worker runs without an option it was asked for, because its engine or
  model does not support it. The line reads `runs without the lean start it
  asked for`, `runs with its skills, which it asked to strip`, `runs at its
  model's default effort, not "<effort>"`, or, for a held session's
  [compaction](workflow-scripts.md#multi-turn-sessions), `runs without its
  compaction threshold of <n> tokens`, `… its compaction prompt`, `… the
  compaction that compact() asked for` or `… the focus given to compact()`. For
  a fallback entry, `fallback entry <n> (<engine>/<model>)` replaces `on <engine>/<model>`. The run goes on: stop
  it if the option mattered (see
  [Unsupported options](workflow-scripts.md#unsupported-options)).
- `[fallback] entry <n> (<engine>/<model>) of <chain> is left out where the machine's effort bounds rule it out: <reason>`
  — an entry cannot run at the effort it would
  take, so the call goes without it. `<chain>` names the call, the script's
  `defaults` or the place in the machine's file that declares the chain.
  Each entry and reason is said once a run, or once a call for a call's own
  chain.
- `[codex] app-server (pid <pid>) scope placement refused: <reason>` — the
  app-server could not be moved into its scope. Placement is best-effort: a
  live app-server can still dispatch threads, but the process may have exited
  during placement, as the reason states. If every process had already exited,
  the notice is suppressed; the substrate failure or fallback reports the
  startup outcome. The notice does not
  establish app-server health; startup or worker failures are reported
  separately. The refusal is also available through
  `codex/workerScopePlacement` runtime events.
- `[claude] worker <name> (pid <pid>) scope placement refused; retrying: <reason>`
  — the worker could not be moved into its scope. Ensemble retries within the
  registration window and on later roster polls; repeated identical refusals
  are quiet. `scope placement recovered in <unit>` reports a successful retry.
  Dispatch remains best-effort; see [worker scope placement](configuration.md#worker_environment).
- `[claude] worker scope watch failed; retrying: <reason>` — an unexpected
  background roster-watch error. The watch continues across idle turns and
  retries while Ensemble owns a Claude session.
- `[<engine>] session <id> (<label>) lost its worker while idle after turn <n>: <reason>; …`
  — a session's engine found its worker gone for good, reported when the
  engine observes it; `during turn <n>` replaces the idle clause when a turn
  was running. See [lost workers](workflow-scripts.md#multi-turn-sessions).
- `[opencode] opencode session <id>: … could not be deleted: <reason>. …`
  — a held opencode 2 worker closed with a turn left open in its session, and
  Ensemble could not delete the session. The line ends with the command that
  clears it. See
  [stopped opencode 2 workers](workflow-scripts.md#stopped-opencode-2-workers).
- `[single-family] all <n> workers resolved onto one model family at dispatch: <family>`
  (`1 worker resolved …` for a run of one) — at the run's end, every worker
  resolved onto one
  [model family](workflow-scripts.md#model-families), each judged on the
  target it was dispatched to before any fallback step. Nothing is said where
  the workers spanned families or any worker's family is unknown, or where the
  machine turns the notice off with
  [`single_family_notice`](configuration.md#single_family_notice).
- `[teardown] stopping workers and their commands` — emitted before waiting
  for teardown when workers are still active or queued, including after a
  script throw, a whole-run timeout, or an early return.
- `[<engine>] agent <id> (<label>) attempt <n> stopped a command and could not establish that everything it started has ended: <owner> (<reason>); …`
  — a worker's command was stopped while the script was still running, by its
  turn's deadline for example, and Ensemble could not confirm that everything
  the command had started was gone. Each `<owner>` names a systemd scope unit
  or a process group, and `<reason>` says what was observed there. The line
  is a report, not a failure. The attempt ends as it otherwise would, and the
  script receives the worker's result or failure as usual. A script that
  handles it and returns still ends `complete` with exit code 0. The attempt's
  record keeps the same entries under
  [`diagnostics.unestablishedStops`](run-records.md#agent-records).
- `[teardown] …` — the script returned while a worker it started was still
  running, or tried to end the process after returning.
- `[teardown] the run failed to end cleanly: run-owned processes may still be running: <owner> (<reason>); …`
  — the run could not confirm that processes it owns had ended. Each
  `<owner>` names a systemd scope unit or a process group, and `<reason>`
  says what was observed there. It names the commands the run's own ending
  cut short, and any command an attempt had stopped earlier that was still
  running when the run closed. The run ends `failed` with exit code 1, and
  the completion sentinel carries the line as its
  [`teardown_error`](run-records.md#completion-sentinel).

### Partial results

A run that ends without its script returning — the script threw, the
`--timeout` expired, or SIGINT, SIGTERM or a hangup (SIGHUP) stopped it — prints a partial-result
envelope instead:

```json
{"partial":true,"reason":"failed","error":{"kind":"…","message":"…"},"completed":[…]}
```

`reason` is `failed`, `timed-out`, or `interrupted`. `completed` holds the
output of every worker that finished successfully, including workers that
settled during teardown on any engine. The envelope is printed after worker
teardown. `error` is the same `{ kind, message }` the run record and sentinel
carry for what ended the run.

Teardown also cancels a Codex app-server's pending startup handshake: a
whole-run deadline does not wait for the server's separate startup timeout.

For Claude, teardown reads the native transcript before stopping the worker.
A terminal text reply with no outstanding background tasks is collected if
its prompt receipt is verified, even when cancellation reached the runtime
before its next poll. The reply still goes through normal output and schema
validation. An unfinished reply, an unverified delivery or a client diagnostic
does not count as a successful worker.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success: the script returned or the single agent answered (the result is on stdout), or a listing, `--help`, or `--version` completed |
| 1 | The run failed or timed out, or Node is too old. stdout carries the partial-result envelope — or the already printed result, when the failure came after the script returned |
| 2 | Rejected invocation: a usage error, an unreadable script path, an `agent --cwd` that is not an existing directory, or, with recording on, a run record store the launching process cannot create entries in |
| 129 | Interrupted by a hangup, SIGHUP (partial-result envelope on stdout) |
| 130 | Interrupted by SIGINT (partial-result envelope on stdout) |
| 143 | Interrupted by SIGTERM (partial-result envelope on stdout) |

An invocation is rejected before any run begins, so exit 2 leaves nothing
behind: a one-line diagnostic saying no run was started and nothing was
recorded (or the usage text) on stderr, nothing on stdout,
no sentinel, and no archive. Every later ending is a run ending, reported
through stdout, the sentinel, and the archive when recording is on and the
archive has started. Script paths are checked before acceptance without
reading their source. A source read that fails after acceptance is a run
failure (exit 1); with recording enabled, the sentinel reports the
unavailable archive. SIGINT, SIGTERM and SIGHUP during source loading stop the
source reader and settle the run with an interrupted envelope and sentinel,
even if the source has not arrived and the archive has not started. The exit
code is recorded in the manifest, `result.json`, and the sentinel; an uncaught
exception that lands while the archive is being sealed is reflected only in
the sentinel and the process's exit code.

The launcher checks its own required record store before accepting the run.
With recording off, an unavailable sentinel store produces one diagnostic
and the run continues without a sentinel. An identified caller sandbox is
named with its remedy in either diagnostic.
Engine homes and scratch directories are checked just before that engine's
first attempt, because a script's engines are known only as it runs; a new
worker placement with different resolved resources is checked separately.
An engine refusal advances the call's fallback chain, or fails the run where
the call has had no worker and the script does not catch it, or is a failed
attempt of a call that has had one, with the denied path and its setting named in the diagnostic.

## How a run ends

The launcher exits once its own work is done — the result or envelope printed,
the record sealed, the sentinel written, the workers stopped — even if the
script left timers or handles pending. A forgotten `setTimeout` does not hold
your shell open.

A run does not need anybody to read its output. If whatever reads stdout,
stderr or both goes away (`ensemble --help | head -3`, or an SSH connection
that drops), what is written there from then on is lost and the run carries on
to its own end, with the result, records, sentinel and exit code it would have
had. Any other error writing to either stream remains a failure.

- **Signals.** The first SIGINT, SIGTERM or SIGHUP while the script is running (or
  about to start) marks the run interrupted, and the launcher then ends it
  once, fully recorded. Worker teardown includes Claude launches still
  waiting for their session handles: their workers are stopped before shared
  scopes close, the archive is sealed, and the completion sentinel is written.
  Further signals during that shutdown are absorbed, however many times Ctrl-C
  is pressed: the commands the launcher runs to stop its workers, confirm the
  stop and record the run are out of a terminal Ctrl-C's reach, so the run
  still ends `interrupted` with exit code 130 (143 when the first signal was
  SIGTERM, 129 when it was SIGHUP). Each of those commands has a time limit, and one that passes it is
  stopped and counts as failed. One that outlives even SIGKILL is left behind,
  so a stalled one cannot hold the run open.
  SIGKILL remains the way to end the process sooner, at the cost of the
  sentinel, and of an opencode 2 worker's session that opencode may later
  resume (see
  [Stopped opencode 2 workers](workflow-scripts.md#stopped-opencode-2-workers)).
  A worktree still being made for a worker is given up: what git and its hooks
  had made of it is removed, the processes they started are ended, and the
  worker counts as cut short.
  A signal that arrives after the script has returned changes
  nothing: the run ends `complete`, and the launcher stays until its result has
  been read, however long the reader takes, or until the reader has gone.
  The same holds for the partial-result envelope of a run that did not
  complete. SIGKILL ends a launcher whose reader has stalled.
- **Hangups.** Closing the terminal a run was started from sends it SIGHUP,
  so the run ends as an interruption. Its envelope has nowhere to be printed
  then, and is in the archive's `result.json`. A run whose caller asked for
  hangups to be ignored goes on, workers and all: start it with
  `nohup node <launcher> …`, or from a script that has run `trap '' HUP` and
  stays the launcher's parent. `exec node <launcher> …` in that script loses the
  protection, and so does `bash -c "trap '' HUP; node <launcher> …"`, where bash
  replaces itself with its last command. Node
  does not keep that request, so the launcher works it out at startup from
  what `nohup` and the shell leave to see. Where stdin is not a terminal it can
  tell only a `nohup` that bash or zsh ran directly before `node`, so
  `nohup bash -c 'node <launcher> …'` is missed there. `setsid` keeps a run
  out of its terminal's reach however it is started.
- **`process.exit` in a script.** The script runs in the launcher's own
  process, so a `process.exit` call — direct, or from a timer or callback — is
  intercepted: the run ends `failed` with `WorkflowProcessExitError` naming the
  requested code, and exits 1. A script that catches the interception keeps
  running into a closing runtime; its later calls fail and its return value is
  discarded.
- **Uncaught exceptions.** An exception nothing catches while the run is live
  ends it as `failed` with `WorkflowUncaughtExceptionError`.
- **After `return`.** The script is finished the moment its own promise
  settles. A `process.exit` after that is ignored, with a `[teardown]` line
  saying the result stands. An uncaught exception after that means the run did
  not end cleanly: the printed result stands, but the sentinel and the exit
  code report `failed`. An exception that lands while the sentinel itself is
  being written, or later, is not reported.
- **Unawaited workers.** A script that returns while a worker it started is
  still running has ended its run. A worker already dispatched is stopped
  unless it finishes first; a stopped worker's record reads `interrupted` with
  a `run-interrupted` cause (counted `cut_short` in the sentinel), and one
  whose dispatch was still being recorded is `abandoned` (counted
  `unsettled`). Both records say the script returned
  without awaiting the worker, and the launcher prints one `[teardown]` line
  per such worker, as well as the general
  `[teardown] stopping workers and their commands` notice.
- **Unsettled promises.** If the script is still awaiting a promise when the
  event loop has no work left to settle it, the run ends `failed` with
  `WorkflowUnsettledError` naming the script, with or without `--timeout`.
  Finished workers and idle engine connections do not keep a run alive.
  Script-owned timers and active workers can still settle the script, and
  remain bounded by `--timeout` when set. The failed ending prints the
  partial-result envelope, seals the archive, writes the completion sentinel,
  and removes the live status file.
- **`--timeout`.** The whole-run deadline fires from a timer, so it can only
  end the run while the script is waiting on the event loop. It cannot
  interrupt synchronous code: a script spinning in a synchronous loop can only
  be stopped by killing the process.
