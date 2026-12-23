# Engines and worker placement

How each of the five engines takes a call, what each needs before it can run
a worker, how to remove capabilities from a worker, and how `cwd` and
worktree isolation place one.

Contents: what the engines share · differences at a glance · `codex` ·
`claude` · `opencode` · `agy` · `zcode` · when an engine cannot be reached ·
`strip` and `lean` · placement

## What the engines share

Every engine honours one contract: the worker's final text, or with a
`schema` a value that validates against it, or `null` when the worker
failed. A worker on any engine runs unrestricted, with the launching user's
reach over the filesystem and the network; the runtime contains none of
them.

Engines start on first use. A script that names only `claude` runs on a
machine with no `codex` installed, and an engine that cannot start fails
only the calls that name it.

Each engine has its own concurrency cap: 12 workers at once on `codex`,
`claude`, `agy` and `zcode`, and 2 on `opencode`, unless the machine or
`--concurrency engine=N` says otherwise. Calls beyond the cap queue and are
admitted in the order they asked.

## Differences at a glance

| | `codex` | `claude` | `opencode` | `agy` | `zcode` |
|---|---|---|---|---|---|
| `model` | Optional | Optional | Required: a model the machine configuration declares | Optional: a base name `agy` lists | Required: `provider/model` |
| `effort` with none given | Engine default | Engine default | Engine default | Engine default | The model's highest listed level |
| `schema` | Enforced by the backend, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked |
| `strip` | Yes | Yes | Yes | Yes | Yes |
| `lean` | Refused | Yes | Yes | Refused | Refused |
| `session()` | Yes | Yes | Refused | Yes | Yes |
| Fallback chain entry | Yes | Yes | Yes, for one-shot calls | Yes | Yes |
| Prompt size | Sent as given; the runtime sets no limit | Sent as given; the runtime sets no limit | Sent as given, on standard input; the runtime sets no limit | A worker is shown at most 192,000 bytes of one message; a longer task is sent as a file for it to read | One command-line argument (128 KiB on Linux); a longer task is sent as a file for the worker to read |

"Refused" means the call throws before its worker spawns. A task sent as a
file is one the worker is told to read, and nothing checks that it read all
of it; see *Prompt size* under `agy` and `zcode`.

## `codex`

Workers are threads of one Codex app-server that the run starts and shares.

- **Needs:** the `codex` CLI, able to reach its models however it is
  configured. `codex login` signs an account in; a Codex set up with a model
  provider of the operator's own needs no login.
- **Model:** optional. Without one, Codex's own default runs and stderr
  names the model it resolved to. A model Codex does not know fails the
  attempt as `model-not-found`.
- **Schema:** Codex's backend accepts only a subset of JSON Schema. A
  schema outside it returns `null` at once, with no retry. The form that
  every engine accepts is in [script-api.md](script-api.md).
- **One process for the run.** If the app-server dies, the runtime does not
  restart it: every open Codex session is lost, and a later Codex entry in
  a fallback chain cannot answer. Recover from that with an entry on
  another engine.

## `claude`

Workers are Claude Code background sessions.

- **Needs:** the `claude` CLI, able to reach its models however it is
  configured (`claude auth login` signs an account in); `tmux`, which the
  runtime uses to deliver prompts, follow-up turns and corrections; and a
  one-time consent. Claude workers run with permission
  prompts bypassed, which Claude Code allows only after the user has run
  `claude --dangerously-skip-permissions` interactively and accepted its
  disclaimer, once for the Claude configuration home the workers use. The
  runtime never accepts it for the user. A dispatch refused for want of the
  consent names the command to run; pass that to the user.
- **Model:** optional. Claude Code's own aliases (`opus`, `sonnet`, `haiku`)
  work as model names. A call with no model is flagged on stderr.
