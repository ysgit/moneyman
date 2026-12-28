import { GoogleSheetsStorage } from "./sheets.js";
import {
  GoogleSpreadsheet,
  GoogleSpreadsheetWorksheet,
} from "google-spreadsheet";
import { mock, mockClear } from "jest-mock-extended";
import { config, transactionRow } from "../../utils/tests.js";
import type { MoneymanConfig } from "../../config.js";
import { getSkippedCount } from "../saveStats.js";
import { sendError } from "../notifier.js";

jest.mock("../../config.js", () => ({ systemName: "moneyman" }));

// Create mocks at top level
const mockSheet = mock<GoogleSpreadsheetWorksheet>({
  headerValues: ["date", "amount", "description", "hash"],
});
const mockDoc = mock<GoogleSpreadsheet>({
  sheetsByTitle: { _moneyman: mockSheet },
});

// Mock the google-spreadsheet module
jest.mock("google-spreadsheet", () => ({
  GoogleSpreadsheet: jest.fn(() => mockDoc),
}));
jest.mock("google-auth-library");

// Mock other dependencies
jest.mock("../notifier.js", () => ({
  sendError: jest.fn(),
}));

jest.mock("../transactionTableRow.js", () => ({
  tableRow: jest.fn(
    jest.requireActual<typeof import("../transactionTableRow.js")>(
      "../transactionTableRow.js",
    ).tableRow,
  ),
}));

