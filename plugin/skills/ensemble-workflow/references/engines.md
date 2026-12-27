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
| `effort` with none given | Engine default | Engine default | Engine default | Engine default | The highest `effort` level the model lists; its last listed level where it lists none of them |
| `schema` | Enforced by the backend, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked | Sent in the prompt, then checked |
| `strip` | Yes | Yes | Yes | Yes | Yes |
| `lean` | Refused | Yes | Yes | Refused | Refused |
| `session()` | Yes | Yes | Yes | Yes | Yes |
| Fallback chain entry | Yes | Yes | Yes | Yes | Yes |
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
- **`strip`:** an `agents` strip turns off two Codex settings for the
  worker's thread. Once the thread has started, the runtime reads
  `multi_agent_v2` back from it. It reads `agents.enabled` from the
  configuration of the worker's directory, with the layer that set it, and
  judges whether that layer outranks the thread's own settings. The call is
  refused where an administrator's managed Codex configuration keeps the
  agent tools on. A `skills` strip denies every skill installed as the worker
  starts. Codex does not report which skills a worker has, so that strip is
  set and not read back.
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
  reply that follows the task's completion. In a session, a task an earlier
  turn left running holds a later turn open as well, and that turn's answer
  is the worker's reply to its own prompt. Claude Code may refuse a long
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
  the text sent, and fails the attempt otherwise, or the whole call where
  Claude Code took out characters that do not show
  (`claude-prompt-altered`). A prompt Claude Code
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
  delivers the message. It does not attach again where it cannot close
  that editor.
  When the second attachment fails as well, or there was none, an opening
  prompt fails as `claude-prompt-editor`, an availability failure: nothing
  was submitted, and the session has been stopped. A later message into a
  live session fails as `claude-valve-error` with the same account in its
  message. That covers a follow-up turn, the correction a retry sends, and
  the runtime's own nudge to a worker blocked on input. It is
  unclassified. The retry sends the refused message again in the same
  session while that session and `tmux` remain available. The
  exception is a correction or a nudge where the worker has finished its
  turn since: the retry then takes that turn's answer or failure and
  sends nothing. Without the session or `tmux` a one-shot call dispatches its task afresh, and a held session, which is
  never restarted, fails the turn.
  The message gives one of four accounts. For an editor already open on the
  prompt before the delivery, which the runtime leaves open, it names the
  editor's command and says that closing it lets the message through. For
  one that opened during the delivery and was still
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
- **Sessions:** each turn of a `session()` is an opencode run that
  continues the session the first turn opened. Nothing runs between turns.

  Before each run that continues the session, a retry's included, the
  runtime reads the session back from opencode, and sends nothing where that
  read fails: the attempt fails as `opencode-run-error` with a message that
  begins `the turn was not sent`, or as `SubstrateRefusedError` where
  opencode could not be started. Where every attempt of a turn failed so, the
  worker did no work on it and still has its context, and `handle.lost` stays
  `false`: mend the cause the message gives, then send the same prompt again
  on the same handle. One cause is the launcher's temporary directory being
  missing or not writable, since the read passes through a file there.
  Making it usable lets the open session go on; setting `TMPDIR` to another
  directory takes a new run, which starts with new sessions.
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
- **A stopped worker:** on opencode 2 a worker the runtime stops, at an
  interrupt, a deadline, a stall or a failed run's teardown, stays
  stopped. The one exception is a `session()` worker whose stopped turn
  opencode did not cancel in time: its opencode session is kept for the
  next turn and deleted when the session closes, and until then opencode's
  background service can resume that turn if it starts. The runtime cannot
  keep a worker stopped when it is itself killed outright, as by SIGKILL.
  A worker whose processes outlive it runs on to
  the end of its turn. One that dies with it, or whose processes are ended
  by force afterwards, leaves a session with its turn still open, and
  opencode's background service resumes every such session when it next
  starts: it tells the model to carry on, and the model can run commands
  again with nobody watching. Delete the session before opencode is next
  started, from the directory the worker ran in:

  ```sh
  opencode --standalone session list
  opencode --standalone session delete <id>
  ```

  Every session the runtime made is titled `ensemble-worker`, a finished
  worker's included; delete the ones the killed run left. Keep
  `--standalone`: without it the command starts the background service
  itself. Where the runtime stopped a worker, or something outside
  killed the worker or its server, and the runtime could not make its
  session safe, stderr names the session and gives the same command.
  opencode 1 has no such service and resumes nothing.
