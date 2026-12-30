import type { MoneymanConfig } from "../config.schema.js";
import { createLogger } from "../utils/logger.js";
import { scrapeLabel } from "../utils/scrapeLabel.js";
import { renderHTMLReport, type RunReport } from "./runReport.js";
import { truncateError } from "./truncateError.js";

const logger = createLogger("email-notifier");
const RESEND_API_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 10_000;
const MAX_EMAIL_ERROR_CHARS = 500;
const MAX_SCREENSHOT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DATA_URL_IMAGE_RE =
  /^data:(image\/(?:png|webp));base64,([A-Za-z0-9+/=]+)$/;

export type EmailNotificationConfig = NonNullable<
  MoneymanConfig["options"]["notifications"]["email"]
>;

export interface RunMetadataSummary {
  runId?: string;
  runUrl?: string;
}

export interface ResendEmailAttachment {
  filename: string;
  content: string;
  content_type?: string;
}

export interface ResendEmailPayload {
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: Array<ResendEmailAttachment>;
}

function screenshotAttachmentFilename(
  caption: string,
  index: number,
  ext: "png" | "webp",
): string {
  const slug = caption
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/Failure-screenshot$/i, "failure-screenshot")
    .slice(0, 80);
  return `${slug || "failure-screenshot"}-${index}.${ext}`;
}

function buildScreenshotAttachments(
  screenshots: RunReport["screenshots"],
): Array<ResendEmailAttachment> {
  const attachments: Array<ResendEmailAttachment> = [];
  let totalBytes = 0;

  for (const screenshot of screenshots) {
    const match = DATA_URL_IMAGE_RE.exec(screenshot.dataUrl);
    if (!match) continue;
    const [, contentType, content] = match;
    const ext = contentType === "image/webp" ? "webp" : "png";
    const byteSize = Math.max(
      screenshot.sizeBytes,
      Buffer.byteLength(content, "base64"),
    );
    if (totalBytes + byteSize > MAX_SCREENSHOT_ATTACHMENT_BYTES) continue;
    totalBytes += byteSize;
    attachments.push({
      filename: screenshotAttachmentFilename(
        screenshot.caption,
        attachments.length + 1,
        ext,
      ),
      content,
      content_type: contentType,
    });
  }

  return attachments;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function readRunMetadata(): RunMetadataSummary | undefined {
  const raw = process.env.MONEYMAN_RUN_METADATA;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { runId?: unknown; runUrl?: unknown };
    const runId =
      typeof parsed.runId === "string" && parsed.runId.trim()
        ? parsed.runId.trim()
        : undefined;
    const runUrl =
      typeof parsed.runUrl === "string" && parsed.runUrl.trim()
        ? parsed.runUrl.trim()
        : undefined;
    if (!runId && !runUrl) return undefined;
    return { runId, runUrl };
  } catch {
    return undefined;
  }
}

export function hasRunFailure(report: RunReport): boolean {
  if (report.failed) return true;
  if (report.errors.length > 0) return true;
  if (Object.values(report.storages).some((row) => row.state === "error")) {
    return true;
  }
  return (report.summary?.results ?? []).some(({ result }) => !result.success);
}

export function shouldSendEmailAlert(
  report: RunReport,
  emailConfig?: EmailNotificationConfig,
): emailConfig is EmailNotificationConfig {
  if (!emailConfig) return false;
  if (!emailConfig.onlyOnFailure) return true;
  return hasRunFailure(report);
}

function buildSubject(report: RunReport): string {
  const results = report.summary?.results ?? [];
  const failedResults = results.filter(({ result }) => !result.success);
  const failedStorages = Object.entries(report.storages)
    .filter(([, row]) => row.state === "error")
    .map(([name]) => name);

  if (failedResults.length > 0) {
    const labels = failedResults.map((r) => scrapeLabel(r));
    const preview =
      labels.length <= 3
        ? labels.join(", ")
        : `${labels.slice(0, 3).join(", ")} (+${labels.length - 3} more)`;
    return `[Moneyman] Scrape failed (${failedResults.length}/${results.length}): ${preview}`;
  }

  if (failedStorages.length > 0) {
    return `[Moneyman] Storage failed: ${failedStorages.join(", ")}`;
  }

  if (hasRunFailure(report)) {
    return "[Moneyman] Run failed";
  }

  const totalTxns = results.reduce(
    (sum, r) =>
      sum +
      (r.result.accounts?.reduce((aSum, a) => aSum + a.txns.length, 0) ?? 0),
    0,
  );
  return `[Moneyman] Scrape succeeded (${results.length} logins, ${totalTxns} txns)`;
}