describe("GoogleSheetsStorage", () => {
  let storage: GoogleSheetsStorage;
  let mockConfig: MoneymanConfig;

  beforeEach(() => {
    mockConfig = config();
    mockConfig.storage.googleSheets = {
      serviceAccountPrivateKey: "test-key",
      serviceAccountEmail: "test@example.com",
      sheetId: "test-sheet-id",
      worksheetName: "_moneyman",
      balancesWorksheetName: "_balances",
      scrapeLogWorksheetName: "_scrape_log",
    };

    storage = new GoogleSheetsStorage(mockConfig);

    // Setup default mock implementations
    mockSheet.getCellsInRange.mockResolvedValue([[]]);
    mockSheet.addRows.mockResolvedValue([]);
    mockSheet.loadHeaderRow.mockResolvedValue(undefined);
    mockDoc.loadInfo.mockResolvedValue(undefined);
  });

  it.each(["moneyman", ""] as const)(
    "keeps %s hash semantics without counting existing transactions twice",
    async (hashType) => {
      mockConfig.options.scraping.transactionHashType = hashType;
      const txns = [
        transactionRow({ hash: "old", uniqueId: "old-id" }),
        transactionRow({ hash: "new-hash", uniqueId: "new-id" }),
        transactionRow({ hash: "both-hash", uniqueId: "both-id" }),
        transactionRow({ hash: "fresh", uniqueId: "fresh-id" }),
      ];
      mockSheet.getCellsInRange.mockResolvedValue([
        ["old", "new-id", "both-hash", "both-id"],
      ]);

      const stats = await storage.saveTransactions(txns, async () => {});
      const added = hashType === "moneyman" ? 1 : 2;
      expect(stats).toMatchObject({
        total: 4,
        added,
        existing: 4 - added,
        pending: 0,
        otherSkipped: 0,
      });
      expect(stats.added + getSkippedCount(stats)).toBe(stats.total);
      expect(mockSheet.addRows.mock.calls[0][0]).toHaveLength(added);
      expect(stats.highlightedTransactions?.Added).toEqual(
        hashType === "moneyman" ? [txns[3]] : [txns[1], txns[3]],
      );
    },
  );

  it("preserves the scrape date across delayed and repeated exports", async () => {
    jest.useFakeTimers();
    try {
      const scrapedAt = new Date(2026, 0, 30, 23, 59).toISOString();
      jest.setSystemTime(new Date(2026, 0, 31, 0, 1));
      mockDoc.loadInfo.mockImplementationOnce(async () => {
        jest.setSystemTime(new Date(2026, 1, 1, 0, 1));
      });
      const txns = [
        transactionRow({ scrapedAt }),
        transactionRow({ hash: "hash-2", uniqueId: "unique-2", scrapedAt }),
      ];

      await storage.saveTransactions(txns, async () => {});
      expect(mockSheet.addRows.mock.calls[0][0]).toEqual(
        txns.map(() => expect.objectContaining({ "scraped at": "2026-01-30" })),
      );

      await storage.saveTransactions(txns, async () => {});
      expect(mockSheet.addRows.mock.calls[1][0]).toEqual(
        txns.map(() => expect.objectContaining({ "scraped at": "2026-01-30" })),
      );
    } finally {
      jest.useRealTimers();
    }
  });

  afterEach(() => {
    jest.clearAllMocks();
    mockClear(mockDoc);
    mockClear(mockSheet);
  });

  describe("error handling for Google API operations", () => {
    it("should throw error when doc.loadInfo fails", async () => {
      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockDoc.loadInfo.mockRejectedValue(new Error(errorMessage));

      await expect(
        storage.saveTransactions([transactionRow({})], async () => {}),
      ).rejects.toThrow(errorMessage);
      expect(mockDoc.loadInfo).toHaveBeenCalledTimes(1);
      expect(mockSheet.addRows).not.toHaveBeenCalled();
    });

    it("should throw error when sheet.addRows fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);
      mockSheet.loadHeaderRow.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.addRows.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      // The function should not throw but handle error internally
      const result = await storage.saveTransactions([mockTxn], async () => {});

      expect(mockSheet.addRows).toHaveBeenCalledTimes(1);
      // Check that getCellsInRange was called again to reload hashes after error
      expect(mockSheet.getCellsInRange).toHaveBeenCalledTimes(2);
      expect(result.otherSkipped).toBe(1);
      expect(result.added).toBe(0);
    });

    it("should throw error when sheet.loadHeaderRow fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.loadHeaderRow.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      await expect(
        storage.saveTransactions([mockTxn], async () => {}),
      ).rejects.toThrow(errorMessage);

      expect(mockSheet.loadHeaderRow).toHaveBeenCalledTimes(1);
    });

    it("should throw error when sheet.getCellsInRange fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);
      mockSheet.loadHeaderRow.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.getCellsInRange.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      await expect(
        storage.saveTransactions([mockTxn], async () => {}),
      ).rejects.toThrow(errorMessage);

      expect(mockSheet.getCellsInRange).toHaveBeenCalledTimes(1);
    });
  });

  describe("balance snapshots", () => {
    const sampleBalance = {
      scrapedAt: "2026-11-30T10:00:00.000Z",
      companyId: "mizrahi",
      account: "572-332818",
      balance: 62251,
      currency: "ILS",
    };

    function setSheetsByTitle(
      sheets: Record<string, GoogleSpreadsheetWorksheet>,
    ) {
      Object.defineProperty(mockDoc, "sheetsByTitle", {
        value: sheets,
        configurable: true,
        writable: true,
      });
    }

    afterEach(() => {
      setSheetsByTitle({ _moneyman: mockSheet });
    });

    it("opts into quiet-day account balance saves", () => {
      expect(storage.supportsAccountBalances).toBe(true);
    });

    it("appends balance rows to existing _balances sheet even when txns is empty", async () => {
      const mockBalancesSheet = mock<GoogleSpreadsheetWorksheet>();
      mockBalancesSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({
        _moneyman: mockSheet,
        _balances: mockBalancesSheet,
      });

      const stats = await storage.saveTransactions([], async () => {}, {
        accountBalances: [sampleBalance],
      });

      expect(mockDoc.addSheet).not.toHaveBeenCalled();
      expect(mockSheet.loadHeaderRow).not.toHaveBeenCalled();
      expect(mockSheet.getCellsInRange).not.toHaveBeenCalled();
      expect(mockSheet.addRows).not.toHaveBeenCalled();
      expect(mockBalancesSheet.addRows).toHaveBeenCalledWith([
        {
          scraped_at: "2026-11-30T10:00:00.000Z",
          account: "572-332818",
          company_id: "mizrahi",
          balance: 62251,
          currency: "ILS",
        },
      ]);
      expect(stats).toMatchObject({
        total: 0,
        added: 0,
        existing: 0,
        pending: 0,
        otherSkipped: 0,
      });
    });

    it("creates _balances sheet with headers when missing and appends the balance row", async () => {
      const mockCreatedSheet = mock<GoogleSpreadsheetWorksheet>();
      mockCreatedSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({ _moneyman: mockSheet });
      mockDoc.addSheet.mockResolvedValue(mockCreatedSheet);

      await storage.saveTransactions([], async () => {}, {
        accountBalances: [sampleBalance],
      });

      expect(mockDoc.addSheet).toHaveBeenCalledWith({
        title: "_balances",
        headerValues: [
          "scraped_at",
          "account",
          "company_id",
          "balance",
          "currency",
        ],
      });
      expect(mockCreatedSheet.addRows).toHaveBeenCalledWith([
        {
          scraped_at: "2026-11-30T10:00:00.000Z",
          account: "572-332818",
          company_id: "mizrahi",
          balance: 62251,
          currency: "ILS",
        },
      ]);
    });

    it("uses configured balancesWorksheetName when provided", async () => {
      const mockCustomSheet = mock<GoogleSpreadsheetWorksheet>();
      mockCustomSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({ _moneyman: mockSheet });
      mockDoc.addSheet.mockResolvedValue(mockCustomSheet);

      mockConfig.storage.googleSheets = {
        ...mockConfig.storage.googleSheets!,
        balancesWorksheetName: "account_balances",
      };
      const customStorage = new GoogleSheetsStorage(mockConfig);

      await customStorage.saveTransactions([], async () => {}, {
        accountBalances: [sampleBalance],
      });

      expect(mockDoc.addSheet).toHaveBeenCalledWith({
        title: "account_balances",
        headerValues: [
          "scraped_at",
          "account",
          "company_id",
          "balance",
          "currency",
        ],
      });
      expect(mockCustomSheet.addRows).toHaveBeenCalledWith([
        {
          scraped_at: "2026-11-30T10:00:00.000Z",
          account: "572-332818",
          company_id: "mizrahi",
          balance: 62251,
          currency: "ILS",
        },
      ]);
    });

    it("leaves transaction-only behavior unchanged when accountBalances is empty or omitted", async () => {
      setSheetsByTitle({ _moneyman: mockSheet });
      const tx = transactionRow({ hash: "tx-1", uniqueId: "uid-1" });

      await storage.saveTransactions([tx], async () => {});
      await storage.saveTransactions(
        [transactionRow({ hash: "tx-2", uniqueId: "uid-2" })],
        async () => {},
        { accountBalances: [] },
      );

      expect(mockDoc.addSheet).not.toHaveBeenCalled();
      expect(mockSheet.addRows).toHaveBeenCalledTimes(2);
    });

    it("reports balance-write errors without corrupting transaction stats", async () => {
      const mockBalancesSheet = mock<GoogleSpreadsheetWorksheet>();
      mockBalancesSheet.addRows.mockRejectedValue(new Error("Quota exceeded"));
      setSheetsByTitle({
        _moneyman: mockSheet,
        _balances: mockBalancesSheet,
      });
      const tx = transactionRow({ hash: "tx-1", uniqueId: "uid-1" });

      const stats = await storage.saveTransactions([tx], async () => {}, {
        accountBalances: [sampleBalance],
      });

      expect(stats).toMatchObject({
        total: 1,
        added: 1,
        existing: 0,
        pending: 0,
        otherSkipped: 0,
      });
      expect(sendError).toHaveBeenCalledWith(
        expect.any(Error),
        "GoogleSheetsStorage::saveAccountBalances",
      );
    });
  });

  describe("scrape log", () => {
    const sampleResults = [
      {
        scrapedAt: "2026-12-28T10:00:00.000Z",
        runId: "52206097146",
        companyId: "hapoalim",
        scrapeId: "household-bank",
        success: true,
        accountCount: 1,
        txnCount: 7,
        durationSec: 12.4,
      },
      {
        scrapedAt: "2026-12-28T10:00:00.000Z",
        runId: "52206097146",
        companyId: "isracard",
        success: false,
        errorType: "GENERAL_ERROR",
        errorMessage: "Login failed\n    at scrape (/app/index.js:10:5)",
        accountCount: 0,
        txnCount: 0,
        durationSec: 3.5,
      },
    ];

    function setSheetsByTitle(
      sheets: Record<string, GoogleSpreadsheetWorksheet>,
    ) {
      Object.defineProperty(mockDoc, "sheetsByTitle", {
        value: sheets,
        configurable: true,
        writable: true,
      });
    }

    afterEach(() => {
      setSheetsByTitle({ _moneyman: mockSheet });
    });

    it("opts into scrape log saves even when transactions and balances are empty", () => {
      expect(storage.supportsScrapeLog).toBe(true);
    });

    it("appends scrape log rows to existing _scrape_log sheet when txns is empty", async () => {
      const mockLogSheet = mock<GoogleSpreadsheetWorksheet>();
      mockLogSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({
        _moneyman: mockSheet,
        _scrape_log: mockLogSheet,
      });

      const stats = await storage.saveTransactions([], async () => {}, {
        accountResults: sampleResults,
      });

      expect(mockDoc.addSheet).not.toHaveBeenCalled();
      expect(mockSheet.addRows).not.toHaveBeenCalled();
      expect(mockLogSheet.addRows).toHaveBeenCalledWith([
        {
          scraped_at: "2026-12-28T10:00:00.000Z",
          run_id: "52206097146",
          account_alias: "household-bank",
          company_id: "hapoalim",
          status: "ok",
          error_type: "",
          error_message: "",
          tx_count: 7,
          duration_sec: 12.4,
        },
        {
          scraped_at: "2026-12-28T10:00:00.000Z",
          run_id: "52206097146",
          account_alias: "isracard",
          company_id: "isracard",
          status: "failed",
          error_type: "GENERAL_ERROR",
          error_message: "Login failed",
          tx_count: 0,
          duration_sec: 3.5,
        },
      ]);
      expect(stats).toMatchObject({ total: 0, added: 0 });
    });

    it("creates _scrape_log sheet with headers when missing and appends rows", async () => {
      const mockCreatedSheet = mock<GoogleSpreadsheetWorksheet>();
      mockCreatedSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({ _moneyman: mockSheet });
      mockDoc.addSheet.mockResolvedValue(mockCreatedSheet);

      await storage.saveTransactions([], async () => {}, {
        accountResults: [sampleResults[0]],
      });

      expect(mockDoc.addSheet).toHaveBeenCalledWith({
        title: "_scrape_log",
        headerValues: [
          "scraped_at",
          "run_id",
          "account_alias",
          "company_id",
          "status",
          "error_type",
          "error_message",
          "tx_count",
          "duration_sec",
        ],
      });
      expect(mockCreatedSheet.addRows).toHaveBeenCalledTimes(1);
    });

    it("uses configured scrapeLogWorksheetName when provided", async () => {
      const mockCustomSheet = mock<GoogleSpreadsheetWorksheet>();
      mockCustomSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({ _moneyman: mockSheet });
      mockDoc.addSheet.mockResolvedValue(mockCustomSheet);

      mockConfig.storage.googleSheets = {
        ...mockConfig.storage.googleSheets!,
        scrapeLogWorksheetName: "scrape_health",
      };
      const customStorage = new GoogleSheetsStorage(mockConfig);

      await customStorage.saveTransactions([], async () => {}, {
        accountResults: [sampleResults[0]],
      });

      expect(mockDoc.addSheet).toHaveBeenCalledWith(
        expect.objectContaining({ title: "scrape_health" }),
      );
      expect(mockCustomSheet.addRows).toHaveBeenCalledTimes(1);
    });

    it("truncates oversized error messages in _scrape_log", async () => {
      const mockLogSheet = mock<GoogleSpreadsheetWorksheet>();
      mockLogSheet.addRows.mockResolvedValue([]);
      setSheetsByTitle({
        _moneyman: mockSheet,
        _scrape_log: mockLogSheet,
      });

      await storage.saveTransactions([], async () => {}, {
        accountResults: [
          {
            scrapedAt: "2026-12-28T10:00:00.000Z",
            runId: "r1",
            companyId: "max",
            success: false,
            errorType: "GENERAL_ERROR",
            errorMessage: "x".repeat(2500),
            txnCount: 0,
          },
        ],
      });

      const appendedRow = mockLogSheet.addRows.mock.calls[0][0][0] as {
        error_message: string;
      };
      expect(appendedRow.error_message.length).toBeLessThanOrEqual(1000);
      expect(appendedRow.error_message.endsWith("…")).toBe(true);
    });

    it("reports scrape-log write errors without corrupting transaction stats", async () => {
      const mockLogSheet = mock<GoogleSpreadsheetWorksheet>();
      mockLogSheet.addRows.mockRejectedValue(new Error("Quota exceeded"));
      setSheetsByTitle({
        _moneyman: mockSheet,
        _scrape_log: mockLogSheet,
      });
      const tx = transactionRow({ hash: "tx-1", uniqueId: "uid-1" });

      const stats = await storage.saveTransactions([tx], async () => {}, {
        accountResults: [sampleResults[0]],
      });

      expect(stats).toMatchObject({
        total: 1,
        added: 1,
        existing: 0,
        pending: 0,
        otherSkipped: 0,
      });
      expect(sendError).toHaveBeenCalledWith(
        expect.any(Error),
        "GoogleSheetsStorage::saveScrapeLog",
      );
    });
  });

  describe("canSave", () => {
    it("should return false when GOOGLE_SHEET_ID is missing", () => {
      const newStorage = new GoogleSheetsStorage(config());
      expect(newStorage.canSave()).toBe(false);
    });
  });
});