- **`strip`:** the call is refused before the worker spawns where a
  permission rule in the operator's opencode configuration overrides the
  denial. On opencode 1 it is refused as well where an external plugin is
  active, because a plugin there can change the permissions after the
  runtime has checked them; a worker that is also `lean` loads no plugins
  and is not refused for one. The refusal says what it found. That
  configuration is the operator's: ask the user, or put the leg on another
  engine. On opencode 2 an `agents` strip also withholds the tools that
  drive other opencode sessions and the tools that schedule prompts. A
  refusal that names an opencode command and how it ended is about
  neither a rule nor a plugin: read *A refused start that names an
  opencode command* below.
- **`lean`:** on both releases a lean worker leaves out the providers and
  models defined in the project's opencode configuration, the one in the
  checkout it runs in, and keeps the operator's own, so that a checkout
  cannot send the operator's credentials to an address it chose. The
  project's permissions, and its limits on which providers may be used,
  still apply. A lean worker reaches its provider with the credential an
  ordinary worker would use: a key in the operator's opencode
  configuration, one kept by `opencode auth login`, or one the provider
  finds in the environment or the home directory, such as an AWS profile
  for Bedrock or Google application credentials for Vertex. It is given
  none that only the project's opencode configuration or an external
  plugin supplies.

  A lean call can fail in ways an ordinary call does not:

  - **opencode does not list the model for the lean worker.** The call
    is refused before the worker spawns, as a `LeanStartUnsupportedError`
    saying that the isolated configuration cannot reach the registered
    model, because opencode does not list it there. Where opencode could
    not parse a configuration file, the refusal names the file. opencode 2
    names such a file only in its log. Where the command that shows the log
    failed, the refusal says that whether opencode passed over a file is
    not known, and names the command and how it ended. A file it names is
    not always why the model is missing. The refusal cannot tell which of
    two things it met:

    - The lean start left the model out. Only the project's opencode
      configuration or an external plugin supplies the provider, the
      model or the provider's credential, and the same call without
      `lean` reaches the model.
    - No opencode worker on this machine can reach the model. The
      provider no longer offers it, has no credential, is turned off in
      opencode's configuration or, on opencode 2, is defined in a
      configuration file opencode cannot read. opencode 2 passes over
      such a file, so what the file defines is missing. The same call
      without `lean` fails too. On opencode 2 its failure names a file
      opencode could not parse where the log shows one, and says that
      whether there is one is not known where the command that shows the
      log failed. On opencode 1 it says neither. A failure that says
      neither leaves the other causes.

    A short call to the same model without `lean` tells the two apart:
    it answers in the first case and fails in the second. The second is
    the operator's to repair. Give the user the refusal and those four
    causes, or use another declared model.

    A refusal saying that it *is not known* whether the isolated
    configuration reaches the model is a different one: opencode's model
    listing failed. Read *A refused start that names an opencode
    command* below.
  - **On opencode 1, the operator's configuration cannot be read, or a
    key in it is masked.** opencode 1 masks keys in the configuration it
    prints, so the runtime reads the operator's from an opencode server
    it starts for that one read. The call is refused before the worker
    spawns, as a `LeanStartUnsupportedError`, where that read fails or
    where a key in the provider settings it returns is still masked.
  - **opencode still loads instructions, skills or MCP servers in the
    isolated configuration**, as an organisation's managed settings can
    make it. The call is refused before the worker spawns, as a
    `LeanStartUnsupportedError` that says so.
  - **The system has no Linux `/proc`, as macOS has none, and the
    operator's opencode configuration has provider settings or, on
    opencode 2, `identities`.** The call is refused before the worker
    spawns, as a `LeanStartUnsupportedError` that names `/proc`. Either
    can hold a key, and without `/proc` the runtime cannot pass them to
    the worker without leaving the key on disk if the runtime is killed.
    Where that configuration has neither, a lean worker starts there as
    it does on Linux.
  - **The provider needs a credential the lean worker was not given.**
    The worker starts, and the provider refuses its request. A refusal
    that reads as a credential failure (HTTP 401, 403 or 407, or words
    about a key, a credential or authentication) fails the attempt as
    `authentication-failure`, with a message that says to drop `lean`.
    Where the machine configuration declares a key for `opencode`
    workers and the provider says that a key itself is refused, the
    message names that entry first: see *When a declared
    key is refused* in
    [machine-configuration.md](machine-configuration.md). A
    provider can word a missing credential in any way, so most other
    failures of a lean worker's run keep their own kind, such as
    `opencode-run-error`, and their messages end with the same advice
    under a condition: drop `lean` if the provider needs a credential
    that only the project's opencode configuration or an external plugin
    supplies. Act on that ending only where the provider's credential
    does come from one of those. Otherwise the failure is what its kind
    and the provider's words say, and dropping `lean` repairs nothing. A
    failure of one of the worker's own tools carries no such ending,
    whatever it says of a key: a tool's credentials are not the
    provider's. Nor does a refused variant (`effort-rejected`), a stream
    of nothing but whitespace, or an answer that is empty or fails its
    schema.

  The remedy for each of these is to drop `lean` from the call, which
  under a run-wide `--lean` means running without the flag. Two can
  outlast it: a model no opencode worker can reach, and an opencode 1
  configuration that could not be read. An ordinary worker reads the
  operator's and the project's configuration itself and loads the operator's
  plugins, as opencode does when the user runs it, and signing in supplies
  nothing the lean start withheld. A lean worker's failed run can name `lean`
  whatever made the provider refuse, so a call that fails the same way
  without `lean` was not failing for want of it: handle that failure as its
  own message says, which for an `authentication-failure` is then the sign-in
  step, after any `worker_environment` entry the message names.

  Where the leg has to stay lean, its provider, its model and that
  provider's credential have to come from the operator's own
  configuration, sign-in or environment, and on a system without `/proc`
  it cannot start on `opencode` while the operator's configuration has
  provider settings or, on opencode 2, `identities`. Those are the operator's
  to change: ask the user, or put the leg on `claude`, the other engine that
  starts a worker lean.
