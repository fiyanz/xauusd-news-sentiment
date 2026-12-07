import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { FinancialClient } from "@repo/financial-clients";
import { XauusdAgentRunner } from "./runner.js";
import { createAgentTools, createDefaultToolContext, executeAgentTool } from "./tools.js";
import { approveAndBuyTradeProposal, rejectTradeProposal } from "./trading.js";

/**
 * Interactive & scriptable CLI for Hermes XAUUSD AI Agent (`bun run agent`).
 */

function loadDotEnvIfPresent(): void {
  const candidates = [
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "..", "..", ".env"),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const raw = fs.readFileSync(envPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
      if (key && process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
    break;
  }
}

function getArgValue(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1] ?? null;
}

async function promptConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "y" || answer.trim().toLowerCase() === "yes");
    });
  });
}

async function handleProposedTradesCli(trades: Array<{ id: string; contractType: string; stakeUsd: number; multiplier: number; entrySpot: number | null; expectedValueR: number | null; stopLossUsd: number | null; takeProfitUsd: number | null }>): Promise<void> {
  for (const trade of trades) {
    console.log("\n=== PROPOSAL DERIV DEMO MENUNGGU KONFIRMASI ===");
    console.log(
      `ID: ${trade.id} | ${trade.contractType} frxXAUUSD | Stake $${trade.stakeUsd} x${trade.multiplier}`
    );
    console.log(
      `Spot: ${trade.entrySpot ?? "-"} | SL: $${trade.stopLossUsd ?? "-"} | TP: $${trade.takeProfitUsd ?? "-"} | EV: ${trade.expectedValueR ?? "-"}R`
    );
    const ok = await promptConfirm("Setujui & eksekusi ke akun Deriv Demo? [y/N]: ");
    if (ok) {
      const res = await approveAndBuyTradeProposal(trade.id);
      console.log(`[DERIV DEMO] status=${res.status}: ${res.reason}`);
    } else {
      await rejectTradeProposal(trade.id, "Dibatalkan via CLI");
      console.log("[DERIV DEMO] Proposal dibatalkan oleh user.");
    }
  }
}

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const isBriefing = argv.includes("--briefing");
  const isEv = argv.includes("--ev");
  const toolName = getArgValue(argv, "--tool");
  const toolArgsRaw = getArgValue(argv, "--args") || "{}";
  const singlePrompt = argv.find((a) => !a.startsWith("--") && a !== toolName && a !== toolArgsRaw);

  const financialClient = new FinancialClient();
  const ctx = createDefaultToolContext(financialClient);
  const tools = createAgentTools();
  const runner = new XauusdAgentRunner({ toolContext: ctx, tools });

  if (isEv) {
    const res = await executeAgentTool(tools, "get_ev_decision", { persist: false }, ctx);
    console.log(JSON.stringify(res.result, null, 2));
    return;
  }

  if (toolName) {
    const res = await executeAgentTool(tools, toolName, toolArgsRaw, ctx);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (isBriefing) {
    const res = await runner.generateBriefing("manual");
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (singlePrompt) {
    const outcome = await runner.runTurn({
      message: singlePrompt,
      onEvent: asJson
        ? undefined
        : (ev) => {
            if (ev.type === "tool_start") {
              console.error(
                `[tools] ${ev.toolCalls.map((t) => `${t.name}(${t.arguments})`).join(", ")}`
              );
            }
          },
    });

    if (asJson) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      console.log("\n" + outcome.reply + "\n");
      if (outcome.proposedTrades.length > 0 && process.stdin.isTTY) {
        await handleProposedTradesCli(outcome.proposedTrades);
      }
    }
    return;
  }

  // Interactive REPL
  console.log("Hermes XAUUSD AI Agent CLI (ketik 'exit' untuk keluar)\n");
  let sessionId: string | null = null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const askLoop = () => {
    rl.question("xauusd-agent> ", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return askLoop();
      if (trimmed === "exit" || trimmed === "quit") {
        rl.close();
        return;
      }

      const outcome = await runner.runTurn({
        message: trimmed,
        sessionId,
        onEvent: (ev) => {
          if (ev.type === "tool_start") {
            console.log(`  [tool] ${ev.toolCalls.map((t) => t.name).join(", ")}`);
          }
        },
      });
      sessionId = outcome.sessionId;
      console.log("\n" + outcome.reply + "\n");

      if (outcome.proposedTrades.length > 0) {
        await handleProposedTradesCli(outcome.proposedTrades);
      }
      askLoop();
    });
  };
  askLoop();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
