import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { removeTestDirectory } from "../failure-evidence.js";
import { waitForCondition } from "../wait-for-condition.js";
import { ClaudeCliControlPlane } from "../../src/claude-control-plane.js";
import { parseTranscriptText } from "../../src/claude-transcript.js";
import { ClaudePromptEditorError } from "../../src/errors.js";
import { boundedEvidence } from "../../src/operator-diagnosis.js";

// No model answers here: the private home's provider address refuses every
// connection, and what is observed is the user row Claude Code writes when
// it accepts the prompt.
// This one first writes down its own command line, prompt file and all.
const LASTING = "#!/bin/sh\ntr '\\0' ' ' < /proc/$$/cmdline >> \"$0.commands\"\necho >> \"$0.commands\"\nwhile :; do sleep 0.1; done\n";
const BRIEF = "#!/bin/sh\nexit 0\n";
const WRAPPER = "#!/bin/sh\nexec sleep 90\n";
// Without colour Claude Code draws a cleared screen by other means, and the
// recording of it is what tells that an editor has gone.
// An editor whose name Claude Code knows for one with its own window is not
// lent the terminal, which it draws differently again.
for (const { every, rival, refusal, colourless, windowed, name } of [
  { every: false, rival: LASTING, name: "a client that attaches once between the valve and its Ctrl+G does not cost a Claude opening" },
  { every: false, rival: BRIEF, name: "a client whose editor exits at once does not cost a Claude opening" },
  { every: false, rival: BRIEF, colourless: true, name: "a client whose editor exits at once does not cost a Claude opening without colour" },
  { every: true, rival: LASTING, refusal: /restarting Claude Code's daemon/, name: "a client that attaches before every Ctrl+G fails a Claude opening as the prompt editor" },
  { every: true, rival: WRAPPER, refusal: /\(sleep 90\).*restarting Claude Code's daemon/, name: "an editor that hides the prompt file fails a Claude opening as the prompt editor" },
  { every: true, rival: BRIEF, refusal: /came back from its prompt editor .*\(it gave no reason\).*restarting Claude Code's daemon/, name: "an editor that exits at once every time fails a Claude opening as the prompt editor" },
  { every: true, rival: null, refusal: /came back from its prompt editor .*\(it said: Couldn't open .*ENOENT.*restarting Claude Code's daemon/, name: "an editor that cannot be started fails a Claude opening with Claude Code's own account of it" },
  { every: true, rival: null, colourless: true, refusal: /came back from its prompt editor .*\(it said: Couldn't open .*ENOENT.*restarting Claude Code's daemon/, name: "an editor that cannot be started without colour fails a Claude opening with Claude Code's own account of it" },
  { every: false, rival: BRIEF, windowed: true, name: "a client whose windowed editor exits at once does not cost a Claude opening" },
  { every: true, rival: null, windowed: true, refusal: /came back from its prompt editor .*\(it said: Couldn't open .*ENOENT.*restarting Claude Code's daemon/, name: "a windowed editor that cannot be started fails a Claude opening with Claude Code's own account of it" }
]) {
  test(name, {
    skip: process.env.ENSEMBLE_LIVE !== "1" ? "ENSEMBLE_LIVE must be 1" : false, timeout: 120_000
  }, async () => {
    // Where tmux keeps its own sockets, not under the suite's temporary root:
    // that root is deep enough to take the rival's socket path past the length
    // the system allows.
    const dir = await mkdtemp(path.join(process.env.TMUX_TMPDIR || "/tmp", "ensemble-prompt-editor-live-"));
    const configDir = path.join(dir, "config");
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
    const rivals = path.join(dir, "rivals.sock");
    const rivalFailure = path.join(dir, "rival-failure");
    let testFailed = false;
    let plane: ClaudeCliControlPlane | undefined;
    try {
      await mkdir(configDir);
      await writeFile(path.join(configDir, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
      await writeFile(path.join(configDir, "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
      const rivalEditor = path.join(dir, windowed ? "code-rival" : "rival-editor");
      const rivalCommand = windowed ? `${rivalEditor} --wait` : rivalEditor;
      if (rival !== null) await writeFile(rivalEditor, rival, { mode: 0o755 });
      const tmux = execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
      const wrapper = path.join(dir, "tmux.mjs");
      // Just before the valve's Ctrl+G, a second terminal attaches to the
      // same session with an editor of its own and is given time to settle.
      await writeFile(wrapper, `#!/usr/bin/env node
        import { existsSync, writeFileSync } from "node:fs";
        import { spawnSync } from "node:child_process";
        const args = process.argv.slice(2);
        const attached = ${JSON.stringify(path.join(dir, "attached"))};
        if (args.at(-1) === "C-g" && (${JSON.stringify(every)} || !existsSync(attached))) {
          writeFileSync(attached, "");
          const id = args[args.indexOf("-t") + 1].replace(/^ensemble-valve-(.*)-\\d+$/, "$1");
          const started = spawnSync(${JSON.stringify(tmux)}, ["-S", ${JSON.stringify(rivals)}, "-f", "/dev/null", "new-session", "-d", "--", "claude", "attach", id], {
            encoding: "utf8", env: { ...process.env, VISUAL: ${JSON.stringify(rivalCommand)}, EDITOR: ${JSON.stringify(rivalCommand)} }
          });
          if (started.status !== 0) writeFileSync(${JSON.stringify(rivalFailure)}, started.stderr || String(started.error));
          await new Promise(resolve => setTimeout(resolve, 4_000));
        }
        const result = spawnSync(${JSON.stringify(tmux)}, args, { stdio: "inherit" });
        process.exit(result.status ?? 1);
      `, { mode: 0o755 });
      const control = new ClaudeCliControlPlane({
        tmuxBin: wrapper,
        workerEnv: {
          CLAUDE_CONFIG_DIR: configDir, ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_AUTH_TOKEN: "fixture-only",
          ...(colourless ? { NO_COLOR: "1" } : {}),
          CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "0", CLAUDE_CODE_USE_FOUNDRY: "0"
        }
      });
      plane = control;
      const prompt = "é😀\nthe whole opening";
      const started = Date.now();
      const opening = control.dispatch({ name: path.basename(dir), prompt, cwd: dir, model: "claude-haiku-5-5" });
      await opening.catch(() => undefined);
      assert.equal(await readFile(rivalFailure, "utf8").catch(() => null), null, "the second terminal never started, so nothing contended for the prompt");
      if (refusal !== undefined) {
        // A refusal quotes the editor's command up to a length, which the
        // directories in it can use up before the prompt file is named. What
        // it has to quote is therefore read from the editor itself.
        const rivalCommands = rival !== LASTING ? []
          : (await readFile(`${rivalEditor}.commands`, "utf8")).trim().split("\n");
        assert.ok(rivalCommands.every((command) => /rival-editor .*\/claude-prompt-[\w-]+\.md/.test(command)), rivalCommands.join("\n"));
        await assert.rejects(opening, (error: unknown) => {
          assert.ok(error instanceof ClaudePromptEditorError, String(error));
          assert.match(error.message, refusal);
          if (rival === LASTING) {
            assert.ok(rivalCommands.some((command) => error.message.includes(`(${boundedEvidence(command, 200)})`)),
              `${error.message}\nnames none of the editors Claude Code opened:\n${rivalCommands.join("\n")}`);
          }
          return true;
        });
        assert.deepEqual(JSON.parse(execFileSync("claude", ["agents", "--json"], { env, encoding: "utf8" })), [], "the refused session was left behind");
      } else {
        const handle = await opening;
        await waitForCondition(async () => {
          const transcript = await control.transcriptPath(handle);
          return transcript !== null && parseTranscriptText(await readFile(transcript, "utf8"))
            .some(entry => entry.type === "user" && entry.message?.content === prompt);
        }, "Claude Code to record the opening", 30_000);
        await control.stop(handle);
      }
      console.log(JSON.stringify({ cli: execFileSync("claude", ["--version"], { encoding: "utf8" }).trim(), every, milliseconds: Date.now() - started }));
    } catch (error) {
      testFailed = true;
      throw error;
    } finally {
      await plane?.close();
      try { execFileSync("tmux", ["-S", rivals, "kill-server"], { stdio: "ignore" }); } catch { /* Its clients left with the session. */ }
      // This configuration directory owns its daemon; the operator's is separate.
      try { execFileSync("claude", ["daemon", "stop", "--any"], { env, stdio: "ignore", timeout: 10_000 }); }
      catch { /* The daemon can already have stopped after its last session. */ }
      await removeTestDirectory(dir, testFailed);
    }
  });
}