- **Effort:** `none` and `minimal` run as `low`.
- **The answer is the final reply.** When a worker starts a long command in
  the background and ends its turn to wait, the runtime waits too, for the
  reply that follows the task's completion. Claude Code may refuse a long
  foreground command, so tell a worker with long builds or tests to run
  them as background tasks. With a `timeoutMs`, a task that never finishes
  times the attempt out; without one, the wait lasts as long as the session.
- **A prompt that begins with `/name` is a command.** Claude Code runs the
  skill of that name, as if the line had been typed. When no skill by that
  name exists where the worker runs, nothing reaches the model, and the
  call fails at once as `claude-command-not-skill` without a retry. A
  `lean` worker loads none of the operator's installed skills. To send text
  that starts with a slash as text, put something before it.
- **Prompt size:** the runtime sets no limit on a Claude prompt. It counts
  a prompt as delivered only when the session's transcript records exactly
  the text sent, and fails the attempt otherwise. A prompt Claude Code
  expands as a command is the one exception: its record holds the command's
  name and its arguments, each of which must match exactly, and not the
  whitespace between the two, which goes unchecked. That receipt covers what
  Claude Code took in, not what the model was shown.
  On a context error Claude Code can save the message to a file and retry,
  on opening or later turns. With Claude Code 2.1.353 and Haiku 5.5 this
  recovery starts at 333,334 UTF-16 code units including framing. The model
  gets the path and the first and last 2,000 units, and chooses how much of
  the file to read. Its reply can give a `complete` record. Look for the
  `prompt_as_file` attachment and notice in the worker's archived transcript
  ([run-evidence.md](run-evidence.md)). A prompt can be delivered exactly and
  still be answered from part of it. Keep the prompt to the instructions
  and pass a path to large material in place of the material: the worker
  then reads the material knowing what it is for.
- **Another terminal on a worker's session:** the runtime puts a message
  into a worker's session by attaching to it and having Claude Code open
  the prompt in an editor the runtime supplies. Claude Code uses the editor
  of the terminal that attached to the session last. A terminal that
  attaches while a message is being delivered therefore takes the prompt to
  an editor of its own, and the message is never submitted. That editor can
  stay open, exit at once or fail to start, and Claude Code can also find
  no editor to open at all. When the runtime sees any of these, it closes
  an editor that is still open and attaches once more, which normally
  delivers the message.
  When the second attachment fails as well, an opening prompt fails as
  `claude-prompt-editor`, an availability failure: nothing was submitted,
  and the session has been stopped. A later message into a live session
  fails as `claude-valve-error` with the same account in its message. That
  covers a follow-up turn, the correction a retry sends, and the runtime's
  own nudge to a worker blocked on input. It is unclassified, and is
  retried in the same session.
  The message gives one of three accounts. For an editor that was still
  open, it names the command Claude Code ran. For one that had already
  exited or could not be started, it says that Claude Code came back from
  its prompt editor without the one Ensemble set having run, and quotes the
  reason Claude Code showed, such as `Couldn't open Vim: ENOENT…`, or says
  that it gave none. Otherwise it says that Claude Code found no editor to
  open. A quoted reason is about the editor of the terminal that attached
  last, which would have taken the prompt just the same had it started, so
  it does not change what to do, which turns on whether anything attaches
  terminals to workers' sessions. Where something does, whether a watcher,
  a script or a terminal of the user's or of yours, stop it for the length
  of the run and follow the workers through the live status file
  ([run-evidence.md](run-evidence.md)). Where nothing does, restarting
  Claude Code's daemon cleared the trouble when it was last seen. A restart
  ends every background session that daemon serves, which can include the
  session you are running in, so it is the user's to do or to approve: ask,
  and say what it would end.
  The runtime knows an editor that has gone by what Claude Code shows, and
  one that stays open by reading `/proc`. Two kinds that stay open go
  unseen: any other editor where `/proc` cannot be read, and one that
  neither reads the session's terminal nor names the prompt file on its
  command line. The delivery then waits thirty seconds, and an opening
  fails as `claude-registration-timeout` with a message saying that the
  prompt editor did not finish copying, and that another editor left open
  where the runtime cannot see it ends this way too. Look for the same
  cause there.
