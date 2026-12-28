import type { CompanyTypes } from "israeli-bank-scrapers";
import type { Transaction } from "israeli-bank-scrapers/lib/transactions.js";
import type {
  ScraperCredentials,
  ScraperScrapingResult,
} from "israeli-bank-scrapers";
import { SaveStats } from "./bot/saveStats.js";
export type { Transaction };

export type AccountConfig = ScraperCredentials & {
  companyId: CompanyTypes;
  scrapeId?: string;
};

export interface TransactionRow extends Transaction {
  scrapedAt: string;
  account: string;
  companyId: CompanyTypes;
  hash: string;
  uniqueId: string;
}

export interface AccountScrapeResult {
  /** ISO timestamp captured when the originating scrape run starts. */
  scrapedAt: string;
  companyId: CompanyTypes;
  scrapeId?: string;
  result: ScraperScrapingResult;
}

export type CategoryString = string;
export type CategoryDef = {
  contains?: Array<string>;
  startsWith?: Array<string>;
  eq?: Array<string>;
};

export interface AccountStatus {
  scrapedAt?: string;
  runId?: string;
  companyId: string;
  scrapeId?: string;
  success: boolean;
  errorType?: string;
  errorMessage?: string;
  accountCount?: number;
  txnCount?: number;
  durationSec?: number;
}

export interface AccountBalanceSnapshot {
  scrapedAt: string;
  companyId: string;
  account: string;
  balance: number;
  currency: string;
}

export interface SaveContext {
  accountResults?: AccountStatus[];
  accountBalances?: AccountBalanceSnapshot[];
}

export interface TransactionStorage {
  /**
   * Receive pending transactions as well as completed ones. Defaults to false.
   * Dual-output providers may still exclude pending from their structured output.
   */
  readonly supportsPendingTransactions?: boolean;
  /**
   * Receive `saveTransactions([], ...)` calls on quiet days when transactions
   * are empty but `context.accountBalances` is non-empty. Defaults to false.
   */
  readonly supportsAccountBalances?: boolean;
  /**
   * Receive `saveTransactions([], ...)` calls even when transactions and
   * balances are empty so per-account scrape health can still be logged.
   * Defaults to false.
   */
  readonly supportsScrapeLog?: boolean;
  canSave(): boolean;
  /** Called with completed transactions unless supportsPendingTransactions is true. */
  saveTransactions(
    txns: Array<TransactionRow>,
    onProgress: (status: string) => Promise<void>,
    context?: SaveContext,
  ): Promise<SaveStats>;
  sendLogs?(logs: string): Promise<void>;
}

export type ScraperConfig = {
  startDate: Date;
  futureMonthsToScrape: number;
  parallelScrapers: number;
  accounts: Array<AccountConfig>;
  additionalTransactionInformation: boolean;
  includeRawTransaction: boolean;
};

export type ImageWithCaption = {
  photoPath: string;
  caption: string;
};

export interface RunTiming {
  id: string;
  parentId?: string;
  kind: "scraper" | "storage" | "step";
  name: string;
  companyId?: AccountScrapeResult["companyId"];
  scrapeId?: string;
  /** Epoch milliseconds, shared across the runner and scraper worker. */
  startedAt: number;
  endedAt?: number;
  failed?: boolean;
}

export interface RunnerHooks {
  onTiming?(timing: RunTiming): Promise<void> | void;
  onBeforeStart(): Promise<void>;
  onStatusChanged(rows: string[], totalTime?: number): Promise<void>;
  onResultsReady(results: AccountScrapeResult[]): Promise<void>;
  onError(e: unknown, caller?: string): Promise<void>;
  failureScreenshotsHandler: (photos: ImageWithCaption[]) => Promise<unknown>;
}
export type Runner = (hooks: RunnerHooks) => Promise<void>;

export type RunTrigger = "manual" | "scheduled" | "startup";

export type RunStatus = {
  trigger: RunTrigger;
  startedAt: Date;
  endedAt: Date;
  failed: boolean;
  failedLogins?: Pick<AccountScrapeResult, "companyId" | "scrapeId">[];
};

export type RunHandle = {
  /** Whether this call started a run. When false, `finished` resolves to undefined. */
  started: boolean;
  error?: string;
  /** Settles when the run this handle started has finished. */
  finished: Promise<RunStatus | undefined>;
};