export function buildRunEmailPayload(
  report: RunReport,
  emailConfig: EmailNotificationConfig,
  options?: { logs?: string; runMetadata?: RunMetadataSummary },
): ResendEmailPayload {
  const results = report.summary?.results ?? [];
  const failedResults = results.filter(({ result }) => !result.success);
  const succeededResults = results.filter(({ result }) => result.success);
  const storageEntries = Object.entries(report.storages);
  const durationSec =
    report.scrape.totalTimeSec ??
    (report.endedAt
      ? Math.max(
          0,
          (report.endedAt.getTime() - report.startedAt.getTime()) / 1000,
        )
      : undefined);

  const textLines: string[] = [];
  const htmlParts: string[] = [];

  const title = hasRunFailure(report)
    ? "Moneyman Run Failure Summary"
    : "Moneyman Run Summary";
  textLines.push(title);
  textLines.push(`Started: ${report.startedAt.toISOString()}`);
  if (durationSec !== undefined) {
    textLines.push(`Duration: ${durationSec.toFixed(1)}s`);
  }
  if (options?.runMetadata?.runId) {
    textLines.push(`Run ID: ${options.runMetadata.runId}`);
  }
  if (options?.runMetadata?.runUrl) {
    textLines.push(`Workflow run: ${options.runMetadata.runUrl}`);
  }

  htmlParts.push(`<h2>${escapeHtml(title)}</h2>`);
  const metaHtml: string[] = [
    `Started: <code>${escapeHtml(report.startedAt.toISOString())}</code>`,
  ];
  if (durationSec !== undefined) {
    metaHtml.push(`Duration: ${escapeHtml(durationSec.toFixed(1))}s`);
  }
  if (options?.runMetadata?.runId) {
    const idText = escapeHtml(options.runMetadata.runId);
    metaHtml.push(
      options.runMetadata.runUrl
        ? `Run: <a href="${escapeHtml(options.runMetadata.runUrl)}">${idText}</a>`
        : `Run ID: <code>${idText}</code>`,
    );
  }
  htmlParts.push(`<p>${metaHtml.join(" &middot; ")}</p>`);

  if (failedResults.length > 0) {
    textLines.push("", `Failed accounts (${failedResults.length}):`);
    const items: string[] = [];
    for (const scrape of failedResults) {
      const label = scrapeLabel(scrape);
      const errorType = scrape.result.errorType ?? "UNKNOWN_ERROR";
      const errorMessage = scrape.result.errorMessage
        ? truncateError(scrape.result.errorMessage, {
            maxChars: MAX_EMAIL_ERROR_CHARS,
            maxLines: 5,
          })
        : "";
      textLines.push(
        errorMessage
          ? `- [${label}] ${errorType}: ${errorMessage}`
          : `- [${label}] ${errorType}`,
      );
      items.push(
        errorMessage
          ? `<li><strong>${escapeHtml(label)}</strong> (${escapeHtml(errorType)}): <pre style="margin:4px 0;white-space:pre-wrap">${escapeHtml(errorMessage)}</pre></li>`
          : `<li><strong>${escapeHtml(label)}</strong> (${escapeHtml(errorType)})</li>`,
      );
    }
    htmlParts.push(
      `<h3>Failed accounts (${failedResults.length})</h3><ul>${items.join("")}</ul>`,
    );
  }

  if (succeededResults.length > 0) {
    textLines.push("", `Succeeded accounts (${succeededResults.length}):`);
    const items: string[] = [];
    for (const scrape of succeededResults) {
      const label = scrapeLabel(scrape);
      const accounts = scrape.result.accounts ?? [];
      const txnCount = accounts.reduce((sum, a) => sum + a.txns.length, 0);
      const summary = `${txnCount} txns across ${accounts.length} account${accounts.length === 1 ? "" : "s"}`;
      textLines.push(`- [${label}] ${summary}`);
      items.push(
        `<li><strong>${escapeHtml(label)}</strong>: ${escapeHtml(summary)}</li>`,
      );
    }
    htmlParts.push(
      `<h3>Succeeded accounts (${succeededResults.length})</h3><ul>${items.join("")}</ul>`,
    );
  }

  if (storageEntries.length > 0) {
    textLines.push("", "Storages:");
    const items: string[] = [];
    for (const [name, row] of storageEntries) {
      if (row.state === "error") {
        const msg = truncateError(row.message, {
          maxChars: MAX_EMAIL_ERROR_CHARS,
          maxLines: 5,
        });
        textLines.push(`- ${name}: FAILED — ${msg}`);
        items.push(
          `<li><strong>${escapeHtml(name)}</strong>: FAILED — ${escapeHtml(msg)}</li>`,
        );
      } else if (row.state === "done") {
        const line = `OK (${row.stats.added} added, ${row.stats.existing} existing)`;
        textLines.push(`- ${name}: ${line}`);
        items.push(
          `<li><strong>${escapeHtml(name)}</strong>: ${escapeHtml(line)}</li>`,
        );
      } else {
        textLines.push(`- ${name}: ${row.state}`);
        items.push(
          `<li><strong>${escapeHtml(name)}</strong>: ${escapeHtml(row.state)}</li>`,
        );
      }
    }
    htmlParts.push(`<h3>Storages</h3><ul>${items.join("")}</ul>`);
  }

  if (report.errors.length > 0) {
    textLines.push("", `Run errors (${report.errors.length}):`);
    const items: string[] = [];
    for (const err of report.errors) {
      const msg = truncateError(err.message, {
        maxChars: MAX_EMAIL_ERROR_CHARS,
        maxLines: 5,
      });
      textLines.push(`- ${err.caller}: ${msg}`);
      items.push(
        `<li><strong>${escapeHtml(err.caller)}</strong>: <pre style="margin:4px 0;white-space:pre-wrap">${escapeHtml(msg)}</pre></li>`,
      );
    }
    htmlParts.push(
      `<h3>Run errors (${report.errors.length})</h3><ul>${items.join("")}</ul>`,
    );
  }

  if (report.notices.length > 0) {
    textLines.push("", "Notices:");
    for (const notice of report.notices) {
      textLines.push(`- ${notice}`);
    }
    htmlParts.push(
      `<h3>Notices</h3><ul>${report.notices.map((n) => `<li>${escapeHtml(n)}</li>`).join("")}</ul>`,
    );
  }

  const attachments: Array<ResendEmailAttachment> = [];

  if (emailConfig.sendReportFile) {
    const htmlReport = renderHTMLReport(report, options?.logs);
    attachments.push({
      filename: "report.html",
      content: Buffer.from(htmlReport, "utf-8").toString("base64"),
    });
  }

  if (emailConfig.sendFailureScreenshots && report.screenshots.length > 0) {
    const screenshotAttachments = buildScreenshotAttachments(
      report.screenshots,
    );
    if (screenshotAttachments.length > 0) {
      attachments.push(...screenshotAttachments);
      textLines.push(
        "",
        `Failure screenshots (${screenshotAttachments.length}):`,
      );
      for (const item of screenshotAttachments) {
        textLines.push(`- ${item.filename}`);
      }
      htmlParts.push(
        `<h3>Failure screenshots (${screenshotAttachments.length})</h3><ul>${screenshotAttachments.map((item) => `<li>${escapeHtml(item.filename)}</li>`).join("")}</ul>`,
      );
    }
  }

  const payload: ResendEmailPayload = {
    from: emailConfig.from,
    to: [emailConfig.to],
    subject: buildSubject(report),
    text: textLines.join("\n"),
    html: htmlParts.join("\n"),
  };

  if (attachments.length > 0) {
    payload.attachments = attachments;
  }

  return payload;
}