- **Budget:** Claude spend counts cache reads, and every call re-reads
  Claude Code's own system prompt and tool definitions. A short answer from
  a fresh worker still spends tens of thousands of budget tokens.

## `opencode`

Each attempt is one run of the opencode CLI.

- **Needs:** the `opencode` CLI, release 1.19 or 2, able to reach the
  provider of each model it is asked for, however that provider is
  configured (`opencode auth login` signs one in), and the model declared
  in the machine configuration's `opencode_models` section. The runtime
  ships no models: without a declaration every opencode call is refused
  before it spawns, and the refusal names the section, the file, and the
  models that are declared. See
  [machine-configuration.md](machine-configuration.md).
- **Two releases, one script:** the runtime asks the installed CLI which
  release it is and drives that one. A script is written the same for
  both, and the entries below say where the two differ.
- **Model:** required. Give a declared key or its `provider/model` route.
- **Effort:** a canonical level, or one of the raw variant names the
  model's declaration lists.
- **No sessions.** `session()` on `opencode` is refused. An opencode entry
  can sit in a one-shot call's fallback chain, never in a session's.
- **Prompt size:** every prompt reaches opencode on its standard input, so
  it may be any length and begin with any character, a `-` included. The
  runtime sets no limit.
- **Permissions:** the runtime starts opencode with its permission prompts
  approved automatically. Explicit denies in the operator's opencode
  configuration still apply.
- **A server of its own:** on opencode 2 each worker gets a private
  opencode server, run in the worker's own environment. It does not join
  the opencode background service the user may have running, and starts
  none.
- **`strip`:** the call is refused before the worker spawns where a
  permission rule in the operator's opencode configuration overrides the
  denial. On opencode 1 it is refused as well where an external plugin is
  active, because a plugin there can change the permissions after the
  runtime has checked them; a worker that is also `lean` loads no plugins
  and is not refused for one. The refusal says what it found. That
  configuration is the operator's: ask the user, or put the leg on another
  engine. On opencode 2 an `agents` strip also withholds the tools that
  drive other opencode sessions and the tools that schedule prompts.
- **`lean`:** on both releases a lean worker leaves out the providers and
  models defined in the project's opencode configuration, the one in the
  checkout it runs in, and keeps the operator's own, so that a checkout
  cannot send the operator's credentials to an address it chose. The
  project's permissions, and its limits on which providers may be used,
  still apply. A call whose model has its provider defined only in the
  project's configuration is refused before the worker spawns, as a
  `LeanStartUnsupportedError` saying that the isolated configuration
  cannot reach the registered model. The same call without `lean` can use
  that provider, because an ordinary worker reads the project's
  configuration as opencode itself does. Where the leg has to stay lean,
  the provider has to be defined in the operator's configuration: ask the
  user.
  On opencode 1.19.6 a lean worker fails as `authentication-failure` when
  its provider's API key is kept in the operator's opencode configuration.
  opencode masks the key in the configuration it reports, which is what a
  lean worker's configuration is built from, and the provider refuses the
  mask. The key itself is good, and the same call without `lean` answers:
  drop `lean` from that call before asking the user to sign in. Lean on
  opencode 2.6.7 does not fail this way.
- **Concurrency:** 2 at once unless raised.

## `agy`

Each worker is one session of Google's Antigravity CLI.

- **Needs:** the `agy` CLI, able to reach its models however it is
  configured. Normally that is an account it is signed in to, and a missing
  sign-in is repaired by signing in through `agy` itself.
- **Model:** optional. Give a base name as `agy` lists it; the reasoning
  level is not part of the name, it is the call's `effort`. A model `agy`
  does not list throws before any prompt is sent, and the error names what
  `agy` offers.
