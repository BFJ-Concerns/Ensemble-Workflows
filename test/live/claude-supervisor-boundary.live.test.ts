import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";

import { removeTestDirectory } from "../failure-evidence.js";
import { assertFixedClaudeVersion, classifySupervisorTransition, daemonPid, selectClaudeExecutable, supervisorLifecycle, supervisorSnapshot } from "./claude-proof-support.js";
import { suiteClaudeDaemon, suiteClaudeEnvironment } from "./suite-claude-daemon.js";

import { resolveAmbientSettings } from "../../src/ambient-settings.js";
import { containingSlice, parentSlice } from "../../src/worker-scopes.js";

import { heldProbePrompt, probePaths, waitForPath, type HeldProbe } from "./held-worker-probes.js";
import { EndedWhileHeld, archivedDepartures, assertReplied, assertRunSound, assertStillHeld, assertUnlessDeparted, auditDeparture, untilProcedureFollowed, waitUntilHeld } from "./probe-departures.js";
import { assertWorkersHadCredentials, credentialRefusal } from "./worker-credentials.js";

const execFileAsync = promisify(execFile);
const isLive = process.env.ENSEMBLE_LIVE === "1";
const claudeModel = process.env.ENSEMBLE_LIVE_CLAUDE_MODEL ?? "haiku";
const bundledCliPath = path.resolve("plugin/skills/ensemble-workflow/scripts/ensemble.mjs");

/** How long each wait on the owned roster, or on a placement, may take. */
const REGISTRATION_MS = 120_000;
const PLACEMENT_MS = 30_000;
const ROSTER_MS = 60_000;

let claude: Awaited<ReturnType<typeof selectClaudeExecutable>>;
after(async () => { await claude?.dispose(); });

/**
 * Two workers under a supervisor this test owns. The first stays alive
 * after placement while the supervisor starts its sibling; worker-written
 * cgroup files witness that both can execute in their assigned scopes.
 * The first launcher's box then ends while the sibling is still alive,
 * and the supervisor serves the sibling through completion. Only a logged
 * upgrade may explain a replacement supervisor.
 */
