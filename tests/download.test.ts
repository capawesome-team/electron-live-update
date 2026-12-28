import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertSecureUrl,
  downloadFile,
  downloadFileWithoutCompression,
} from '../src/engine/download';
import { ErrorCode } from '../src/engine/errors';

import {
  MockServer,
  createTemporaryDirectory,
  removeDirectory,
} from './helpers';

const USER_AGENT = 'capawesome-electron-live-update/0.0.1 (electron)';

describe('assertSecureUrl', () => {
  it('allows https URLs', () => {
    expect(() =>
      assertSecureUrl('https://example.com/bundle.zip'),
    ).not.toThrow();
  });

  it('allows http URLs for localhost', () => {
    expect(() =>
      assertSecureUrl('http://localhost:3000/bundle.zip'),
    ).not.toThrow();
    expect(() =>
      assertSecureUrl('http://127.0.0.1:3000/bundle.zip'),
    ).not.toThrow();
    expect(() =>
      assertSecureUrl('http://api.localhost/bundle.zip'),
    ).not.toThrow();
  });

  it('rejects http URLs for remote hosts', () => {
    expect(() => assertSecureUrl('http://example.com/bundle.zip')).toThrowError(
      'Bundles must be downloaded via HTTPS.',
    );
  });

  it('rejects other protocols', () => {
    expect(() => assertSecureUrl('file:///etc/passwd')).toThrowError(
      'Bundles must be downloaded via HTTPS.',
    );
    expect(() => assertSecureUrl('ftp://example.com/bundle.zip')).toThrowError(
      'Bundles must be downloaded via HTTPS.',
    );
  });

  it('rejects invalid URLs', () => {
    expect(() => assertSecureUrl('not a url')).toThrowError(
      'url must be provided.',
    );
  });
});

