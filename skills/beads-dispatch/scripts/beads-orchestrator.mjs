#!/usr/bin/env node
/**
 * Beads + Antigravity ConversationService Task Orchestrator
 *
 * Usage:
 *   node scripts/beads-orchestrator.mjs <taskId> [options]
 *
 * Options:
 *   --repo <path>          Git repo root (default: process.cwd())
 *   --model <model>        Model tier or ID (default: "flash")
 *   --verify <cmd>         Objective verification command run in worktree
 *   --retry-mode <mode>    "reset" (clean retry, default) or "resume" (keep previous diff)
 *   --max-retries <n>      Max attempts before marking blocked (default: 3)
 *   --timeout-ms <ms>      Conversation timeout in ms (default: 600000)
 *   --auto-merge           Fast-forward merge verified commit back to base branch
 *   --force                Ignore beads done/dependency preflight checks
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

const BD_BIN = process.env.BD_BIN || "bd";
const LS_ADDRESS = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF_TOKEN = process.env.ANTIGRAVITY_CSRF_TOKEN;
const PROJECT_ID = process.env.ANTIGRAVITY_PROJECT_ID;

const MAX_LOG_CHARS = 4000;
const IDLE_GRACE_MS = 5000;

function parseArgs(argv) {
  const args = argv.slice(2);
  if (!args.length || args.includes("-h") || args.includes("--help")) {
    console.log(
      "Usage: node beads-orchestrator.mjs <taskId> [--repo <path>] [--model flash] [--verify <cmd>] [--retry-mode reset|resume] [--max-retries 3] [--timeout-ms 600000] [--auto-merge] [--force]"
    );
    process.exit(args.length ? 0 : 1);
  }

  const opts = {
    taskId: null,
    repo: process.cwd(),
    model: "flash",
    verify: null,
    retryMode: "reset",
    maxRetries: 3,
    timeoutMs: 10 * 60 * 1000,
    autoMerge: false,
    force: false,
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--") && !opts.taskId) {
      opts.taskId = a;
    } else if (a === "--repo") {
      opts.repo = path.resolve(args[++i]);
    } else if (a === "--model") {
      opts.model = args[++i];
    } else if (a === "--verify") {
      opts.verify = args[++i];
    } else if (a === "--retry-mode") {
      opts.retryMode = args[++i];
      if (!["reset", "resume"].includes(opts.retryMode)) {
        throw new Error(`Invalid --retry-mode: ${opts.retryMode}`);
      }
    } else if (a === "--max-retries") {
      opts.maxRetries = Number(args[++i]);
    } else if (a === "--timeout-ms") {
      opts.timeoutMs = Number(args[++i]);
    } else if (a === "--auto-merge") {
      opts.autoMerge = true;
    } else if (a === "--force") {
      opts.force = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }

  if (!opts.taskId) throw new Error("Missing required <taskId>");
  return opts;
}

// ---------- Shell & Git helpers ----------

async function runBin(bin, args, cwd) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { ok: true, code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.code === "number" ? err.code : 1,
      stdout: (err.stdout || "").trim(),
      stderr: (err.stderr || err.message || "").trim(),
    };
  }
}

function runShell(cmd, cwd) {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", cmd], { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => {
      resolve({ ok: code === 0, code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function truncateTail(text, limit = MAX_LOG_CHARS) {
  if (!text) return "(empty)";
  if (text.length <= limit) return text;
  return `...(truncated ${text.length - limit} chars)...\n` + text.slice(-limit);
}

// ---------- Beads helpers (Single Writer = Orchestrator) ----------

async function bdShow(taskId, repo) {
  const res = await runBin(BD_BIN, ["show", taskId, "--json"], repo);
  if (!res.ok) {
    throw new Error(`Failed to read beads task "${taskId}" via "${BD_BIN}": ${res.stderr}`);
  }
  const parsed = JSON.parse(res.stdout);
  return Array.isArray(parsed) ? parsed[0] : parsed;
}

async function bdUpdate(taskId, repo, { status, note } = {}) {
  const args = ["update", taskId];
  if (status) args.push("--status", status);
  if (note) args.push("--notes", note);
  const res = await runBin(BD_BIN, args, repo);
  if (!res.ok) {
    console.error(`[warn] bd update failed: ${res.stderr}`);
  }
}

// ---------- ConversationService helpers ----------

async function callConversationService(method, body) {
  if (!LS_ADDRESS || !CSRF_TOKEN) {
    throw new Error("Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN");
  }
  const res = await fetch(
    `http://${LS_ADDRESS}/product.v1.ConversationService/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": CSRF_TOKEN,
      },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    throw new Error(`ConversationService.${method} HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

async function waitForConversationIdle(conversationId, initialUpdateTime, resultFile, timeoutMs) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let sawRunning = false;

  while (Date.now() < deadline) {
    const conv = await callConversationService("GetConversation", { conversationId });
    const runState = conv.state?.runState;
    const updateTime = conv.state?.updateTime;

    if (runState === "RUN_STATE_RUNNING") {
      sawRunning = true;
    }

    if (runState === "RUN_STATE_IDLE") {
      const hasResult = await stat(resultFile).then(() => true).catch(() => false);
      const updated = updateTime && updateTime !== initialUpdateTime;
      const pastGrace = Date.now() - start >= IDLE_GRACE_MS;

      // Guard against initial IDLE before the worker turn actually starts
      if (sawRunning || hasResult || (updated && pastGrace)) {
        return { timedOut: false, conv };
      }
    }

    await new Promise((r) => setTimeout(r, 3000));
  }

  return { timedOut: true, conv: null };
}

// ---------- Lockfile (prevents concurrent duplicate dispatch) ----------

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function acquireLock(lockFile, taskId) {
  const payload = JSON.stringify({ taskId, pid: process.pid, startedAt: new Date().toISOString() });
  try {
    const fh = await open(lockFile, "wx");
    await fh.writeFile(payload);
    await fh.close();
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const existing = JSON.parse(await readFile(lockFile, "utf8").catch(() => "{}"));
    if (existing.pid && isPidAlive(existing.pid)) {
      throw new Error(`Task ${taskId} is already locked by PID ${existing.pid}`);
    }
    // Stale lock from dead process: replace atomically
    await rm(lockFile, { force: true });
    const fh = await open(lockFile, "wx");
    await fh.writeFile(payload);
    await fh.close();
  }
}

// ---------- Worktree management ----------

async function prepareWorktree({ repo, worktreeDir, branch, retryMode }) {
  const baseBranch = (await runBin("git", ["rev-parse", "--abbrev-ref", "HEAD"], repo)).stdout;
  const baseCommit = (await runBin("git", ["rev-parse", "HEAD"], repo)).stdout;

  const exists = await stat(worktreeDir).then(() => true).catch(() => false);
  const branchExists = (await runBin("git", ["show-ref", "--verify", `refs/heads/${branch}`], repo)).ok;

  if (!exists) {
    const args = branchExists
      ? ["worktree", "add", worktreeDir, branch]
      : ["worktree", "add", "-b", branch, worktreeDir, baseCommit];
    const res = await runBin("git", args, repo);
    if (!res.ok) throw new Error(`git worktree add failed: ${res.stderr}`);
  }

  if (retryMode === "reset") {
    const r1 = await runBin("git", ["reset", "--hard", baseCommit], worktreeDir);
    const r2 = await runBin("git", ["clean", "-fd"], worktreeDir);
    if (!r1.ok || !r2.ok) {
      throw new Error(`Failed to reset worktree: ${r1.stderr} ${r2.stderr}`);
    }
  }

  return { baseBranch, baseCommit };
}

// ---------- Failure history (append-only, structured) ----------

async function countPreviousAttempts(failFile) {
  try {
    const content = await readFile(failFile, "utf8");
    const matches = content.match(/^## Attempt \d+/gm);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

async function appendFailure(failFile, { attempt, stage, reason, verifyCmd, errorLog, diffStat }) {
  const entry = [
    `## Attempt ${attempt} (${new Date().toISOString()})`,
    `- **Stage**: ${stage}`,
    `- **Reason**: ${reason}`,
    verifyCmd ? `- **Verify Command**: \`${verifyCmd}\`` : null,
    `- **Diff Stat**:\n\`\`\`\n${diffStat || "(no changes)"}\n\`\`\``,
    `- **Key Error Output**:\n\`\`\`\n${truncateTail(errorLog)}\n\`\`\``,
    "",
  ]
    .filter(Boolean)
    .join("\n");

  await appendFile(failFile, entry, "utf8");
}

// ---------- Main orchestration ----------

async function main() {
  const opts = parseArgs(process.argv);
  const runDir = path.join(opts.repo, ".agy-runs", opts.taskId);
  const lockFile = path.join(runDir, "lock.json");
  const worktreeDir = path.join(runDir, "worktree");
  const resultFile = path.join(runDir, "result.json");
  const failFile = path.join(runDir, "fail.md");
  const branch = `task/${opts.taskId}`;

  await mkdir(runDir, { recursive: true });
  await acquireLock(lockFile, opts.taskId);

  let interrupted = false;
  const onSignal = async (sig) => {
    interrupted = true;
    console.error(`[signal] Received ${sig}, releasing lock and updating beads...`);
    await bdUpdate(opts.taskId, opts.repo, {
      status: "open",
      note: `Orchestrator interrupted by ${sig}`,
    });
    await rm(lockFile, { force: true });
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let conversationId = null;

  try {
    // 1. Preflight beads check
    const task = await bdShow(opts.taskId, opts.repo);
    if (!opts.force) {
      if (["closed", "done"].includes(task.status)) {
        throw new Error(`Task ${opts.taskId} is already "${task.status}" (use --force to override)`);
      }
      const openDeps = (task.dependencies || []).filter((d) => !["closed", "done"].includes(d.status));
      if (openDeps.length > 0) {
        throw new Error(
          `Task ${opts.taskId} has unfinished dependencies: ${openDeps.map((d) => d.id).join(", ")}`
        );
      }
    }

    // 2. Retry cap check
    const prevAttempts = await countPreviousAttempts(failFile);
    const attempt = prevAttempts + 1;
    if (prevAttempts >= opts.maxRetries) {
      await bdUpdate(opts.taskId, opts.repo, {
        status: "blocked",
        note: `Exceeded maxRetries (${opts.maxRetries}). See ${failFile}`,
      });
      console.log(JSON.stringify({ taskId: opts.taskId, status: "blocked", reason: "max_retries_exceeded", failFile }));
      process.exit(2);
    }

    // 3. Snapshot main repo status (to detect accidental edits outside worktree)
    const mainStatusBefore = (await runBin("git", ["status", "--porcelain"], opts.repo)).stdout;

    // 4. Mark beads in_progress & prepare isolated worktree
    await bdUpdate(opts.taskId, opts.repo, {
      status: "in_progress",
      note: `Attempt ${attempt}/${opts.maxRetries} started (mode=${opts.retryMode})`,
    });
    const { baseBranch } = await prepareWorktree({
      repo: opts.repo,
      worktreeDir,
      branch,
      retryMode: opts.retryMode,
    });
    await rm(resultFile, { force: true });

    // 5. Build worker prompt (strict worktree boundary + prior failure context)
    const priorFailures = await readFile(failFile, "utf8").catch(() => "");
    const promptParts = [
      `你正在執行任務 ${opts.taskId}（第 ${attempt} 次嘗試）。`,
      `## 任務內容`,
      `標題：${task.title || "(untitled)"}`,
      `描述：\n${task.description || "(no description)"}`,
      "",
      `## 嚴格工作區邊界`,
      `- **所有檔案讀寫與終端指令都必須在 \`${worktreeDir}\` 內執行**。`,
      `- **禁止**修改 \`${opts.repo}\` 主工作區或執行 \`bd\` 更新任務狀態（由 orchestrator 統一管理）。`,
    ];

    if (priorFailures) {
      promptParts.push(
        "",
        `## 先前失敗紀錄（請避免重複相同錯誤）`,
        truncateTail(priorFailures, 6000)
      );
    }

    if (opts.verify) {
      promptParts.push("", `## 驗收指令`, `請確保在 \`${worktreeDir}\` 執行以下指令會通過：\`${opts.verify}\``);
    }

    promptParts.push(
      "",
      `## 回報格式`,
      `完成後請將 JSON 寫入 \`${resultFile}\`：`,
      `{ "taskId": "${opts.taskId}", "status": "done" | "blocked", "summary": "...", "filesChanged": [] }`
    );

    // 6. Dispatch via ConversationService
    const payload = {
      title: `[${opts.taskId}] Attempt ${attempt}: ${task.title || ""}`.trim(),
      model: opts.model,
      tags: ["beads-orchestrator", opts.taskId, `attempt-${attempt}`],
      prompt: [{ text: promptParts.join("\n") }],
    };
    if (PROJECT_ID) payload.projectId = PROJECT_ID;

    const { conversation } = await callConversationService("CreateConversation", payload);
    conversationId = conversation.id;

    // 7. Wait for worker completion
    const { timedOut, conv } = await waitForConversationIdle(
      conversationId,
      conversation.state?.updateTime,
      resultFile,
      opts.timeoutMs
    );

    // 8. Objective validation gate
    const mainStatusAfter = (await runBin("git", ["status", "--porcelain"], opts.repo)).stdout;
    const diffStat = (await runBin("git", ["diff", "--stat"], worktreeDir)).stdout;
    const untracked = (await runBin("git", ["ls-files", "--others", "--exclude-standard"], worktreeDir)).stdout;
    const report = await readFile(resultFile, "utf8").then(JSON.parse).catch(() => null);

    let failStage = null;
    let failReason = null;
    let failLog = "";

    if (timedOut) {
      failStage = "timeout";
      failReason = `Worker timed out after ${opts.timeoutMs}ms`;
    } else if (mainStatusBefore !== mainStatusAfter) {
      failStage = "boundary_violation";
      failReason = "Main repository working tree was modified outside worktree";
      failLog = mainStatusAfter;
    } else if (!report) {
      failStage = "missing_report";
      failReason = `Worker did not write ${resultFile}`;
      failLog = conv?.state?.summary || "";
    } else if (report.status !== "done") {
      failStage = "worker_blocked";
      failReason = report.summary || "Worker reported blocked/failed";
    } else if (!diffStat && !untracked) {
      failStage = "no_changes";
      failReason = "Worktree has no file changes";
    } else if (opts.verify) {
      const verifyRes = await runShell(opts.verify, worktreeDir);
      if (!verifyRes.ok) {
        failStage = "verify_failed";
        failReason = `Verify command exited with code ${verifyRes.code}`;
        failLog = `${verifyRes.stdout}\n${verifyRes.stderr}`.trim();
      }
    }

    if (failStage) {
      await appendFailure(failFile, {
        attempt,
        stage: failStage,
        reason: failReason,
        verifyCmd: opts.verify,
        errorLog: failLog,
        diffStat: [diffStat, untracked].filter(Boolean).join("\n"),
      });

      const reachedMax = attempt >= opts.maxRetries;
      await bdUpdate(opts.taskId, opts.repo, {
        status: reachedMax ? "blocked" : "open",
        note: `Attempt ${attempt} failed (${failStage}): ${failReason}. See ${failFile}`,
      });

      await callConversationService("UpdateConversation", {
        conversationId,
        annotations: { tags: ["beads-orchestrator", opts.taskId, "failed"] },
      }).catch(() => {});

      console.log(
        JSON.stringify(
          {
            taskId: opts.taskId,
            status: reachedMax ? "blocked" : "failed",
            attempt,
            maxRetries: opts.maxRetries,
            stage: failStage,
            reason: failReason,
            failFile,
            conversationId,
          },
          null,
          2
        )
      );
      process.exit(1);
    }

    // 9. Commit verified changes in worktree & optionally ff-merge
    await runBin("git", ["add", "-A"], worktreeDir);
    const commitRes = await runBin(
      "git",
      ["commit", "-m", `${opts.taskId}: ${task.title || "implement task"}`],
      worktreeDir
    );
    if (!commitRes.ok) {
      throw new Error(`git commit in worktree failed: ${commitRes.stderr}`);
    }
    const commitHash = (await runBin("git", ["rev-parse", "HEAD"], worktreeDir)).stdout;

    let merged = false;
    if (opts.autoMerge) {
      const mergeRes = await runBin("git", ["merge", "--ff-only", branch], opts.repo);
      if (!mergeRes.ok) {
        await appendFailure(failFile, {
          attempt,
          stage: "merge_conflict",
          reason: `Fast-forward merge of ${branch} into ${baseBranch} failed`,
          errorLog: mergeRes.stderr,
          diffStat,
        });
        await bdUpdate(opts.taskId, opts.repo, {
          status: "blocked",
          note: `Verified commit ${commitHash} on ${branch}, but ff-merge failed.`,
        });
        process.exit(1);
      }
      merged = true;
    }

    // 10. Mark done & archive conversation
    await bdUpdate(opts.taskId, opts.repo, {
      status: "closed",
      note: `Completed on attempt ${attempt} (branch=${branch}, commit=${commitHash}, merged=${merged})`,
    });

    await callConversationService("UpdateConversation", {
      conversationId,
      annotations: {
        archived: true,
        tags: ["beads-orchestrator", opts.taskId, "done"],
      },
    }).catch(() => {});

    console.log(
      JSON.stringify(
        {
          taskId: opts.taskId,
          status: "done",
          attempt,
          branch,
          commitHash,
          merged,
          summary: report.summary,
          conversationId,
        },
        null,
        2
      )
    );
  } finally {
    if (!interrupted) {
      await rm(lockFile, { force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(`[fatal] ${err.message}`);
  process.exit(1);
});