test("the built launcher preserves an owned supervisor and sibling while moving workers", { skip: !isLive ? "ENSEMBLE_LIVE must be 1" : false, timeout: 900_000 }, (t) => untilProcedureFollowed(t, async () => {
  const shared = await suiteClaudeDaemon();
  assert.ok(shared.origin !== "unavailable", `UNPROVEN: shared Claude daemon unavailable: ${JSON.stringify(shared)}`);
  claude ??= await selectClaudeExecutable("claude", tmpdir(), suiteClaudeEnvironment());
  const operatorDaemon = shared.baseline;
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-supervisor-boundary-"));
  const env = await ownedSupervisorEnvironment(root);
  const departures = archivedDepartures(env.ENSEMBLE_RUN_RECORD_DIR!);
  const first: HeldProbe = { paths: probePaths(root, "first"), evidence: { kind: "cgroup" }, token: `FIRST_${randomUUID()}` };
  const sibling: HeldProbe = { paths: probePaths(root, "sibling"), evidence: { kind: "cgroup" }, token: `SIBLING_${randomUUID()}` };
  const ownCgroup = cgroupPath(await readFile("/proc/self/cgroup", "utf8"));
  const slice = containingSlice(`0::${ownCgroup}\n`);
  const observations: Record<string, unknown> = { ownCgroup, slice, claudeExecutable: claude.executable, selectedClaudeVersion: claude.version, operatorDaemonHome: shared.home, operatorDaemonOrigin: shared.origin, operatorDaemonBefore: operatorDaemon };
  const boxes = [`ensemble-live-box-${process.pid}.scope`, `ensemble-live-box-${process.pid}-sibling.scope`];
  const runs: ReturnType<typeof launchInBox>[] = [];

  let testFailed = false;
  try {
    assert.equal(await daemonPid(claude.executable, env), null, "the private config directory already had a daemon");
    const run1 = launchInBox(boxes[0]!, slice, env, heldProbePrompt(first));
    runs.push(run1);
    const seen = await watchRoster(env, REGISTRATION_MS, undefined, () => run1.ended.aborted);
    observations.firstRegistration = seen;
    await assertStillHeld(run1.ended, [first], departures);
    assert.ok(seen.registered !== null, `the worker did not register in the owned roster within ${REGISTRATION_MS}ms`);
    assert.ok(seen.pid !== null, `the roster did not name the worker's pid within ${REGISTRATION_MS}ms`);
    assert.ok(seen.processIdentity !== null, "the roster pid did not name a live process");
    const workerCgroup = await waitForCgroup(seen.pid, (cgroup) => /\/ensemble-\d+-.*\.scope$/.test(cgroup), PLACEMENT_MS);
    observations.workerCgroup = workerCgroup;
    await assertUnlessDeparted(workerCgroup !== null, `the worker's process was not placed in an ensemble worker scope within ${PLACEMENT_MS}ms`, [first], departures);
    assert.ok(workerCgroup !== null);
    assert.ok(!workerCgroup.includes(`/${boxes[0]}`), `the worker sits inside the box itself: ${workerCgroup}`);
    if (slice !== null) {
      assert.equal(containingSlice(`0::${workerCgroup}\n`), slice, "the worker is outside the launcher's containing slice");
    }
    await waitUntilHeld(first, departures, 420_000, run1.ended);
    await assertStillHeld(run1.ended, [first], departures);
    observations.firstShellCgroup = await readFile(first.paths.evidence, "utf8");
    assert.equal(cgroupPath(String(observations.firstShellCgroup)), workerCgroup, "the first worker's shell escaped its placement");

    let supervisorState = await supervisorSnapshot(claude.executable, env);
    const daemon = supervisorState.identity.pid;
    observations.ownedSupervisorBefore = supervisorState;
    await assertUnlessDeparted(daemon !== null, "the launcher's claude commands did not start the owned daemon", [first], departures);
    assert.ok(daemon !== null);
    assert.equal(supervisorState.selectedVersion, claude.version);
    assertFixedClaudeVersion(supervisorState, supervisorState, "owned supervisor startup");
    assert.notEqual(daemon, seen.pid, "the roster pid names the supervisor rather than the worker");
    const daemonCgroup = cgroupPath(await readFile(`/proc/${daemon}/cgroup`, "utf8"));
    observations.ownedDaemon = { pid: daemon, cgroup: daemonCgroup };
    assert.ok(!daemonCgroup.includes(`/${boxes[0]}`), `the daemon sits inside the box: ${daemonCgroup}`);
    if (slice !== null) {
      assert.ok(!daemonCgroup.split("/").includes(slice), `the daemon sits inside the launcher's slice ${slice}: ${daemonCgroup}`);
      const parent = parentSlice(slice);
      assert.ok(
        parent === "-.slice" ? daemonCgroup.split("/").at(-2)?.endsWith(".service") : daemonCgroup.split("/").includes(parent),
        `the daemon did not land in ${parent}: ${daemonCgroup}`
      );
    }

    // Starting and executing a sibling after moving the first worker
    // exercises the supervisor, not just its status endpoint.
    const run2 = launchInBox(boxes[1]!, slice, env, heldProbePrompt(sibling));
    runs.push(run2);
    const seen2 = await watchRoster(env, REGISTRATION_MS, seen.registered.sessionId, () => run2.ended.aborted);
    observations.siblingRegistration = seen2;
    await assertStillHeld(run2.ended, [sibling], departures);
    assert.ok(seen2.pid !== null, `the sibling worker's pid was not named within ${REGISTRATION_MS}ms`);
    assert.notEqual(seen2.pid, seen.pid, "the roster returned the first worker as its sibling");
    assert.notEqual(seen2.pid, daemon, "the sibling roster pid names the supervisor");
    const siblingCgroup = await waitForCgroup(seen2.pid, (cgroup) => /\/ensemble-\d+-.*\.scope$/.test(cgroup), PLACEMENT_MS);
    await assertUnlessDeparted(siblingCgroup !== null, `the sibling worker was not placed within ${PLACEMENT_MS}ms`, [sibling], departures);
    assert.ok(siblingCgroup !== null);
    assert.notEqual(siblingCgroup, workerCgroup, "different workers share a scope in worker mode");
    if (slice !== null) {
      assert.equal(containingSlice(`0::${siblingCgroup}\n`), slice);
    }
    await waitUntilHeld(sibling, departures, 420_000, run2.ended);
    await assertStillHeld(run2.ended, [sibling], departures);
    observations.siblingShellCgroup = await readFile(sibling.paths.evidence, "utf8");
    assert.equal(cgroupPath(String(observations.siblingShellCgroup)), siblingCgroup);
    const afterSibling = await supervisorSnapshot(claude.executable, env);
    observations.afterSibling = afterSibling;
    observations.afterSiblingTransition = assertFixedClaudeVersion(supervisorState, afterSibling, "afterSibling");
    supervisorState = afterSibling;
    assert.equal(containingSlice(afterSibling.identity.cgroup!), slice === null ? null : parentSlice(slice), "the supervisor moved into the launcher's slice");

    await writeFile(first.paths.release, "");
    const result1 = await run1.result;
    observations.run1 = result1;
    assert.equal(result1.code, 0, result1.stderr);
    await execFileAsync("systemctl", ["--user", "stop", boxes[0]!]).catch((error: unknown) => {
      // --collect may already have removed an empty box when its launcher exited.
      if (!(error instanceof Error) || !/not loaded|not found/.test(error.message)) throw error;
    });
    // The supervisor and the sibling's process last only while the sibling holds.
    const siblingRow = await waitForRow(env, seen2.registered!.sessionId, (row) => row.pid === seen2.pid, PLACEMENT_MS);
    await assertUnlessDeparted(siblingRow !== null, `the supervisor did not list its sibling within ${PLACEMENT_MS}ms of the first box's end`, [sibling], departures);
    await assertStillHeld(run2.ended, [sibling], departures);
    const afterBox = await supervisorSnapshot(claude.executable, env);
    observations.afterBox = afterBox;
    observations.afterBoxTransition = assertFixedClaudeVersion(supervisorState, afterBox, "afterBox");
    supervisorState = afterBox;
    assert.equal(containingSlice(afterBox.identity.cgroup!), slice === null ? null : parentSlice(slice), "the supervisor moved into the launcher's slice");
    assert.equal(cgroupPath(await readFile(`/proc/${seen2.pid}/cgroup`, "utf8")), siblingCgroup);
    observations.siblingAfterBox = { pid: seen2.pid, cgroup: siblingCgroup, daemon: await daemonPid(claude.executable, env) };

    await writeFile(sibling.paths.release, "");
    const result2 = await run2.result;
    observations.run2 = result2;
    assert.equal(result2.code, 0, result2.stderr);
    const afterCompletion = await supervisorSnapshot(claude.executable, env);
    observations.afterCompletion = afterCompletion;
    // Both workers have ended and the launcher holds no lease. Claude may
    // exit its idle daemon; this snapshot is diagnostic, not a liveness claim.
    assert.equal((await supervisorLifecycle(env.CLAUDE_CONFIG_DIR!)).filter(row => row.event === "start").length, 1, "the private home had more than one daemon startup");
  } catch (error) {
    testFailed = true;
    await auditDeparture(error, runs.map(({ ended }) => () => { assertRunSound(ended); }));
    throw error;
  } finally {
    await Promise.all([first, sibling].map((probe) => writeFile(probe.paths.release, "")));
    // Stop proof-owned boxes before their private supervisor. A failed
    // observation must not leave a launcher or polling probe behind.
    await Promise.all(boxes.map((box) => execFileAsync("systemctl", ["--user", "stop", box]).catch(() => undefined)));
    const runResults = await Promise.all(runs.map((run) => run.result));
    observations.runResults = runResults;
    observations.ownedLifecycleBeforeStop = await supervisorLifecycle(env.CLAUDE_CONFIG_DIR!);
    observations.upgradeRestarts = (observations.ownedLifecycleBeforeStop as Record<string, string>[]).filter(row => row.event === "shutdown" && row.cause === "upgrade");
    if ((await daemonPid(claude.executable, env)) !== null) {
      await execFileAsync(claude.executable, ["daemon", "stop", "--any"], { env });
    }
    const operatorAfter = await supervisorSnapshot(claude.executable, suiteClaudeEnvironment(), operatorDaemon.offset);
    observations.operatorDaemonAfter = operatorAfter;
    observations.operatorTransition = classifySupervisorTransition(operatorDaemon.identity, operatorAfter.identity, operatorDaemon.lifecycle, operatorAfter.lifecycle);
    t.diagnostic(JSON.stringify(observations));
    await removeTestDirectory(root, testFailed || observations.operatorTransition === "unexplained");
    assert.notEqual(observations.operatorTransition, "unexplained", "the operator's daemon changed without a recorded upgrade");
    if (testFailed) for (const { stderr } of runResults) assertWorkersHadCredentials(stderr);
  }
}));

