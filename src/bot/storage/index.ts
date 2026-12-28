import { parallel } from "async";
import {
  AccountBalanceSnapshot,
  AccountScrapeResult,
  TransactionRow,
  TransactionStorage,
  SaveContext,
  RunTiming,
} from "../../types.js";
import { randomUUID } from "node:crypto";
import { createLogger } from "../../utils/logger.js";
import {
  loggerContextStore,
  runContextStore,
} from "../../utils/asyncContext.js";
import { sendError } from "../notifier.js";
import type { RunReport, Step } from "../runReport.js";
import { ActualBudgetStorage } from "./actual.js";
import { AzureDataExplorerStorage } from "./azure-data-explorer.js";
import { BuxferStorage } from "./buxfer.js";
import { LocalJsonStorage } from "./json.js";
import { GoogleSheetsStorage } from "./sheets.js";
import {
  nonPendingTransactions,
  transactionHash,
  transactionUniqueId,
} from "./utils.js";
import { WebPostStorage } from "./web-post.js";
import { TelegramStorage } from "./telegram.js";
import { YNABStorage } from "./ynab.js";
import { SqlStorage } from "./sql.js";
import { MoneymanDashStorage } from "./moneyman.js";
import { formatUnknownError } from "../../utils/utils.js";
import { normalizeCurrency } from "../../utils/currency.js";
import type { MoneymanConfig } from "../../config.js";

const baseLogger = createLogger("storage");

export function createStorages(config: MoneymanConfig): TransactionStorage[] {
  return [
    new LocalJsonStorage(config),
    new GoogleSheetsStorage(config),
    new AzureDataExplorerStorage(config),
    new YNABStorage(config),
    new BuxferStorage(config),
    new WebPostStorage(config),
    new TelegramStorage(config),
    new ActualBudgetStorage(config),
    new SqlStorage(config),
    new MoneymanDashStorage(config),
  ].filter((s) => s.canSave());
}

export async function saveResults(
  results: Array<AccountScrapeResult>,
  report: RunReport,
  storages: readonly TransactionStorage[],
) {
  if (storages.length === 0) {
    baseLogger("No storages found, skipping save");
    report.notices.push("No storages found, skipping save");
    return;
  }

  const txns = resultsToTransactions(results);
  const accountBalances = resultsToAccountBalances(results);
  const hasBalanceConsumer =
    accountBalances.length > 0 &&
    storages.some((s) => s.supportsAccountBalances === true);
  const hasScrapeLogConsumer =
    results.length > 0 && storages.some((s) => s.supportsScrapeLog === true);
  if (txns.length === 0 && !hasBalanceConsumer && !hasScrapeLogConsumer) {
    baseLogger("No transactions found, skipping save");
    report.notices.push("No transactions found, skipping save");
    return;
  }
  const nonPendingTxns = nonPendingTransactions(txns);

  const runId = resolveRunId();
  const usedTimingIds = new Set<string>();

  // Build context with per-account scraping results
  const context: SaveContext = {
    accountResults: results.map((r) => ({
      scrapedAt: r.scrapedAt,
      runId,
      companyId: r.companyId,
      scrapeId: r.scrapeId,
      success: r.result.success,
      errorType: r.result.errorType,
      errorMessage: r.result.errorMessage,
      accountCount: r.result.accounts?.length ?? 0,
      txnCount:
        r.result.accounts?.reduce((sum, a) => sum + a.txns.length, 0) ?? 0,
      durationSec: matchScraperDurationSec(
        report.timings,
        r.companyId,
        r.scrapeId,
        usedTimingIds,
      ),
    })),
    accountBalances,
  };

  await parallel(
    storages.map((storage: TransactionStorage) => async () => {
      const storageTxns =
        storage.supportsPendingTransactions === true ? txns : nonPendingTxns;
      const skippedPending = txns.length - storageTxns.length;
      const { name } = storage.constructor;
      const logger = baseLogger.extend(name);
      const wantsEmptyTxns =
        (accountBalances.length > 0 &&
          storage.supportsAccountBalances === true) ||
        (results.length > 0 && storage.supportsScrapeLog === true);
      if (txns.length === 0 && !wantsEmptyTxns) {
        logger(
          "No transactions found and storage does not support account balances or scrape logs, skipping save",
        );
        return;
      }
      const steps: Array<Step> = [];
      report.timings ??= [];
      const timings = report.timings;
      timings.push({
        id: `storage-${randomUUID()}`,
        kind: "storage",
        name,
        startedAt: Date.now(),
      });
      const timing = timings[timings.length - 1];
      let activeStep: RunTiming | undefined;
      let stepStart = performance.now();
      const endStep = () => {
        const now = performance.now();
        if (steps.length) steps[steps.length - 1].durationMs = now - stepStart;
        if (activeStep) {
          activeStep.endedAt = Date.now();
          if (timing.failed) activeStep.failed = true;
          activeStep = undefined;
        }
        stepStart = now;
      };

      return loggerContextStore.run({ prefix: `[${name}]` }, async () => {
        try {
          logger(`saving ${storageTxns.length} transactions`);
          report.storages[name] = { state: "saving", steps: [] };
          const start = performance.now();
          const stats = await storage.saveTransactions(
            storageTxns,
            async (step) => {
              endStep();
              steps.push({ name: step });
              timings.push({
                id: `step-${randomUUID()}`,
                parentId: timing.id,
                kind: "step",
                name: step,
                startedAt: Date.now(),
              });
              activeStep = timings[timings.length - 1];
              logger(`step "${step}"`);
              report.storages[name] = { state: "saving", steps: [...steps] };
            },
            context,
          );
          stats.total += skippedPending;
          stats.pending += skippedPending;
          const durationMs = performance.now() - start;
          endStep();
          logger(
            `done ${(durationMs / 1000).toFixed(1)}s, ${stats.added} added`,
          );
          report.storages[name] = { state: "done", stats, durationMs, steps };
        } catch (e) {
          timing.failed = true;
          logger(`error saving transactions`, e);
          const message = formatUnknownError(e);
          report.storages[name] = { state: "error", message };
        } finally {
          if (activeStep) endStep();
          timing.endedAt = Date.now();
        }
      });
    }),
  );
}