export async function sendResendEmail(
  payload: ResendEmailPayload,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(RESEND_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `Resend API request failed with status ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
    );
  }
}

export async function sendRunEmailIfNeeded(
  report: RunReport,
  emailConfig?: EmailNotificationConfig,
  options?: { logs?: string; fetchImpl?: typeof fetch },
): Promise<boolean> {
  if (!shouldSendEmailAlert(report, emailConfig)) {
    return false;
  }

  try {
    const payload = buildRunEmailPayload(report, emailConfig, {
      logs: options?.logs,
      runMetadata: readRunMetadata(),
    });
    await sendResendEmail(payload, emailConfig.apiKey, options?.fetchImpl);
    logger("Sent run alert email");
    return true;
  } catch (error) {
    logger("Failed to send run alert email", error);
    return false;
  }
}

export async function sendFatalErrorEmail(
  message: string,
  emailConfig?: EmailNotificationConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!emailConfig) return false;

  try {
    const truncated = truncateError(message, {
      maxChars: MAX_EMAIL_ERROR_CHARS,
      maxLines: 10,
    });
    const meta = readRunMetadata();
    const textLines = ["Moneyman encountered a fatal process error.", ""];
    if (meta?.runId) textLines.push(`Run ID: ${meta.runId}`);
    if (meta?.runUrl) textLines.push(`Workflow run: ${meta.runUrl}`);
    textLines.push(truncated);

    await sendResendEmail(
      {
        from: emailConfig.from,
        to: [emailConfig.to],
        subject: "[Moneyman] Fatal process error",
        text: textLines.join("\n"),
        html: `<h2>Moneyman Fatal Process Error</h2>${
          meta?.runUrl
            ? `<p>Workflow run: <a href="${escapeHtml(meta.runUrl)}">${escapeHtml(meta.runId ?? meta.runUrl)}</a></p>`
            : ""
        }<pre style="white-space:pre-wrap">${escapeHtml(truncated)}</pre>`,
      },
      emailConfig.apiKey,
      fetchImpl,
    );
    logger("Sent fatal error email");
    return true;
  } catch (error) {
    logger("Failed to send fatal error email", error);
    return false;
  }
}
