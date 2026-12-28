import assert from "node:assert";
import { createLogger } from "../../utils/logger.js";
import {
  GoogleSpreadsheet,
  GoogleSpreadsheetWorksheet,
} from "google-spreadsheet";
import { JWT } from "google-auth-library";
import type {
  AccountBalanceSnapshot,
  AccountStatus,
  SaveContext,
  TransactionRow,
  TransactionStorage,
} from "../../types.js";
import { sendError } from "../notifier.js";
import { sendDeprecationMessage } from "../deprecationManager.js";
import { createSaveStats } from "../saveStats.js";
import { tableRow } from "../transactionTableRow.js";
import { truncateError } from "../truncateError.js";
import type { MoneymanConfig } from "../../config.js";

const logger = createLogger("GoogleSheetsStorage");
const DEFAULT_WORKSHEET_NAME = "_moneyman";
const DEFAULT_BALANCES_WORKSHEET_NAME = "_balances";
const DEFAULT_SCRAPE_LOG_WORKSHEET_NAME = "_scrape_log";
const MAX_SCRAPE_LOG_ERROR_CHARS = 1000;
const BALANCES_HEADERS = [
  "scraped_at",
  "account",
  "company_id",
  "balance",
  "currency",
];
const SCRAPE_LOG_HEADERS = [
  "scraped_at",
  "run_id",
  "account_alias",
  "company_id",
  "status",
  "error_type",
  "error_message",
  "tx_count",
  "duration_sec",
];

export class GoogleSheetsStorage implements TransactionStorage {
  readonly supportsAccountBalances = true;
  readonly supportsScrapeLog = true;
  private worksheetName: string;
  private balancesWorksheetName: string;
  private scrapeLogWorksheetName: string;

  constructor(private config: MoneymanConfig) {
    this.worksheetName =
      this.config.storage.googleSheets?.worksheetName || DEFAULT_WORKSHEET_NAME;
    this.balancesWorksheetName =
      this.config.storage.googleSheets?.balancesWorksheetName ||
      DEFAULT_BALANCES_WORKSHEET_NAME;
    this.scrapeLogWorksheetName =
      this.config.storage.googleSheets?.scrapeLogWorksheetName ||
      DEFAULT_SCRAPE_LOG_WORKSHEET_NAME;
  }
  canSave() {
    return Boolean(this.config.storage.googleSheets);
  }

  async saveTransactions(
    txns: Array<TransactionRow>,
    onProgress: (status: string) => Promise<void>,
    context?: SaveContext,
  ) {
    const stats = createSaveStats("Google Sheets", this.worksheetName, txns, {
      highlightedTransactions: {
        Added: [] as Array<TransactionRow>,
      },
    });
    const accountBalances = context?.accountBalances ?? [];
    const accountResults = context?.accountResults ?? [];
    if (
      txns.length === 0 &&
      accountBalances.length === 0 &&
      accountResults.length === 0
    ) {
      return stats;
    }

    const [doc] = await Promise.all([this.getDoc(), onProgress("Getting doc")]);

    if (txns.length > 0) {
      await onProgress(`Getting sheet ${this.worksheetName}`);
      const sheet = doc.sheetsByTitle[this.worksheetName];
      assert(sheet, `Sheet ${this.worksheetName} not found`);

      const [headerRowResult] = await Promise.allSettled([
        sheet.loadHeaderRow(),
        onProgress(`Loading header row`),
      ]);

      if (headerRowResult.status === "rejected") {
        logger("Error loading header row", headerRowResult.reason);
        sendError(headerRowResult.reason, "GoogleSheetsStorage::loadHeaderRow");
        await onProgress(
          `Loading header row failed: ${headerRowResult.reason}`,
        );
        throw new Error(`Failed to load header row: ${headerRowResult.reason}`);
      }
      logger(`Loaded header row: ${sheet.headerValues}`);

      const existingHashes = await this.loadHashes(sheet, onProgress);

      const newTxns = txns.filter((tx) => {
        if (this.config.options.scraping.transactionHashType === "moneyman") {
          // Use the new uniqueId as the unique identifier for the transactions if the hash type is moneyman
          if (existingHashes.has(tx.uniqueId)) {
            stats.existing++;
            return false;
          }
        }

        if (existingHashes.has(tx.hash)) {
          if (this.config.options.scraping.transactionHashType === "moneyman") {
            logger(`Skipping, old hash ${tx.hash} is already in the sheet`);
          }

          stats.existing++;
          return false;
        }

        return true;
      });

      const hasRawColumn = sheet.headerValues.includes("raw");
      const rows = newTxns.map((tx) =>
        tableRow(
          tx,
          hasRawColumn,
          this.config.options.scraping.transactionHashType,
        ),
      );
      if (rows.length) {
        stats.highlightedTransactions.Added.push(...newTxns);
        stats.added = rows.length;
        const [addRowsResult] = await Promise.allSettled([
          sheet.addRows(
            rows.map((row) => ({ ...row, amount: row.amount ?? "" })),
          ),
          onProgress(`Saving ${rows.length} rows`),
        ]);
        if (this.config.options.scraping.transactionHashType !== "moneyman") {
          sendDeprecationMessage(
            "hashFiledChange",
            this.config.options.scraping.hiddenDeprecations,
          );
        }

        if (addRowsResult.status === "rejected") {
          logger("Error saving rows", addRowsResult.reason);
          sendError(
            addRowsResult.reason,
            "GoogleSheetsStorage::saveTransactions",
          );
          await onProgress(
            `recovering stats after saving failed: ${addRowsResult.reason}`,
          );

          try {
            const hashes = await this.loadHashes(sheet, onProgress);
            const notSaved = newTxns.filter(
              ({ hash, uniqueId }) =>
                !hashes.has(hash) && !hashes.has(uniqueId),
            );
            stats.added -= notSaved.length;
            stats.otherSkipped = notSaved.length;
          } catch (e) {
            logger("Error loading hashes", e);
            sendError(e, "GoogleSheetsStorage::saveTransactions");
          }
        }
      }
    }

    if (accountBalances.length > 0) {
      await this.saveAccountBalances(doc, accountBalances, onProgress);
    }

    if (accountResults.length > 0) {
      await this.saveScrapeLog(doc, accountResults, onProgress);
    }

    return stats;
  }

