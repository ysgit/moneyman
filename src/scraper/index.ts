/// <reference lib="esnext.disposable" />
import { rm } from "node:fs/promises";
import { performance } from "perf_hooks";
import { getAccountTransactions } from "./scrape.js";
import { AccountConfig, AccountScrapeResult, ScraperConfig } from "../types.js";
import { createLogger } from "../utils/logger.js";
import { loggerContextStore } from "../utils/asyncContext.js";
import {
  createBrowser,
  createSecureBrowserContext,
  preparePage,
} from "./browser.js";
import { getFailureScreenShotPath } from "../utils/failureScreenshot.js";
import {
  ScraperOptions,
  type ScraperScrapingResult,
} from "israeli-bank-scrapers";
import { ScraperErrorTypes } from "israeli-bank-scrapers/lib/scrapers/errors.js";
import { parallelLimit } from "async";
import type { OtpRequest } from "./otp.js";
import type { DomainTracker } from "../security/domains.js";
import { aborted } from "node:util";
import { randomUUID } from "node:crypto";
import type { Browser } from "puppeteer";
import type { RunTiming, RunnerHooks } from "../types.js";
import { scrapeLabel } from "../utils/scrapeLabel.js";

const logger = createLogger("scraper");

const DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [25_000, 45_000] as const;
const DEFAULT_TRANSIENT_RETRY_JITTER_MS = 5_000;

const TRANSIENT_ERROR_PATTERNS = [
  /status code:\s*(?:400|429|502|503|504)\b/i,
  /navigation timeout\b/i,
  /waiting for selector\b/i,
  /\btimeout\b.*\bexceeded\b/i,
  /\bERR_(?:TIMED_OUT|CONNECTION_RESET|CONNECTION_CLOSED|EMPTY_RESPONSE|ABORTED|NETWORK_CHANGED)\b/i,
];