function resultsToTransactions(
  results: Array<AccountScrapeResult>,
): Array<TransactionRow> {
  const txns: Array<TransactionRow> = [];

  for (let { result, companyId, scrapedAt } of results) {
    if (result.success) {
      for (let account of result.accounts ?? []) {
        for (let tx of account.txns) {
          try {
            txns.push({
              ...tx,
              scrapedAt,
              account: account.accountNumber,
              companyId,
              hash: transactionHash(tx, companyId, account.accountNumber),
              uniqueId: transactionUniqueId(
                tx,
                companyId,
                account.accountNumber,
              ),
            });
          } catch (error) {
            // Skip transactions that fail hash generation and report the error
            // Note: The full transaction object is intentionally included for debugging
            // purposes as requested in the issue. This is sent via Telegram to help
            // diagnose malformed transactions.
            sendError(
              error,
              `Failed to process transaction for ${companyId} account ${account.accountNumber}:\n${JSON.stringify(tx, null, 2)}`,
            );
          }
        }
      }
    }
  }

  return txns;
}

function resultsToAccountBalances(
  results: Array<AccountScrapeResult>,
): Array<AccountBalanceSnapshot> {
  const balances: Array<AccountBalanceSnapshot> = [];

  for (const { result, companyId, scrapedAt } of results) {
    if (!result.success) continue;
    for (const account of result.accounts ?? []) {
      if (
        typeof account.balance === "number" &&
        Number.isFinite(account.balance)
      ) {
        balances.push({
          scrapedAt,
          companyId,
          account: account.accountNumber,
          balance: account.balance,
          currency: normalizeCurrency(account.currency) ?? "ILS",
        });
      }
    }
  }

  return balances;
}

function resolveRunId(): string | undefined {
  const rawMetadata = process.env.MONEYMAN_RUN_METADATA;
  if (rawMetadata) {
    try {
      const parsed = JSON.parse(rawMetadata) as { runId?: unknown };
      if (typeof parsed.runId === "string" && parsed.runId.trim()) {
        return parsed.runId.trim();
      }
    } catch {
      // Ignore malformed metadata and fall back to in-process runId
    }
  }
  return runContextStore.getStore()?.runId;
}

function matchScraperDurationSec(
  timings: readonly RunTiming[] | undefined,
  companyId: AccountScrapeResult["companyId"],
  scrapeId: string | undefined,
  usedTimingIds: Set<string>,
): number | undefined {
  if (!timings?.length) return undefined;
  const match = timings.find(
    (t) =>
      t.kind === "scraper" &&
      !usedTimingIds.has(t.id) &&
      t.companyId === companyId &&
      t.scrapeId === scrapeId &&
      typeof t.endedAt === "number",
  );
  if (!match || match.endedAt === undefined) return undefined;
  usedTimingIds.add(match.id);
  const seconds = Math.max(0, (match.endedAt - match.startedAt) / 1000);
  return Number(seconds.toFixed(1));
}