- **No `lean`:** it is refused before the worker spawns.
- **`strip`:** a `skills` strip is refused where `agy` still lists a skill
  its exclusions do not reach: one in `~/.gemini/antigravity-cli/skills`,
  `~/.gemini/skills` or a plugin. The error names the skill. The strip is
  confirmed again as each turn starts, `agy`'s automatic follow-ups and
  subagents included, which adds about a second. A skill added during the
  run is hidden, or the call is refused if `agy` cannot hide it. An `agents`
  strip also takes away the skills `agy` itself ships.
- **A reached quota:** `agy` ends the turn normally and sends a notice of
  its own in place of an answer, such as `⚠ Individual quota reached. …
  Resets in 3h12m5s.` The runtime fails the attempt for availability as
  `agy-quota-reached`, with the notice in the message, so the call moves to
  its next fallback entry. The notice is never returned as the answer. An
  overloaded provider does the same as `agy-overloaded`. Any other such
  notice fails as `agy-turn-error` and is retried on `agy`, unless its words
  show a failure known on every engine, such as a refused sign-in.
- **The answer** is the message text after the turn's last tool call. When
  `agy` ends a turn while its shell commands are still running, the runtime
  keeps the worker open until they end and takes the follow-up as the
  answer.
- **Prompt size:** `agy` shows a worker at most 192,000 bytes of one
  message, its own wrapper included, and silently cuts the rest. A task
  that would take a message past that (about 187,600 bytes with no
  schema) is sent whole all the same: the runtime writes it to a
  temporary file and the message tells the worker to read that file to its
  end before it starts. The worker's instructions and any schema stay in
  the message.
  The agent record's `prompt` holds the whole task, and the attempt's
  `diagnostics.agy.task_file` shows it went by file. Only a schema too
  long to send by itself is refused before the worker spawns. A turn that
  `agy`'s own record shows was cut fails as `agy-prompt-cut` rather than
  answering, and is retried within the attempt bound. Nothing checks how
  much of the file the worker read, so do not rest a task on an
  instruction far into a long one having been seen. Where most of a long
  task is material already on disk, give its path and let the worker read
  what it needs.

## `zcode`

Each turn is one headless run of the ZCode CLI.

- **Needs:** the `zcode` CLI, able to reach the provider of each model it
  is asked for, however that provider is configured; provider credentials
  are configured in ZCode itself. It must also be a `zcode` that can be told
  one run's provider, model and reasoning level, and that prints its model
  listing with `zcode models`. A ZCode lacking either ability is refused
  before any worker spawns, and the refusal names what it lacks.
- **Model:** required, written `provider/model` with the names
  `zcode models` prints, split at the first `/`. ZCode, not Ensemble,
  refuses a name it does not list.
- **Effort:** clamped to the levels ZCode lists for the model. A call with
  no `effort` runs at the model's highest listed level.
- **Prompt size:** ZCode takes the prompt as one command-line argument,
  which Linux bounds at 128 KiB. A task that would take the prompt past
  that is sent whole all the same: the runtime writes it to a temporary
  file and the prompt tells the worker to read that file to its end before
  it starts. The worker's instructions and any schema stay in the prompt.
  The agent
  record's `prompt` holds the whole task, and the attempt's
  `diagnostics.zcode.task_file` shows it went by file. Only a schema too
  long to send by itself is refused before the worker spawns. Nothing
  checks how much of the file the worker read, so do not rest a task on an
  instruction far into a long one having been seen. Where most of a long
  task is material already on disk, give its path and let the worker read
  what it needs.
- **No `lean`.**

## When an engine cannot be reached

| What the failure says | What to do |
|---|---|
| `authentication-failure`, or a sign-in is required | Give the user the sign-in step the message names. Signing in is the user's to do. For a `lean` worker on opencode 1, read *`lean`* under `opencode` first |
| Claude's bypass-permissions consent is missing | Give the user the command the refusal names |
| `model-not-found` | The engine does not serve that model name. Choose one it lists |
| A model is not declared in `opencode_models` | Use a declared model, or ask the user to declare this one |
| `ResourcePreflightRefusedError` | The launching process cannot use a directory the engine needs. The error names the directory, the setting that moves it, and any sandbox it identified |
| A `…SubstrateRefusedError`, or `ClaudeDispatchError` | The engine could not start or refused the dispatch itself. The message carries the engine's own account |
| `claude-prompt-editor` | A Claude session started, but its opening prompt was never submitted and the session was stopped. The runtime has already attached again, closing another editor that was still open, and that failed too. Stop whatever attaches terminals to workers' sessions; where nothing does, a restart of Claude Code's daemon is the user's to do or to approve. Read *Another terminal on a worker's session* under `claude` first |

