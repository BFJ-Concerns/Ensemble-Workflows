# Run records and live status

A run can leave three kinds of file behind or alongside it:

| Artefact | Lifetime | Purpose |
|---|---|---|
| Live status file (`ensemble.<run-uuid>.local.json`) | From the run's start until its completion sentinel is written; removed after that write | Watch what a run is doing right now |
| Completion sentinel (`completion-sentinel.json`) | Kept for 30 days after the run by default | Learn that a run has ended, and how |
| Durable run record (the archive) | Kept for 30 days after the run by default; on by default | Audit or evaluate a run after the fact |

The live status file defaults to an automatically created status directory
in the Ensemble data home. The CLI announces the exact file path on stderr
before reading the workflow script's source.

Where these files live, and how to turn them off, is covered in
[Configuration](configuration.md).

## Schema versions

Each artefact family is versioned independently. These are the versions the
runtime writes:

| Artefact family | Version field | Current version |
|---|---|---|
| [Durable run records](#run-record-schema) | `schema_version` | `8` |
| [Completion sentinel](#completion-sentinel) | `schema_version` | `4` |
| [Live status](#ensemblerun-uuidlocaljson-schema) | `schema` | `5` |

## Live status

While a run is active it publishes a JSON snapshot of what it is doing —
current phase, per-engine counts of live workers and of finished workers by
disposition, per-engine token spend, and every queued, running and finished worker — to its own
file in the status directory. By default it creates
`$XDG_DATA_HOME/ensemble/status` (`~/.local/share/ensemble/status` by default)
and writes there, independently of the working directory and any `.claude`
entry. Explicit status directories must already exist. Writes
are atomic, so a reader never sees a half-written file.

After the first successful write and before reading the workflow script's
source, the CLI prints
`[status-file] {"run_id":…, "status_path":…}` on stderr. `status_path` is
absolute, including when `XDG_DATA_HOME` or `ENSEMBLE_STATUS_DIR` is relative.
A supervisor can follow that path without knowing the working directory's layout or searching
the archive. Its `run_id` is the public `cwd:<namespace-hash>:<run-uuid>`
identity, identical to the archive announcement and manifest when recording is
on, and namespaced the same way when recording is off. The snapshot's `runId`
and the filename use only `<run-uuid>`. The `[sentinel]` path announcement
also precedes the source read. At this point `workflow` is `null`; the name
from `meta.name` is published before the script body starts. `archiveDir`
remains `null` until source loading finishes and the archive is created.

Disable publication with `ENSEMBLE_STATUS=off`; directory
overrides and machine settings are described in [Configuration](configuration.md).

Each run has its own file, so concurrent runs sharing a status directory are each
visible for their whole lifetime: a later run never overwrites an earlier
run's view, and a run that ends removes only its own file. A run's lifetime
ends at its completion sentinel. When a script returns, the launcher prints
the result and then stops any workers still running; on every other ending it
stops the workers first and then prints the partial-result envelope. It then
seals the archive, writes the sentinel, and only then removes the status
file. The finished snapshot is on disk before the sentinel is written, so a
supervisor woken by the sentinel never reads `running` from a status file
whose writes succeed. It is not ordered against the seal: on a slow status
directory the file can still read `running` beside a sealed archive. A supervisor
watching the run therefore finds the status file, the sentinel, or both, and
never neither. Where the sentinel write fails, or no sentinel is written for
the run, the file is removed after that attempt. A failed write of either
file never fails the run and is reported on stderr, with one exception: once
the first snapshot has been published, a status write that fails with
`ENOENT`, as when the status directory has been removed, is not reported.
A file left by a
killed run stays until the next run publishing to the same status directory
starts; its startup sweep removes any file whose writer is provably dead (below).
Atomic-write temp files carry the writer's pid and process start ticks as
`<status file>.<pid>.<start-ticks>.<sequence>.tmp`, so the sweep also removes
leftovers when a pid has been reused. If start ticks cannot be read, the name
uses `unknown` and the sweep retains the file. Legacy temp names without start
ticks are removed only when their pid is absent and proc evidence is readable.

Consumers list the directory for `ensemble.*.local.json` and parse each file
directly; Ensemble provides no rendering command. A reader decides liveness by
evidence, in this order:

1. A file whose `owner` is **refuted** — same host, `start_ticks` recorded, and
   the pid either gone or running with different start ticks — is a killed
   run's leftover, not a run. The library export `snapshotOwnerGone` implements
   this rule, and the writer's startup sweep applies it too.
2. A file whose owner cannot be judged (another host, or `start_ticks: null`)
   falls back to age: treat a snapshot whose `updatedAt` is more than 30
   seconds old as stale. The writer refreshes a quiet live run every 10
   seconds.
3. Everything else is a run in flight.

A consumer with no proc filesystem to judge from applies rule 2 alone.
Per-engine spend is never summed: the engines count tokens under different
rules, and a token on one engine does not cost the same as on another.
Spend advances when usage evidence arrives, including while a worker is
running: Codex emits usage notifications, Claude is measured by transcript
polls, opencode is measured from its streamed step events, agy from each
turn's reply, and zcode from each completed model request in its event
stream. These are
usage updates, not a token-by-token meter. Engines start at `spent: 0`, and a
worker's `spent` stays `null` until its own usage is observed. On opencode,
the engine's and the worker's spend both grow with each step the worker
finishes, and its subagents' share is added when the attempt ends.
agy applies the usage from the prompt reply when the attempt
settles, so the worker's `spent` is `null` while its first attempt runs.
A running retry can show spend from earlier attempts. Neither an engine's
zero nor a worker's `null` proves that an active worker has consumed no
tokens.

### `ensemble.<run-uuid>.local.json` schema

Read `schema` before anything else, and do not interpret a file whose number
you were not built for. A number names exactly one shape: it rises by one with
any change to what this section declares — a field added, removed or renamed,
a field's type or meaning changed, or a value added to a set a reader switches
on, such as a worker's `state`, the `kind` of what it waits on, or the `gate`
of an admission wait. A run writes only the live status version in
[Schema versions](#schema-versions).

The current schema gives a queued worker an admission wait naming the limit
holding it, and publishes the run-wide agent ceiling; in schema 4 a non-null wait was
always a background task. Schema 4 finishes every worker with one of four
dispositions and counts each. Schema 3 finished workers as `done` or `failed`
only, so a worker the run's ending tore down read as failed; schema 2 contains
only live workers.

Each status file contains one JSON object with these fields:

- `schema`: the live status version in [Schema versions](#schema-versions).
- `runId`: string.
- `pid`: number, the process id of the publishing run.
- `owner`: object with string `host`, the publishing host name; numeric `pid`,
  the publishing process id; and `start_ticks`, a string identifying that
  process's start time in proc clock ticks, or `null` when unreadable.
- `archiveDir`: string or `null`, the run archive directory when published.
- `workflow`: string or `null`, from `meta.name` when present, published
  before the script body starts.
- `state`: `"running"` or `"finished"`. A finished snapshot is on
  disk before the completion sentinel is written, and the file is removed
  after that. Readers should treat absence as no active run and
  tolerate `"finished"` until the file goes.
  The launcher marks the run finished after worker teardown and hold
  withdrawal; finished snapshots contain no queued or running workers or open
  decision holds.
- `startedAt`: number, Unix epoch milliseconds.
- `updatedAt`: number, Unix epoch milliseconds.
- `finishedAt`: number or `null`, Unix epoch milliseconds when the run has
  finished.
- `currentPhase`: string or `null`.
- `totals`: object with numeric `active`, `queued`, `done`, `failed`,
  `cutShort`, and `unsettled` counts.
- `agentCeiling`: object with `limit`, the run-wide agent ceiling as a number,
  or `null` when the run has none, and numeric `active`, the workers holding a
  slot under it.
- `engines`: object keyed by registered engine name (`codex`, `claude`,
  `opencode`, `agy`, and `zcode`). Each entry has numeric `active`, `queued`, `done`, `failed`,
  `cutShort`, `unsettled`, and `spent`; `cap`, `ceiling`, and `remaining` are
  numbers or `null`. Spend and ceilings are per-engine and are never summed.
- `agents`: array of every worker: running first, then queued (oldest
  first within each), then finished (newest registered first). Each object has
  `id`, `attempt`, `engine` (codex, claude, opencode, agy or zcode), `state` (queued,
  running, done, failed, cut-short or unsettled), nullable strings `label`,
  `phase`, `requestedModel`, `requestedEffort`, `resolvedModel`,
  `resolvedEffort`, `transcript`, and `worktree`; nullable numeric `spent`, `startedAtMs`, `firstEvidenceAtMs`,
  `lastEvidenceAtMs`, and `finishedAtMs`; and nullable `failure` and `waitingOn`.

The agent ceiling's active count and each engine's cap are what admission
judges a queued worker against. Admission takes a worker's slots just before
the worker starts running and gives them back just after it settles, so the
ceiling's active count can briefly be higher than the `active` total, and an
engine's cap can be full for a moment while its `active` count reads one
below it. Finished snapshots have no held slots. The ceiling's count is kept
whether or not the run has a ceiling.

Worker spend is cumulative across attempts and fallback targets; null means
unobserved, not zero. Identity and paths are producer-supplied evidence, never
inferred. Requested identity describes the original call and is present from
the first snapshot listing the worker; resolved identity names what was
served. Transcript paths match the running agent record's current attempt:
archive-relative for Codex, opencode and zcode, absolute native paths for
Claude. An agy worker has no transcript path while it runs.
Resolve relative paths against `archiveDir`. A settled Claude record
archives a copy of the native transcript; the status entry retains its
live path. Evidence timestamps advance when output is observed, which each
engine allows at a different grain. Codex reports each notification of the
running turn after it starts — streamed text, tool work, usage — as
evidence, opencode each decoded step, text or tool event, agy each session
update, and zcode each event line its run streams. Claude is read from its transcript, which Claude Code writes one
completed message part at a time — a block of text or thinking, or a tool
call — not as tokens stream. Its evidence advances when a transcript poll
finds a new or changed assistant row for the current turn, so a Claude
worker writing one long answer shows no new evidence until that answer is
complete. An unchanged `lastEvidenceAtMs` on a Claude worker does not by
itself mean the worker has stopped.

A finished worker's state is its disposition, and each disposition has the
count of the same name (`cut-short` counts under `cutShort`):

- `done` — the worker settled on its own account, successfully.
- `failed` — the worker settled on its own account, with a failure.
- `cut-short` — the run's ending tore the worker down, whether its turn was at
  an engine, its worktree was being made, or it was still waiting for admission. Its agent record carries the
  `run-failed`, `run-timed-out` or `run-interrupted` termination cause.
  Workers cut short because the script returned without awaiting them carry
  `run-interrupted` even when the run completed normally; the cause's message
  says that the script body returned. This worker cause alone does not mean
  the run was interrupted.
- `unsettled` — the run ended before any outcome was observed; its agent
  record reads `abandoned`.

A worker that settles on its own account while the run is shutting down keeps
that account, `done` or `failed`. Each worker's state is published when it
settles and never changes afterwards. Once teardown has settled every worker,
the snapshot's counts match the completion sentinel's worker tally
(`cut_short` there, `cutShort` here).
The library export `workerDisposition(record, shutdownStatus)` maps a worker
to its disposition. It takes the runtime's in-memory record shape,
`{ status, terminationCause }` with `terminationCause` as `{ kind }` or
`null`, not the archived agent record, which spells the cause
`termination_cause`. `shutdownStatus` is the status the run is ending with —
`"failed"`, `"timed-out"` or `"interrupted"`, as the manifest or completion
sentinel records it — or `null` while the run is not ending. A failed,
timed-out or interrupted record reads `cut-short` only when its cause's kind
is `run-<shutdownStatus>`; with `null`, it reads `failed`. A record still
`in-progress` returns `null`.

Failure is the `{ kind, message }` account the worker's record carries, or
null when unavailable or successful. A `cut-short` or `unsettled` worker's
failure is the run's own cause, never a failure of the worker.

Finished time is the settlement observation time. All timestamps are epoch
milliseconds. First evidence stays fixed across same-target retries, while last
evidence advances on each output observation. A fallback clears both evidence
stamps, start time, served identity and transcript; spend and original requested
identity persist. Same-target retries preserve the evidence stamps and spend
and clear waitingOn. Each attempt clears its transcript reference until
publication, and a fresh worker's served identity is unknown until observed.
Queued and settled workers ignore output observations.
Every worker remains listed until the run ends; neither live nor finished
entries are evicted or omitted from the snapshot. Finished entries have
a disposition state and no outstanding wait. Repeated settlement is inert.

waitingOn is null or an object whose kind says what the worker waits on. Every
kind carries sinceMs, the epoch milliseconds at which the wait began. Which
kind a worker can carry follows from its state:

A queued worker waits on `"admission"`. Its gate names the limit holding it:
`"engine-cap"` when its engine has as many workers in flight as its cap
allows, `"agent-ceiling"` when its engine has a free slot and the run-wide
agent ceiling is full. A worker both limits hold reads `"engine-cap"`, and
the ceiling's own figures show that it is full as well. The gate can change
while the worker waits and sinceMs does not move with it; a fallback step to
another engine begins a new wait. A queued worker reads null in the moments
before it has asked for admission.

A running worker waits on `"background-task"`, a task its session started
and has not yet been woken for, described by its engine with a taskId and a
description. It reads null while the worker is thinking, and on an engine
whose sessions cannot background work.

A finished worker waits on nothing.

- `holds`: array of open decision holds, empty when the run is not waiting.
  Each object has string `id`, string `content` (cut to 500 characters plus
  an ellipsis when longer; the hold file carries the full text), string-array
  `verdicts`, and numeric `raisedAtMs` (Unix epoch milliseconds).

Example:

This illustrative payload omits `schema`; its value is the live status
version in [Schema versions](#schema-versions).

```json
{
  "runId": "run-01HZY7V4Q8P2",
  "pid": 43122,
  "archiveDir": null,
  "workflow": "verify-findings",
  "state": "running",
  "startedAt": 1766491200000,
  "updatedAt": 1766491214500,
  "finishedAt": null,
  "currentPhase": "Verify",
  "totals": { "active": 1, "queued": 1, "done": 12, "failed": 1, "cutShort": 0, "unsettled": 0 },
  "agentCeiling": { "limit": 1, "active": 1 },
  "engines": {
    "codex": {
      "cap": 12,
      "active": 1,
      "queued": 1,
      "done": 8,
      "failed": 0,
      "cutShort": 0,
      "unsettled": 0,
      "spent": 48000,
      "ceiling": 100000,
      "remaining": 52000
    },
    "claude": {
      "cap": 12,
      "active": 0,
      "queued": 0,
      "done": 4,
      "failed": 1,
      "cutShort": 0,
      "unsettled": 0,
      "spent": 6500,
      "ceiling": null,
      "remaining": null
    },
    "opencode": {
      "cap": 2,
      "active": 0,
      "queued": 0,
      "done": 0,
      "failed": 0,
      "cutShort": 0,
      "unsettled": 0,
      "spent": 0,
      "ceiling": 20000,
      "remaining": 20000
    }
  },
  "agents": [
    {
      "id": 17,
      "engine": "codex",
      "label": "scan",
      "phase": "Verify",
      "state": "running",
      "attempt": 1,
      "startedAtMs": 1766491209000,
      "firstEvidenceAtMs": 1766491211200,
      "lastEvidenceAtMs": 1766491211200,
      "finishedAtMs": null,
      "requestedModel": null,
      "requestedEffort": null,
      "resolvedModel": null,
      "resolvedEffort": null,
      "transcript": null,
      "worktree": null,
      "spent": null,
      "failure": null,
      "waitingOn": null
    },
    {
      "id": 18,
      "engine": "codex",
      "label": "scan",
      "phase": "Verify",
      "state": "queued",
      "attempt": 1,
      "startedAtMs": null,
      "firstEvidenceAtMs": null,
      "lastEvidenceAtMs": null,
      "finishedAtMs": null,
      "requestedModel": null,
      "requestedEffort": null,
      "resolvedModel": null,
      "resolvedEffort": null,
      "transcript": null,
      "worktree": null,
      "spent": null,
      "failure": null,
      "waitingOn": { "kind": "admission", "gate": "agent-ceiling", "sinceMs": 1766491209100 }
    }
  ],
  "holds": [],
  "owner": {
    "host": "build-host",
    "pid": 43122,
    "start_ticks": "98765432100"
  }
}
```

## Completion sentinel

At startup the launcher prints on stderr the path of `completion-sentinel.json`
in the run's directory in the record store, and writes that file itself when
the run ends:

```text
[sentinel] will write /home/user/.local/share/ensemble/runs/cwd/<namespace>/<run-uuid>/completion-sentinel.json when the run ends
```

A supervising process can watch for that file instead of polling the run. The
path is announced only once its directory exists. With recording enabled, a
store the launching process cannot create entries in (a regular file where the
store should be, a read-only parent) rejects the invocation before the run
begins: one line naming the store, the setting it came from and the error, exit
2, nothing on stdout and no sentinel. With recording off the launcher instead
prints one `[sentinel] no sentinel will be written for this run — …` line
naming the cause and runs on without a sentinel, so a supervisor never waits on
a path that cannot be written. A store that becomes unusable after that check
fails the run with a one-line `the durable run record could not start under …`
diagnosis. A write that fails later is reported as one `[sentinel]` line.

The sentinel is written on every ending the launcher can handle — success,
failure, timeout, interruption, a partial result, a script's `process.exit`,
an uncaught exception. It is written even when durable recording is disabled:
the run directory is then created for the sentinel alone. A kill the launcher
cannot handle (SIGKILL) leaves no sentinel, so a supervisor should keep a
fallback timer behind its file watch.

The sentinel has `kind: "completion_sentinel"` and its own `schema_version`
from [Schema versions](#schema-versions), and carries:

- `outcome`, `exit_code`, and `ended_at`.
- `error`: the `{ kind, message }` that ended the run, or `null`.
- `teardown_error`: the `{ kind, message }` saying why the run failed to end
  cleanly, or `null` when its teardown ended cleanly. A `StopUnconfirmedError`
  here means the run could not confirm that processes it owns had ended; the
  message names each scope unit or process group and what was observed there.
- `workers`: `{ done, failed, cut_short, unsettled }`, or `null` when the
  launcher never got far enough to count any. The tally partitions the run's
  workers: `done` and `failed` count workers that settled on their own,
  including any that finished while the run was shutting down; `cut_short`
  counts the workers the run's end terminated; `unsettled` counts workers
  that were dispatched but never produced an observable outcome. With recording enabled, each worker's agent
  record says the same thing as the tally. With recording disabled, the tally
  is the run's only record of worker outcomes.
- `manifest`: the sealed manifest's digest (`{ sha256 }`), or
  `{ unavailable }` naming why there is none — `recording-disabled`,
  `recording-start-failed`, or `manifest-unsealed` (the archive could not be
  finished). The sentinel never vouches for a manifest that a failed seal
  might still rewrite.
- `integrity.sentinel_sha256`: the sentinel's own digest, computed by the same
  recipe as the manifest's (below).

A teardown that fails is a failed ending — workers or their commands may be
left alive, or the archive unsealed — so the sentinel reports
`outcome: "failed"` with the reason in `teardown_error`, and the process exits
non-zero. After a clean script body `error` carries the same reason. A run
that had already failed keeps what ended it in `error`.

## Durable run record

By default every run writes an archive of what happened. It is
separate from the live status file: the status file is removed when the run
ends, while the archive is kept for audit and for tools that evaluate runs
afterwards, until it [expires](#how-records-expire).

Archives are stored under:

```text
$STORE/runs/cwd/<namespace-hash>/<run-uuid>/
```

`<namespace-hash>` is the first 24 hex characters of the namespace's SHA-256
(below). `$STORE` is the data home: `$XDG_DATA_HOME/ensemble/`, or
`~/.local/share/ensemble/` when `XDG_DATA_HOME` is unset. See
[Configuration](configuration.md#run-record-and-status-locations) to relocate
or disable it.

When recording is enabled, startup prints one line that a tracker can parse to
find the archive the process has just created:

```text
[run-record-archive] {"run_id":"cwd:…","archive_path":"…"}
```

A failure to print the announcement does not fail the run.

### Run identity

The public `run_id` is `cwd:<namespace-hash>:<run-uuid>`, matching the
archive path. The
namespace is derived from `realpath(git root)` when the run's working
directory is inside a git repository, and from `realpath(cwd)` otherwise, so
one machine-level store can hold runs from many projects. The namespace is
distinct from `meta.task`: the namespace says where a run came from, while
`meta.task` is an opaque grouping key copied verbatim from the workflow's
`meta` block, for grouping benchmark runs.

### How the archive is written

The archive is written incrementally. `manifest.json` starts as
`status: "in-progress"`, each finished agent writes its own directory with
atomic temp-then-rename writes, and the final manifest records `complete`,
`failed`, `timed-out`, `interrupted`, or `incomplete`. A stopped run therefore
leaves a usable partial archive.

Concurrent agent-record writes share a manifest publication. Each call waits
for its agent files and that manifest to reach disk before execution can
proceed. Attempts, script tallies and sealing retain their order between
publications; a large queued fan-out does not rewrite the growing manifest
for every cancelled call.

When the archive is sealed, the writer checks that every file in its
integrity table still exists with the size that was hashed. A file that has
gone missing, or whose size no longer matches, is listed in
`integrity.files_lost`, and a run that would otherwise
have sealed `complete` seals `incomplete` instead. The run's own outcome is
unaffected: `result.json` still says how the run ended, because how the run
ended and whether its archive survived are separate questions.

### How records expire

A finished run's directory, with its archive and its completion sentinel, is
removed once nothing has been written to it for the retention period: 30 days
unless [configured otherwise](configuration.md#run-record-retention). The
clock is the modification time of the run's directory, which its last write
sets: the sentinel for a run that ended, or the `abandoned` rewrite for a
[run that died](#runs-that-die). A dead run's record is therefore kept for the
whole period after a later run first found it dead, however long the run had
been quiet before. A tool that must keep a record should copy it
out of the store within that time.

A run counts as finished when its directory has a completion sentinel or its
manifest has a terminal `status`. Clearing the store also looks at each
manifest still `in-progress` after nothing has been written beside it for the
period. Where its `owner` shows a dead run, or it has no `owner` block, as only
versions that recorded none leave it, it is rewritten as `abandoned` and its
period starts then.

Every other directory is kept whatever its age: a run that is still going or
waiting on a hold, one recorded on another host, and one with nothing in it
that shows it ended.

A directory is moved to `$STORE/runs/.expired/` before it is deleted, so a
reader finds a record whole or not at all. Whatever an interrupted removal
leaves there is deleted by a later run. A namespace directory goes with its
last record.

### Integrity

Every manifest write ends with a self-digest: `integrity.manifest_sha256` is
the SHA-256 of the manifest's canonical form with that field set to `null`.
The canonical form is ECMA-262 `JSON.stringify` with a two-space indent and no
trailing newline, and keys sorted recursively by UTF-16 code unit
(locale-independent; integer-index keys come first in numeric order, as
ECMA-262 property enumeration places them). The rule itself is stored in the
archive as `integrity.recipe`, so a reader can verify the archive without this
codebase.

The completion sentinel carries the same kind of self-digest and, being written
after the seal, also the sealed manifest's digest, so the manifest can be
checked against a second file. Both are self-attestations, not signatures: no
key material is involved, so they catch an edited field or a truncated write,
not a forger who rewrites the digest too.

Treat the `files` table as untrusted input when walking it: refuse absolute
paths, `..` traversal, and symlinked entries. The archive attests its own
bytes, never bytes that a crafted entry points to elsewhere.

### Runs that die

A run killed by a signal it cannot handle never writes its own terminal
status, so the manifest carries liveness evidence instead of relying on age:
an `owner` block (`pid`, `/proc` start ticks, and hostname) written once at
start. A reader decides liveness from it, in this order:

1. A terminal `status` is settled.
2. An `in-progress` manifest whose `owner.host` is this host, whose
   `owner.start_ticks` is recorded, and whose `owner.pid` is either absent from
   the process table or running with different start ticks (field 22 of
   `/proc/<pid>/stat`) is a **dead run**: read it as abandoned, whatever its
   status says.
3. One whose pid is running with matching start ticks is live.
4. Everything else — another host, `start_ticks: null`, no readable proc
   filesystem on the reader's side — is undecidable, never assumed live or
   dead.

The next run that starts in the same namespace applies the same rule, as does
any run [clearing the store](#how-records-expire) of old records, and
rewrites a provably dead run's manifest to `status: "abandoned"`, with an
`abandonment` block saying what was observed, when, and by which run. It also
flips that run's agent records that are still `in-progress` to `"abandoned"`
with the same block, and reconciles each from what its writer persisted
before the death:

- The attempt the writer died with, read from `current_attempt`, joins
  `attempts` as an entry with status `"abandoned"` (see
  [Agent records](#agent-records)), and `current_attempt` is removed.
- The record's `resolved_model` and `resolved_effort` take that attempt's
  served identity where the engine had reported one.
- That attempt's partial transcript is linked in `transcripts` with
  `partial: true`. Codex, opencode and zcode transcripts are already in the archive, and their
  files-table entries are re-measured. A Claude transcript is copied into
  the archive when it is still readable. `transcripts_unavailable` names a reason
  only when no transcript is linked.
- `cost_rollup` is recomputed from the reconciled records, so the abandoned
  attempt is booked under the model that served it and marks its leaf
  incomplete.

Nothing else is inferred. `usage` keeps the account recorded before the
death — `record-unsettled` where no attempt had recorded usage, because the
attempt in flight and its spend are unobserved, never zero — and so do
`termination_cause` and the timings. An agent record that the run's own close
abandons (one still being dispatched when the run ended) says
`no-attempt-ran` instead, because its writer knows no attempt began. Settled
agent records are never rewritten. Version 7 records still receive this
recovery, with a full copy of Claude's file. For records before version 7,
the sweep changes the status and removes `current_attempt`. The roll-up
stands as written in that version's vocabulary. A version-5 leaf with no figures reads
`{ "unavailable": "no-usage-reported" }`, whatever its attempts did.

## Run record schema

Every record document — the JSON files described below, as opposed to the
archived workflow source, canonical arguments, transcripts, and diffs —
carries:

- `schema_version`: the durable run record version in [Schema versions](#schema-versions).
  A reader built for an earlier version should not interpret a current record
  as one. In the current version [Claude transcripts](#reading-claude-transcripts)
  can span several files. Since version 7 an agent record's `worktree.branch`
  names the branch checked out when the worktree was finalised, and is
  `null` where `HEAD` was detached. Version 6 gave a `cost_rollup` leaf with no figures the
  absence reason its attempts' entries call for, and booked no leaf for an
  agent that ran no attempt. Version 5 introduced listing an abandoned attempt
  in `attempts` and marking each `cost_rollup` leaf complete or not.
- `kind`: one of `run_manifest`, `run_args`, `workflow_args`, `run_result`, or
  `agent_record`.

The completion sentinel and the live status file are separate artefact
families; their versions are listed in [Schema versions](#schema-versions).

### Manifest

`manifest.json` has these top-level fields:

- `schema_version`: the durable run record version in [Schema versions](#schema-versions).
- `kind`: `"run_manifest"`.
- `run_id`: namespaced run id.
- `run_uuid`: the runtime UUID before namespacing.
- `caller_identity`: opaque identity of the invoking session, or `null`.
- `namespace`: namespace strategy, id, hash, and local material. The strategy
  label `git-root-realpath-sha256` names the combined rule in
  [Run identity](#run-identity), including its `realpath(cwd)` fallback outside
  a git repository; it does not prove a git root was found.
- `status`: `"in-progress"`, `"complete"`, `"failed"`, `"timed-out"`,
  `"interrupted"`, `"incomplete"` (the run ended but files it archived were
  gone at the seal), or `"abandoned"` (written only by another run's sweep).
- `owner`: the writing process's liveness evidence — `pid`, `start_ticks`
  (`null` where no readable proc filesystem exists), and `host`.
- `abandonment`: present only on abandoned manifests — `observed_at`, `reason`
  (`"owner-process-gone"`, or `"manifest-predates-owner-recording"` for a
  manifest with no `owner` block), and `observed_by`.
- `started_at` / `ended_at`: ISO timestamps; `ended_at` is `null` until final.
- `workflow`: original path, archived `workflow.js`, and SHA-256.
- `args`: the descriptive `args.json` envelope, the separately archived
  `canonical_archive_path` containing the exact canonical args JSON text, and
  its SHA-256. Recompute `args.sha256` from that canonical file; it is not the
  hash of the envelope.
- `meta`: `{ raw, task }` — the workflow's `meta` export and its `task`,
  copied verbatim; each is `null` when absent.
- `cli_flags`: parsed run-tuning flags. `remap` holds any explicit `--remap`
  rules in flag order.
- `worker_scope`: effective systemd grouping as `{ value, layer }`, where value is
  `worker` or `run` and layer is `flag`, `env`, `config-file` or `default`.
  `cli_flags.workerScope` records an explicitly supplied grouping flag. Earlier
  version-4 manifests may omit `worker_scope`; its absence carries no grouping
  provenance.
- `concurrency`: the effective agent ceiling and per-engine caps —
  `agent_ceiling` as `Resolved<number | null>`, `engines` as a partial map of
  engine name to `Resolved<number>` — each recording the value and the layer
  that supplied it (`flag`, `env`, `config-file`, or `default`). There is no
  separate top-level agent ceiling.
- `budget_ceilings` / `run_timeout_ms`: the effective per-engine token
  ceilings and whole-run timeout, each as `{ value, layer }`. Both are set by
  flag only, so their layers are `flag` or `default`.
- `dispatch_remap` records the run's effective rule list as
  `{ value, layer }` when launch rules are supplied. `value` preserves rule
  order and `layer` is `flag` or `env`.
- `dispatch_remap_unmatched` lists rules that matched no dispatch. A sealed
  run with a remap records `[]` when every rule matched.
- `effort`: the machine effort policy `{ section, source }`, or `null` when
  the runtime received none; `section` contains the bounds and native-level
  maps in force, and `source` names the machine configuration file.
- `named_targets`: the named targets in force when the run started —
  `source`, the machine configuration file path or the source supplied by a
  library caller (`null` for a library run given none), and `bindings`, each name's
  `{ engine, model, fallback }` with `model` and `fallback` `null` where the
  binding names none. A file with no `targets` section records `{}`.
- `machine_fallback`: the machine fallback policy in force at run start.
  `source` names the configuration file and `chains` holds every configured
  `engine:model` or `engine` chain, including chains the run did not select.
  The CLI records empty `chains` when the file declares no map. A library
  writer given no policy records `null`. Earlier version-7 manifests may
  omit this field, which leaves the policy unrecorded.
- `single_family_notice`: whether the machine's
  [single-family notice](configuration.md#single_family_notice) was on for
  the run.
- `single_family`: `{ family, workers }` when, at the run's end with the
  notice on, every worker resolved onto one
  [model family](workflow-scripts.md#model-families) — each worker judged on
  the target it was dispatched to before any fallback step, a multi-turn
  session counting once. `null` while the run is open, with the notice off,
  and where the workers spanned families, none ran, or one's family is
  unknown.
- `workflow_invocations`: the root workflow and every child it invoked through
  `workflow()`, in the order they were recorded — call order, except that
  concurrent `workflow()` calls are recorded as each one resolves. Each entry carries an ordinal (0 for the root),
  a parent link (`null` for the root, the invoking entry's ordinal for a
  child), the original path, the archived source with its SHA-256, and the
  archived args with their canonical path and SHA-256. Each entry is recorded
  before the child runs, so a partial archive still knows what was invoked.
- `hold_events`: the run's hold lifecycle — raise, accepted answer, rejected
  answer, timeout, and retirements of dead raisers this run observed — in
  event order. Each entry carries `hold_id`, `event`, `verdict` or `reason`
  where applicable, and a timestamp. Both `answered` and `answer-rejected`
  entries carry `answered_by` (the answerer the decision file named, or
  `null` when absent or unreadable). An `answered` entry also carries the
  decider's `note` (or `null`).
- `session_events`: what happened to the run's multi-turn workers outside
  any one turn's own outcome, in event order. Each entry is written when the
  event is observed, between turns included, and no settled turn's agent
  record is changed by it. `event` is one of:
  - `"lost"`: the session's engine found its worker gone for good while the
    session was still open; a session the script or the run's ending closed
    records nothing.
  - `"compacted"`: the engine replaced the held conversation with a summary.
    The entry adds `trigger` (`"requested"` by `handle.compact()`, or
    `"automatic"`), and `tokens_before` and `tokens_after`, how full the
    context was on each side of it, each `null` where the engine did not
    tell.

  Every entry carries
  `session_id` (the `session.id` on that session's agent records), `engine`,
  `event`, `native_session` (the engine's own id for the worker, as the
  session's transcripts carry it in `session_id` on Claude and `thread_id`
  on Codex, or `null`), `turns_settled` (how many of the session's turns had
  settled), `turn_in_flight` (the turn then running, or `null` when the
  session was idle), `reason` (why it happened), and `at`. The field is an
  array, empty when nothing of the kind was observed.
- `tallies`: `name -> number`, the counts the script recorded with `tally()`,
  stored verbatim (last write per name wins) and written as each is recorded,
  so a count recorded before the run ended is in the archive whether or not
  the run finished cleanly. `tallies_unavailable` is `"none-recorded"` while
  the map is empty and `null` once the script records a count, including zero.
- `git`: `start` and `end`, the state of the repository the run was launched
  in when the run began and ended. `end` is `null` until the run ends. Each
  holds `root` (the absolute path of the working tree's top directory),
  `head` (the commit checked out, `null` before the first one), `dirty`, and
  `diffPath` (the archived diff's path when tracked files differ, `null` when
  only untracked files do or nothing does). All four are `null` outside a git
  repository. These inspections disable git's optional locks,
  so recording a run does not refresh or lock the repository's index.
- `environment`: OS architecture, platform and release, Node version, and the
  versions of `agy`, `claude`, `codex`, `git`, `opencode`, and `zcode` where available.
  The opencode version query uses temporary XDG and scratch directories in
  the run archive and removes them after the query; it does not initialise
  opencode's configured homes.
- `harness`: package name, version, and the git commit of the Ensemble
  checkout. `commit_unavailable` is `null` when the commit is known; a
  launcher copied outside an Ensemble checkout carries
  `"bundle-has-no-embedded-commit"`, and a checkout whose HEAD cannot be read
  carries `"git-head-unavailable"`. The
  workflow's own repository is never substituted for the Ensemble checkout.
- `result`: archived `result.json` path and exit code once final.
- `error`: the `{ kind, message }` of whatever ended the run — a script fault,
  an unknown engine, a budget refusal, a whole-run timeout — or `null` when the
  run ended cleanly. Present on both the manifest and `result.json`. A budget
  refusal at a ceiling of 0 reads `Token budget for <engine> is 0, which admits
  no dispatch; refused <admission>`; a spent ceiling reads `Token budget
  exhausted for <engine>: spent N of M tokens; refused <admission>`. The
  admission names a dispatch, a fallback dispatch with its agent id, or a
  numbered session turn, starting at `session turn 1` for the first `send()`
  even before the worker opens. A refused send does not advance that number;
  refusing it does not imply earlier work never ran.
- `cost_rollup`: `engine -> model -> usage`, never a cross-engine total. See
  [Token usage and cost](#token-usage-and-cost).
- `files`: integrity table for archived artefacts, each with `path`, `size`,
  and `sha256`. `manifest.json` and `completion-sentinel.json` are excluded;
  each carries its own digest instead.
- `integrity`: `algorithm` (`"sha256"`), `recipe` (the digest rule, stated in
  the archive itself), `manifest_sha256` (the manifest's own digest), and
  `files_lost` — one `{ path, reason }` entry, sorted by path, for each
  declared file that was `missing` or a `size-mismatch` at the seal. Empty on
  a whole archive.

### Argument records

The root's `args.json` and each composed child's
`workflows/<zero-padded-ordinal>/args.json` are descriptive envelopes:

| Field | Root (`run_args`) | Child (`workflow_args`) |
|---|---|---|
| `schema_version` | Durable run record version ([table](#schema-versions)) | Durable run record version ([table](#schema-versions)) |
| `kind` | `"run_args"` | `"workflow_args"` |
| `value` | For a workflow, a positional string array or the JSON value supplied with `--json-args`; for a direct `agent` invocation, `{ prompt, options }` with the prompt string and parsed agent options | The JSON value passed as the child's arguments to `workflow()` |

Each envelope has a separate `args.canonical.json` alongside it. Hash that
file's exact UTF-8 bytes to check the corresponding manifest entry's
`args.sha256`; hashing the envelope includes its metadata and gives a
different digest. The canonical file contains the arguments alone, using the
canonical JSON recipe under [Integrity](#integrity), with no trailing newline.

### Result record

`result.json` is written when the run ends through a path the launcher can
handle. A run killed before it seals can have no result file. Its fields are:

| Field | Meaning |
|---|---|
| `schema_version` | Durable run record version ([table](#schema-versions)) |
| `kind` | `"run_result"` |
| `status` | `"complete"`, `"failed"`, `"timed-out"`, or `"interrupted"`: the run's outcome, independent of the archive's integrity |
| `exit_code` | Numeric process exit code: normally `0` on success, `1` on failure or timeout, `130` on SIGINT, `143` on SIGTERM, or `129` on SIGHUP |
| `error` | `{ kind, message }` naming the terminal error, or `null` when the run ended cleanly |
| `value` | The serialised workflow return value (or direct agent result) on success; a partial-result envelope when the body fails, times out or is interrupted |

A partial-result envelope has `partial: true`, `reason` (`"failed"`,
`"timed-out"`, or `"interrupted"`), `error` (`{ kind, message }`), and
`completed`: an array of `{ id, engine, label, phase, output }` for workers
that finished successfully, in completion order, including those that settled
during teardown on any engine. The CLI prints this envelope after worker
teardown, so it includes the same successful workers the sentinel counts.
`label` and `phase` can be `null`; `output` is the worker's validated value or
text. The script's
unfinished return value cannot be recovered from this envelope. A teardown
failure after a successful body can leave that body's value in `value` while
`status`, `exit_code` and `error` report the teardown failure. Use those
fields to determine the outcome.

### Agent records

Each agent's record is at `agents/<zero-padded-id>/agent.json`:

While an attempt executes, on any engine, the record also has
`current_attempt`, an object with:

- `attempt`: its number.
- `started_at`: the ISO start time, written before the engine is invoked.
- `target`: `{ engine, model }`, the target dispatched to, as on a settled
  attempt.
- `named_target`: the named target this attempt was asked for through, as on
  a settled attempt.
- `remap` carries the winning key and requested pair for a remapped attempt,
  as on a settled attempt.
- `effort_resolution`: dispatch provenance, present when the runtime resolved
  a canonical effort; the shape matches a settled attempt below.
- `transcript`: a path once a readable file exists, otherwise `null`.
  agy archives the transcript at settlement, so this value stays `null` while it runs.
- `transcript_prefix`: present when a previous attempt in the held session
  archived part of this live file. It gives the byte count (`bytes`), SHA-256
  digest (`sha256`) and native `session_id` of that prefix. A sweep checks
  the digest before skipping those bytes. The live path still reads from
  the beginning.
- `resolved_model` and `resolved_effort`: the served identity the engine has
  reported for this attempt so far, written as it is reported, and `null`
  until then. A held session's attempts start with the identity its worker
  already served, including retries of its first turn. A fresh worker or
  fallback target starts at `null`.

A worker waiting for admission has no `current_attempt`, including while a
fallback target waits for a slot. The field remains present between retries
and while the outcome is being archived, until the next attempt replaces it
or the settled record removes it. It is cleared when a fallback target
re-enters the admission queue. While a record is `in-progress`, `attempts`
lists settled attempts only. The running attempt is `current_attempt`.

Claude's live path is absolute and points to the session's own JSONL file
under `~/.claude/projects/`. A held session uses that same file across its
turns, so the live file includes the conversation. Codex, opencode and
zcode write live JSONL files relative to the archive directory, one per
attempt. agy has no live file: its transcript is archived at settlement.
Ensemble appends each event as it arrives. For opencode it also appends the
session export when available. The same path appears in `transcripts`
at settlement, with its final size and digest in the manifest's files table.
A failed live write is reported as `runRecord/writeFailed`. Settlement
repairs an incomplete file from the engine's captured transcript when
available. An attempt
that settles without a captured transcript keeps the live file as it stands:
it is linked in `transcripts` with `partial: true`.

Readers should reopen the atomically replaced `agent.json` as they poll.
Live transcripts grow independently of the record and can end with a
partially written JSONL line during a read. File sizes and hashes in a
live manifest describe the writer's last published snapshot, so read the
settled manifest to verify final transcript integrity.

The fields present throughout a record's lifetime are:

- `schema_version`: the durable run record version in [Schema versions](#schema-versions).
- `kind`: `"agent_record"`.
- `id`, `creation_order`, and `concurrency_group` (the engine group of the
  last target admitted. This starts with the first dispatch's engine and
  moves to the answering engine's group when a fallback answers).
- `header_identity`: `"original_request"`, stating that the top-level
  `engine`, `model`, and `effort` fields describe the first dispatch of the
  call or turn, including any launch remap. The field
  joined the record within schema version 4, so a version-4 agent record
  from an older Ensemble checkout can lack it; read a missing
  `header_identity` as `"original_request"`, because those fields describe
  the request in such records too.
- `engine`, `model`, `effort`: the engine and requested model for the first
  dispatch, with named targets, script defaults and any remap applied, and
  the requested effort.
- `remap` is present when the launch remap selected the call's first
  target. It holds the winning `key` and the `requested` pair
  `{ engine, model }`. The header's `engine` and `model` give the selected
  destination, while each attempt carries the remap for its own target.
- `named_target`: the named target the call asked for, or `null` for a call
  that named its engine directly. Otherwise `{ name, source, engine, model }`:
  the name, the binding's configuration source, and the binding's engine and
  model, `model` being `null` where the binding names none. The top-level
  `model` records the model requested from the selected engine, or `null`
  for the engine's own default. Every turn of a session keeps the
  target the session was created through in `named_target`; later turns'
  top-level `model` uses the target that answered the first turn, even when
  that was a fallback.
- `effort_resolution`: the last dispatched target's harness resolution, or
  `null` for an omitted effort, a raw opencode variant, or an effort the
  target did not take and ran without. It carries `requested`,
  `bounds` (each of `floor` and `ceiling` is `{ level, key }` or `null`),
  `served` (`{ source, level }` or `null` for pass-through), and `dispatched`
  (the native name). Sources are `machine-map`, `built-in-table` and
  `engine-report`, in that order. This is dispatch provenance, never evidence
  that the provider served the chosen level. Each settled attempt carries its
  own `effort_resolution` with the same shape; a running `current_attempt`
  carries it when effort was resolved, and an abandoned attempt retains it.
  Earlier attempts retain their own target's resolution after a fallback.
  Older records may omit these fields.
- `resolved_model` / `resolved_effort`: what was actually served, as the
  engine reported it — Codex's `thread/start` answer, or the `model` and
  `effort` fields Claude Code writes on each assistant transcript entry —
  and `null` when the engine reported none, never an echo of the request.
  A provider effort rejection clears `resolved_effort` on the agent and
  attempt and records `effort-rejected`. The next attempt runs at the model's
  default, except where the machine's bounds apply or on a held session's later
  turn: there the rejection settles the call. This
  diagnosis requires a provider request-refusal envelope; a worker's words
  about effort, an output-validation failure or a lost session are not
  evidence of a provider refusal.
  A Codex `modelNotFound` rejection clears the thread's reported model and
  effort: its configured model was not served. That attempt books under
  `unresolved` in the cost roll-up.
  opencode reports no served identity, so its `resolved_model` is the
  configured `provider_model` the worker was launched with, and its
  `resolved_effort` is `null`: the model and variant in an opencode session's
  export are the ones it was asked for. The route is recorded once opencode's
  output names the worker's session, or once the attempt ends by itself, at
  its own `timeoutMs` or at a bound on its output or retries. So
  `resolved_model` is `null` where opencode had named no session when the run's
  ending (an interrupt or the whole-run timeout) cut the attempt short or its
  launcher was killed, though the worker may have started, and where the call
  was refused before a worker was launched. It is `null` too where the run's
  ending cut an opencode 2 attempt short and its session could not then be
  deleted. zcode reports the
  provider and model each model request went to, recorded as
  `provider/model`, and the reasoning level a request reports as effective,
  which stands until a request of the same model reports another; it is
  `null` while every request reports it as `unknown`.
- `fallback`: the fallback chain in force for this record, as declared
  (`[{ engine, model, effort? }]`, a named entry as `{ target, effort? }`), or
  `null` when none applies. An attempt on a named entry names it in its
  `named_target`, beside the engine and model it resolved to in `target`.
- `fallback_source`: where `fallback` came from, as an object whose `kind`
  names the source:
  - `{ "kind": "call" }`: the call's own `fallback` option.
  - `{ "kind": "defaults", "engine": "<engine>" }`: the script's `defaults`
    block for that engine, which the call left to supply the chain.
  - `{ "kind": "target", "target": "<name>" }`: the binding of the named
    target the call asked for, which the call and its `defaults` block left
    to supply the chain.
  - `{ "kind": "map", "key": "<engine:model or engine>" }`: the matching
    key in the machine fallback map.
  - `{ "kind": "switched-off", "by": "call" }`: the call set
    `fallback: false`.
  - `{ "kind": "switched-off", "by": "defaults", "engine": "<engine>" }`:
    the script's defaults for the dispatched engine set `fallback: false`.
  - `{ "kind": "none" }`: the search found no fallback declaration.
  - `{ "kind": "later-turn" }`: the second or later turn of a multi-turn
    session. A session's chain applies to its creating turn alone, so
    `fallback` is `null` here; the creating turn's record (the same
    `session.id`, `turn` 1) carries the session's chain and its source.

  `none`, `switched-off` and `later-turn` all pair with a `null` chain.
  Treat an unknown `kind` as an unrecorded source. The field joined the agent
  record within schema version 4, so a version-4 agent record from an older
  Ensemble checkout can lack it; read a missing `fallback_source` as
  unrecorded, never as `none`.
- `fallback_left_out`: present where the chain
  held entries this call went without, because the machine's effort bounds rule
  out the effort they would run at: `[{ entry, engine, model, reason }]`, `entry` being
  the index in `fallback`.
- `answered_by`: which target answered — `{ entry, engine, model }`, where
  `entry` is `-1` for the call's own target and the chain index after that,
  and `model` is the answering attempt's served model (`null` if unreported) —
  or `null` while no attempt has completed. Read with each attempt's `target`,
  it shows when a call meant for one engine was answered by another.
- `prompt`: the agent's prompt text.
- `options`: `{ timeout_ms, max_attempts }`.
- `resolved_cwd`, `isolation` (`null` when unused).
- `worktree`: the isolated worktree's final `branch` (`null` for detached
  HEAD), `base_commit`, `state`, `tip_commit`, `changed`, and `removed` — or `null`. `state` is
  `"unchanged"`, `"uncommitted"`, `"committed"`,
  `"committed-and-uncommitted"`, or `"unknown"`, as for a script's
  [`worktrees`](workflow-scripts.md#budget-worktrees-and-args). Held-session
  turns receive the final block together when the session closes. Recover
  committed work through `tip_commit`; `branch` reflects the worker's final
  checkout, except for `unknown`, which retains the original dispatch branch.
  Cleanup retains that branch if it holds commits absent from `base_commit`,
  even when the final checkout is clean at the base; finalisation then reports
  `unknown` and a diagnostic naming the retained branch and its commit.
- `worktrees`: every isolated worktree the call kept, in the order they
  finished; empty where it kept none. A call that moved to a fallback can keep
  one for each target it tried, and `worktree` is the last alone. One left by a
  refused target is written here before the next target waits for a slot or
  runs, so a run that dies there still names it. Each entry has
  `path`, and `branch`, `base_commit`, `state` and `tip_commit` as in `worktree`.
  Two more fields say whose work it holds, each as
  `{ agent_id, label, engine, model, attempt }`:

  - `made_by`: the first attempt placed in the worktree. Its `attempt` is `null`
    where none was recorded there, as for a worktree that could not be made.
  - `answered_by`: the attempt in this worktree that gave this record's answer,
    or `null` where the worktree does not hold it. After a retry it is a later
    attempt than `made_by`.

  `model` is the one the attempt was dispatched on, or the one it reported where
  the call named none, or `null`. All the turns of a held session share one
  worktree: `made_by` names the attempt of the turn that opened it, by that
  turn's `agent_id`, and `answered_by` is each record's own. It is `null` for a
  compaction, which gives no answer. A version-7 record
  from an older Ensemble checkout can lack `worktrees`; read a missing one as
  unrecorded, never as none kept.
- `phase`: the explicit agent/session option, or the current run phase set by
  `phase(title)` when the agent or session turn queues; `null` if neither is
  set. Later phase changes do not alter an existing agent record.
- `label` and `status`. Status is `"in-progress"`, `"complete"`,
  `"failed"`, `"timed-out"`, `"interrupted"`, or `"abandoned"`. `"abandoned"`
  means no outcome was observed: either the run's own close ended while the
  dispatch record was still being written, or another run's sweep found the
  record left `"in-progress"` by a killed run (with an `abandonment` block).
  `"timed-out"` means a run deadline ended the agent or an enforced turn,
  first-output or transport-request deadline ended its final attempt. The
  Antigravity background-silence bound also settles the agent `"timed-out"`
  when it ends the final attempt.
  Claude registration, prompt-editor and first-life failures, a worker lost
  from the roster and the whitespace-stream bound settle the agent `"failed"` when
  they end its final attempt.
- `termination_cause`: the `{ kind, message }` that settled the agent at that
  status when the runtime decided it — a run that ended under the worker, or a
  deadline or silence bound the runtime enforced — and `null` when the attempts already name the
  cause. An unsettled dispatch record carries `"record-unsettled"`: the writer has not yet observed an outcome, and a reaped record retains that account. A close failure after a completed attempt carries the close error here, and a call refused on a fallback entry before that entry's first attempt carries that refusal. Two deadline kinds are distinguished: `"turn-timeout"` (the per-agent
  turn deadline expired while the worker was still going) and
  `"request-timeout"` (a transport request deadline expired because the engine
  never answered a request). The first means a slow worker; the second, an
  unresponsive engine. An attempt ended by Antigravity's background-silence
  bound carries `"agy-background-silence"` here.
- `schema`: the requested JSON Schema, or `null`.
- `strip`: requested capability names and how each was enforced. For an
  engine that prepares a live strip, `enforcement` is empty until preparation
  succeeds; a refused preparation claims no enforcement or live inventory.
  A capability in the request and not in `enforcement` was not stripped.
  Claude's `skills` enforcement detail states that follow-up slash-command
  expansion is not covered: a leading `/skill` line can still load a skill.
  agy's `agents` detail names the built-in tools the worker kept, and its
  `skills` detail every skill the worker ran without, those added and hidden
  while it ran included. Where an agy worker's `skills` strip is found not to
  hold while the worker runs, `enforcement` is empty.
- `lean`: `{ requested: true, route, detail }` for a lean worker, recording
  the dispatching engine's route, or `null` when no lean start was requested.
  A `route` of `unsupported` means the worker did not start lean, and `detail`
  says why. A missing `lean` field means the context mode is unrecorded.
- `unhonoured_options`: present where a target the call was dispatched to ran
  without an option it was asked for (see
  [Unsupported options](workflow-scripts.md#unsupported-options)):
  `[{ option, requested, entry, engine, model, reason }]`. `option` is `strip`,
  `lean` or `effort`, or on a held session's turns `compaction.atTokens`,
  `compaction.prompt`, `compact` (`handle.compact()` itself) or `focus` (what
  `compact()` was told to keep). `requested` is what went unhonoured: the
  capabilities the worker kept, `true` for a lean start or a `compact`, or the
  value asked for. `entry` is `-1` for the call's own target and the chain
  index after that. A held session's later turns carry the list for the worker
  that serves them, save a `focus`, which is one compaction's own. An engine
  that cannot compact on request spends no turn on being asked: the `compact`
  entry is added to the record of the turn before. The `strip`, `effort`,
  `lean.requested` and `compaction` fields keep what the call asked for.
- `session`: the held session's run-scoped id and this record's turn number,
  or `null` for a one-shot call. A turn that was a `handle.compact()` also
  carries `compaction: { focus }`, the focus it was given or `null`; its
  `prompt` is then that focus, or empty, and its `validated_output` is `null`
  whether or not it succeeded.
- `compaction`: the session's compaction settings as the script gave them,
  `{ at_tokens, prompt }`, each `null` where it was not set, or `null` where
  the session set none. One its engine is not applying is in
  `unhonoured_options`.
- `context`: how full the worker's context was when its engine last told
  during the call or turn, as `{ tokens, window }`. `window` is `null` where
  the engine does not tell its size. The whole is `null` where the engine told
  nothing, and after a compaction whose result it did not size.
- `transcript_capture`: what the engine's capture path observed for this turn —
  `"retained"`, `"lost"`, or `null` when the engine does not report capture.
- `parse_route`: how a schema agent's value was found — `"direct"`,
  `"object-fallback"`, `"array-fallback"`, `"scalar-line"` (a line holding
  nothing but one JSON scalar, the shape a fenced or prose-wrapped `null`,
  `false`, `0`, or `""` takes), or `null` until a valid value is selected.
- `decode_failure`: `{ byte_length, line_prefix }` or `null`.
- `raw_output`: final raw model text, or the latest raw failed output, in which
  text kept from several messages has a line break between them. `null`
  means no output was produced; `""` means the worker answered with empty
  text. Attempt records use the same convention. An opencode or agy attempt that
  failed holds all the text its worker had written, so an `empty-output`
  there can carry the worker's narration; a Codex or zcode attempt whose turn
  failed or was cut short holds all of it too. One whose answer failed its
  schema holds that answer alone.
- `validated_output`: the validated object or text, or `null` on failure.
- `usage`: `{ summary }` holding a usage summary (see below), or
  `{ unavailable }` with a reason: `"record-unsettled"` (the writer never settled the record — it is
  `in-progress`, or was abandoned after its run was killed — so the attempt
  in flight and its spend are unobserved), `"no-attempt-ran"`,
  `"substrate-never-started"` (every attempt was refused before a worker
  existed, or before a held one was sent the turn, whatever stopped it: a
  resource preflight, an engine that would not start, a lean start or a strip
  that could not be arranged, a file the worker needed that could not be
  written), `"worker-interrupted"` or
  `"worker-timed-out"` (the run cut the
  worker short before usage was reported), `"worker-lost"` (the worker was
  gone before final usage), `"whitespace-stream-stopped"` (the whitespace
  bound stopped the attempt before final usage), or `"engine-reported-no-usage"`
  (a settled worker supplied no usage that could be read). Any usage the engine did report,
  including zero tokens, is retained as a summary instead of an absence reason.
- `queued_ms`, `execution_ms`: time spent waiting for admission and time
  spent executing. `null` on an unsettled record means the interval has not
  been measured; it does not claim zero time. Runtime abandonment and a reap
  preserve those unknown intervals.
- `attempts`: the attempts that have settled and, on an `abandoned` record
  reaped by the sweep, the attempt its writer died with. The attempt running
  on an `in-progress` record is `current_attempt`, not an entry here. An empty
  array on an `in-progress` record, or on an `abandoned` record whose writer
  died before any attempt started, means none was observed, not "none ran".
  Each entry has:
  - `attempt`: 1-based, numbering every dispatch the call made, refused ones
    included.
  - `status`: `"complete"`, `"failed"`, or `"abandoned"`. An abandoned entry
    is one whose outcome was never observed. It keeps the evidence persisted
    while it ran: `attempt`, `target`, `named_target`, `started_at`, `resolved_model`,
    `resolved_effort`, `effort_resolution` and `remap` when present. Every outcome
    field — `ended_at`,
    `duration_ms`,
    `first_delta_ms`, `raw_output`, `validated_output`, `failure`,
    `classification`, `chain_decision`, `observed_failure`, `worker_exit`,
    `app_server_diagnostic` — is `null`, which here means unobserved, not
    "no output" or "no failure". `token_usage_events` and `background_waits`
    are empty, and `diagnostics` is `{}`, because nothing from the running
    attempt is persisted beyond the evidence above. Its partial transcript,
    where one was captured, is in `transcripts`.
  - `target` (`{ engine, model }`: the engine and requested model this
    attempt was dispatched to — the call's own until a fallback chain
    advances).
  - `remap` is present on a remapped attempt. It contains the winning rule's
    `key` and the `requested` pair `{ engine, model }` before remapping.
    The attempt's `target` holds the dispatched pair.
  - `named_target`: the name this attempt's target was asked for through —
    the call's named target on the call's own target, the entry's on a named
    fallback entry, and `null` on a literal entry or for a call that named
    its engine directly. Later session turns keep the answering target's name
    from the first turn, or `null` if that answer came from a literal entry.
  - `started_at`, `ended_at`, `duration_ms` (the engine's own measurement
    where it reports one, otherwise the attempt's recorded endpoints, so a
    settled attempt never has a `null` duration), and `first_delta_ms` (from
    the turn's start to the first text the worker streamed). `first_delta_ms`
    is `null` where the engine reports no such moment, which on Claude and
    opencode is every attempt, a completed one included, and on the other
    engines one whose worker streamed no text.
  - `raw_output`, `validated_output`, `resolved_model` (including a held
    session's observed model on later turns), and `resolved_effort`. Each is
    `null` where there is none: no text was received, no answer was accepted,
    or the engine did not report the model or the effort. Two differ, as on
    the agent record: a completed turn that wrote nothing has a `raw_output`
    of `""`, and the `resolved_model` of an opencode attempt is the route it
    was launched with, or `null` in the cases given there, some of which had a
    worker running.
  - `effort_resolution`: the target's harness resolution, with the same shape
    as the agent-level field, and `null` in the same cases. An attempt the
    provider failed over its effort keeps the resolution it was dispatched
    with, and an abandoned one the resolution persisted at start.
  - `failure`: `{ kind, message }` or `null`.
  - `classification` and `chain_decision` (below).
  - `observed_failure`: when the run's own ending ended the turn, `failure`
    names that ending (`run-interrupted`, `run-timed-out`) and
    `observed_failure` keeps the symptom the turn saw (a closed app-server, an
    aborted poll); `null` when the engine's own failure is the cause.
  - `dispatched`: `false` on an attempt that failed before anything was sent
    to a model, and absent on every other.
  - `diagnostics` and `token_usage_events` (the engine-native usage events).
    Claude's `diagnostics.worktrees` lists `{ path, branch }` for each native
    worktree its transcript proves the session entered, including trees it
    later left; `branch` is `null` when unreported (for example, a hook-created
    tree). An empty list means no native worktree entry was observed in the
    available transcript. These are separate from the top-level `worktree`,
    which describes Ensemble's `isolation: "worktree"` placement.
    When pending Claude work spans attempts, each attempt accounts only for
    growth since the previous attempt's session total, even if its transcript
    reference repeats earlier API calls. Summing attempts never charges that
    earlier work twice.
    A Claude attempt that ended in an API error supplies
    `diagnostics.apiError`: `status`, the HTTP status of the API's reply, or
    `null` where Claude Code recorded none, as when no reply came; `code`,
    Claude Code's own name for the error, or `null`; and `type`, the name
    the provider's response gave it, absent where Claude Code recorded
    none. The two names can differ. A provider's 5xx has the code
    `server_error`, whatever its type, unless Claude Code recognises its
    words: one saying that the prompt is too long has the code
    `invalid_request`, with a type that may still be `api_error`. A
    connection that failed has the code `server_error` with neither a status
    nor a type.
    An opencode attempt whose command ended by itself supplies
    `diagnostics.opencode`: `session_export`, whose `status` is `available`,
    `no-session-id`, `command-failed` (with the `exit_code`, `signal` and
    `stderr` of the command that failed, which can be the version check
    before the export; where that check failed or opencode could not be
    started, `stderr` is Ensemble's own sentence about the command, and the
    first two are `null` where opencode could not be started, or where
    Ensemble could not open or read the temporary file the export goes through),
    `parse-failed` or `unusable` (each with an `error`; a held worker's is
    `unusable` where the session could not be read before the turn, so that
    the turn's part of it is unknown), and on a failure
    the provider's `http_status`, opencode 2's `error_type` (such
    as `provider.quota`) and `provider_codes`, the names opencode or the provider
    gives the error (such as `ProviderAuthError` or Google's `API_KEY_INVALID`
    detail reason). A labelled request fault such as `Error: Bad Request`
    is stored as `bad_request`. Cloudflare's authentication error 10000 in a
    failed response is stored as `authentication_error`. Where a separate
    response body contains a recognised message, `provider_wording` records
    the match (`credential`, `google-key` or `quota`) without copying the body
    into the diagnostics. `subagent_sessions`
    says whether the attempt's usage takes in the sessions of the worker's
    subagents: `{ status: "counted", sessions }`, with how many there were;
    `{ status: "incomplete", sessions, unread }` where the spend of some could
    not be read whole, with the `session_id` and `model` of each of those,
    `null` where opencode gave none, and an `error` where opencode stopped
    answering part-way or listed a session in a form that cannot be read, so
    that there may have been more than `sessions`; or `{ status: "unavailable", error }` where
    opencode could not be asked, or never named the worker's session, and the
    usage is the worker's own alone. It is absent where no subagent was
    found. A held worker's turn counts only the subagents that spent something
    during it. An attempt stopped by its deadline or for streaming only whitespace
    supplies `subagent_sessions` alone, and so does one the run's ending cut
    short. opencode is given five seconds to tell of the subagents of an
    attempt stopped in any of these ways, or for a broken retry promise; what
    it had not told by then is disclosed as above. One stopped for a broken
    [retry promise](workflow-scripts.md#retry-promises) has no
    `session_export`; its `http_status`, `error_type`, `provider_codes` and `provider_wording` are those of the
    error opencode was retrying on.
    A zcode attempt supplies `diagnostics.zcode`: the run's `outcome`
    (`finished`, `failed` or `cancelled`, `null` without a closing result),
    its `error` where it gave one, `turn_error` (the `turn.failed` event's
    `code`, `type`, `message`, attribution `reason` and `source`, and where
    supplied `http_status`, additional `provider_codes` and `provider_wording` as above, or
    `null`), `session_id`, `exit_code`, `signal`, the tail of `stderr`
    where there was any, `listing_failure` (the `provider` and zcode's
    `reason`, such as `HTTP 401`) where zcode called the run's provider or
    model unknown and could not list that provider's models, and `task_file`
    (its `path` and the task's `bytes`) where the task was too long to send
    whole and went to the worker as a file.
    An agy attempt that sent its message supplies `diagnostics.agy`: the
    `session_id`, the turn's `stop_reason` (`null` without a prompt
    reply), the JSON-RPC `error` (`code` and `message`) where agy answered
    the prompt with one, `logged_error` where the turn ended in agy's own
    notice of a failure and the log agy's server keeps gives the provider's
    error behind it (its HTTP `status`, its `name`, such as
    `RESOURCE_EXHAUSTED` or agy's own `request failed` where the provider
    gives none, and its `message`), and `prompt_cut` (`kept_bytes`, `cut_bytes` and
    the `record` that shows the cut) where the turn replied and agy's own
    record shows it cut the turn's message, and `task_file` (its `path`
    and the task's `bytes`) where the task was too long to send whole and
    went to the worker as a file. A turn that ended without a reply
    carries no `prompt_cut`, and an attempt that sent nothing
    (`agy-message-too-long`) carries no `diagnostics.agy`. The agent
    record's `prompt` holds the whole task either way.
    A failed Claude launch supplies `diagnostics.claudeLaunch`: `failure`
    keeps the launch's account, and `cleanupConfirmed` says whether it was
    safe to reject after teardown. `command` contains the dispatch command's `ok`, `exitCode`, `signal`, `stdout` and
    `stderr`; `roster` is the last observed native row; `logs` contains the
    same command-result fields for `claude logs`. Unavailable observations
    are `null`. Any transcript is retained in the attempt's transcript
    references. The dispatch command's exit is separate from `worker_exit`,
    which describes the worker process itself.
    An attempt that stopped a command of its own while the script was still
    running, and could not establish that everything the command had started
    was gone, supplies `diagnostics.unestablishedStops`: one
    `{ owner, reason }` per command, where `owner` names the systemd scope
    unit or process group and `reason` says what was observed: for
    example, processes there outlived SIGTERM and SIGKILL; the systemd
    manager did not report the scope's processes; the process group's
    membership could not be read; or the command was cut short where no
    scope held it, so a process it had started outside its process group
    was never visible. An opencode 2 session whose turn was cut off, or may
    have been, and which could not be deleted, is listed here too, even when
    the run's own ending cut it short: `owner` names the session and
    `reason` gives the command that clears it. `reason` is a description,
    not a fixed vocabulary. The key is absent when the attempt has no such
    stop. It does not change the attempt's `status` or the run's outcome. A
    command the run's own ending cut short is reported by the completion
    sentinel's `teardown_error` instead.
  - `app_server_diagnostic`: Codex's own account of the failure,
    `{ code, http_status_code, message, payload }`. `code` is the condition
    Codex named; `http_status_code` is the provider status Codex forwarded
    with it (such as the last status after its own retries ran out), or
    `null`. The whole field is `null` when Codex supplied no diagnostic.
  - `worker_exit`: `{ exit_code, signal }` when the worker process died
    rather than returned; `null` otherwise. On Codex this describes the shared
    app-server process. An attempt refused as `CodexSubstrateRefusedError`
    can carry that server's exit evidence even though no worker thread
    started for the attempt.
  - `background_waits`: the background tasks the worker started and Ensemble
    waited on in this attempt (including Claude native `Workflow` tasks, and
    tasks an earlier attempt or turn of the session started), each
    `{ task_id, description, observed_at, ended_at }`
    (`ended_at` is `null` where the attempt ended before the task woke the
    session); empty for engines without background tasks.
- `classification` on a failed attempt holds `{ class, rule }`. The
  `"availability"` class includes missing or rejected credentials, an
  exhausted allowance, a provider overloaded, answering with server errors or
  out of reach past the engine's own retries, a configuration file that keeps
  opencode from the worker's model, and an engine process that died or never
  started. Only this class advances a fallback chain, consuming no attempt when it does. The `"output"` class covers
  empty, unparseable or off-schema answers and streams stopped by the
  whitespace bound. Output failures retry in place except when the bound
  stops a held Claude worker. The `"unclassified"` class includes a Codex
  rejection of the authored schema before generation. Codex provider
  request rejections forwarded as `other` with
  a JSON `invalid_request_error` cause use rule
  `codex.provider-request-rejected`: recognised, retried in place, and never
  an availability failure. A recognised schema rejection retains
  `codex.schema-rejected` even in this envelope and settles immediately
  without retrying. Other unrecognised `other` diagnostics keep a
  null rule. Credential failures use kind `authentication-failure` and rule
  `<engine>.authentication-failure`; Codex `modelNotFound`, Claude's
  `unknown provider for model` and zcode's `Unknown model` or `Unknown
  provider` diagnostics use kind `model-not-found` and rule
  `<engine>.model-not-found`. zcode also calls a provider unknown where it could
  not list it, so one whose listing was refused with an HTTP 401 is a
  credential failure, and one whose listing failed with a server error
  (HTTP 5xx or 408), rate limit (HTTP 429), timeout or failed request is an
  availability failure (`zcode.provider-internal-error`, `zcode.rate-limit`
  or `zcode.provider-unreachable`). Both keep the engine's
  diagnostic and add a recovery step to `failure.message`, which for a
  refused credential names any
  [declared in the machine configuration](configuration.md#when-a-declared-key-is-refused)
  first. An HTTP 401 or a recognised credential code identifies an
  authentication failure even when the retry-promise bound of Codex or
  opencode wraps it. Where the cause is unclear, Ensemble recognises a few
  engine messages such as `OpenAI API key is missing`. A bare 403 leaves
  the cause open even on a lean worker. Every other failure of a lean opencode run,
  its deadline included, keeps its kind and rule and ends with the advice to
  drop `lean`, save a failed tool, a refused variant and a whitespace stream. `rule` names
  the classifier rule that matched (see
  [Failure classification rules](#failure-classification-rules)) and is `null`
  only when no rule recognised the diagnostic — a sign that an engine's error wording is not
  recognised. The raw diagnostic stays in `failure`, `app_server_diagnostic`,
  and `diagnostics`. `engine-shutdown` describes a local engine or session
  close; `run-settlement` describes the run ending under the worker.
  `null` on a complete attempt.
- `chain_decision` on a failed attempt of a call that declared a `fallback`
  chain: what Ensemble did next — `"advanced"` (with a later entry remaining,
  an availability failure, or an entry whose engine found it could not run at
  its effort: the call moved to the later entry, spending none of its attempt
  bound), `"retried-in-place"`, `"exhausted"` (nothing left to try:
  the call settles on this failure), or `"chain-not-consulted"` (the failure
  was unclassified, with or without a matching rule, or was an output failure
  with no retry remaining, while a later entry remained untried). The chain
  advances on nothing else; an output failure with retries
  remaining is `"retried-in-place"`. `null` on a complete attempt,
  on every attempt of a call with no chain or none of its entries in play, and on an attempt cut short by the
  run's own ending.
- `transcripts`: array; each entry has `attempt`, `path`, `format`, `source`,
  `session_id`, `thread_id`, and `partial` (`true` when the turn was stopped,
  timed out or failed before it completed, always on an abandoned attempt's
  transcript, and on a live file kept because the attempt settled without a
  captured transcript). A turn whose last reply the engine says was cut
  short, by an output or context limit or by a filter, did not complete,
  though its text may stand as the answer. It is `false` for a turn the model
  finished, even where the attempt then failed: Ensemble refused the answer,
  or the worker or its server died with the turn over. The exception is a turn
  opencode itself reported as failed, which is `true` however the model's last
  message ended.
  A copy from Claude's file also has `start_byte`, described below.
  Empty when none were archived.
- `transcripts_unavailable`: `null` when `transcripts` has entries, otherwise
  why it is empty: `"record-unsettled"`, `"no-attempt-ran"`,
  `"worker-interrupted"`, `"worker-timed-out"`, `"substrate-never-started"`
  (every recorded attempt was refused before its worker existed),
  `"session-client-capture-gap"` (only when `transcript_capture` is
  `"lost"`), `"archive-write-failed"` (a transcript was captured, but could
  not be written to the archive), or `"engine-produced-no-transcript"`.

Transcripts are captured per engine. Codex threads are ephemeral, so the
archive records the prompt-bearing `turn/start` request and every app-server
notification for the turn through completion. A turn lost before any server
notification still links its captured request with `partial: true`, as does
one whose completion notice says it failed or was interrupted. A Claude
transcript is marked `partial: true` unless
its last reply is the model's own, stopped with `end_turn` or `stop_sequence`,
and no background task was still to wake it. A reply Claude Code wrote itself, such
as an API refusal, does not count. opencode transcripts keep the `opencode
run --format json` event stream plus the session export when available, a
held worker's cut down to what the turn added, and are marked
`partial: true` where opencode reported that the turn failed,
or its last tool call failed and no answer followed, and where the turn was
cut off before it was over or with a call still being retried, or ended on a
tool call the model never answered or on a reply that finished with `length`
or `content-filter`. agy transcripts (`transcript.agy.jsonl`) hold, for each
attempt, each message sent, every `session/update` the turn produced and
each `session/prompt` reply, one JSON value per line; a turn is marked
`partial: true` unless agy ended it with stop reason `end_turn` and an
answer, not a notice that the model's request failed. zcode transcripts keep
the run's `--output-format stream-json` event lines, its closing `result`
line included, and are marked `partial: true` unless that line says the turn
finished, or `turn.completed` does where the run died before that line, and
the last reply did not stop with `length` or `content-filter`; a held
session's transcripts are per turn, each naming the zcode session id it
resumed.

Ensemble removes a worker's conversation from Antigravity history once
the worker has closed and every turn's transcript has reached the archive.
With recording off, closing the worker is enough. If Ensemble cannot
confirm that the worker stopped, even after a start-up failure, it leaves
the conversation in place and warns on stderr. If agy never returned a
session ID, the warning omits it. A held session stays
available between turns. If an archive write fails, Ensemble keeps the
conversation until that write succeeds. It uses `agy conversations clean`
with the full ID returned when the worker started. If it cannot confirm
ownership or removal, it warns on stderr and leaves the worker's result and
run record intact. Antigravity may retain other files such as its own logs.

#### Reading Claude transcripts

Check `schema_version` before reading `source: "claude-session-jsonl"`.
In version 7 and earlier, each file contains the conversation from the
beginning through that attempt. Read the last file of interest on its own.
Concatenating those files would repeat earlier turns.

In the current version, a one-shot call keeps a full copy per attempt.
In a held session, each `path` names the bytes added since the previous
capture, up to the point the attempt read. For an abandoned attempt the
copy ends where the sweep found the file. The manifest's size and SHA-256
cover that file alone. An attempt that saw no growth can
have an empty slice with its own `partial` flag. If no transcript was
readable, the attempt may have no entry at all.

To read a held conversation through a particular attempt, include retries.

1. Within the run, take the agent records with the same `session.id` in
   `session.turn` order. Within each record take the Claude entries in
   `transcripts` in `attempt` order, stopping at the attempt of interest.
2. `start_byte` is a zero-based offset in Claude's **native** file. Read
   each archived file from its beginning. A zero starts a fresh copy, as
   when Claude replaces the transcript. An entry without `start_byte`
   is also self-contained. Keep separate native `session_id` values apart.
   A sweep may leave this ID null when the writer never recorded it.
3. For a positive offset, the bytes assembled so far must have exactly
   that length. A mismatch means the history is incomplete. Append the
   archived bytes as they stand, with no separator. Decode UTF-8 and parse
   JSONL after joining, since a capture can end within a character or line.

For one turn's part, use its own entries. Each `partial` describes that
attempt's completion, independently of whether its file ends in a newline.

#### Failure classification rules

Every rule a failed attempt's `classification.rule` can name, with its class.
Only the `availability` rules advance a fallback chain, and only while a later
entry remains. A rule marked *settles* ends its call at once, with no retry
on the same target.

Across engines, provider codes for credentials, quota, rate limits,
overload and connection loss give the corresponding availability rule.
A generic transport or server label can carry a more specific HTTP
response. Ensemble reads statuses and codes from the response, its nested
`error` and entries in an `errors` list. A three-digit status counts
equally as text or a number. For a plain-text response, Ensemble checks
the wording after the HTTP prefix. OAuth `invalid_client` and `invalid_grant` identify a
credential refusal. System codes such as `ENOTFOUND` and `EPIPE` identify
an unreachable provider.
HTTP 408 and 5xx give `<engine>.provider-internal-error` unless a more
specific code or rule below applies. A named request fault such as
`context_length_exceeded` keeps the call on the same target. The table
also lists engine-specific sources of these rules.

| Rule | Class | Meaning |
|---|---|---|
| `output` | `output` | Empty output, unparseable JSON, an answer that fails its schema, or a stream that exceeded the [whitespace bound](workflow-scripts.md#whitespace-streams). `ClaudeHeldWhitespaceStreamError` *settles* because the worker had to stop |
| `effort.rejected` | `unclassified` | The provider refused the requested reasoning level. The next attempt runs at the model's default; *settles* where the machine's bounds apply or on a held session's later turn |
| `<engine>.authentication-failure` | `availability` | Credentials were missing or rejected |
| `<engine>.model-not-found` | `unclassified` | The engine does not know the model |
| `substrate.refused` | `availability` | The launch environment denied a resource the engine needs, before its substrate started, or a `zcode` or `opencode` command could not be started |
| `preflight.resource-denied` | `availability` | The resource preflight found a location the worker needs inaccessible |
| `session.lost` | `unclassified` | A held session's worker is gone; *settles* |
| `engine-shutdown` | `unclassified` | A local engine or session close ended the attempt |
| `run-settlement` | `unclassified` | The run ended under the worker; such an attempt's `chain_decision` is `null` |
| `<engine>.usage-limit` | `availability` | HTTP 402 or exhausted quota, including Codex's `usageLimitExceeded`. ZCode uses `zcode.quota` and agy uses `agy.quota-reached` |
| `<engine>.rate-limit` | `availability` | HTTP 429 or a rate-limit code, including Codex's `rateLimitExceeded`, unless the engine identifies exhausted quota |
| `<engine>.overloaded` | `availability` | A provider overload code. Codex uses `codex.server-overloaded` |
| `codex.server-overloaded` | `availability` | Codex reported `serverOverloaded` |
| `codex.provider-unreachable` | `availability` | Codex reported `httpConnectionFailed` or `responseStreamConnectionFailed`, or, once its own retries were spent, a request it could not send or a reply whose connection broke off (`other`, worded `stream disconnected before completion: …`) |
| `codex.provider-internal-error` | `availability` | Codex reported `internalServerError`, or `responseTooManyFailedAttempts` with a last status in the 5xx range |
| `codex.substrate-dead` | `availability` | The app-server exited |
| `codex.substrate-unstartable` | `availability` | The app-server did not start within its bound |
| `codex.substrate-refused` | `availability` | The app-server never started, or was already gone, when a thread was asked for |
| `codex.backpressure` | `availability` | The app-server refused more load |
| `codex.retry-promise-broken` | `availability` | The provider promised a retry and then stayed silent past the bound |
| `codex.schema-rejected` | `unclassified` | Codex refused the authored schema before generation; *settles* |
| `codex.provider-request-rejected` | `unclassified` | Codex forwarded a provider `invalid_request_error` as `other` |
| `codex.turn-ended` | `unclassified` | Codex's completion notice said the turn failed or was interrupted, and gave no error (kind `AppServerTurnEndedError`) |
| `codex.first-output-deadline` | `unclassified` | A started turn produced no output within its bound |
| `codex.deadline` | `unclassified` | The call's `timeoutMs` ended the turn |
| `claude.rate-limit` | `availability` | The API refused the turn with status 429, or code `rate_limit` or `rate_limit_error` |
| `claude.service-unavailable` | `availability` | The API refused the turn with status 503 |
| `claude.overloaded` | `availability` | The API refused the turn with status 529, or code `overloaded_error` |
| `claude.provider-internal-error` | `availability` | The API answered with any other 5xx status past Claude Code's own retries, and the error has no name that puts the fault on the request. Claude Code's code (such as `invalid_request`), the provider's type (such as `invalid_request_error`) and the names in a response the message passes on whole are read; one that does is `claude.api-refusal`. A 5xx is read by its status and the name its error is given, and not by its words, so one whose message alone blames the request is this rule |
| `claude.provider-unreachable` | `availability` | The connection to the API failed, or the API never replied, past Claude Code's own retries: code `server_error` with no status, and a system error such as `ECONNREFUSED`, or `Request timed out`, in the message |
| `claude.dispatch-refused` | `availability` | The dispatch command failed before a session registered |
| `claude.no-registration` | `availability` | The daemon took the dispatch, but no session registered within the bound |
| `claude.prompt-editor` | `availability` | The session registered, but Claude Code opened an editor other than Ensemble's for the opening, could not start one, or found none to open. A second attachment went the same way, or Ensemble could not close the other editor and made none, so the opening was never submitted (kind `claude-prompt-editor`) |
| `claude.no-first-life` | `availability` | The session registered but never wrote a transcript |
| `claude.api-refusal` | `unclassified` | The API refused the turn with any other status or code |
| `claude.client-diagnostic` | `unclassified` | Claude Code reported an error with no API status behind it |
| `claude.worker-lost` | `availability` | A one-shot Claude worker left the roster before answering |
| `claude.deadline` | `unclassified` | The call's `timeoutMs` ended the turn |
| `claude.blocked` | `unclassified` | The worker stayed blocked awaiting input past the recovery bound |
| `claude.valve` | `unclassified` | The message was never submitted to the session |
| `claude.delivery` | `unclassified` | The transcript never showed the session holding the text as sent |
| `claude.command-not-skill` | `unclassified` | The task opened with a `/<name>` Claude Code took as a command, and no skill by that name ran; *settles* |
| `claude.prompt-altered` | `unclassified` | Claude Code took characters that do not show out of the message (kind `claude-prompt-altered`). The failure names the first and its place; *settles* |
| `claude.transcript` | `unclassified` | The session's transcript could not be found or read |
| `claude.collection` | `unclassified` | The session settled, but its transcript holds no completed turn or final text to collect |
| `opencode.worker-lost` | `availability` | A signal ended the worker's process before its turn completed or reported a failure, or its private opencode 2 server died or never became ready (kind `opencode-worker-lost`). The message says which, and the attempt keeps the text the worker had written |
| `opencode.usage-limit` | `availability` | The provider reported HTTP 402, or opencode 2 named an exhausted quota, plan limit or budget: `provider.quota`, `provider.go-active`, or the `provider.` types `chatgpt-limit`, `chatgpt-workspace-limit`, `go-limit`, `free-limit`, `budget-limit` and `model-budget-limit`. An explicit quota or rate limit settles an ambiguous status such as HTTP 403. Generic server and transport labels yield to a more specific provider response |
| `opencode.rate-limit` | `availability` | The provider reported HTTP 429, or opencode 2 named `provider.rate-limit`, after its own retries |
| `opencode.provider-internal-error` | `availability` | The provider reported HTTP 5xx, or opencode 2 named `provider.internal`, after its own retries |
| `opencode.provider-unreachable` | `availability` | opencode 2 lost its connection to the provider (`provider.transport`), after its own retries |
| `opencode.configuration-error` | `availability` | A configuration file stopped opencode 1, or opencode 2 could not parse one and has no route to the worker's model (kind `opencode-configuration-error`). The message names the file |
| `opencode.retry-promise-broken` | `availability` | opencode 2 promised a retry and then stayed silent past the bound, or promised more in a row than the bound allows |
| `opencode.run-error` | `unclassified` | `opencode run` exited in error for any other reason |
| `zcode.substrate-refused` | `availability` | The installed `zcode` could not be run, or lacks per-run model selection or its model listing; *pre-spawn* |
| `zcode.worker-dead` | `availability` | The run's process ended without zcode's closing `result` line — killed by a signal, or crashed past zcode's own handling (kind `zcode-worker-lost`) |
| `zcode.rate-limit` | `availability` | The turn failed on a rate limit (`turn.failed` reason `rate_limited` or code `model_rate_limited`) after zcode's own retries, or zcode called the provider or model unknown and `zcode models` shows that provider's listing was rate-limited (`HTTP 429`) |
| `zcode.overloaded` | `availability` | The turn failed with the provider overloaded (reason `provider_overloaded`) |
| `zcode.provider-internal-error` | `availability` | The turn failed on a provider server error (reason `server_error`), or zcode called the provider or model unknown and `zcode models` shows that provider's listing failed with a server error (`HTTP 5xx` or `HTTP 408`) |
| `zcode.provider-unreachable` | `availability` | The turn failed on a network error (reason `network_error`), or zcode called the provider or model unknown and `zcode models` shows that provider's listing timed out or its request failed |
| `zcode.authentication-failure` | `availability` | The provider refused its credentials, or none were configured (reason `auth_failed`, or code `model_request_auth_missing`), or zcode called the provider or model unknown and `zcode models` shows that provider's listing refused with an HTTP 401; kind `authentication-failure`, its message naming the step that mends it |
| `zcode.provider-not-configured` | `availability` | The provider has no usable configuration in ZCode |
| `zcode.quota` | `availability` | The provider reported its quota exhausted (code `insufficient_quota`) |
| `zcode.model-not-found` | `unclassified` | zcode lists no such provider or model. Where `zcode models` gives another reason for having no listing of the provider, such as `HTTP 404`, the message ends with it; `HTTP 401` is `zcode.authentication-failure`, `HTTP 429` is `zcode.rate-limit`, `HTTP 5xx` and `HTTP 408` are `zcode.provider-internal-error`, and a timeout or failed request is `zcode.provider-unreachable` |
| `zcode.no-model-request` | `unclassified` | The run finished without asking a model for anything, as when a `UserPromptSubmit` hook blocks the prompt (kind `zcode-no-model-request`, its message giving the hook's reason) |
| `zcode.run-error` | `unclassified` | The run failed for any other reason zcode gave |
| `zcode.deadline` | `unclassified` | The call's `timeoutMs` ended the run |
| `opencode.deadline` | `unclassified` | The call's `timeoutMs` ended the run |
| `agy.substrate-refused` | `availability` | `agy acp` would not start or initialise, was not signed in, opened no session, or did not answer while a strip was prepared, so no prompt was sent |
| `agy.sign-in-required` | `availability` | agy refused a prompt for want of a sign-in. Where its log shows that the provider was out of reach, or answered with an error, when agy tried to renew the one it has, the rule is `agy.provider-unreachable`, before the prompt and at it |
| `agy.quota-reached` | `availability` | agy ended the turn in its own notice that the account's quota or prepaid balance is used up (kind `agy-quota-reached`). A specific request fault takes precedence over the wording of the notice |
| `agy.rate-limit` | `availability` | agy ended the turn in its own notice, and its log or notice gives the provider's status as 429, past agy's own retries (kind `agy-rate-limited`). A notice that says a quota is used up is `agy.quota-reached` |
| `agy.overloaded` | `availability` | agy ended the turn in its own notice that the provider is overloaded, past its own retries (kind `agy-overloaded`): by the status 503 under the exact name `UNAVAILABLE`, in the log agy's server keeps or in the notice, or — where no provider error was parsed — in agy's own words that the servers are experiencing high traffic. The provider's own message is not read for it, so a 503 under another name (such as `SERVICE UNAVAILABLE`), a quoted `UNAVAILABLE (code 503)`, or another 5xx whose message says "overloaded", is never `agy.overloaded`. One with a credential refusal code is `agy.authentication-failure` |
| `agy.provider-internal-error` | `availability` | agy ended the turn in its own notice of a provider's 5xx or 408 that is not `agy.overloaded`, or of a provider that timed out, past its own retries (kind `agy-provider-error`). Ensemble reads the status, and the name of the error, from the log agy's server keeps, since the notice can leave them out, as it does for a model gateway's JSON error, and otherwise from the notice. Only where neither gives a status do the notice's words count: agy's own for a timeout, or the standard words of a 5xx (such as `Internal server error` or `Bad Gateway`). One whose error has a name that puts the fault on the request, such as `INVALID_ARGUMENT`, or `invalid_request_error` in a response agy passes on whole, is `agy.turn-error`; its words are not read for that. One with a credential refusal code is `agy.authentication-failure` |
| `agy.provider-unreachable` | `availability` | agy ended the turn in its own notice of a connection to its provider that failed past its own retries, or could not fetch its model list and so had no model to run on, or left the model the call names out of its list for about a minute though its earlier lists in the run show that list to be short, or could not renew an expired sign-in because the provider was out of reach or answered with an error, as its log shows. The list can fail for a provider that cannot be reached or one that answers with an error: agy does not say which. The kind is `agy-provider-unreachable`, or `AgyProviderUnreachableError` where agy opened no session for want of the renewed sign-in, or the call names a model its list leaves out, or there was no list and the call names a model or an effort, which is *pre-spawn* |
| `agy.turn-error` | `unclassified` | agy ended the turn in any other notice of its own in place of an answer (kind `agy-turn-error`), unless its words show a failure the runtime knows on every engine, such as a refused sign-in. The failure's message ends with the status and name agy's log gives the provider's error, where the notice leaves them out, as it does under every rule read from a notice. A 401 in agy's log or notice, or a 400, 403, 407 or 422 whose words or name refuse the credential itself, is `agy.authentication-failure`; words that only speak of a credential or quote a refusal are not read as a refusal under any status or with none |
| `agy.invalid-prompt-reply` | `output` | agy returned a malformed prompt result |
| `agy.worker-lost` | `availability` | A one-shot agy worker's process ended before its turn did |
| `agy.stop-reason` | `unclassified` | agy ended the turn other than normally: a refusal, a token or request limit, or a cancel it made itself |
| `agy.background-silence` | `unclassified` | agy sent no session updates for 15 minutes while Ensemble waited for a background command or its automatic follow-up |
| `agy.prompt-cut` | `unclassified` | agy's own record of the conversation shows it cut the turn's message, so the reply answered part of the prompt (kind `agy-prompt-cut`) |
| `agy.message-too-long` | `unclassified` | The attempt's message had grown past what agy shows whole since the call was admitted, and was not sent (kind `agy-message-too-long`) |
| `agy.strip-refused` | `unclassified` | As a turn of a stripped worker started, agy still offered what the strip removes, such as a skill it cannot hide, and that turn was stopped (kind `agy-strip-refused`) |
| `agy.strip-unread` | `availability` | The check of what agy offers could not be completed as a turn of a stripped worker started, and that turn was stopped (kind `agy-strip-unread`) |
| `agy.strip-unchecked` | `unclassified` | A stripped worker's answer was set aside: agy's record shows a turn that ran without its check, cannot be read, or does not show the answer's model call (kind `agy-strip-unchecked`) |
| `agy.deadline` | `unclassified` | The call's `timeoutMs` cancelled the turn |
| `null` | `unclassified` | No rule recognised the failure |

The record holds run and audit data only. It does not score outputs, infer
which agent verified which, or record evaluation concepts; those belong to the
tools that consume it.

### Token usage and cost

Usage summaries — an agent record's `usage` and each `cost_rollup` bucket's
`tokens` — use one vocabulary of disjoint classes that sum to `totalTokens`:

| Field | Meaning |
|---|---|
| `freshInputTokens` | Uncached input |
| `cachedInputTokens` | Combined cache figure, used for admission and total reconciliation. Not a single pricing class when it includes both reads and writes |
| `cacheReadTokens`, `cacheCreationTokens` | Optional split of `cachedInputTokens` where the engine separates them; an absent field means that part is not separable, not zero |
| `outputTokens` | Output, excluding reasoning where separable |
| `reasoningOutputTokens` | Reasoning output, or `null` when the engine does not separate reasoning (not zero) |
| `unclassifiedTokens` | Spend the engine's total covers but no other class does — for example opencode steps that report only a total |

Each engine's native fields are mapped under one rule. Codex and zcode
report cached tokens within input and reasoning within output, so both are
subtracted out.
Claude, opencode and agy report cached tokens separately from input, and
opencode reports reasoning separately from output too. agy reports its
thought tokens within output, so they are subtracted out. Claude's reasoning
is not separable, so its `reasoningOutputTokens` is `null` and the whole
generation is in `outputTokens`. On Claude, usage is read from the session transcript once
per API call: Claude Code writes one call's reply across several rows that
repeat the call's usage, so rows sharing a message id are counted once, and
every figure is summed across the turn's calls. A held session's later turn
counts only the calls it made. The engine-native usage events stay on each
attempt, unmodified.

Each attempt's `token_usage_events` is an array of objects with `threadId`
and `turnId` (strings), `last` and `total` (token breakdowns), and `raw` (the
engine payload, or the adapter's derived payload). A breakdown has numeric
`inputTokens`, `cachedInputTokens`, `outputTokens` and `totalTokens`, plus
optional numeric `reasoningOutputTokens` and `cacheCreationInputTokens`.
An absent optional field means the engine did not separate that class.
A breakdown with `unreadable` sums that many model calls or turns whose spend
the engine did not tell whole: a figure was missing, or was no token count, as
a negative number is. What could be read is counted, so the breakdown is a
lower bound. The field is absent where everything was read. An event whose
`last` has `unreadable` and a `totalTokens` of `0` tells of no usage at all.
These native breakdowns retain each engine's inclusion rules; they are not
the disjoint summary vocabulary above.

| Engine | `last` and `total` in the archived event | `raw` shape and native mapping |
|---|---|---|
| Codex | Notifications that leave the thread's cumulative total where it was, as Codex sends around a compaction, tell how full the context is and are not listed. `last` is the usage increment reported by the notification; `total` is cumulative across the thread, including earlier turns of a held session. There can be several notifications in one attempt. | The `thread/tokenUsage/updated` parameters: `{ threadId, turnId, tokenUsage: { last, total, … }, … }`. Breakdown names match the fields above; input includes cached input, and output includes reasoning when reported. |
| Claude | A settled attempt normally has one derived event with `last` equal to `total`: usage across that attempt's API calls, excluding usage already accounted for by earlier attempts or held-session turns. If only live observations survive a failed attempt, there can instead be several incremental `last` values with attempt-cumulative `total`. | `{ threadId, turnId, tokenUsage: { last, total } }`. `threadId` is the Claude session id; `turnId` is synthetic (`<session-id>:claude-<counter>`). The transcript's `input_tokens` and `output_tokens` become `inputTokens` and `outputTokens`; `cache_read_input_tokens + cache_creation_input_tokens` becomes `cachedInputTokens`, with creation also in `cacheCreationInputTokens`. `totalTokens` sums input, combined cache and output. No reasoning split is reported. |
| opencode | One derived event for the worker's own spend, if any, and one for each subagent session that spent anything. A held worker also reports a separate event for each summary first seen when exports resume after an unreadable compaction result. Each event has `last` equal to `total`. A subagent's event also carries `subagent: { model }`, the `provider/model` its session ran on, or `null` where opencode did not name it. Each event counts only spend that has yet to be reported, including when the worker returns to the same subagent. | `{ threadId, turnId, model, providerModel, tokenUsage: { last, total }, cost }`. `model` is the configured registry key; `providerModel` is its provider route; on a subagent's event `model` is `null` and `providerModel` is the subagent's own; `cost` is the reported figure or `null`. `threadId` is the session id (a synthetic id if missing); `turnId` is synthetic (`<session-id>:opencode-<counter>`, the counter running on through a held worker's turns and attempts). Native `input`, `output`, `reasoning` and `cache.read`/`cache.write` map to the corresponding breakdown fields, with cache reads and writes combined. Input, cache, output and reasoning are disjoint. |
| agy | One event per `session/prompt` reply that reports usage: at most one per turn, or one more for each blank message that took up a turn held back by a `skills` strip. `last` is the usage from that reply, and `total` sums those replies across the worker's session. Any automatic follow-up after the reply supplies context occupancy updates only. | `{ threadId, turnId, model, tokenUsage: { last, total }, usage }`. `threadId` is the agy session id; `turnId` is synthetic (`<session-id>:agy-<counter>`); `model` is the model the session ran on; `usage` is agy's own counts. `inputTokens` and `outputTokens` map across, `thoughtTokens` becomes `reasoningOutputTokens` (within output), `cachedReadTokens + cachedWriteTokens` becomes `cachedInputTokens` (beside input), with the writes also in `cacheCreationInputTokens`; `totalTokens` is agy's own. |
| zcode | At most one derived event per attempt, with `last` equal to `total`: the run's own usage from its closing result or the sum of its completed model requests, whichever tells more: more tokens, or as many with less that could not be read. A run that ended without a closing result has only the sum. An attempt that ended before zcode reported any spend that could be read has no event. | `{ threadId, turnId, model, tokenUsage: { last, total } }`. `model` is the dispatched `provider/model`; `threadId` is the zcode session id (`zcode-no-session` if none was reported); `turnId` is synthetic (`<session-id>:zcode-<attempt>-<counter>`). Native `inputTokens` (which includes cached input), `outputTokens` (which includes reasoning), `reasoningTokens` and `totalTokens` keep their names; `cacheReadTokens + cacheWriteTokens` becomes `cachedInputTokens`, with writes also in `cacheCreationInputTokens`. |

To reproduce an attempt's summary, sum its events' `last` breakdowns and
apply the engine's inclusion rule. For Codex, never sum `total` across
notifications or agent records: a held thread's later turn includes earlier
turns in that figure. Alternatively, subtract the previous total for the
same thread from its latest total, using the thread's total before the turn
as the baseline. For example, consecutive turns with cumulative totals of
13,980 and 29,368 tokens account for 13,980 and 15,388 tokens, not 13,980 and
29,368. Keep thread identities separate when retrying or falling back.

The Claude adapter deduplicates transcript rows by assistant message id
before aggregating API calls. When a session export is available, the
opencode adapter uses opencode's own total for the session, `info.tokens`,
the sum of its assistant messages' `tokens`, or the sum of the streamed
`step_finish` events' `part.tokens`, whichever is most. For a held worker's
later turn it takes from the first two what the session held before the turn. Without an export the
stream's sum stands. Each step is one call to the provider and is charged for its
own input, so input, cached input, output and reasoning are each summed over
every step. A step carrying only `total` contributes that figure as
unclassified spend. opencode keeps a subagent's calls on the subagent's own
session. When the attempt ends, the adapter adds a usage event for each such
session from its `tokens` and `cost`, those of a subagent's own subagents
included. In an opencode breakdown, `cacheCreationInputTokens` is the write
share when reported, and `totalTokens` sums the disjoint classes plus any
unclassified spend. A native count that opencode omits is `0` in the
breakdown, which then has `unreadable`.

If the export after a compaction request is unreadable, the first readable
export becomes the new baseline. The attempt that reads it records each
previously unseen completed summary once as a `compacted` session event.
A late summary cannot confirm a request opencode declined. Only the
summary message's own tokens and cost count for that summary. Missing
tokens are marked `unreadable`, and missing cost is `null`. Ensemble leaves
the rest of the gap unmeasured, without inferring spend from session totals
or the stream.

`cost_rollup` keys spend per engine and per *served* model. An agent whose
fallback chain crossed engines books each attempt under the engine that ran
it. The literal `"unresolved"` is used when no served model was ever learned,
never the requested model; for opencode the served model is the configured
`provider_model` once `resolved_model` records it, and for zcode the `provider/model` its requests went to. A subagent's spend books under the
model its own session ran on, so one attempt can book under several leaves. A run whose agents started no attempt has an empty roll-up.
Figures are never summed across engines.

A live or abandoned attempt with no served identity of its own books under
its engine's `"unresolved"` leaf, even when an earlier attempt reported a
model. A held turn keeps its session's known identity, including on retries.

Each leaf has four fields, and a fifth where it applies:

- `tokens`: a usage summary, or `{ "unavailable": <reason> }` when nothing
  booked under the leaf reported usage. It is never a zero summary. The reason
  is taken from the leaf's
  `unobserved` entries: the first of `record-unsettled`, `worker-interrupted`,
  `worker-timed-out`, `worker-lost`, `whitespace-stream-stopped`,
  `subagents-unread`, `usage-unreadable` and `engine-reported-no-usage` that any entry names, so spend that may exist
  outranks an engine's account of none. A leaf with no
  `unobserved` entries holds only refused attempts and reads
  `substrate-never-started`. Read `unobserved` for each attempt's own reason.
- `cost`: `{ amount, currency, source: "provider-reported" }` — Ensemble never
  estimates money. An amount is finite and non-negative, with a non-blank
  currency supplied by the provider. Zero with a currency is a reported
  zero charge. A missing or unusable amount or currency on any usage event,
  or a sum too large to represent, gives
  `{ "unavailable": "no-provider-cost-reported" }` instead of an amount.
  In particular, opencode's scalar cost without a currency, including zero,
  is unavailable; it does not establish a free charge. A leaf with no usage
  events also uses this reason. The other cost form is
  `{ "unavailable": "unlike-currencies" }` when attempts under one served model
  reported usable prices in different currencies; this reason takes precedence.
- `complete`: `true` only when the figures contain all the spend of every
  attempt booked under the leaf, its subagents' included. Read `tokens` and `cost` as totals only when
  it is `true`; otherwise they are a lower bound.
- `unobserved`: an entry for each attempt whose spend the figures leave out,
  ordered by agent and then attempt. It is empty exactly when `complete` is
  `true`. Each entry is `{ agent, attempt, reason, measured }`. `agent` is the
  agent record's `id` and `attempt` the attempt's number: in its `attempts`,
  or, for the attempt still running in a live manifest, its
  `current_attempt`. `attempt` is `null` for an attempt that nothing
  numbered, which an abandoned record may have had without listing it (see
  below). `measured`
  is `"partial"` when the figures include usage the attempt reported, and
  `"none"` when they include nothing of it. `reason` uses the
  words of the agent record's `usage.unavailable`, and two of its own,
  `subagents-unread` and `usage-unreadable`:

  | `reason` | The attempt |
  |---|---|
  | `record-unsettled` | had no observed outcome: still running in a live manifest, or running when its writer died (SIGKILL), so the sweep listed it as `abandoned`; or it is an attempt nothing numbered |
  | `worker-interrupted` | was cut short by the run ending with it in flight: the run's interrupt (SIGINT, SIGTERM or SIGHUP), or a script body that returned or failed |
  | `worker-timed-out` | was cut short by a run or turn deadline the runtime enforced, including a timed-out attempt the runtime then retried, so an agent whose record reads `complete` can still name one here |
  | `worker-lost` | lost its worker before final usage, or addressed a session whose worker was already gone |
  | `whitespace-stream-stopped` | was stopped by the whitespace bound before final usage |
  | `subagents-unread` | has a subagent whose spend could not be read, or may have one opencode did not tell of. It settled with its worker's own usage reported, or was cut short, in which case this entry stands beside the one that says so. The attempt's `diagnostics.opencode.subagent_sessions` says what was not read and why |
  | `usage-unreadable` | settled with usage reported for its worker, while the spend of a model call or turn was missing from it or could not be read whole, so only the rest is in the figures. The breakdown on the usage event has `unreadable` |
  | `engine-reported-no-usage` | settled on its engine's own account, which carried no usage |

  An attempt that was cut short has an entry on every leaf it booked under,
  since a subagent may have been cut off with it. Where its subagents could
  not be read either, a second entry with `subagents-unread` follows on the
  leaf that lacks their spend. An unread subagent has its
  entry under its own model where opencode named that, and otherwise under
  the worker's.
- `unnamed_subagent_models`: one `{ agent, attempt }` for each attempt whose
  subagents' spend is in these figures although opencode did not name the
  model that spent it. It books under the worker's model, so the figures may
  hold another model's spend. The field is absent where there is no such
  attempt.

Each attempt is judged by its own entry, never by the agent's status. The run
records an attempt as cut short when its `failure.kind` names a run ending
(`run-interrupted`, `run-failed` or `run-timed-out`), a worker deadline,
worker loss or a whitespace stop. An agent that reads
`interrupted` because the run ended while it waited between attempts — queued
for its next fallback target, say — has no attempt cut short, and the spend of
the attempts it settled is booked as complete.

An attempt refused before any worker existed, or before a held worker was sent
the turn, spent nothing; its entry in `attempts` has `dispatched: false`. It books its leaf
without an `unobserved` entry, so a leaf holding only such attempts reads
`{ "unavailable": "substrate-never-started" }` with `complete: true`: the
engine was tried and spent nothing. Several workers on one served model
share a leaf. When one reported its usage and another was cut short, the leaf
carries the first's figures, `complete: false`, and an `unobserved` entry for
the second.

Leaves exist for attempts, not agents. An agent that lists no attempt books no
leaf when the record shows no worker started: the agent settled without one,
or the run's own close abandoned it while it was still being dispatched. Its
record's `usage` reads `no-attempt-ran`, a word no leaf carries. A record's
attempt start is written on a best-effort basis,
and the worker runs even when that write fails, so a record whose writer
never settled it — the sweep's `abandoned` records, which carry an
`abandonment` block — may have had an attempt running that it does not list.
When such a record lists no unsettled attempt, the roll-up the sweep
recomputes books that possible attempt under the requested engine's
`"unresolved"` leaf, as `{ agent, attempt: null, reason: "record-unsettled",
measured: "none" }`, and the leaf is not complete. The record may only have
been waiting for its next attempt when the run died, but the archive cannot
show that. A live manifest never carries such an entry: its writer holds every
attempt start in memory.
