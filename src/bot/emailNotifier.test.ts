import { CompanyTypes } from "israeli-bank-scrapers";
import { ScraperErrorTypes } from "israeli-bank-scrapers/lib/scrapers/errors.js";
import { createRunReport, type RunReport } from "./runReport.js";
import { createSaveStats } from "./saveStats.js";
import { transaction } from "../utils/tests.js";
import {
  buildRunEmailPayload,
  hasRunFailure,
  sendFatalErrorEmail,
  sendRunEmailIfNeeded,
  shouldSendEmailAlert,
  type EmailNotificationConfig,
} from "./emailNotifier.js";

const mockLogger = jest.fn();
const mockLogToPublicLog = jest.fn();

jest.mock("../utils/logger.js", () => ({
  createLogger:
    () =>
    (...args: unknown[]) =>
      mockLogger(...args),
  logToPublicLog: (...args: unknown[]) => mockLogToPublicLog(...args),
}));

const baseConfig: EmailNotificationConfig = {
  provider: "resend",
  apiKey: "re_secret_api_key_123",
  from: "Moneyman <onboarding@resend.dev>",
  to: "yossisynett@gmail.com",
  onlyOnFailure: true,
  sendReportFile: false,
  sendFailureScreenshots: true,
};

function makeReport(overrides: Partial<RunReport> = {}): RunReport {
  return {
    ...createRunReport(new Date("2026-12-28T10:00:00.000Z")),
    endedAt: new Date("2026-12-28T10:01:30.000Z"),
    ...overrides,
  };
}