export function isTransientScrapeError(result: ScraperScrapingResult): boolean {
  if (result.success) return false;
  if (result.errorType === ScraperErrorTypes.Timeout) return true;
  if (result.errorType !== ScraperErrorTypes.Generic) return false;
  const message = result.errorMessage ?? "";
  return TRANSIENT_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function sleepWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function disposeBrowser(
  browser: Browser,
  onError?: (e: unknown, caller: string) => void | Promise<void>,
) {
  logger("closing browser");
  try {
    await browser[Symbol.asyncDispose]();
  } catch (error) {
    logger("failed to close browser", error);
    const completed = new AbortController();
    const warningDeadline = AbortSignal.any([
      AbortSignal.timeout(3_000),
      completed.signal,
    ]);
    try {
      await Promise.race([
        onError?.(error, "browser.close"),
        aborted(warningDeadline, browser).then(() => {
          throw warningDeadline.reason;
        }),
      ]);
    } catch (notificationError) {
      logger("failed to report browser close failure", notificationError);
    } finally {
      completed.abort();
    }
  }
}

export const scraperOptions: Partial<ScraperOptions> = {
  navigationRetryCount: 0,
  viewportSize: { width: 1920, height: 1080 },
  preparePage,
  optInFeatures: [
    "mizrahi:pendingIfHasGenericDescription",
    "mizrahi:pendingIfNoIdentifier",
    "mizrahi:pendingIfTodayTransaction",
    "isracard-amex:skipAdditionalTransactionInformation",
  ],
};

export async function scrapeAccounts(
  {
    accounts,
    startDate,
    futureMonthsToScrape,
    parallelScrapers,
    additionalTransactionInformation,
    includeRawTransaction,
  }: ScraperConfig,
  initDomainTracking: DomainTracker["initDomainTracking"],
  scrapeStatusChanged?: (
    status: Array<string>,
    totalTime?: number,
  ) => Promise<void>,
  onError?: (e: unknown, caller: string) => void | Promise<void>,
  runtime: {
    executablePath?: string;
    headless?: boolean;
    requestOtpCode?: OtpRequest;
    signal?: AbortSignal;
    onTiming?: RunnerHooks["onTiming"];
    retryDelaysMs?: readonly number[];
    retryJitterMs?: number;
  } = {},
) {
  const scrapedAt = new Date().toISOString();
  const start = performance.now();
  const retryDelaysMs =
    runtime.retryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  const retryJitterMs =
    runtime.retryJitterMs ?? DEFAULT_TRANSIENT_RETRY_JITTER_MS;

  logger(`scraping %d accounts`, accounts.length);
  logger(`start date %s`, startDate.toISOString());

  let futureMonths: number | undefined = undefined;
  if (!Number.isNaN(futureMonthsToScrape)) {
    logger(`months to scrap: %d`, futureMonthsToScrape);
    futureMonths = futureMonthsToScrape;
  }

  const status: Array<string> = [];

  logger("Creating a browser");
  runtime.signal?.throwIfAborted();
  const browser = await createBrowser(
    runtime.executablePath,
    runtime.signal,
    runtime.headless,
  );
  try {
    runtime.signal?.throwIfAborted();
    logger(`Browser created, starting to scrape ${accounts.length} accounts`);
    const results = await parallelLimit<AccountConfig, AccountScrapeResult[]>(
      accounts.map((account, i) => async () => {
        runtime.signal?.throwIfAborted();
        const { companyId } = account;
        const timing: RunTiming = {
          id: `scraper-${randomUUID()}`,
          kind: "scraper",
          name: scrapeLabel(account),
          companyId,
          scrapeId: account.scrapeId,
          startedAt: Date.now(),
        };
        const setStatusMessage = async (message: string, append = false) => {
          status[i] = append ? `${status[i]} ${message}` : message;
          return scrapeStatusChanged?.(status);
        };
        const runAttempt = async (
          attemptBrowser: Browser,
          screenshotPath: string,
        ) => {
          const browserContext = await createSecureBrowserContext(
            attemptBrowser,
            companyId,
            initDomainTracking,
          );
          try {
            return await scrapeAccount(
              account,
              {
                // Safe to remove when israeli-bank-scrapers upgrades to puppeteer 25+
                browserContext: browserContext as any,
                startDate,
                companyId,
                futureMonthsToScrape: futureMonths,
                storeFailureScreenShotPath: screenshotPath,
                additionalTransactionInformation,
                includeRawTransaction,
                ...scraperOptions,
              },
              scrapedAt,
              setStatusMessage,
              runtime.requestOtpCode,
            );
          } finally {
            try {
              await browserContext.close();
            } catch (closeError) {
              logger("failed to close browser context", closeError);
            }
          }
        };
        try {
          await runtime.onTiming?.({ ...timing });
          const result = await loggerContextStore.run(
            { prefix: `[#${i} ${companyId}]` },
            async () => {
              let screenshotPath = getFailureScreenShotPath(timing.name);
              let attemptResult = await runAttempt(browser, screenshotPath);

              for (
                let retryIndex = 0;
                retryIndex < retryDelaysMs.length &&
                isTransientScrapeError(attemptResult.result);
                retryIndex++
              ) {
                runtime.signal?.throwIfAborted();
                await rm(screenshotPath, { force: true }).catch(() => {});

                const jitter =
                  retryJitterMs > 0
                    ? Math.floor(Math.random() * retryJitterMs)
                    : 0;
                const delayMs = retryDelaysMs[retryIndex] + jitter;
                logger(
                  `transient failure (${attemptResult.result.errorType}), retrying (${retryIndex + 1}/${retryDelaysMs.length}) in ${(delayMs / 1000).toFixed(1)}s: ${attemptResult.result.errorMessage ?? ""}`,
                );
                await setStatusMessage(
                  `[${timing.name}] retrying (${retryIndex + 1}/${retryDelaysMs.length}) in ${Math.max(1, Math.round(delayMs / 1000))}s`,
                );
                await sleepWithSignal(delayMs, runtime.signal);
                runtime.signal?.throwIfAborted();

                const retryBrowser = await createBrowser(
                  runtime.executablePath,
                  runtime.signal,
                  runtime.headless,
                );
                try {
                  runtime.signal?.throwIfAborted();
                  screenshotPath = getFailureScreenShotPath(timing.name);
                  attemptResult = await runAttempt(
                    retryBrowser,
                    screenshotPath,
                  );
                } finally {
                  await disposeBrowser(retryBrowser, onError);
                }
              }

              return attemptResult;
            },
          );
          timing.failed = !result.result.success;
          return result;
        } catch (error) {
          timing.failed = true;
          throw error;
        } finally {
          timing.endedAt = Date.now();
          await runtime.onTiming?.({ ...timing });
        }
      }),
      Number(parallelScrapers),
    );
    const duration = (performance.now() - start) / 1000;
    logger(`scraping ended, total duration: ${duration.toFixed(1)}s`);
    await scrapeStatusChanged?.(status, duration);
    runtime.signal?.throwIfAborted();

    logger(getStats(results));
    return results;
  } finally {
    await disposeBrowser(browser, onError);
  }
}

function getStats(results: Array<AccountScrapeResult>) {
  let accounts = 0;
  let transactions = 0;

  for (let { result } of results) {
    if (result.success) {
      accounts += result.accounts?.length ?? 0;
      for (let account of result.accounts ?? []) {
        transactions += account.txns?.length;
      }
    }
  }

  return {
    accounts,
    transactions,
  };
}

async function scrapeAccount(
  account: AccountConfig,
  scraperOptions: ScraperOptions,
  scrapedAt: string,
  setStatusMessage: (message: string, append?: boolean) => Promise<void>,
  requestOtpCode?: OtpRequest,
) {
  logger(`scraping started`);

  const scraperStart = performance.now();
  const label = scrapeLabel(account);
  const result = await getAccountTransactions(
    account,
    scraperOptions,
    (_companyId, step) => setStatusMessage(`[${label}] ${step}`),
    requestOtpCode,
  );

  const duration = (performance.now() - scraperStart) / 1000;
  logger(`scraping ended, took ${duration.toFixed(1)}s`);
  await setStatusMessage(`, took ${duration.toFixed(1)}s`, true);

  return {
    scrapedAt,
    companyId: account.companyId,
    scrapeId: account.scrapeId,
    result,
  };
}
