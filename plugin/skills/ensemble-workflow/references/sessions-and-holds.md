# Sessions and holds

`session()` keeps one worker across several turns. `hold()` pauses a run for
a decision from outside it. This file covers writing both into a script, and
listing and answering holds from the shell.

## Multi-turn sessions

```js
const builder = session({
  engine: "claude",
  model: "<a Claude model>",
  effort: "medium",
  label: "builder",
});

const plan = await builder.send("Read docs/parser.md and propose a plan for the parser.");
if (plan === null) throw new Error("the builder produced no plan");

const report = await builder.send("Implement your plan, run the tests, and report any failures.", {
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["failures"],
    properties: { failures: { type: "array", items: { type: "string" } } },
  },
});
await builder.close();
```

`session(options)` returns a handle; `handle.send(prompt, { schema? })` runs
one turn on the same worker each time. A later turn reaches a worker that
still holds everything from its earlier turns, where a fresh `agent()` call
would have to be briefed again. Sessions run on all five engines.

- **Fixed at creation:** `engine` or `target`, `model`, `effort`,
  `fallback`, `cwd`, `isolation`, `timeoutMs`, `maxAttempts`, `label`,
  `phase`, `strip`, `lean`, `identity`, `stalenessMark` and `compaction`. Any other key is
  refused. A change of model or effort means a new session.
- **Per turn:** only `schema`. Each turn has the contract of an `agent()`
  call: the reply text, a validated value, or `null`. With `identity: true`
  at creation, every turn resolves the identity envelope.
- **Turns run one at a time.** `send()` while the previous send is unsettled
  throws, as does `send()` after `close()`.
- **Nothing spawns until the first `send()`.** A turn holds its engine's
  concurrency slot only while it runs, and an idle session holds none. Each
  turn's budget check happens at its own `send()`.
- **A failed turn leaves the session usable**, unless its worker was lost.
- **A fallback chain applies to the first turn only.** The target that
  answers it is the session's engine and model for life; `handle.engine`
  reports it.
- **Every session closes when the run ends.** `await handle.close()` ends
  one earlier. A session cannot outlive its run or be picked up by a later
  one.

**Staleness.** `handle.stale` becomes `true` once the session has sat idle
long enough that its next turn will probably pay to re-read its whole
context: an hour on `claude` and `codex`, five minutes on `agy`, and
whatever the machine configuration declares for the model on `opencode` and
for the model's provider on `zcode`, with no mark where it declares nothing. `handle.idleMs` gives the
idle time and `handle.staleAfterMs` the threshold. The mark is advisory. A
send to a stale session still runs, and the script decides whether to pay
for the re-read or start a fresh worker with a new briefing.
`stalenessMark: false` turns the mark off.

**Context and compaction.** `handle.contextTokens` is how many tokens the
worker's context held at its last model call, about what the next turn starts
from, and `null` until the engine tells it. `handle.contextWindow` is the size
of the window on `codex`, `agy` and `zcode`, and `null` elsewhere. Compaction replaces
the conversation with the engine's own summary of it:

- `await handle.compact(focus?)` compacts the session now, on every engine.
  It resolves `true` once the engine confirms this request replaced the
  conversation, even if an `agy` follow-up fails. It resolves `false`
  otherwise, including when an unreadable `opencode` export leaves the
  outcome unknown and clears `handle.contextTokens`.
  It runs as one of the session's turns, with a budget check, a
  concurrency slot and an agent record of its own, and is attempted once.
  After a timeout on `claude` or `codex`, the next `send()` or `compact()`
  waits for the earlier command to finish (including an interruption on
  `codex`). If the wait uses up the attempt's deadline, nothing new is sent.
  `focus` says what the summary should keep, on every engine but `codex`.
- `compaction: { atTokens, prompt }` at creation sets how full the context
  gets before the engine compacts it by itself, and what its summaries are
  written to, both on `codex`, `claude` and `opencode`. `agy` and `zcode`
  have no setting for either: compare `handle.contextTokens` and call
  `compact()`. `atTokens` can bring compaction forward, never put it off past
  the engine's own limit.
- `prompt` takes the place of the engine's own instructions on `codex` and
  opencode 1, and is added to them on `claude` and opencode 2. On `claude` it
  can be 10,000 characters long, and a `lean` session cannot have one. On
  `codex` it does not apply where the model provider's service writes the
  summary: Codex's own `openai` and Amazon Bedrock providers, and a
  configured provider named `OpenAI` or `azure`, at an Azure address, or
  declared with `remote_compaction = "v2"`. Declaring `"unsupported"` on a
  configured provider makes it apply.

The budget does not count what a summary cost on `claude`, or on `codex`
where the provider's service writes it.

The session carries on without whatever its engine cannot do. A line on stderr
starting `[unsupported]` says so, and the agent record of that turn lists it
in `unhonoured_options`. After a compaction `handle.contextTokens` is
`null` until the next turn where the engine does not say what is left.

**Lost workers.** `handle.lost` becomes `true` once the engine has found
the session's worker gone for good, and stderr says so. A send to a lost
session resolves `null` on a single `session-lost` attempt. The context the
worker held is gone, so start a new session and brief it again. On `codex`
one app-server serves every session of the run, and its death loses all of
them.

**On `claude`**, follow-up turns are delivered through `tmux` and fail
without it. A follow-up that begins with `/name` runs as a command, as an
opening prompt does. A turn that fails as `claude-valve-error` had a message
that was never submitted: the follow-up itself, or a correction or a nudge
sent after the worker had received the follow-up. The retry sends that
message again in the same session, within the attempt bound, while the
session and `tmux` remain available. A correction or a nudge is not sent
again where the worker has finished its turn since: the retry takes that turn's answer
or failure. One cause is another terminal attaching to the worker's session:
see *Another terminal on a worker's session* under `claude` in
[engines.md](engines.md).