A bad model name is the script's to correct: `model-not-found` is retried
in place, and an undeclared opencode model throws before the worker spawns.
The other rows are availability failures. A fallback chain with an entry
remaining moves past one, and with none the call fails or throws as
[failures.md](failures.md) describes. When the user cannot repair an engine
now and the run should proceed on another, move the dispatches as
[rerouting.md](rerouting.md) describes.

## `strip` and `lean`

Both are opt-in. A worker asked for neither keeps its engine's whole tool
surface and the operator's whole context.

**`strip`** removes a named tool capability from a worker: `"skills"` (the
tool that loads skills) or `"agents"` (the tools that spawn subagents and
message other agents). Use it when a leg should do its work itself, with no
delegating and no skill of the operator's steering it.

- It is enforced through the engine's own configuration, never through the
  prompt, on every engine.
- It removes the tool, not the ability: a worker stripped of `agents` can
  still start processes from its shell.
- Where the runtime cannot confirm the capability is gone, the call is
  refused before the worker spawns. It never runs unstripped in silence.
- A run-wide `--strip` and a call's own `strip` add together. A call cannot
  lift a run-wide strip.

**`lean`** starts a worker without the operator's interactive context:
user-level rules and instructions, the installed skill listing, and
configured MCP tools. It keeps its filesystem and network reach and the
engine's built-in tools. Use it for small legs that the context only
weighs down, and for a check that should not inherit the operator's
conventions.

- `claude` and `opencode` arrange it; on both, the project's own instruction
  files are left out as well. `codex`, `agy` and `zcode` refuse it.
- A lean worker knows none of the project's conventions. Put what it needs
  in the prompt.
- `--lean` applies to every worker in the run, and a call cannot lift it.

## Placement

`cwd` sets the directory a worker runs in, on every engine. It must exist,
and defaults to the run's working directory. A worker's edits land where it
was placed.

`isolation: "worktree"` gives the worker a fresh linked git worktree on a
temporary branch, so several workers can edit one repository at once.

- The branch starts at the source checkout's `HEAD`. Uncommitted changes in
  that checkout are not in the worktree; commit first what workers need to
  see.
- With `cwd` as well, `cwd` chooses the source repository. A `cwd` outside
  any git repository is refused, as is a machine with no `git` on `PATH`.
- Worktrees live in a `<repo>.ensemble-workflows-worktrees/` directory
  beside the repository.
- When the worker finishes, an unchanged worktree and its branch are
  removed. Changed work is kept and reported, never merged: committed work
  is on the reported branch, and uncommitted changes exist only in the kept
  worktree. Tell an isolated worker to commit its work, so that the branch
  holds all of it.
- The script reads the outcome from `worktrees`
  ([script-api.md](script-api.md)), and stderr reports each kept worktree
  in a `[worktree]` line with its path and branch.
- A session placed in a worktree works in that one worktree for its whole
  life.
- Isolation separates checkouts. It does not contain the worker, which can
  still write anywhere.

Collecting kept work is the caller's job once the run has ended: merge or
cherry-pick each reported branch, then remove the worktree and delete the
branch with git.

Each isolated worker that builds the project builds its own copy. Where the
machine cannot bear that many builds at once, lower the engine's cap for the
run with `--concurrency engine=N`.

A build cache or output directory that the workers share saves that repeated
work, and lets one worker's build replace an artefact another is about to
run. That worker then tests code it did not write and reports on it as its
own. Where workers share one, tell each to build to a path it owns and to
run the artefact it built there.
