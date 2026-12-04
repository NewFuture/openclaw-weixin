import { readResponseWithLimit } from "openclaw/plugin-sdk/media-runtime";
import { fetchWithSsrFGuard, SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { logger } from "../util/logger.js";
import { redactError } from "../util/redact.js";

export const WEIXIN_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const MEDIA_DOWNLOAD_TIMEOUT_MS = 60_000;

export class MediaDownloadError extends Error {}

async function readGuardedMedia(
  url: string,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
): Promise<{ buffer: Buffer; contentType: string | null }> {
  const tooLarge = () => new MediaDownloadError(`${label} download exceeds size limit (${maxBytes} bytes)`);
  const { response, release } = await fetchWithSsrFGuard({ url, signal, capture: false });
  try {
    // Older hosts can finish DNS resolution after the caller's deadline.
    signal.throwIfAborted();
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
}

export async function downloadRemoteMedia(
  url: string,
  maxBytes: number,
  label: string,
): Promise<{ buffer: Buffer; contentType: string | null }> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<never>();
  const timeoutError = new MediaDownloadError(`${label} download timed out`);
  const timeout = setTimeout(() => {
    controller.abort(timeoutError);
    deadline.reject(timeoutError);
  }, MEDIA_DOWNLOAD_TIMEOUT_MS);
  try {
    return await Promise.race([readGuardedMedia(url, maxBytes, label, controller.signal), deadline.promise]);
  } catch (error) {
    const failure =
      error instanceof MediaDownloadError
        ? error
        : controller.signal.aborted
          ? timeoutError
          : new MediaDownloadError(
              `${label} download ${error instanceof SsrFBlockedError ? "blocked" : `failed: ${redactError(error)}`}`,
            );
    logger.warn(failure.message);
    throw failure;
  } finally {
    clearTimeout(timeout);
  }
}
