import path from "node:path";
import type { WeixinApiOptions } from "../api/api.js";
import { uploadFileAttachmentToWeixin, uploadFileToWeixin, uploadVideoToWeixin } from "../cdn/upload.js";
import { getMimeFromFilename } from "../media/mime.js";
import { logger } from "../util/logger.js";
import { redactToken } from "../util/redact.js";
import { sendFileMessageWeixin, sendImageMessageWeixin, sendVideoMessageWeixin } from "./send.js";

/**
 * Upload a local file and send it as a weixin message, routing by MIME type:
 *   video/*  → uploadVideoToWeixin        + sendVideoMessageWeixin
 *   image/*  → uploadFileToWeixin         + sendImageMessageWeixin
 *   else     → uploadFileAttachmentToWeixin + sendFileMessageWeixin
 *
 * Used by both the auto-reply deliver path (monitor.ts) and the outbound
 * sendMedia path (channel.ts) so they stay in sync.
 */
export async function sendWeixinMediaFile(params: {
  filePath: string;
  to: string;
  text: string;
  opts: WeixinApiOptions & { contextToken?: string; runId?: string };
  cdnBaseUrl: string;
  resolveContextToken?: () => string | undefined;
}): Promise<{ messageId: string }> {
  const { filePath, to, text, opts, cdnBaseUrl, resolveContextToken } = params;
  const mime = getMimeFromFilename(filePath);
  const uploadOpts: WeixinApiOptions = { baseUrl: opts.baseUrl, token: opts.token };
  const resolveSendOpts = (): WeixinApiOptions & { contextToken?: string; runId?: string } => {
    if (!resolveContextToken) return opts;
    const contextToken = resolveContextToken();
    if (!contextToken) {
      logger.error("[weixin] sendWeixinMediaFile: contextToken missing after upload");
      throw new Error("weixin: contextToken missing; ask the recipient to message the bot before sending media");
    }
    return { ...opts, contextToken };
  };

  if (mime.startsWith("video/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading video to=${redactToken(to)}`);
    const uploaded = await uploadVideoToWeixin({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: video upload done filekey=${redactToken(uploaded.filekey)} size=${uploaded.fileSize}`,
    );
    return sendVideoMessageWeixin({ to, text, uploaded, opts: resolveSendOpts() });
  }

  if (mime.startsWith("image/")) {
    logger.info(`[weixin] sendWeixinMediaFile: uploading image to=${redactToken(to)}`);
    const uploaded = await uploadFileToWeixin({
      filePath,
      toUserId: to,
      opts: uploadOpts,
      cdnBaseUrl,
    });
    logger.info(
      `[weixin] sendWeixinMediaFile: image upload done filekey=${redactToken(uploaded.filekey)} size=${uploaded.fileSize}`,
    );
    return sendImageMessageWeixin({ to, text, uploaded, opts: resolveSendOpts() });
  }

  // File attachment: pdf, doc, zip, etc.
  const fileName = path.basename(filePath);
  logger.info(`[weixin] sendWeixinMediaFile: uploading file attachment to=${redactToken(to)}`);
  const uploaded = await uploadFileAttachmentToWeixin({
    filePath,
    fileName,
    toUserId: to,
    opts: uploadOpts,
    cdnBaseUrl,
  });
  logger.info(
    `[weixin] sendWeixinMediaFile: file upload done filekey=${redactToken(uploaded.filekey)} size=${uploaded.fileSize}`,
  );
  return sendFileMessageWeixin({ to, text, fileName, uploaded, opts: resolveSendOpts() });
}