- **A refused start that names an opencode command:** before a worker
  with a `strip` or `lean` starts, the runtime asks opencode itself for
  its configuration and its agents, and for a lean start its models too.
  Where one of those commands fails, the call is refused before the worker
  spawns, as a `LeanStartUnsupportedError` for a lean worker and a
  `CapabilityStripUnsupportedError` for any other. The refusal names the
  command and how it ended: its exit code, the signal that ended it, or the
  deadline it was stopped at. A refusal that says what was wrong with a
  command's answer, and gives no ending, is the other case: opencode ran, and
  the runtime could not use what it answered.

  Either way it is opencode or its configuration that failed, and no
  fault in the call. A refusal over a command that failed does not say to
  remove the request; one over an answer the runtime could not use still
  does. Removing the request may not help in either case, because an
  ordinary opencode worker can fail on the same thing. A refusal over a
  model opencode does not list can name a failed command as well, and says
  when removing `lean` helps. The repair is the operator's: give
  the user the refusal as it reads. To carry on meanwhile, put the leg
  on another engine.

  Where the command's standard error begins with an opening known to hold
  nothing from the configuration, such as the path of a file that is not
  valid JSON, the refusal shows that opening and does not mention any
  text after it. Any other text there it withholds whole, and says so,
  because opencode can quote a configuration there, keys included. It
  then also names the directory to run the command in, where running it
  by hand would meet the same configuration. Give the user the command,
  and the directory where one is named. Do not run it yourself: its output
  can hold the operator's keys, and anything you run is read into your
  context.