/** A held session remains owned after its last turn, so its replacement must
 * move without a new send() or a test calling a control-plane poll. */
test("the built launcher re-places an idle held session after respawn without another turn", { skip: !isLive ? "ENSEMBLE_LIVE must be 1" : false, timeout: 600_000 }, (t) => untilProcedureFollowed(t, async () => {
  const shared = await suiteClaudeDaemon();
  assert.ok(shared.origin !== "unavailable", `UNPROVEN: shared Claude daemon unavailable: ${JSON.stringify(shared)}`);
  claude ??= await selectClaudeExecutable("claude", tmpdir(), suiteClaudeEnvironment());
  const operatorDaemon = shared.baseline;
  const root = await mkdtemp(path.join(tmpdir(), "ensemble-supervisor-replacement-"));
  const env = await ownedSupervisorEnvironment(root);
  const departures = archivedDepartures(env.ENSEMBLE_RUN_RECORD_DIR!);
  const slice = containingSlice(await readFile("/proc/self/cgroup", "utf8"));
  const probe: HeldProbe = { paths: probePaths(root, "replacement"), evidence: { kind: "cgroup" }, token: `REPLACEMENT_${randomUUID()}`, holdLimitSeconds: 240 };
  const idle = path.join(root, "idle");
  const close = path.join(root, "close");
  const workflow = path.join(root, "workflow.js");
  const box = `ensemble-live-idle-${process.pid}.scope`;
  const observations: Record<string, unknown> = { slice, claudeExecutable: claude.executable, selectedClaudeVersion: claude.version, operatorDaemonHome: shared.home, operatorDaemonOrigin: shared.origin, operatorDaemonBefore: operatorDaemon };
  let run: ReturnType<typeof launchCliInBox> | undefined;
  let testFailed = false;
  try {
    await writeFile(workflow, `export const meta = { name: "idle-session-replacement" };
      const { access, writeFile } = await import("node:fs/promises");
      const worker = session(${JSON.stringify({engine:"claude",model:claudeModel,cwd:root,maxAttempts:1,timeoutMs:420_000})});
      try {
        const reply = await worker.send(${JSON.stringify(heldProbePrompt(probe))});
        // A failed turn leaves nothing to observe; ending here ends the test's wait.
        if (reply === null) return reply;
        await writeFile(${JSON.stringify(idle)}, "idle");
        while (!(await access(${JSON.stringify(close)}).then(() => true, () => false))) await new Promise(resolve => setTimeout(resolve, 50));
        return reply;
      } finally { await worker.close(); }
    `);
    assert.equal(await daemonPid(claude.executable, env), null, "the private config directory already had a daemon");
    run = launchCliInBox(box, slice, env, [workflow]);
    const seen = await watchRoster(env, REGISTRATION_MS, undefined, () => run!.ended.aborted);
    await assertStillHeld(run.ended, [probe], departures);
    assert.ok(seen.registered !== null && seen.pid !== null, `the owned session did not register a process within ${REGISTRATION_MS}ms`);
    await waitUntilHeld(probe, departures, 420_000, run.ended);
    const initialGroup = cgroupPath(await readFile(probe.paths.evidence, "utf8"));
    assert.ok(initialGroup.endsWith(".scope") && /\/ensemble-\d+-/.test(initialGroup), "worker shell was not placed");
    const initialSupervisor = await supervisorSnapshot(claude.executable, env);
    observations.initialSupervisor = initialSupervisor;
    assert.equal(initialSupervisor.selectedVersion, claude.version);
    assertFixedClaudeVersion(initialSupervisor, initialSupervisor, "held supervisor startup");
    await writeFile(probe.paths.release, "");
    await waitForPath(idle, 420_000, run.ended);
    const first = await waitForRow(env, seen.registered.sessionId, row => row.state === "idle" || row.status === "idle" || row.state === "done", ROSTER_MS);
    assert.ok(first && typeof first.pid === "number", `the completed turn did not leave an owned idle session within ${ROSTER_MS}ms`);
    assert.equal(typeof first.id, "string", "the owned idle session has no native identifier");
    observations.first = { sessionId: first.sessionId, pid: first.pid, cgroup: initialGroup };
    run.ended.throwIfAborted();
    // A native respawn, rather than killing a process: killed sessions leave
    // the roster on supported Claude versions and do not supply a replacement.
    const beforeRespawn = await supervisorSnapshot(claude.executable, env);
    observations.beforeRespawn = beforeRespawn;
    observations.beforeRespawnTransition = assertFixedClaudeVersion(initialSupervisor, beforeRespawn, "before native respawn");
    await execFileAsync(claude.executable, ["respawn", first.id as string], { env });
    const replaced = await waitForRow(env, seen.registered.sessionId, row => typeof row.pid === "number" && row.pid !== first.pid, ROSTER_MS);
    assert.ok(replaced && typeof replaced.pid === "number", `the supervisor did not supply a replacement PID within ${ROSTER_MS}ms`);
    observations.replacement = { pid: replaced.pid, cgroupInitiallyObserved: cgroupPath(await readFile(`/proc/${replaced.pid}/cgroup`, "utf8")) };
    // Only OS observation here: the launcher owns the watch. No poll(),
    // control-plane instance or second worker turn can perform the move.
    const deadline = Date.now() + ROSTER_MS;
    let placed: { pid: number; cgroup: string } | null = null;
    while (Date.now() < deadline) {
      const rows = (await roster(env)).rows;
      const current = rows.find(row => row.sessionId === seen.registered!.sessionId && typeof row.pid === "number" && row.pid !== first.pid);
      if (current && typeof current.pid === "number") {
        const group = await readFile(`/proc/${current.pid}/cgroup`, "utf8").then(cgroupPath, () => null);
        observations.latestReplacement = { pid: current.pid, cgroup: group };
        if (group === initialGroup) { placed = { pid: current.pid, cgroup: group }; break; }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(placed !== null, `idle replacement stayed outside its worker scope for ${ROSTER_MS}ms without another turn`);
    const afterRespawn = await supervisorSnapshot(claude.executable, env);
    observations.afterRespawn = afterRespawn;
    observations.afterRespawnTransition = assertFixedClaudeVersion(beforeRespawn, afterRespawn, "after native respawn");
    observations.replacement = { ...(observations.replacement as object), placed };
    run.ended.throwIfAborted();
    await writeFile(close, "");
    const result = await run.result; observations.result = result;
    assert.equal(result.code, 0, result.stderr);
    assert.equal((await supervisorLifecycle(env.CLAUDE_CONFIG_DIR!)).filter(row => row.event === "start").length, 1, "the private home had more than one daemon startup");
    await assertReplied(result.stdout, probe, departures, "the launcher lost the completed first turn");
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    await writeFile(probe.paths.release, ""); await writeFile(close, "");
    await execFileAsync("systemctl", ["--user", "stop", box]).catch(() => undefined);
    const ended = await run?.result;
    if (ended) observations.result = ended;
    observations.ownedLifecycleBeforeStop = await supervisorLifecycle(env.CLAUDE_CONFIG_DIR!);
    observations.upgradeRestarts = (observations.ownedLifecycleBeforeStop as Record<string, string>[]).filter(row => row.event === "shutdown" && row.cause === "upgrade");
    await execFileAsync(claude.executable, ["daemon", "stop", "--any"], { env }).catch((error: Error) => { observations.ownedDaemonStop = error.message.slice(0, 200); });
    const operatorAfter = await supervisorSnapshot(claude.executable, suiteClaudeEnvironment(), operatorDaemon.offset);
    observations.operatorDaemonAfter = operatorAfter;
    observations.operatorTransition = classifySupervisorTransition(operatorDaemon.identity, operatorAfter.identity, operatorDaemon.lifecycle, operatorAfter.lifecycle);
    t.diagnostic(JSON.stringify(observations));
    await removeTestDirectory(root, testFailed || observations.operatorTransition === "unexplained");
    assert.notEqual(observations.operatorTransition, "unexplained", "the operator's daemon changed without a recorded upgrade");
    if (testFailed && ended) assertWorkersHadCredentials(ended.stderr);
  }
}));

async function ownedSupervisorEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
  const configDir = path.join(root, "claude-config");
  await mkdir(configDir, { mode: 0o700 });
  // Onboarding and bypass consent belong only to this proof's private daemon.
  await writeFile(path.join(configDir, ".claude.json"), `${JSON.stringify({ hasCompletedOnboarding: true })}\n`, { mode: 0o600 });
  // Native respawn reconstructs the gateway route from the private Claude
  // settings. The launch environment alone only reaches the initial worker.
  const gatewayEnvironment = claude.env.ANTHROPIC_BASE_URL ? {
    ANTHROPIC_BASE_URL: claude.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: claude.env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_API_KEY: claude.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: claude.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY
  } : undefined;
  const settings = { skipDangerousModePermissionPrompt: true, env: gatewayEnvironment };
  await writeFile(path.join(configDir, "settings.json"), `${JSON.stringify(settings)}\n`, { mode: 0o600 });
  const machineEnvironment = resolveAmbientSettings({ env: process.env, cwd: process.cwd() }).workerEnvironment;
  const xdg = path.join(root, "config");
  await mkdir(path.join(root, "status"));
  await mkdir(path.join(xdg, "ensemble"), { recursive: true });
  await writeFile(path.join(xdg, "ensemble", "config.json"), JSON.stringify({
    schema_version: 1,
    worker_environment: { ...machineEnvironment, claude: { ...machineEnvironment.claude, CLAUDE_CONFIG_DIR: configDir, PATH: claude.env.PATH! } }
  }), { mode: 0o600 });
  return {
    ...claude.env,
    XDG_CONFIG_HOME: xdg,
    ENSEMBLE_RUN_RECORD_DIR: path.join(root, "records"),
    ENSEMBLE_STATUS_DIR: path.join(root, "status"),
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_SANDBOXED: "1",
    // Keep this placement journey in worker mode regardless of ambient run tuning.
    ENSEMBLE_WORKER_SCOPE: "worker"
  };
}

function launchInBox(unit: string, slice: string | null, env: NodeJS.ProcessEnv, prompt: string): ReturnType<typeof launchCliInBox> {
  return launchCliInBox(unit, slice, env, ["agent", "--engine=claude", `--model=${claudeModel}`, prompt]);
}

function launchCliInBox(unit: string, slice: string | null, env: NodeJS.ProcessEnv, args: string[]): {
  /** Aborted when the launcher ends. */
  ended: AbortSignal;
  result: Promise<{ code: number | null; stdout: string; stderr: string }>;
} {
  const child = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unit}`,
      ...(slice !== null ? [`--slice=${slice}`] : []),
      "--",
      process.execPath,
      bundledCliPath,
      ...args
    ],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] }
  );
  const ended = new AbortController();
  const run = { ended: ended.signal, result: Promise.resolve({ code: null as number | null, stdout: "", stderr: "" }) };
  run.result = new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      ended.abort(error);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on("close", (code) => {
      const account = JSON.stringify({ code, stdout, stderr });
      ended.abort(credentialRefusal(stderr) ?? (code === 0
        ? new EndedWhileHeld(`the launcher ended while its worker should have been held: ${account}`)
        : new Error(`the launcher failed while its worker was held: ${account}`)));
      resolve({ code, stdout, stderr });
    });
  });
  return run;
}

interface RosterWatch {
  registered: { sessionId: string; name: string; atMs: number; pid: number | null } | null;
  pid: number | null;
  pidAtMs: number | null;
  processIdentity: { comm: string; executable: string } | null;
}

/** Poll the owned roster until an ensemble worker registers and its pid is named: when each happened, and what the pid names. */
async function watchRoster(env: NodeJS.ProcessEnv, timeoutMs: number, ignoreSessionId?: string, ended?: () => boolean): Promise<RosterWatch> {
  const started = Date.now();
  const watch: RosterWatch = { registered: null, pid: null, pidAtMs: null, processIdentity: null };
  while (Date.now() - started < timeoutMs && !ended?.()) {
    // The daemon is started by the launcher, never by this watcher: the roster is read only once the daemon exists.
    if ((await daemonPid(claude.executable, env)) !== null) {
      const { rows } = await roster(env);
      const row = rows.find((entry) => entry.kind === "background" && typeof entry.name === "string" && entry.name.startsWith("ensemble-") && entry.sessionId !== ignoreSessionId);
      if (row !== undefined && typeof row.sessionId === "string" && typeof row.name === "string") {
        watch.registered ??= { sessionId: row.sessionId, name: row.name, atMs: Date.now() - started, pid: typeof row.pid === "number" ? row.pid : null };
        if (typeof row.pid === "number") {
          watch.pid = row.pid;
          watch.pidAtMs = Date.now() - started;
          watch.processIdentity = {
            comm: (await readFile(`/proc/${row.pid}/comm`, "utf8")).trim(),
            executable: await readlink(`/proc/${row.pid}/exe`)
          };
          return watch;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return watch;
}

async function waitForCgroup(pid: number, accept: (cgroup: string) => boolean, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  let last: string | null = null;
  while (Date.now() < deadline) {
    last = await readFile(`/proc/${pid}/cgroup`, "utf8").then(cgroupPath).catch(() => null);
    if (last !== null && accept(last)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return last !== null && accept(last) ? last : null;
}

/** Poll the owned roster until the session's row satisfies `accept`, or the time runs out. */
async function waitForRow(env: NodeJS.ProcessEnv, sessionId: string, accept: (row: RosterRow) => boolean, timeoutMs: number): Promise<RosterRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await roster(env);
    const row = rows.find((entry) => entry.sessionId === sessionId);
    if (row !== undefined && accept(row)) {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

interface RosterRow {
  id?: unknown;
  kind?: unknown;
  name?: unknown;
  sessionId?: unknown;
  pid?: unknown;
  status?: unknown;
  state?: unknown;
}

async function roster(env: NodeJS.ProcessEnv): Promise<{ ok: boolean; rows: RosterRow[] }> {
  try {
    const { stdout } = await execFileAsync(claude.executable, ["agents", "--json"], { env, maxBuffer: 32 * 1024 * 1024 });
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? { ok: true, rows: parsed as RosterRow[] } : { ok: false, rows: [] };
  } catch {
    return { ok: false, rows: [] };
  }
}

function cgroupPath(cgroupFile: string): string {
  const line = cgroupFile.split("\n").find((entry) => entry.startsWith("0::")) ?? "0::";
  return line.slice("0::".length).trim();
}
