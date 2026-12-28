import { createWriteStream } from 'node:fs';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  ErrorCode,
  LiveUpdateError,
  isTimeoutError,
  toRequestError,
} from './errors';

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const RETRY_DELAYS_MS = [1000, 3000];

/**
 * Whether the hostname refers to the local machine. Plain HTTP is
 * allowed for these hosts so that development against a local server
 * keeps working.
 */
export function isLocalhost(hostname: string): boolean {
  return LOCALHOST_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost');
}

/**
 * Enforce HTTPS-only downloads. Plain HTTP is allowed for localhost
 * only, so that development against a local server keeps working.
 */
export function assertSecureUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new LiveUpdateError('url must be provided.');
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (parsed.protocol === 'http:' && isLocalhost(parsed.hostname)) {
    return parsed;
  }
  throw new LiveUpdateError(
    'Bundles must be downloaded via HTTPS. Plain HTTP is only allowed for localhost.',
  );
}

export interface DownloadFileOptions {
  destinationPath: string;
  httpTimeout: number;
  onProgress?: (downloadedBytes: number, totalBytes: number) => void;
  url: string;
  userAgent: string;
}

export interface DownloadFileResult {
  /**
   * Value of the `X-Checksum` response header, if present.
   */
  checksum?: string;
  /**
   * Value of the `X-Signature` response header, if present.
   */
  signature?: string;
}

/**
 * Download a file to disk, reporting progress and returning the
 * verification headers of the response.
 */
export async function downloadFile(
  options: DownloadFileOptions,
): Promise<DownloadFileResult> {
  const responseHeaders = await downloadFileWithHeaders(options, {
    requestHeaders: { 'User-Agent': options.userAgent },
  });
  return {
    checksum: responseHeaders.get('x-checksum') ?? undefined,
    signature: responseHeaders.get('x-signature') ?? undefined,
  };
}

/**
 * Download a file to disk without compression, so that the response
 * carries the total size for the progress. No response header is read.
 */
export async function downloadFileWithoutCompression(
  options: DownloadFileOptions,
): Promise<void> {
  await downloadFileWithHeaders(options, {
    requestHeaders: {
      'Accept-Encoding': 'identity',
      'User-Agent': options.userAgent,
    },
  });
}

async function downloadFileWithHeaders(
  options: DownloadFileOptions,
  { requestHeaders }: { requestHeaders: Record<string, string> },
): Promise<Headers> {
  assertSecureUrl(options.url);
  let response: Response;
  try {
    response = await retryDownload(() =>
      downloadFileOnce(options, { requestHeaders }),
    );
  } catch (error) {
    throw toRequestError(error);
  }
  if (!response.ok || !response.body) {
    throw new LiveUpdateError(
      'Bundle could not be downloaded.',
      ErrorCode.RequestFailed,
    );
  }
  return response.headers;
}

/**
 * Starts the download again from zero when it failed for a reason that
 * can pass: a lost connection or a server error.
 */
async function retryDownload(
  download: () => Promise<Response>,
): Promise<Response> {
  for (const delayMs of RETRY_DELAYS_MS) {
    try {
      const response = await download();
      if (response.status < 500) {
        return response;
      }
    } catch (error) {
      if (isTimeoutError(error) || isDiskFull(error)) {
        throw error;
      }
    }
    await sleep(delayMs);
  }
  return download();
}

function isDiskFull(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOSPC';
}

/**
 * Writes the file only for a successful response.
 *
 * `httpTimeout` is an idle timeout: it limits the wait for the
 * response headers and for every body chunk, not the total transfer.
 */
async function downloadFileOnce(
  options: DownloadFileOptions,
  { requestHeaders }: { requestHeaders: Record<string, string> },
): Promise<Response> {
  const controller = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () =>
        controller.abort(
          new DOMException('Request timed out.', 'TimeoutError'),
        ),
      options.httpTimeout,
    );
  };
  resetIdleTimer();
  try {
    const response = await fetch(options.url, {
      headers: requestHeaders,
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return response;
    }
    const totalBytes = Number(response.headers.get('content-length')) || 0;
    let downloadedBytes = 0;
    const progress = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        downloadedBytes += chunk.length;
        options.onProgress?.(downloadedBytes, totalBytes);
        callback();
      },
    });
    // Consume the body once, teeing progress accounting off the file write.
    const reader = response.body.getReader();
    const fileStream = createWriteStream(options.destinationPath);
    await pipeline(async function* () {
      for (;;) {
        resetIdleTimer();
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const chunk = Buffer.from(value);
        await new Promise<void>((resolve, reject) =>
          progress.write(chunk, error => (error ? reject(error) : resolve())),
        );
        yield chunk;
      }
    }, fileStream);
    return response;
  } finally {
    clearTimeout(idleTimer);
  }
}