- **The answer** is the text of the message that ended the worker's
  turn. What it wrote beside its tool calls is narration. A worker whose
  final message has no text gave no answer: the attempt fails as
  `empty-output` and is retried like any other bad answer. The exception
  is an empty message after a finished answer, which leaves that answer
  standing. An attempt that ends without an answer, that way or stopped
  part-way, keeps in its `raw_output` all the text the worker had written,
  narration included.
- **Budget:** each step of an opencode worker is one call to its
  provider, charged for its own input, and spend counts the input of
  every step. A worker that makes many tool calls spends far more than
  its prompt and its answer hold. The calls of a worker's own subagents
  are added when each attempt ends, one a stopped run cut short included,
  so until then a worker that delegates has cost more than the run's budget
  shows. Where they could not be read, the run record's cost roll-up says
  `subagents-unread`.
- **Concurrency:** 2 at once unless raised.

## `agy`

Each worker is one session of Google's Antigravity CLI.

- **Needs:** the `agy` CLI, able to reach its models however it is
  configured. Normally that is an account it is signed in to, and a missing
  sign-in is repaired by signing in through `agy` itself.
- **Model:** optional. Give a base name as `agy` lists it; the reasoning
  level is not part of the name, it is the call's `effort`. A model `agy`
  does not list, and still does not after about 20 seconds of reading its
  list again, is refused before any prompt is sent, and the error names
  what `agy` offers. It throws where the call has had no worker. On a
  fallback entry reached after an earlier entry had one, the call resolves
  `null`.
- **No `lean`:** it is refused before the worker spawns.
- **`strip`:** a `skills` strip is refused where `agy` still lists a skill
  its exclusions do not reach: one in `~/.gemini/antigravity-cli/skills`,
  `~/.gemini/skills` or a plugin. The error names the skill. The strip is
  confirmed again as each turn starts, `agy`'s automatic follow-ups and
  subagents included, which adds about a second. A skill added during the
  run is hidden, or the attempt fails if `agy` cannot hide it. The attempt
  also fails, and the answer is dropped, where `agy`'s own record cannot be
  read or shows a turn that ran without the check. Where the
  check could not be completed as a turn started, a remaining fallback entry
  takes the call. A held session is lost after a turn that ran without the check, so
  open a new one; only where that was its first message does the session go
  on, with a new worker. A record that cannot be read costs that answer
  alone. An `agents` strip also takes away the skills `agy` itself ships.