  private async saveScrapeLog(
    doc: GoogleSpreadsheet,
    accountResults: AccountStatus[],
    onProgress: (status: string) => Promise<void>,
  ) {
    try {
      await onProgress(
        `Saving ${accountResults.length} scrape log rows to ${this.scrapeLogWorksheetName}`,
      );
      let logSheet = doc.sheetsByTitle[this.scrapeLogWorksheetName];
      if (!logSheet) {
        logSheet = await doc.addSheet({
          title: this.scrapeLogWorksheetName,
          headerValues: SCRAPE_LOG_HEADERS,
        });
      }
      await logSheet.addRows(
        accountResults.map((r) => ({
          scraped_at: r.scrapedAt ?? "",
          run_id: r.runId ?? "",
          account_alias: r.scrapeId || r.companyId,
          company_id: r.companyId,
          status: r.success ? "ok" : "failed",
          error_type: r.success ? "" : (r.errorType ?? ""),
          error_message:
            r.success || !r.errorMessage
              ? ""
              : truncateError(r.errorMessage, {
                  maxChars: MAX_SCRAPE_LOG_ERROR_CHARS,
                  maxLines: 6,
                }),
          tx_count: r.txnCount ?? 0,
          duration_sec: r.durationSec ?? "",
        })),
      );
    } catch (error) {
      logger("Error saving scrape log", error);
      sendError(error, "GoogleSheetsStorage::saveScrapeLog");
      await onProgress(`Saving scrape log failed: ${error}`);
    }
  }

  private async saveAccountBalances(
    doc: GoogleSpreadsheet,
    accountBalances: AccountBalanceSnapshot[],
    onProgress: (status: string) => Promise<void>,
  ) {
    try {
      await onProgress(
        `Saving ${accountBalances.length} account balances to ${this.balancesWorksheetName}`,
      );
      let balancesSheet = doc.sheetsByTitle[this.balancesWorksheetName];
      if (!balancesSheet) {
        balancesSheet = await doc.addSheet({
          title: this.balancesWorksheetName,
          headerValues: BALANCES_HEADERS,
        });
      }
      await balancesSheet.addRows(
        accountBalances.map((b) => ({
          scraped_at: b.scrapedAt,
          account: b.account,
          company_id: b.companyId,
          balance: b.balance,
          currency: b.currency,
        })),
      );
    } catch (error) {
      logger("Error saving account balances", error);
      sendError(error, "GoogleSheetsStorage::saveAccountBalances");
      await onProgress(`Saving account balances failed: ${error}`);
    }
  }

  private async getDoc() {
    const googleSheetsConfig = this.config.storage.googleSheets;
    assert(googleSheetsConfig, "Google Sheets configuration not found");

    const authClient = new JWT({
      email: googleSheetsConfig.serviceAccountEmail,
      key: googleSheetsConfig.serviceAccountPrivateKey,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    const doc = new GoogleSpreadsheet(googleSheetsConfig.sheetId, authClient);
    await doc.loadInfo();
    return doc;
  }

  /**
   * Load hashes from the "hash" column, assuming the first row is a header row
   */
  private async loadHashes(
    sheet: GoogleSpreadsheetWorksheet,
    onProgress: (status: string) => Promise<void>,
  ) {
    const column = sheet.headerValues.indexOf("hash");
    assert(column !== -1, "Hash column not found");
    assert(column < 26, "Currently only supports single letter columns");

    const columnLetter = String.fromCharCode(65 + column);
    const range = `${columnLetter}2:${columnLetter}`;

    const [columns] = await Promise.allSettled([
      sheet.getCellsInRange(range, {
        majorDimension: "COLUMNS",
      }) as Promise<string[][]>,
      onProgress(`Loading hashes (${range})`),
    ]);

    if (columns.status === "rejected") {
      logger("Failed to load hashes", columns.reason);
      await onProgress(`Loading hashes failed: ${columns.reason}`);
      throw new Error(`Loading hashes failed: ${columns.reason}`);
    }

    return Array.isArray(columns.value)
      ? new Set(columns.value[0])
      : new Set<string>();
  }
}