describe('downloadFile', () => {
  let server: MockServer;
  let workingDirectory: string;

  beforeEach(async () => {
    server = new MockServer();
    await server.start();
    workingDirectory = await createTemporaryDirectory();
  });

  afterEach(async () => {
    await server.stop();
    await removeDirectory(workingDirectory);
  });

  it('downloads a file and reports progress', async () => {
    const payload = Buffer.alloc(64 * 1024, 7);
    server.route('/bundle.zip', { body: payload });
    const destinationPath = join(workingDirectory, 'bundle.zip');
    const progressEvents: { downloadedBytes: number; totalBytes: number }[] =
      [];
    await downloadFile({
      destinationPath,
      httpTimeout: 5000,
      onProgress: (downloadedBytes, totalBytes) =>
        progressEvents.push({ downloadedBytes, totalBytes }),
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    expect((await readFile(destinationPath)).equals(payload)).toBe(true);
    expect(progressEvents.length).toBeGreaterThan(0);
    const lastEvent = progressEvents[progressEvents.length - 1];
    expect(lastEvent?.downloadedBytes).toBe(payload.length);
    expect(lastEvent?.totalBytes).toBe(payload.length);
  });

  it('returns the X-Checksum and X-Signature response headers', async () => {
    server.route('/bundle.zip', {
      body: 'data',
      headers: { 'X-Checksum': 'abc123', 'X-Signature': 'ZmFrZQ==' },
    });
    const result = await downloadFile({
      destinationPath: join(workingDirectory, 'bundle.zip'),
      httpTimeout: 5000,
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    expect(result.checksum).toBe('abc123');
    expect(result.signature).toBe('ZmFrZQ==');
  });

  it('preserves present-but-empty verification headers as empty strings', async () => {
    server.route('/bundle.zip', {
      body: 'data',
      headers: { 'X-Checksum': '', 'X-Signature': '' },
    });
    const result = await downloadFile({
      destinationPath: join(workingDirectory, 'bundle.zip'),
      httpTimeout: 5000,
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    // An empty header must not be collapsed to undefined: a present-but-
    // empty value flows into verification and rejects there.
    expect(result.checksum).toBe('');
    expect(result.signature).toBe('');
  });

  it('fails with REQUEST_FAILED on a non-2xx response', async () => {
    server.route('/bundle.zip', { body: 'gone', status: 404 });
    await expect(
      downloadFile({
        destinationPath: join(workingDirectory, 'bundle.zip'),
        httpTimeout: 5000,
        url: `${server.origin}/bundle.zip`,
        userAgent: USER_AGENT,
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.RequestFailed,
      message: 'Bundle could not be downloaded.',
    });
    expect(server.requests).toHaveLength(1);
  });

  it('starts again after a server error and after a lost connection', async () => {
    server.route('/bundle.zip', (_request, response) => {
      if (server.requests.length === 1) {
        return { body: 'unavailable', status: 503 };
      }
      if (server.requests.length === 2) {
        response.setHeader('Content-Length', '8');
        response.write('data', () => response.destroy());
        return null;
      }
      return { body: 'complete' };
    });
    const destinationPath = join(workingDirectory, 'bundle.zip');
    await downloadFile({
      destinationPath,
      httpTimeout: 5000,
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    expect(await readFile(destinationPath, 'utf8')).toBe('complete');
    expect(server.requests).toHaveLength(3);
  });

  it('fails with REQUEST_FAILED when the host cannot be reached', async () => {
    const stoppedServer = new MockServer();
    await stoppedServer.start();
    await stoppedServer.stop();
    await expect(
      downloadFile({
        destinationPath: join(workingDirectory, 'bundle.zip'),
        httpTimeout: 5000,
        url: `${stoppedServer.origin}/bundle.zip`,
        userAgent: USER_AGENT,
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.RequestFailed,
      message: expect.stringContaining('ECONNREFUSED'),
    });
  });

  it('applies httpTimeout per chunk, not to the total transfer', async () => {
    const chunkCount = 5;
    server.route('/bundle.zip', (_request, response) => {
      response.setHeader('Content-Length', String(chunkCount));
      let sent = 0;
      const interval = setInterval(() => {
        response.write('x');
        sent += 1;
        if (sent === chunkCount) {
          clearInterval(interval);
          response.end();
        }
      }, 100);
      return null;
    });
    const destinationPath = join(workingDirectory, 'bundle.zip');
    await downloadFile({
      destinationPath,
      httpTimeout: 300,
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    expect(await readFile(destinationPath, 'utf8')).toBe('xxxxx');
  });

  it('fails with REQUEST_FAILED when the body stalls', async () => {
    server.route('/bundle.zip', (_request, response) => {
      response.setHeader('Content-Length', '2');
      response.write('x');
      return null;
    });
    await expect(
      downloadFile({
        destinationPath: join(workingDirectory, 'bundle.zip'),
        httpTimeout: 200,
        url: `${server.origin}/bundle.zip`,
        userAgent: USER_AGENT,
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.RequestFailed,
      message: 'Request timed out.',
    });
    expect(server.requests).toHaveLength(1);
  });

  it('does not start again after a connect timeout', async () => {
    const cause = new Error('Connect Timeout Error');
    cause.name = 'ConnectTimeoutError';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('fetch failed', { cause }));
    await expect(
      downloadFile({
        destinationPath: join(workingDirectory, 'bundle.zip'),
        httpTimeout: 5000,
        url: 'https://example.com/bundle.zip',
        userAgent: USER_AGENT,
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.RequestFailed,
      message: 'Request timed out.',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fetchSpy.mockRestore();
  });

  it('rejects insecure remote URLs', async () => {
    await expect(
      downloadFile({
        destinationPath: join(workingDirectory, 'bundle.zip'),
        httpTimeout: 5000,
        url: 'http://example.com/bundle.zip',
        userAgent: USER_AGENT,
      }),
    ).rejects.toThrowError('Bundles must be downloaded via HTTPS.');
  });

  it('downloads without compression and with the user agent only', async () => {
    server.route('/bundle.zip', { body: 'data' });
    await downloadFileWithoutCompression({
      destinationPath: join(workingDirectory, 'bundle.zip'),
      httpTimeout: 5000,
      url: `${server.origin}/bundle.zip`,
      userAgent: USER_AGENT,
    });
    const headers = server.requests[0]?.headers;
    expect(headers?.['accept-encoding']).toBe('identity');
    expect(headers?.['user-agent']).toBe(USER_AGENT);
    expect(headers?.['x-capawesome-device-id']).toBeUndefined();
  });
});