- **A reached quota:** `agy` ends the turn normally and sends a notice of
  its own in place of an answer, such as `⚠ Individual quota reached. …
  Resets in 3h12m5s.` The runtime fails the attempt for availability as
  `agy-quota-reached`, with the notice in the message, so the call moves to
  its next fallback entry. The notice is never returned as the answer. A
  rate limit that outlasted `agy`'s own retries does the same as
  `agy-rate-limited`, a credential the provider refuses as
  `authentication-failure`, an overloaded provider (a 503 named
  `UNAVAILABLE`, or, where the notice and the log give no provider error,
  `agy`'s own words for high traffic) as `agy-overloaded`, one that answers
  with any other server error as `agy-provider-error`, and one `agy` cannot reach as
  `agy-provider-unreachable`. Any other such
  notice fails as `agy-turn-error` and is retried on `agy`, unless its words
  show a failure known on every engine, such as a refused sign-in. Where
  the notice leaves out the provider's status and the name of its error, the
  failure's message adds them from `agy`'s own log.
- **The answer** is the last message with any text in it that the worker
  writes after the turn's last tool call. When
  `agy` ends a turn while its shell commands are still running, the runtime
  keeps the worker open until they end and takes the follow-up as the
  answer. A turn that ends with nothing written after its last tool call
  fails as `empty-output`, and the attempt's `raw_output` keeps what the
  worker had written before.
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
  no `effort` runs at the highest level ZCode lists for the model that is
  one of the `effort` levels, `none` to `max`. Where ZCode lists none of
  those for it (only `disabled` and `enabled`, say), the call runs at the
  last level ZCode lists.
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
- **A prompt a hook blocked:** a run that finishes without asking a model
  for anything gives no answer, and the attempt fails as
  `zcode-no-model-request`. The usual cause is a `UserPromptSubmit` hook in
  ZCode's configuration blocking the prompt: the failure's message then
  says so and gives the hook's reason. Where no hook reported a block, the
  message says that no model was asked and quotes what ZCode said. Those
  words are never returned as the answer and never kept in `raw_output`.
  The failure is unclassified, so it is retried on `zcode` within the
  attempt bound and no fallback entry takes the call.

  Go by the kind and not by the reason's words. A hook says what its
  author wrote, and a reason such as `API key is missing` reads like a
  refused sign-in without being one: no provider was asked, so there are
  no credentials to mend.

  The hook is part of the user's ZCode configuration, and someone put it
  there to stop such a prompt. Where the reason asks for something that is
  the script's to do, such as taking a credential out of the task, do it
  and run the call again. Otherwise give the user the message and leave
  the hook as it is: do not reword the task to get it past the hook, and
  do not change ZCode's configuration. The reason also shows whether the
  hook objects to the task or to running it on ZCode. An objection to the
  task holds on every engine, so do not move the task to another engine to
  escape it. One that concerns ZCode alone leaves the task free to run
  elsewhere, as [rerouting.md](rerouting.md) describes. Where the message
  names no hook, what ZCode said is the only account of why no model was
  asked: give the user that.
- **No `lean`.**

## When an engine cannot be reached

| What the failure says | What to do |
|---|---|
| In the agent record, an attempt whose `classification.rule` is `<engine>.provider-internal-error`. On `agy` the failure's kind is `agy-provider-error` | The engine reached its model provider, which answered with a server error. The engine has usually spent its own retries by then. The script, the model name and the credentials are not at fault, so change none of them, and nobody on this machine can mend the provider. Run the failed work again later, or move the dispatches to an engine that another provider serves, as [rerouting.md](rerouting.md) describes |
| In the agent record, an attempt whose `classification.rule` is `<engine>.provider-unreachable`. On `agy` the failure's kind is `agy-provider-unreachable`, or `AgyProviderUnreachableError` where no prompt was sent | The engine could not connect to its model provider, or lost the connection, and has usually spent its own retries by then. The fault is at the provider or in the network between it and this machine, and not in the script, the model name or the credentials: change none of them. Where it lasts, tell the user, since the machine's network is theirs to check. Run the failed work again once the provider answers, or move the dispatches to an engine whose provider can be reached, as [rerouting.md](rerouting.md) describes. On `agy` this row takes three more failures. Where the message begins `agy could not renew its sign-in because its provider`, the sign-in had expired and the provider was out of reach, or answered with an error, when `agy` tried to renew it. `agy` refuses that at once, or after about 30 seconds where nothing answers. The sign-in may still be good and signing in again does not mend it, so do not ask the user to sign in. Where the message says `agy could not fetch its model list`, the provider is out of reach or is answering with errors, and `agy` does not say which. Where the message begins `agy's model list leaves out`, the list had lost models that `agy` listed earlier in the run, and about a minute of reading it again did not bring back the one the call names |
| `authentication-failure` whose message names a `worker_environment` entry | The provider refused the worker's credentials, and the machine configuration declares that entry for the engine's workers as its key or as what could be one. Signing in does not change a declared key. Give the user each entry the message names, with the file it is read from or the fact that it is written inline. Whatever the message says after `Otherwise:` comes second. See *When a declared key is refused* in [machine-configuration.md](machine-configuration.md) |
| Any other `authentication-failure`, or a sign-in is required | Do what the message names. For a lean `opencode` worker that is to drop `lean` from the call, which is yours to do. For any other worker give the step to the user, because credentials are the user's to mend: it is a sign-in, on `codex` a sign-in or a check of the model provider's credentials, or a key variable to set where the message says one is unset, and on `zcode` the provider's credentials in ZCode's own configuration |
| Claude's bypass-permissions consent is missing | Give the user the command the refusal names |
| `model-not-found` | The engine does not serve that model name. Choose one it lists |
| A model is not declared in `opencode_models` | Use a declared model, or ask the user to declare this one |
| A lean `opencode` call is refused because the isolated configuration cannot reach the registered model | Make a short call to the same model without `lean`. Where it answers, drop `lean` from the call. Where it fails too, no opencode worker reaches the model: ask the user, or use another declared model. A configuration file the refusal names is one opencode could not parse. It is the user's to correct, and may not be why the model is missing, which the short call still shows. See `lean` under `opencode` |
| A `strip` or `lean` call on `opencode` is refused, and the refusal names an opencode command and how it ended | opencode or its configuration failed. Give the user the refusal, with the command it names, and the directory where it names one. Do not run that command yourself. See *A refused start that names an opencode command* under `opencode` |
| `ResourcePreflightRefusedError` | The launching process cannot use a directory the engine needs. The error names the directory, the setting that moves it, and any sandbox it identified |
| A `…SubstrateRefusedError`, or `ClaudeDispatchError` | The engine could not start or refused the dispatch itself. The message carries the engine's own account |
| `claude-prompt-editor` | A Claude session started, but its opening prompt was never submitted and the session was stopped. The runtime has already attached again and failed again, or could not close another editor that was still open; the message says which. Stop whatever attaches terminals to workers' sessions; where nothing does, a restart of Claude Code's daemon is the user's to do or to approve. Read *Another terminal on a worker's session* under `claude` first |

A bad model name is the script's to correct: `model-not-found` is retried
in place, and an undeclared opencode model throws before the worker spawns.
The two refused `opencode` starts throw there as well, whatever fallback
chain the call has, unless an earlier entry of that chain had a worker: the
call then resolves `null`. The other rows are availability failures. A fallback
chain with an entry remaining moves past one, and with none the call fails
or throws as [failures.md](failures.md) describes. When the user cannot
repair an engine now and the run should proceed on another, move the
dispatches as [rerouting.md](rerouting.md) describes.

## `strip` and `lean`

Both are opt-in. A worker asked for neither keeps its engine's whole tool
surface and the operator's whole context.

**`strip`** removes a named tool capability from a worker: `"skills"`
(loading skills) or `"agents"` (the tools that spawn subagents and
message other agents). Use it when a leg should do its work itself, with no
delegating and no skill of the operator's steering it. On `claude`,
`opencode` and `zcode` a `skills` strip withholds the tool that loads
skills. `codex` and `agy` have no such tool: there the stripped worker is
shown no skill listing, and on `codex` a `$name` mention loads no skill.

- It is enforced through the engine's own configuration, never through the
  prompt, on every engine.
- It removes the tool, not the ability: a worker stripped of `agents` can
  still start processes from its shell.
- Where the runtime cannot confirm the capability is gone, the call is
  refused before the worker spawns. On `agy` a `skills` strip can also be
  found not to hold after the worker has started, which fails the attempt,
  and the worker may then have done some work. It never runs unstripped in
  silence. A `skills` strip on `codex` is the
  exception: see its section above.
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
  in a `[worktree]` line with its path and branch, the engine, model and
  attempt that made it, and whether it holds the call's answer.
- A call that moves to a fallback works in a new worktree there. The refused
  worker's worktree is kept too where it changed anything.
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