**Keeping the check.** A session gives one worker a long memory, which is
also one family's view carried forward. Have a worker of another family
judge each turn's output with a one-shot `agent()` call.

## Raising a hold

```js
const { verdict, note } = await hold({
  content:
    "Three findings survived verification; findings.json in the working directory lists them. " +
    "approve opens a pull request with the fixes; reject ends the run and keeps the branch.",
  verdicts: ["approve", "reject"],
});
if (verdict === "reject") return { opened: false, note };
```

`hold({ content, verdicts, timeoutMs? })` publishes the hold and waits. It
resolves `{ verdict, note }` when someone answers with one of the listed
verdicts. An answer outside the list never reaches the script: it is
rejected, and the hold keeps waiting.

- **`content` is all the decider has.** State what is being decided, where
  the evidence is, and what each verdict will cause.
- **No worker is spent on the wait**, and a hold takes no concurrency slot.
  A session left idle across a long hold may be stale when the run resumes.
- **Without `timeoutMs` a hold waits for as long as the run lives.** With
  one, `hold()` rejects with `HoldTimeoutError` on expiry; catch it to turn
  an unanswered question into a defined outcome.
- **A run waiting on a hold has not exited.** Start a run that raises holds
  in the background, as [run-evidence.md](run-evidence.md) describes.

Use a hold where a judgement is not the script's to make: a sign-off before
something irreversible, spending past an agreed point, a choice between
directions. Do not use one for what a worker or plain code can decide.

## Scopes

A scope is a key that keeps separate sessions on one machine from seeing,
and answering, each other's holds. Set `ENSEMBLE_HOLD_SCOPE` once in the
environment a session launches its runs from, and every run and nested run
inherits it; `--hold-scope <scope>` overrides it for one launch. A value
unique to the launching session, such as its own session id, is a natural
scope.

A run with no scope raises its holds in a shared default scope. Scoped
listings never show that scope, and the machine-wide listing always does.

## Listing and answering

When a hold is raised, the run prints a `[hold]` line on stderr: JSON
carrying `hold_id`, `event: "raised"`, the accepted `verdicts`, and
`answer_commands`, one ready shell command for each verdict. Open holds also
appear in the run's live status file.

```sh
node <launcher> holds
node <launcher> holds --json
node <launcher> holds --scope <scope>
node <launcher> holds --all
```

With no option, `holds` lists the inherited scope's holds, or every scope's
when none is set. `--all` lists every scope, the shared default included.
Each entry shows the hold's id, state, scope, verdicts and content, with the
raising run's workflow name and phase, and on its `answer:` lines one ready
`holds answer` command for each verdict. A hold is `open`, or `bounced` when
a rejected answer is waiting to be corrected; its `rejected:` line then gives
the reason and the time.

```sh
node <launcher> holds answer <hold-id> --verdict approve --note 'Looks right; go ahead.'
```

`holds answer` prints one JSON object and exits:

| Exit code | Meaning |
|---|---|
| 0 | The answer was consumed and the hold is gone: normally, the run accepted it and resumed |
| 3 | The answer bounced. The output gives the reason, the allowed verdicts and ready answer commands; the hold keeps waiting |
| 4 | The run has not read the answer yet; it stays in place |
| 5 | No open hold has that id |
| 6 | The hold settled without judging this answer |

Any process can also answer by hand. The hold is a JSON file under
`$XDG_DATA_HOME/ensemble/holds/` (normally `~/.local/share/ensemble/holds/`)
that names a `nonce` and a `decision_path`. Write
`{ "nonce": "<the hold's nonce>", "verdict": "<one of the verdicts>", "note": "<optional>" }`
to a temporary file beside `decision_path`, then rename it into place.

Nothing replies to an answer written by hand. The run judges it at its next
poll, and until then the listing is as it was before the answer: `open`
with no rejection for a first answer, and still `bounced` with the earlier
rejection for an answer that corrects a rejected one. Neither says that the
new answer was accepted or rejected. A rejected answer is consumed, and the
hold is then listed `bounced` with the reason. That rejection stays on the
hold until a later one replaces it, so it is about the answer you wrote
only if it is not the one the hold carried before you wrote. Before you
rename a correction into place, read the hold's `answer_rejection` from
`holds --json`; afterwards, a record that differs from it in any field is
the judgement of your answer. Comparing `rejected_at`, the time on the plain
listing's `rejected:` line, with the time you wrote is a clue and no more:
that time is kept to the millisecond, so the rejection of your answer can
carry the same time as your write and not a later one.

An accepted answer removes the hold. A hold also goes when its `timeoutMs`
runs out, when its run ends, and when the run that raised it is found dead
and its holds are retired. So an answer has taken effect only once a later
listing shows the hold changed: gone, or carrying a rejection it did not
carry before the answer. A hold that has gone was not necessarily
accepted, and the run's live status file cannot say which: it only stops
listing a hold that has gone, whatever ended it. Where the difference
matters, read `hold_events` in the run's archive
([run-evidence.md](run-evidence.md)): an accepted answer has an entry for
that hold whose `event` is `answered`, with its verdict, and a timeout has
an entry of its own. With archiving turned off, nothing on disk records an
acceptance, so answer with `node <launcher> holds answer` and not by hand:
its exit code, in the table above, reports what became of the answer.

**Whose answer it is.** A hold exists because the decision is not the
script's. Answer on your own account only a hold the user has delegated to
you. For one that asks for the user's judgement, put its content to the
user and answer with the verdict they give.
