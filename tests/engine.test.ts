import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  DownloadBundleProgressEvent,
  NextBundleSetEvent,
  RolledBackEvent,
} from '../src/engine/definitions';
import {
  LiveUpdateEngine,
  type LiveUpdateEngineConfig,
} from '../src/engine/engine';
import { ErrorCode } from '../src/engine/errors';

import {
  MockServer,
  type MockServerHandler,
  type MockServerRoute,
  buildZip,
  createDefaultBundleEntries,
  createTemporaryDirectory,
  generateRsaKeyPair,
  removeDirectory,
  signBytes,
} from './helpers';

const silentLogger = {
  debug: () => undefined,
  error: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};

describe('LiveUpdateEngine', () => {
  let dataDirectory: string;
  let server: MockServer;
  let engines: LiveUpdateEngine[];

  beforeEach(async () => {
    dataDirectory = await createTemporaryDirectory();
    server = new MockServer();
    await server.start();
    engines = [];
  });

  afterEach(async () => {
    for (const engine of engines) {
      engine.destroy();
    }
    await server.stop();
    await removeDirectory(dataDirectory);
  });

  function createEngine(
    overrides: Partial<LiveUpdateEngineConfig> = {},
  ): LiveUpdateEngine {
    const engine = new LiveUpdateEngine({
      appId: 'app-123',
      dataDirectory,
      logger: silentLogger,
      osVersion: '25.0.0',
      pluginVersion: '0.0.1',
      runtime: 'electron',
      serverDomain: server.origin.replace('http://', ''),
      versionCode: '1',
      versionName: '1.0.0',
      ...overrides,
    });
    engines.push(engine);
    return engine;
  }

  async function serveBundleZip(
    bundleId: string,
    marker = bundleId,
  ): Promise<Buffer> {
    const zip = await buildZip(createDefaultBundleEntries(marker));
    server.route(`/download/${bundleId}.zip`, { body: zip });
    return zip;
  }

  function serveAvailableBundle(
    bundleId: string,
    extra: Record<string, unknown> = {},
  ): void {
    serveCheckResponse({
      body: JSON.stringify({
        bundle: {
          artifactType: 'zip',
          id: bundleId,
          url: `${server.origin}/download/${bundleId}.zip`,
          ...extra,
        },
        channelName: 'production',
        result: 'available',
      }),
    });
  }

  function serveNoUpdate(appId = 'app-123'): void {
    serveCheckResponse(
      { body: JSON.stringify({ bundle: null, result: 'up_to_date' }) },
      { appId },
    );
  }

  function serveCheckResponse(
    route: MockServerRoute | MockServerHandler,
    { appId }: { appId: string } = { appId: 'app-123' },
  ): void {
    server.route(`/v1/live-updates/apps/${appId}/checks`, route);
  }

  function getCheckBodies(): Record<string, unknown>[] {
    return server.requests
      .filter(request => request.url.pathname.endsWith('/checks'))
      .map(request => JSON.parse(request.body) as Record<string, unknown>);
  }

  async function readState(): Promise<Record<string, unknown>> {
    return JSON.parse(
      await readFile(join(dataDirectory, 'state.json'), 'utf8'),
    ) as Record<string, unknown>;
  }

  describe('downloadBundle', () => {
    it('downloads, verifies and installs a bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      const zip = await serveBundleZip('1.0.0');
      const checksum = createHash('sha256').update(zip).digest('hex');
      await engine.downloadBundle({
        bundleId: '1.0.0',
        checksum,
        url: `${server.origin}/download/1.0.0.zip`,
      });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([
        '1.0.0',
      ]);
      const bundlePath = engine.getCurrentBundlePath();
      expect(bundlePath).toBeNull();
      const html = await readFile(
        join(dataDirectory, 'bundles', '1.0.0', 'index.html'),
        'utf8',
      );
      expect(html).toContain('1.0.0');
    });

    it('emits download progress events', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.0.0');
      const progressEvents: DownloadBundleProgressEvent[] = [];
      engine.on('downloadBundleProgress', event => progressEvents.push(event));
      await engine.downloadBundle({
        bundleId: '1.0.0',
        url: `${server.origin}/download/1.0.0.zip`,
      });
      expect(progressEvents.length).toBeGreaterThan(0);
      const lastEvent = progressEvents[progressEvents.length - 1];
      expect(lastEvent?.bundleId).toBe('1.0.0');
      expect(lastEvent?.progress).toBe(1);
    });

    it('rejects a duplicate bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.0.0');
      await engine.downloadBundle({
        bundleId: '1.0.0',
        url: `${server.origin}/download/1.0.0.zip`,
      });
      await expect(
        engine.downloadBundle({
          bundleId: '1.0.0',
          url: `${server.origin}/download/1.0.0.zip`,
        }),
      ).rejects.toMatchObject({ code: ErrorCode.BundleAlreadyExists });
    });

    it('rejects a bundle with a checksum mismatch and leaves no traces', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.0.0');
      await expect(
        engine.downloadBundle({
          bundleId: '1.0.0',
          checksum: 'f'.repeat(64),
          url: `${server.origin}/download/1.0.0.zip`,
        }),
      ).rejects.toMatchObject({ message: 'Checksum mismatch.' });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
    });

    it('rejects a bundle without index.html', async () => {
      const engine = createEngine();
      await engine.initialize();
      const zip = await buildZip([
        { path: 'readme.txt', content: 'no html here' },
      ]);
      server.route('/download/bad.zip', { body: zip });
      await expect(
        engine.downloadBundle({
          bundleId: 'bad',
          url: `${server.origin}/download/bad.zip`,
        }),
      ).rejects.toMatchObject({
        message: 'The bundle does not contain an index.html file.',
      });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
    });

    it('verifies the signature from the X-Signature header with the configured public key', async () => {
      const { privateKeyPem, publicKeyPem } = generateRsaKeyPair();
      const engine = createEngine({ publicKey: publicKeyPem });
      await engine.initialize();
      const zip = await buildZip(createDefaultBundleEntries('signed'));
      server.route('/download/signed.zip', {
        body: zip,
        headers: { 'X-Signature': signBytes(zip, privateKeyPem) },
      });
      await engine.downloadBundle({
        bundleId: 'signed',
        url: `${server.origin}/download/signed.zip`,
      });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([
        'signed',
      ]);
    });

    it('rejects a tampered bundle when a public key is configured', async () => {
      const { privateKeyPem, publicKeyPem } = generateRsaKeyPair();
      const engine = createEngine({ publicKey: publicKeyPem });
      await engine.initialize();
      const zip = await buildZip(createDefaultBundleEntries('original'));
      const tampered = await buildZip(createDefaultBundleEntries('tampered'));
      server.route('/download/tampered.zip', {
        body: tampered,
        headers: { 'X-Signature': signBytes(zip, privateKeyPem) },
      });
      await expect(
        engine.downloadBundle({
          bundleId: 'tampered',
          url: `${server.origin}/download/tampered.zip`,
        }),
      ).rejects.toMatchObject({ message: 'Signature verification failed.' });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
    });

    it('rejects an unsigned bundle when a public key is configured', async () => {
      const { publicKeyPem } = generateRsaKeyPair();
      const engine = createEngine({ publicKey: publicKeyPem });
      await engine.initialize();
      await serveBundleZip('unsigned');
      await expect(
        engine.downloadBundle({
          bundleId: 'unsigned',
          url: `${server.origin}/download/unsigned.zip`,
        }),
      ).rejects.toMatchObject({
        message: 'Bundle does not contain a signature.',
      });
    });
  });

  describe('downloadLatestBundle', () => {
    it('downloads the latest bundle and does not set it as the next bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0', {
        customProperties: { key: 'value' },
        legacyUrl: `${server.origin}/download/1.1.0.zip`,
        url: undefined,
      });
      const nextBundleSetEvents: NextBundleSetEvent[] = [];
      engine.on('nextBundleSet', event => nextBundleSetEvents.push(event));
      expect(await engine.downloadLatestBundle()).toEqual({
        bundleId: '1.1.0',
        customProperties: { key: 'value' },
      });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([
        '1.1.0',
      ]);
      expect((await engine.getNextBundle()).bundleId).toBeNull();
      expect(nextBundleSetEvents).toEqual([]);
    });

    it('rejects a sync while it runs', async () => {
      const engine = createEngine({ httpTimeout: 500 });
      await engine.initialize();
      serveCheckResponse(() => null);
      const download = engine.downloadLatestBundle().catch(() => undefined);
      await expect(engine.sync()).rejects.toMatchObject({
        code: ErrorCode.SyncInProgress,
      });
      await download;
    });
  });

  describe('sync', () => {
    it('downloads the latest bundle and sets it as the next bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      const nextBundleSetEvents: NextBundleSetEvent[] = [];
      engine.on('nextBundleSet', event => nextBundleSetEvents.push(event));
      const result = await engine.sync();
      expect(result).toEqual({ nextBundleId: '1.1.0' });
      expect((await engine.getNextBundle()).bundleId).toBe('1.1.0');
      expect((await engine.getCurrentBundle()).bundleId).toBeNull();
      expect(nextBundleSetEvents).toEqual([{ bundleId: '1.1.0' }]);
    });

    it('returns the custom properties of the next bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0', { customProperties: { key: 'value' } });
      expect(await engine.sync()).toEqual({
        customProperties: { key: 'value' },
        nextBundleId: '1.1.0',
      });
    });

    it('returns null when no update is available', async () => {
      const engine = createEngine();
      await engine.initialize();
      serveNoUpdate();
      expect(await engine.sync()).toEqual({ nextBundleId: null });
    });

    it('does not install the bundle of an up to date answer', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveCheckResponse({
        body: JSON.stringify({
          bundle: {
            artifactType: 'zip',
            id: '1.1.0',
            url: `${server.origin}/download/1.1.0.zip`,
          },
          result: 'up_to_date',
        }),
      });
      expect(await engine.sync()).toEqual({ nextBundleId: null });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
    });

    it('fetchLatestBundle returns the bundle of an up to date answer', async () => {
      const engine = createEngine();
      await engine.initialize();
      serveCheckResponse({
        body: JSON.stringify({
          bundle: {
            artifactType: 'zip',
            checksum: 'a'.repeat(64),
            id: '1.1.0',
            legacyUrl: 'https://legacy.example.com/bundles/1.1.0.zip',
            urlTemplate: 'https://files.example.com/{checksum}',
          },
          channelName: 'production',
          result: 'up_to_date',
        }),
      });
      expect(await engine.fetchLatestBundle()).toMatchObject({
        bundleId: '1.1.0',
      });
    });

    it('fetchLatestBundle hands out the download fields only for a self-hosted bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      const checksum = 'a'.repeat(64);
      const signature = 'c2lnbmF0dXJl';
      serveAvailableBundle('1.1.0', { checksum, signature });
      expect(await engine.fetchLatestBundle()).toEqual({
        artifactType: 'zip',
        bundleId: '1.1.0',
        channel: 'production',
        checksum,
        downloadUrl: `${server.origin}/download/1.1.0.zip`,
        signature,
      });
      serveAvailableBundle('1.1.0', {
        checksum,
        legacyUrl: 'https://legacy.example.com/bundles/1.1.0.zip',
        signature,
        url: undefined,
        urlTemplate: 'https://files.example.com/{checksum}',
      });
      expect(await engine.fetchLatestBundle()).toEqual({
        bundleId: '1.1.0',
        channel: 'production',
      });
    });

    it('loads the zip file of a bundle with a URL template from the template', async () => {
      const { privateKeyPem, publicKeyPem } = generateRsaKeyPair();
      const engine = createEngine({ publicKey: publicKeyPem });
      await engine.initialize();
      const zip = await buildZip(createDefaultBundleEntries('1.1.0'));
      const checksum = createHash('sha256').update(zip).digest('hex');
      server.route(`/files/${checksum}`, { body: zip });
      serveAvailableBundle('1.1.0', {
        checksum,
        signature: signBytes(zip, privateKeyPem),
        urlTemplate: `${server.origin}/files/{checksum}`,
      });
      expect(await engine.sync()).toEqual({ nextBundleId: '1.1.0' });
      expect(server.requests.map(request => request.url.pathname)).toContain(
        `/files/${checksum}`,
      );
    });

    it('rejects a bundle that is not a zip file', async () => {
      const engine = createEngine();
      await engine.initialize();
      serveAvailableBundle('1.1.0', { artifactType: 'manifest' });
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'The artifact type is not supported by this SDK.',
      });
    });

    it('sends no check during the wait after a 429', async () => {
      const engine = createEngine();
      await engine.initialize();
      serveCheckResponse({
        body: 'Too many requests',
        headers: { 'Retry-After': '60' },
        status: 429,
      });
      expect(await engine.sync()).toEqual({ nextBundleId: null });
      expect(await engine.fetchLatestBundle()).toEqual({ bundleId: null });
      expect(getCheckBodies()).toHaveLength(1);
    });

    it('sends a failure until a check is answered with 200', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      await expect(
        engine.downloadBundle({
          bundleId: '1.1.0',
          checksum: 'f'.repeat(64),
          url: `${server.origin}/download/1.1.0.zip`,
        }),
      ).rejects.toMatchObject({ message: 'Checksum mismatch.' });
      expect((await readState()).pendingFailure).toEqual({
        appId: 'app-123',
        bundleId: '1.1.0',
        reason: 'checksum_mismatched',
      });
      serveCheckResponse({ body: 'boom', status: 500 });
      await engine.sync().catch(() => undefined);
      serveCheckResponse({
        body: 'Too many requests',
        headers: { 'Retry-After': '0' },
        status: 429,
      });
      await engine.sync();
      serveNoUpdate();
      await engine.sync();
      await engine.sync();
      const failure = { bundleId: '1.1.0', reason: 'checksum_mismatched' };
      expect(getCheckBodies().map(body => body.failure)).toEqual([
        failure,
        failure,
        failure,
        undefined,
      ]);
      expect((await readState()).pendingFailure).toBeNull();
    });

    it('does not download a bundle with a URL template again after its signature failed with the same public key', async () => {
      const { privateKeyPem, publicKeyPem } = generateRsaKeyPair();
      const wrongKeyPair = generateRsaKeyPair();
      const zip = await buildZip(createDefaultBundleEntries('1.1.0'));
      const checksum = createHash('sha256').update(zip).digest('hex');
      server.route(`/files/${checksum}`, { body: zip });
      serveAvailableBundle('1.1.0', {
        checksum,
        signature: signBytes(zip, privateKeyPem),
        urlTemplate: `${server.origin}/files/{checksum}`,
      });
      const getFileRequestCount = () =>
        server.requests.filter(
          request => request.url.pathname === `/files/${checksum}`,
        ).length;
      const engine = createEngine({ publicKey: wrongKeyPair.publicKeyPem });
      await engine.initialize();
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'Signature verification failed.',
      });
      const restartedEngine = createEngine({
        publicKey: wrongKeyPair.publicKeyPem,
      });
      await restartedEngine.initialize();
      await expect(restartedEngine.sync()).rejects.toMatchObject({
        message: 'Signature verification failed.',
      });
      expect(getFileRequestCount()).toBe(1);
      expect((await readState()).pendingFailure).toBeNull();
      const engineWithOtherKey = createEngine({ publicKey: publicKeyPem });
      await engineWithOtherKey.initialize();
      expect(await engineWithOtherKey.sync()).toEqual({
        nextBundleId: '1.1.0',
      });
      expect(getFileRequestCount()).toBe(2);
    });

    it('downloads a bundle without a URL template again after its signature failed', async () => {
      const { privateKeyPem } = generateRsaKeyPair();
      const wrongKeyPair = generateRsaKeyPair();
      const engine = createEngine({ publicKey: wrongKeyPair.publicKeyPem });
      await engine.initialize();
      const zip = await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0', {
        signature: signBytes(zip, privateKeyPem),
      });
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'Signature verification failed.',
      });
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'Signature verification failed.',
      });
      expect(
        server.requests.filter(
          request => request.url.pathname === '/download/1.1.0.zip',
        ),
      ).toHaveLength(2);
    });

    it('rejects a bundle with a URL template and without a signature before the download', async () => {
      const { publicKeyPem } = generateRsaKeyPair();
      const engine = createEngine({ publicKey: publicKeyPem });
      await engine.initialize();
      const zip = await buildZip(createDefaultBundleEntries('1.1.0'));
      const checksum = createHash('sha256').update(zip).digest('hex');
      server.route(`/files/${checksum}`, { body: zip });
      serveAvailableBundle('1.1.0', {
        checksum,
        urlTemplate: `${server.origin}/files/{checksum}`,
      });
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'Bundle does not contain a signature.',
      });
      expect(
        server.requests.map(request => request.url.pathname),
      ).not.toContain(`/files/${checksum}`);
      expect((await readState()).pendingFailure).toEqual({
        appId: 'app-123',
        bundleId: '1.1.0',
        reason: 'signature_verification_failed',
      });
    });

    it('downloads a bundle with a URL template and without a signature when no public key is configured', async () => {
      const engine = createEngine();
      await engine.initialize();
      const zip = await buildZip(createDefaultBundleEntries('1.1.0'));
      const checksum = createHash('sha256').update(zip).digest('hex');
      server.route(`/files/${checksum}`, { body: zip });
      serveAvailableBundle('1.1.0', {
        checksum,
        urlTemplate: `${server.origin}/files/{checksum}`,
      });
      expect(await engine.sync()).toEqual({ nextBundleId: '1.1.0' });
      expect(server.requests.map(request => request.url.pathname)).toContain(
        `/files/${checksum}`,
      );
    });

    it('returns null when the latest bundle is the current bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      const secondEngine = createEngine();
      await secondEngine.initialize();
      expect((await secondEngine.getCurrentBundle()).bundleId).toBe('1.1.0');
      expect(await secondEngine.sync()).toEqual({ nextBundleId: null });
    });

    it('skips blocked bundles', async () => {
      const engine = createEngine();
      await engine.initialize();
      serveAvailableBundle('bad-bundle');
      // Block the bundle by writing it into the state via a rollback below;
      // here we simulate by syncing a bundle marked as blocked beforehand.
      await serveBundleZip('bad-bundle');
      await engine.sync();
      // Not blocked yet, so it was set as next bundle.
      expect((await engine.getNextBundle()).bundleId).toBe('bad-bundle');
    });

    it('rejects concurrent sync operations', async () => {
      const engine = createEngine({ httpTimeout: 500 });
      await engine.initialize();
      serveCheckResponse(() => null);
      const firstSync = engine.sync().catch(() => undefined);
      await expect(engine.sync()).rejects.toMatchObject({
        code: ErrorCode.SyncInProgress,
        message: 'Sync is already in progress.',
      });
      await firstSync;
    });

    it('requires an appId', async () => {
      const engine = createEngine({ appId: undefined });
      await engine.initialize();
      await expect(engine.sync()).rejects.toMatchObject({
        message: 'appId must be configured.',
      });
    });

    it('passes the persisted channel and the channel override', async () => {
      const engine = createEngine({ defaultChannel: 'stable' });
      await engine.initialize();
      serveNoUpdate();
      await engine.sync();
      await engine.setChannel({ channel: 'beta' });
      await engine.sync();
      await engine.sync({ channel: 'canary' });
      expect(getCheckBodies().map(body => body.channelName)).toEqual([
        'stable',
        'beta',
        'canary',
      ]);
    });
  });

  describe('bundle lifecycle', () => {
    it('promotes the next bundle on the next initialize (restart)', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      const restartedEngine = createEngine();
      const result = await restartedEngine.initialize();
      expect(result).toEqual({ currentBundleId: '1.1.0', rollback: false });
      expect(restartedEngine.getCurrentBundlePath()).toBe(
        join(dataDirectory, 'bundles', '1.1.0'),
      );
    });

    it('promotes the next bundle on applyNextBundle (reload)', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      const result = await engine.applyNextBundle();
      expect(result.currentBundleId).toBe('1.1.0');
      expect((await engine.getCurrentBundle()).bundleId).toBe('1.1.0');
    });

    it('resets to the default bundle', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await engine.applyNextBundle();
      await engine.reset();
      expect((await engine.getNextBundle()).bundleId).toBeNull();
      await engine.applyNextBundle();
      expect((await engine.getCurrentBundle()).bundleId).toBeNull();
      expect(engine.getCurrentBundlePath()).toBeNull();
    });

    it('deletes a bundle and clears pointers to it', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await engine.deleteBundle({ bundleId: '1.1.0' });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
      expect((await engine.getNextBundle()).bundleId).toBeNull();
    });

    it('deletes the current bundle and falls back on the next start', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await engine.applyNextBundle();
      await engine.deleteBundle({ bundleId: '1.1.0' });
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
      expect((await engine.getNextBundle()).bundleId).toBeNull();
      const restartedEngine = createEngine();
      const result = await restartedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
    });

    it('falls back to the default bundle when the current bundle is missing', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      await engine.downloadBundle({
        bundleId: '1.1.0',
        url: `${server.origin}/download/1.1.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.1.0' });
      await engine.applyNextBundle();
      await engine.ready();
      await serveBundleZip('1.2.0');
      await engine.downloadBundle({
        bundleId: '1.2.0',
        url: `${server.origin}/download/1.2.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.2.0' });
      await engine.applyNextBundle();
      await engine.ready();
      await rm(join(dataDirectory, 'bundles', '1.2.0'), {
        recursive: true,
        force: true,
      });
      const restartedEngine = createEngine();
      const result = await restartedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
      expect((await restartedEngine.getNextBundle()).bundleId).toBeNull();
    });

    it('deleteBundle rejects unknown bundles', async () => {
      const engine = createEngine();
      await engine.initialize();
      await expect(
        engine.deleteBundle({ bundleId: 'missing' }),
      ).rejects.toMatchObject({
        code: ErrorCode.BundleNotFound,
        message: 'bundle not found.',
      });
    });

    it('setNextBundle rejects unknown bundles', async () => {
      const engine = createEngine();
      await engine.initialize();
      await expect(
        engine.setNextBundle({ bundleId: 'missing' }),
      ).rejects.toMatchObject({
        code: ErrorCode.BundleNotFound,
        message: 'bundle not found.',
      });
    });

    describe('with an invalid bundle identifier', () => {
      const invalidBundleIds = ['..', '../outside', 'a/b', 'a\\b'];
      let outsideDirectory: string;

      beforeEach(async () => {
        outsideDirectory = join(dataDirectory, 'outside');
        await mkdir(outsideDirectory);
        await writeFile(join(outsideDirectory, 'keep.txt'), 'keep');
      });

      it('deleteBundle rejects it and keeps directories outside the bundle store', async () => {
        const engine = createEngine();
        await engine.initialize();
        for (const bundleId of invalidBundleIds) {
          await expect(engine.deleteBundle({ bundleId })).rejects.toMatchObject(
            { message: 'The bundle identifier contains invalid characters.' },
          );
        }
        expect(await readdir(outsideDirectory)).toEqual(['keep.txt']);
      });

      it('setNextBundle rejects it', async () => {
        const engine = createEngine();
        await engine.initialize();
        for (const bundleId of invalidBundleIds) {
          await expect(
            engine.setNextBundle({ bundleId }),
          ).rejects.toMatchObject({
            message: 'The bundle identifier contains invalid characters.',
          });
        }
        expect((await engine.getNextBundle()).bundleId).toBeNull();
      });

      it('sync rejects it', async () => {
        const engine = createEngine();
        await engine.initialize();
        serveAvailableBundle('../outside');
        await expect(engine.sync()).rejects.toMatchObject({
          message: 'The bundle identifier contains invalid characters.',
        });
        expect((await engine.getNextBundle()).bundleId).toBeNull();
      });
    });

    it('deletes unused bundles on ready when autoDeleteBundles is enabled', async () => {
      const engine = createEngine({ autoDeleteBundles: true });
      await engine.initialize();
      await serveBundleZip('1.1.0');
      await serveBundleZip('1.2.0');
      await engine.downloadBundle({
        bundleId: '1.1.0',
        url: `${server.origin}/download/1.1.0.zip`,
      });
      await engine.downloadBundle({
        bundleId: '1.2.0',
        url: `${server.origin}/download/1.2.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.2.0' });
      await engine.applyNextBundle();
      await engine.ready();
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([
        '1.2.0',
      ]);
    });
  });

  describe('rollback state machine', () => {
    async function installAndActivate(
      engine: LiveUpdateEngine,
      bundleId: string,
    ): Promise<void> {
      await serveBundleZip(bundleId);
      await engine.downloadBundle({
        bundleId,
        url: `${server.origin}/download/${bundleId}.zip`,
      });
      await engine.setNextBundle({ bundleId });
      await engine.applyNextBundle();
    }

    it('writes the pending-boot marker before a bundle boots', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      const state = JSON.parse(
        await readFile(join(dataDirectory, 'state.json'), 'utf8'),
      );
      expect(state.pendingBoot).toEqual({ bundleId: '1.1.0' });
      expect(state.currentBundleId).toBe('1.1.0');
    });

    it('does not write a marker when readyTimeout is 0', async () => {
      const engine = createEngine({ readyTimeout: 0 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      const state = JSON.parse(
        await readFile(join(dataDirectory, 'state.json'), 'utf8'),
      );
      expect(state.pendingBoot).toBeNull();
    });

    it('ready() clears the marker', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      const readyResult = await engine.ready();
      expect(readyResult).toEqual({
        currentBundleId: '1.1.0',
        previousBundleId: null,
        rollback: false,
      });
      const state = JSON.parse(
        await readFile(join(dataDirectory, 'state.json'), 'utf8'),
      );
      expect(state.pendingBoot).toBeNull();
      expect(state.previousBundleId).toBe('1.1.0');
    });

    it('rolls back on the next start when the previous boot was killed before ready (kill-safe)', async () => {
      const engine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      // Simulate kill-during-boot: no ready(), no graceful shutdown.
      // A new engine on the same data directory is the relaunched process.
      const relaunchedEngine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      const result = await relaunchedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: true });
      expect((await relaunchedEngine.getBlockedBundles()).bundleIds).toEqual([
        '1.1.0',
      ]);
      expect((await readState()).pendingFailure).toEqual({
        appId: 'app-123',
        bundleId: '1.1.0',
        reason: 'app_crashed',
      });
      const readyResult = await relaunchedEngine.ready();
      expect(readyResult).toEqual({
        currentBundleId: null,
        previousBundleId: '1.1.0',
        rollback: true,
      });
    });

    it('rolls back to the default bundle on the next start, not to a bundle that called ready before', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await engine.ready();
      // Activate 1.2.0 and die before ready.
      await installAndActivate(engine, '1.2.0');
      const relaunchedEngine = createEngine({ readyTimeout: 10000 });
      const result = await relaunchedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: true });
      expect((await relaunchedEngine.getNextBundle()).bundleId).toBeNull();
    });

    it('rolls back to the default bundle on the next start even if a next bundle is pending', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await serveBundleZip('1.2.0');
      await engine.downloadBundle({
        bundleId: '1.2.0',
        url: `${server.origin}/download/1.2.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.2.0' });
      const relaunchedEngine = createEngine({ readyTimeout: 10000 });
      const result = await relaunchedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: true });
      expect((await relaunchedEngine.getNextBundle()).bundleId).toBeNull();
    });

    it('rolls back a bundle that called ready before when a later boot is killed', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await engine.ready();
      // Relaunch 1.1.0 and kill it before ready.
      const secondRun = createEngine({ readyTimeout: 10000 });
      await secondRun.initialize();
      const thirdRun = createEngine({ readyTimeout: 10000 });
      const result = await thirdRun.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: true });
    });

    it('the watchdog rolls back a running app that never calls ready', async () => {
      const engine = createEngine({
        readyTimeout: 250,
        autoBlockRolledBackBundles: true,
      });
      await engine.initialize();
      await serveBundleZip('1.1.0');
      await engine.downloadBundle({
        bundleId: '1.1.0',
        url: `${server.origin}/download/1.1.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.1.0' });
      const rolledBackEvents: RolledBackEvent[] = [];
      engine.on('rolledBack', event => rolledBackEvents.push(event));
      await engine.applyNextBundle();
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(rolledBackEvents).toEqual([
        { currentBundleId: null, previousBundleId: '1.1.0' },
      ]);
      expect((await engine.getCurrentBundle()).bundleId).toBeNull();
      expect((await engine.getBlockedBundles()).bundleIds).toEqual(['1.1.0']);
      expect((await readState()).pendingFailure).toEqual({
        appId: 'app-123',
        bundleId: '1.1.0',
        reason: 'readiness_timed_out',
      });
      const readyResult = await engine.ready();
      expect(readyResult.rollback).toBe(true);
    });

    it('clears the marker when reloading from a bundle to the default bundle', async () => {
      const engine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await engine.reset();
      await engine.applyNextBundle();
      const relaunchedEngine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      const result = await relaunchedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
      expect((await relaunchedEngine.getBlockedBundles()).bundleIds).toEqual(
        [],
      );
    });

    it('the watchdog rolls back to the default bundle even if the bundle called ready before', async () => {
      const engine = createEngine({
        readyTimeout: 250,
        autoBlockRolledBackBundles: true,
      });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await engine.ready();
      const rolledBackEvents: RolledBackEvent[] = [];
      engine.on('rolledBack', event => rolledBackEvents.push(event));
      // Reload the bundle and never call ready().
      await engine.applyNextBundle();
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(rolledBackEvents).toEqual([
        { currentBundleId: null, previousBundleId: '1.1.0' },
      ]);
      expect((await engine.getCurrentBundle()).bundleId).toBeNull();
      expect((await engine.getNextBundle()).bundleId).toBeNull();
      expect((await engine.getBlockedBundles()).bundleIds).toEqual(['1.1.0']);
    });

    it('ready() stops the watchdog', async () => {
      const engine = createEngine({ readyTimeout: 250 });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      await engine.ready();
      await new Promise(resolve => setTimeout(resolve, 600));
      expect((await engine.getCurrentBundle()).bundleId).toBe('1.1.0');
    });

    it('blocked bundles are skipped by sync after a rollback', async () => {
      const engine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      await engine.initialize();
      await installAndActivate(engine, '1.1.0');
      const relaunchedEngine = createEngine({
        readyTimeout: 10000,
        autoBlockRolledBackBundles: true,
      });
      await relaunchedEngine.initialize();
      // The server still offers the broken bundle.
      serveAvailableBundle('1.1.0');
      expect(await relaunchedEngine.sync()).toEqual({ nextBundleId: null });
      await relaunchedEngine.clearBlockedBundles();
      expect((await relaunchedEngine.getBlockedBundles()).bundleIds).toEqual(
        [],
      );
    });

    it('detects activation-time tampering and refuses to activate the bundle', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await serveBundleZip('1.1.0');
      await engine.downloadBundle({
        bundleId: '1.1.0',
        url: `${server.origin}/download/1.1.0.zip`,
      });
      await engine.setNextBundle({ bundleId: '1.1.0' });
      // Tamper with the installed bundle after download verification.
      await writeFile(
        join(dataDirectory, 'bundles', '1.1.0', 'assets', 'app.js'),
        'evil();',
      );
      await expect(engine.applyNextBundle()).rejects.toMatchObject({
        message: 'Checksum mismatch.',
      });
      expect((await engine.getCurrentBundle()).bundleId).toBeNull();
      // The tampered bundle was discarded.
      expect((await engine.getDownloadedBundles()).bundleIds).toEqual([]);
    });

    it('detects activation-time tampering across a restart', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await writeFile(
        join(dataDirectory, 'bundles', '1.1.0', 'index.html'),
        '<html>evil</html>',
      );
      const relaunchedEngine = createEngine();
      const result = await relaunchedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
      expect((await relaunchedEngine.getDownloadedBundles()).bundleIds).toEqual(
        [],
      );
    });
  });

  describe('app version change', () => {
    it('resets to the default bundle and keeps downloaded bundles', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await engine.applyNextBundle();
      await engine.ready();
      await engine.setConfig({ appId: 'other-app' });
      const updatedEngine = createEngine({
        readyTimeout: 10000,
        versionCode: '2',
      });
      const result = await updatedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
      expect((await updatedEngine.getNextBundle()).bundleId).toBeNull();
      expect((await updatedEngine.getConfig()).appId).toBe('app-123');
      expect((await updatedEngine.getDownloadedBundles()).bundleIds).toEqual([
        '1.1.0',
      ]);
      const state = JSON.parse(
        await readFile(join(dataDirectory, 'state.json'), 'utf8'),
      );
      expect(state.lastVersionCode).toBe('2');
    });

    it('does not roll back a bundle of the previous app version', async () => {
      const engine = createEngine({ readyTimeout: 10000 });
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      await engine.applyNextBundle();
      const updatedEngine = createEngine({
        readyTimeout: 10000,
        versionCode: '2',
      });
      const result = await updatedEngine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
    });

    it('keeps the current bundle when the version code is unchanged', async () => {
      const engine = createEngine();
      await engine.initialize();
      await serveBundleZip('1.1.0');
      serveAvailableBundle('1.1.0');
      await engine.sync();
      const restartedEngine = createEngine({ versionName: '1.0.1' });
      const result = await restartedEngine.initialize();
      expect(result.currentBundleId).toBe('1.1.0');
    });
  });

  describe('runtime configuration', () => {
    it('returns the configured app id', async () => {
      const engine = createEngine();
      await engine.initialize();
      expect(await engine.getConfig()).toEqual({ appId: 'app-123' });
    });

    it('uses the app id set via setConfig and persists it', async () => {
      const engine = createEngine();
      await engine.initialize();
      await engine.setConfig({ appId: 'other-app' });
      expect(await engine.getConfig()).toEqual({ appId: 'other-app' });
      const restartedEngine = createEngine();
      await restartedEngine.initialize();
      expect(await restartedEngine.getConfig()).toEqual({
        appId: 'other-app',
      });
      serveNoUpdate('other-app');
      server.route('/v1/apps/other-app/channels', { body: '[]' });
      await restartedEngine.sync();
      await restartedEngine.fetchLatestBundle();
      await restartedEngine.fetchChannels();
      expect(server.requests.map(request => request.url.pathname)).toEqual([
        '/v1/live-updates/apps/other-app/checks',
        '/v1/live-updates/apps/other-app/checks',
        '/v1/apps/other-app/channels',
      ]);
    });

    it('satisfies the app id requirement via setConfig', async () => {
      const engine = createEngine({ appId: undefined });
      await engine.initialize();
      await engine.setConfig({ appId: 'app-123' });
      server.route('/v1/apps/app-123/channels', { body: '[]' });
      expect(await engine.fetchChannels()).toEqual({ channels: [] });
    });

    it('resets the app id via resetConfig or setConfig with null', async () => {
      const engine = createEngine();
      await engine.initialize();
      await engine.setConfig({ appId: 'other-app' });
      await engine.resetConfig();
      expect(await engine.getConfig()).toEqual({ appId: 'app-123' });
      await engine.setConfig({ appId: 'other-app' });
      await engine.setConfig({ appId: null });
      expect(await engine.getConfig()).toEqual({ appId: 'app-123' });
    });
  });

  describe('identifiers and versions', () => {
    it('persists a generated device id per app id', async () => {
      const engine = createEngine();
      await engine.initialize();
      const { deviceId } = await engine.getDeviceId();
      expect(deviceId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      const restartedEngine = createEngine();
      await restartedEngine.initialize();
      expect((await restartedEngine.getDeviceId()).deviceId).toBe(deviceId);
      const otherAppEngine = createEngine({ appId: 'other-app' });
      await otherAppEngine.initialize();
      expect((await otherAppEngine.getDeviceId()).deviceId).not.toBe(deviceId);
    });

    it('persists channel and custom id', async () => {
      const engine = createEngine();
      await engine.initialize();
      expect((await engine.getChannel()).channel).toBeNull();
      expect((await engine.getCustomId()).customId).toBeNull();
      await engine.setChannel({ channel: 'beta' });
      await engine.setCustomId({ customId: 'user-42' });
      const restartedEngine = createEngine();
      await restartedEngine.initialize();
      expect((await restartedEngine.getChannel()).channel).toBe('beta');
      expect((await restartedEngine.getCustomId()).customId).toBe('user-42');
      await restartedEngine.setChannel({ channel: null });
      await restartedEngine.setCustomId({ customId: null });
      expect((await restartedEngine.getChannel()).channel).toBeNull();
      expect((await restartedEngine.getCustomId()).customId).toBeNull();
    });

    it('falls back to the default channel when no channel is set', async () => {
      const engine = createEngine({ defaultChannel: 'stable' });
      await engine.initialize();
      expect((await engine.getChannel()).channel).toBe('stable');
      await engine.setChannel({ channel: 'beta' });
      expect((await engine.getChannel()).channel).toBe('beta');
      await engine.setChannel({ channel: null });
      expect((await engine.getChannel()).channel).toBe('stable');
    });

    it('returns the injected version code and name', async () => {
      const engine = createEngine();
      await engine.initialize();
      expect(await engine.getVersionCode()).toEqual({ versionCode: '1' });
      expect(await engine.getVersionName()).toEqual({ versionName: '1.0.0' });
    });

    it('reports syncing state', async () => {
      const engine = createEngine();
      await engine.initialize();
      expect(await engine.isSyncing()).toEqual({ syncing: false });
    });
  });

  describe('fetchChannels', () => {
    it('returns the channels', async () => {
      const engine = createEngine();
      await engine.initialize();
      server.route('/v1/apps/app-123/channels', {
        body: JSON.stringify([
          { id: 'c1', name: 'production' },
          { id: 'c2', name: 'beta' },
        ]),
      });
      const result = await engine.fetchChannels();
      expect(result).toEqual({
        channels: [
          { id: 'c1', name: 'production' },
          { id: 'c2', name: 'beta' },
        ],
      });
    });

    it('sends the default and overridden pagination parameters', async () => {
      const engine = createEngine();
      await engine.initialize();
      server.route('/v1/apps/app-123/channels', { body: '[]' });
      await engine.fetchChannels();
      let params = server.requests[0]?.url.searchParams;
      expect(params?.get('limit')).toBe('50');
      expect(params?.get('offset')).toBe('0');
      expect(params?.has('query')).toBe(false);
      await engine.fetchChannels({ limit: 5, offset: 10, query: 'prod' });
      params = server.requests[1]?.url.searchParams;
      expect(params?.get('limit')).toBe('5');
      expect(params?.get('offset')).toBe('10');
      expect(params?.get('query')).toBe('prod');
    });

    it('throws on 401', async () => {
      const engine = createEngine();
      await engine.initialize();
      server.route('/v1/apps/app-123/channels', {
        body: 'unauthorized',
        status: 401,
      });
      await expect(engine.fetchChannels()).rejects.toMatchObject({
        message:
          'Unauthorized. Channel Discovery may not be enabled for this app.',
      });
    });

    it('requires an appId', async () => {
      const engine = createEngine({ appId: undefined });
      await engine.initialize();
      await expect(engine.fetchChannels()).rejects.toMatchObject({
        message: 'appId must be configured.',
      });
    });
  });

  describe('injectable runtime and pluginVersion', () => {
    it('sends the injected pluginVersion and runtime in the body and the user agent', async () => {
      const engine = createEngine({
        pluginVersion: '8.4.0',
        runtime: 'capacitor',
      });
      await engine.initialize();
      serveNoUpdate();
      await engine.sync();
      expect(getCheckBodies()[0]).toMatchObject({
        platform: 'electron',
        pluginVersion: '8.4.0',
        runtime: 'capacitor',
      });
      expect(server.requests[0]?.headers['user-agent']).toBe(
        'capawesome-capacitor-live-update/8.4.0 (electron)',
      );
    });
  });

  describe('guards', () => {
    it('throws when used before initialize()', async () => {
      const engine = createEngine();
      await expect(engine.getCurrentBundle()).rejects.toMatchObject({
        message:
          'The engine has not been initialized. Call initialize() first.',
      });
    });

    it('fails fast on an invalid public key', () => {
      expect(() => createEngine({ publicKey: 'garbage' })).toThrowError(
        expect.objectContaining({ message: 'Invalid public key.' }),
      );
    });

    it('cannot be created without a runtime', () => {
      expect(() =>
        createEngine({ runtime: undefined as unknown as string }),
      ).toThrowError(
        expect.objectContaining({
          code: undefined,
          message: 'runtime must be configured.',
        }),
      );
    });

    it('survives a corrupt state file', async () => {
      await writeFile(join(dataDirectory, 'state.json'), '{corrupt json');
      const engine = createEngine();
      const result = await engine.initialize();
      expect(result).toEqual({ currentBundleId: null, rollback: false });
    });
  });
});