describe("emailNotifier", () => {
  const originalMetadata = process.env.MONEYMAN_RUN_METADATA;

  beforeEach(() => {
    mockLogger.mockClear();
    mockLogToPublicLog.mockClear();
    delete process.env.MONEYMAN_RUN_METADATA;
  });

  afterEach(() => {
    if (originalMetadata === undefined) {
      delete process.env.MONEYMAN_RUN_METADATA;
    } else {
      process.env.MONEYMAN_RUN_METADATA = originalMetadata;
    }
    jest.restoreAllMocks();
  });

  describe("hasRunFailure and shouldSendEmailAlert", () => {
    it("returns false when email is not configured", () => {
      const failedReport = makeReport({ failed: true });
      expect(shouldSendEmailAlert(failedReport, undefined)).toBe(false);
    });

    it("skips sending on a clean successful run when onlyOnFailure is true", () => {
      const okReport = makeReport({
        summary: {
          results: [
            {
              companyId: CompanyTypes.hapoalim,
              scrapeId: "household-bank",
              scrapedAt: "2026-12-28T10:00:00.000Z",
              result: {
                success: true,
                accounts: [{ accountNumber: "123", txns: [transaction({})] }],
              },
            },
          ],
        },
        storages: {
          GoogleSheetsStorage: {
            state: "done",
            stats: createSaveStats("Google Sheets", "_moneyman", []),
            durationMs: 1200,
            steps: [],
          },
        },
      });

      expect(hasRunFailure(okReport)).toBe(false);
      expect(shouldSendEmailAlert(okReport, baseConfig)).toBe(false);
    });

    it("sends on a clean successful run when onlyOnFailure is false", () => {
      const okReport = makeReport();
      expect(
        shouldSendEmailAlert(okReport, { ...baseConfig, onlyOnFailure: false }),
      ).toBe(true);
    });

    it.each([
      ["report.failed flag", makeReport({ failed: true })],
      [
        "failed account result",
        makeReport({
          summary: {
            results: [
              {
                companyId: CompanyTypes.isracard,
                scrapedAt: "2026-12-28T10:00:00.000Z",
                result: {
                  success: false,
                  errorType: ScraperErrorTypes.General,
                  errorMessage: "Timeout",
                },
              },
            ],
          },
        }),
      ],
      [
        "storage error",
        makeReport({
          storages: {
            GoogleSheetsStorage: { state: "error", message: "503 unavailable" },
          },
        }),
      ],
      [
        "run error",
        makeReport({
          errors: [{ caller: "Setup", message: "Run setup failed" }],
        }),
      ],
    ])("triggers alert on %s", (_label, report) => {
      expect(hasRunFailure(report)).toBe(true);
      expect(shouldSendEmailAlert(report, baseConfig)).toBe(true);
    });
  });

  describe("buildRunEmailPayload", () => {
    it("summarizes failed and succeeded accounts without leaking transaction descriptions or attaching report.html by default", () => {
      const report = makeReport({
        failed: true,
        summary: {
          results: [
            {
              companyId: CompanyTypes.hapoalim,
              scrapeId: "household-bank",
              scrapedAt: "2026-12-28T10:00:00.000Z",
              result: {
                success: true,
                accounts: [
                  {
                    accountNumber: "123-456",
                    txns: [
                      transaction({
                        description: "SECRET MERCHANT SUPERMARKET",
                        chargedAmount: -420.5,
                      }),
                    ],
                  },
                ],
              },
            },
            {
              companyId: CompanyTypes.isracard,
              scrapeId: "main-card",
              scrapedAt: "2026-12-28T10:00:00.000Z",
              result: {
                success: false,
                errorType: ScraperErrorTypes.General,
                errorMessage:
                  "Login <blocked>\n    at scrape (/app/scraper.js:42:1)",
              },
            },
          ],
        },
        storages: {
          GoogleSheetsStorage: {
            state: "error",
            message: "Quota exceeded",
          },
        },
        errors: [{ caller: "Runner", message: "Partial failure" }],
      });

      const payload = buildRunEmailPayload(report, baseConfig, {
        runMetadata: {
          runId: "52206097146",
          runUrl: "https://github.com/ysgit/moneyman/actions/runs/52206097146",
        },
      });

      expect(payload.from).toBe(baseConfig.from);
      expect(payload.to).toEqual([baseConfig.to]);
      expect(payload.subject).toContain("isracard · main-card");
      expect(payload.subject).toContain("1/2");
      expect(payload.text).toContain("isracard · main-card");
      expect(payload.text).toContain("GENERAL_ERROR");
      expect(payload.text).toContain("Login <blocked>");
      expect(payload.text).not.toContain("at scrape (/app/scraper.js:42:1)");
      expect(payload.text).toContain("hapoalim · household-bank");
      expect(payload.text).toContain("GoogleSheetsStorage");
      expect(payload.text).toContain("Quota exceeded");
      expect(payload.text).toContain("52206097146");
      expect(payload.text).not.toContain("SECRET MERCHANT SUPERMARKET");
      expect(payload.html).toContain("Login &lt;blocked&gt;");
      expect(payload.html).not.toContain("SECRET MERCHANT SUPERMARKET");
      expect(payload.attachments).toBeUndefined();
    });

    it("attaches base64-encoded report.html when sendReportFile is true", () => {
      const report = makeReport({ failed: true });
      const payload = buildRunEmailPayload(
        report,
        { ...baseConfig, sendReportFile: true },
        { logs: "private scraper log line" },
      );

      expect(payload.attachments).toHaveLength(1);
      expect(payload.attachments![0].filename).toBe("report.html");
      const decoded = Buffer.from(
        payload.attachments![0].content,
        "base64",
      ).toString("utf-8");
      expect(decoded).toContain("<!doctype html>");
      expect(decoded).toContain("private scraper log line");
    });

    it("attaches failure screenshots without report.html when sendFailureScreenshots is true", () => {
      const pngBytes = Buffer.from("fake-png-bytes").toString("base64");
      const webpBytes = Buffer.from("fake-webp-bytes").toString("base64");
      const report = makeReport({
        failed: true,
        screenshots: [
          {
            caption: "[visaCal · cal-wife] Failure screenshot",
            dataUrl: `data:image/webp;base64,${webpBytes}`,
            sizeBytes: 15,
          },
          {
            caption: "[isracard · mine] Failure screenshot",
            dataUrl: `data:image/png;base64,${pngBytes}`,
            sizeBytes: 14,
          },
        ],
      });

      const payload = buildRunEmailPayload(report, baseConfig);

      expect(payload.attachments).toEqual([
        {
          filename: "visaCal-cal-wife-failure-screenshot-1.webp",
          content: webpBytes,
          content_type: "image/webp",
        },
        {
          filename: "isracard-mine-failure-screenshot-2.png",
          content: pngBytes,
          content_type: "image/png",
        },
      ]);
      expect(payload.text).toContain("Failure screenshots");
      expect(payload.text).toContain(
        "visaCal-cal-wife-failure-screenshot-1.webp",
      );
      expect(payload.html).toContain("Failure screenshots");
    });

    it("omits screenshot attachments when sendFailureScreenshots is false", () => {
      const report = makeReport({
        failed: true,
        screenshots: [
          {
            caption: "[visaCal · cal-wife] Failure screenshot",
            dataUrl: `data:image/png;base64,${Buffer.from("png").toString("base64")}`,
            sizeBytes: 3,
          },
        ],
      });

      const payload = buildRunEmailPayload(report, {
        ...baseConfig,
        sendFailureScreenshots: false,
      });

      expect(payload.attachments).toBeUndefined();
    });

    it("skips malformed screenshot data URLs and respects the total screenshot attachment size cap", () => {
      const small = Buffer.from("small").toString("base64");
      const report = makeReport({
        failed: true,
        screenshots: [
          {
            caption: "Invalid",
            dataUrl: "not-a-data-url",
            sizeBytes: 10,
          },
          {
            caption: "[visaCal · cal-wife] Failure screenshot",
            dataUrl: `data:image/png;base64,${small}`,
            sizeBytes: 5,
          },
          {
            caption: "[visaCal · huge] Failure screenshot",
            dataUrl: `data:image/png;base64,${small}`,
            sizeBytes: 11 * 1024 * 1024,
          },
        ],
      });

      const payload = buildRunEmailPayload(report, baseConfig);

      expect(payload.attachments).toEqual([
        {
          filename: "visaCal-cal-wife-failure-screenshot-1.png",
          content: small,
          content_type: "image/png",
        },
      ]);
    });
  });

  describe("sendRunEmailIfNeeded", () => {
    it("posts to Resend API on failure and never writes to public stdout", async () => {
      process.env.MONEYMAN_RUN_METADATA = JSON.stringify({
        runId: "52206097146",
        runUrl: "https://github.com/ysgit/moneyman/actions/runs/52206097146",
      });
      const consoleSpy = jest.spyOn(console, "log").mockImplementation();
      const fetchMock = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(new Response(JSON.stringify({ id: "email_1" })));

      const sent = await sendRunEmailIfNeeded(
        makeReport({ failed: true }),
        baseConfig,
        { fetchImpl: fetchMock },
      );

      expect(sent).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.resend.com/emails",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: `Bearer ${baseConfig.apiKey}`,
            "Content-Type": "application/json",
          }),
        }),
      );
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.to).toEqual([baseConfig.to]);
      expect(body.text).toContain("52206097146");
      expect(consoleSpy).not.toHaveBeenCalled();
      expect(mockLogToPublicLog).not.toHaveBeenCalled();
    });

    it("does not call fetch on a successful run when onlyOnFailure is true", async () => {
      const fetchMock = jest.fn<
        ReturnType<typeof fetch>,
        Parameters<typeof fetch>
      >();
      const sent = await sendRunEmailIfNeeded(makeReport(), baseConfig, {
        fetchImpl: fetchMock,
      });

      expect(sent).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("swallows Resend API errors, logs privately, and never leaks apiKey", async () => {
      const fetchMock = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(new Response("rate limited", { status: 429 }));

      const sent = await sendRunEmailIfNeeded(
        makeReport({ failed: true }),
        baseConfig,
        { fetchImpl: fetchMock },
      );

      expect(sent).toBe(false);
      expect(mockLogToPublicLog).not.toHaveBeenCalled();
      expect(mockLogger).toHaveBeenCalled();
      const loggedText = JSON.stringify(mockLogger.mock.calls);
      expect(loggedText).not.toContain(baseConfig.apiKey);
    });
  });

  describe("sendFatalErrorEmail", () => {
    it("sends a fatal process error alert when email is configured", async () => {
      const fetchMock = jest
        .fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>()
        .mockResolvedValue(new Response(JSON.stringify({ id: "email_2" })));

      const sent = await sendFatalErrorEmail(
        "Unhandled rejection: Boom\n    at index.js:10",
        baseConfig,
        fetchMock,
      );

      expect(sent).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
      expect(body.subject).toContain("Fatal");
      expect(body.text).toContain("Unhandled rejection: Boom");
    });

    it("no-ops when email is unconfigured", async () => {
      const fetchMock = jest.fn<
        ReturnType<typeof fetch>,
        Parameters<typeof fetch>
      >();
      await expect(
        sendFatalErrorEmail("Boom", undefined, fetchMock),
      ).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
