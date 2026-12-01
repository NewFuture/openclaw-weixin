import { readResponseWithLimit } from "openclaw/plugin-sdk/media-runtime";
import { fetchWithSsrFGuard, SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { logger } from "../util/logger.js";
import { redactError } from "../util/redact.js";

export const WEIXIN_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;

class MediaDownloadError extends Error {}

export async function downloadRemoteMedia(
  url: string,
  maxBytes: number,
  label: string,
): Promise<{ buffer: Buffer; contentType: string | null }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MEDIA_DOWNLOAD_TIMEOUT_MS);
  const tooLarge = () => new MediaDownloadError(`${label} download exceeds size limit (${maxBytes} bytes)`);
  try {
    const { response, release } = await fetchWithSsrFGuard({ url, signal: controller.signal, capture: false });
    try {
      if (!response.ok) throw new MediaDownloadError(`${label} download failed: status=${response.status}`);
      if (Number(response.headers.get("content-length")) > maxBytes) throw tooLarge();
      const buffer = await readResponseWithLimit(response, maxBytes, {
        onOverflow: tooLarge,
        chunkTimeoutMs: MEDIA_DOWNLOAD_TIMEOUT_MS,
      });
      return { buffer, contentType: response.headers.get("content-type") };
    } finally {
      if (!response.bodyUsed) {
        try {
          await response.body?.cancel();
        } catch (error) {
          logger.debug(`${label} download: failed to discard response body: ${redactError(error)}`);
        }
      }
      await release();
    }
  } catch (error) {
    const failure =
      error instanceof MediaDownloadError
        ? error
        : new MediaDownloadError(
            `${label} download ${controller.signal.aborted ? "timed out" : error instanceof SsrFBlockedError ? "blocked" : `failed: ${redactError(error)}`}`,
          );
    logger.warn(failure.message);
    throw failure;
  } finally {
    clearTimeout(timeout);
  }
}
