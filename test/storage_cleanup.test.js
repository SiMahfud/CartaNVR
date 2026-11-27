'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const config = require('../lib/config');
const database = require('../lib/database');
const storage = require('../lib/storage');
const postProcessor = require('../lib/post-processor');
const recorder = require('../recorder');

async function createFileWithSizeAndTime(filePath, sizeBytes, mtimeDate) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, Buffer.alloc(sizeBytes, 1));
  await fsp.utimes(filePath, mtimeDate, mtimeDate);
}

test('Storage cleanup & batch DB deletion', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'nvr-storage-test-'));
  const origEnvDb = process.env.DB_FILE;
  const origEnvNode = process.env.NODE_ENV;
  const origStatfs = fsp.statfs;

  const savedConfig = {
    DB_TYPE: config.DB_TYPE,
    STORAGE_STAT_CONCURRENCY: config.STORAGE_STAT_CONCURRENCY,
    STORAGE_CLEANUP_BUFFER_GB: config.STORAGE_CLEANUP_BUFFER_GB,
    STORAGE_MIN_FREE_GB: config.STORAGE_MIN_FREE_GB,
    STORAGE_ACTIVE_FILE_PROTECT_MS: config.STORAGE_ACTIVE_FILE_PROTECT_MS,
    STORAGE_TMP_MAX_AGE_MS: config.STORAGE_TMP_MAX_AGE_MS,
  };

  t.after(async () => {
    Object.assign(config, savedConfig);
    fsp.statfs = origStatfs;
    if (origEnvDb === undefined) delete process.env.DB_FILE;
    else process.env.DB_FILE = origEnvDb;
    if (origEnvNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origEnvNode;
    try { await database.close(); } catch {}
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  // Mock statfs to report plenty of free space by default
  fsp.statfs = async () => ({
    bsize: 4096,
    blocks: 1000 * 1024 * 256, // ~1000 GB
    bavail: 500 * 1024 * 256,  // ~500 GB free
  });

  await t.test('cleanupStorage deletes oldest by filename timestamp, protects active files, handles tmp files, and batch-deletes DB rows', async () => {
    const storageDir = path.join(tmpRoot, 'stor1');
    const cam1Dir = path.join(storageDir, 'cam_1');
    const cam2Dir = path.join(storageDir, 'cam_2');

    // Set small max_gb (~0.00001 GB = ~10737 bytes) with 0 buffer for exact quota check
    config.STORAGE_CLEANUP_BUFFER_GB = 0;
    config.STORAGE_MIN_FREE_GB = 0;
    config.STORAGE_ACTIVE_FILE_PROTECT_MS = 5 * 60 * 1000;
    config.STORAGE_TMP_MAX_AGE_MS = 60 * 60 * 1000;

    const now = Date.now();
    const oldTime1 = new Date(now - 2 * 60 * 60 * 1000); // 2h ago
    const oldTime2 = new Date(now - 90 * 60 * 1000);     // 1.5h ago
    const recentActive = new Date(now - 30 * 1000);      // 30s ago (protected!)
    const staleTmpTime = new Date(now - 2 * 60 * 60 * 1000);

    // Older filename timestamp, even though mtime is slightly newer than file2
    const file1 = path.join(cam1Dir, '2026-11-27_08-00-00.mp4');
    const file2 = path.join(cam2Dir, '2026-11-27_09-00-00.mp4');
    const file3 = path.join(cam1Dir, '2026-11-27_12-00-00.mp4'); // active/recent
    const activeTmp = path.join(cam1Dir, '2026-11-27_12-00-00.faststart.tmp.mp4');
    const staleTmp = path.join(cam1Dir, '2026-11-27_07-00-00.faststart.tmp.mp4');

    await createFileWithSizeAndTime(file1, 6000, oldTime2);     // 6000 bytes, oldest name
    await createFileWithSizeAndTime(file2, 6000, oldTime1);     // 6000 bytes, newer name
    await createFileWithSizeAndTime(file3, 6000, recentActive); // 6000 bytes, protected active
    await createFileWithSizeAndTime(activeTmp, 4000, recentActive);
    await createFileWithSizeAndTime(staleTmp, 4000, staleTmpTime);

    const deletedPathsCalls = [];
    const origGetAllStorages = database.getAllStorages;
    const origDeleteByPaths = database.deleteRecordingsByPaths;

    database.getAllStorages = async () => [{
      id: 1,
      name: 'TestStorage',
      path: storageDir,
      max_gb: 12000 / (1024 * 1024 * 1024), // max = 12000 bytes, total = 18000 bytes -> must free 6000 bytes
    }];
    database.deleteRecordingsByPaths = async (paths, storageId) => {
      deletedPathsCalls.push({ paths, storageId });
      return { deleted: paths.length };
    };

    try {
      await storage.cleanupStorage();
    } finally {
      database.getAllStorages = origGetAllStorages;
      database.deleteRecordingsByPaths = origDeleteByPaths;
    }

    assert.strictEqual(fs.existsSync(file1), false, 'Oldest recording by filename timestamp should be deleted');
    assert.strictEqual(fs.existsSync(file2), true, 'Newer recording should remain once quota satisfied');
    assert.strictEqual(fs.existsSync(file3), true, 'Active/recent recording should remain protected');
    assert.strictEqual(fs.existsSync(activeTmp), true, 'Recent temp file should not be deleted');
    assert.strictEqual(fs.existsSync(staleTmp), false, 'Stale temp file should be deleted');

    assert.strictEqual(deletedPathsCalls.length, 1);
    assert.deepStrictEqual(deletedPathsCalls[0], {
      paths: ['/recordings/cam_1/2026-11-27_08-00-00.mp4'],
      storageId: 1,
    });
  });

  await t.test('cleanupStorage protects active files even if quota would otherwise require deleting them', async () => {
    const storageDir = path.join(tmpRoot, 'stor-active');
    const cam1Dir = path.join(storageDir, 'cam_1');

    config.STORAGE_CLEANUP_BUFFER_GB = 0;
    config.STORAGE_MIN_FREE_GB = 0;
    config.STORAGE_ACTIVE_FILE_PROTECT_MS = 5 * 60 * 1000;

    const recentActive = new Date(Date.now() - 10 * 1000);
    const activeFile = path.join(cam1Dir, '2026-11-27_12-30-00.mp4');
    await createFileWithSizeAndTime(activeFile, 10000, recentActive);

    const origGetAllStorages = database.getAllStorages;
    const origDeleteByPaths = database.deleteRecordingsByPaths;
    database.getAllStorages = async () => [{
      id: 2,
      name: 'ActiveTest',
      path: storageDir,
      max_gb: 1000 / (1024 * 1024 * 1024),
    }];
    database.deleteRecordingsByPaths = async () => ({ deleted: 0 });

    try {
      await storage.cleanupStorage();
    } finally {
      database.getAllStorages = origGetAllStorages;
      database.deleteRecordingsByPaths = origDeleteByPaths;
    }

    assert.strictEqual(fs.existsSync(activeFile), true, 'Active file must never be deleted');
  });

  await t.test('cleanupStorage triggers on low physical disk space even when under max_gb', async () => {
    const storageDir = path.join(tmpRoot, 'stor-lowdisk');
    const cam1Dir = path.join(storageDir, 'cam_1');

    config.STORAGE_CLEANUP_BUFFER_GB = 0;
    config.STORAGE_MIN_FREE_GB = 10; // minFreeBytes = min(10GB, 5% of total)
    config.STORAGE_ACTIVE_FILE_PROTECT_MS = 60 * 1000;

    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const file1 = path.join(cam1Dir, '2026-11-27_06-00-00.mp4');
    await createFileWithSizeAndTime(file1, 8000, oldTime);

    // Mock disk: total = 200000 bytes -> 5% = 10000 bytes min free; available = 5000 bytes -> deficit 5000 bytes
    fsp.statfs = async () => ({
      bsize: 1000,
      blocks: 200,
      bavail: 5,
    });

    const deletedPathsCalls = [];
    const origGetAllStorages = database.getAllStorages;
    const origDeleteByPaths = database.deleteRecordingsByPaths;
    database.getAllStorages = async () => [{
      id: 3,
      name: 'LowDiskStorage',
      path: storageDir,
      max_gb: 500, // plenty of quota left, only physical disk is low
    }];
    database.deleteRecordingsByPaths = async (paths, storageId) => {
      deletedPathsCalls.push({ paths, storageId });
      return { deleted: paths.length };
    };

    try {
      await storage.cleanupStorage();
    } finally {
      database.getAllStorages = origGetAllStorages;
      database.deleteRecordingsByPaths = origDeleteByPaths;
      fsp.statfs = async () => ({
        bsize: 4096,
        blocks: 1000 * 1024 * 256,
        bavail: 500 * 1024 * 256,
      });
    }

    assert.strictEqual(fs.existsSync(file1), false, 'Old file should be deleted when physical disk is below minFreeBytes');
    assert.strictEqual(deletedPathsCalls.length, 1);
  });

  await t.test('cleanupStorage skips overlapping runs when already in progress', async () => {
    let resolveStorages;
    let callCount = 0;
    const origGetAllStorages = database.getAllStorages;
    database.getAllStorages = () => {
      callCount++;
      return new Promise((resolve) => {
        resolveStorages = resolve;
      });
    };

    try {
      const firstRun = storage.cleanupStorage();
      // Let firstRun enter await database.getAllStorages()
      await new Promise(r => setImmediate(r));
      const secondRun = storage.cleanupStorage();
      await secondRun;

      assert.strictEqual(callCount, 1, 'Overlapping cleanup call should be skipped');
      resolveStorages([]);
      await firstRun;
    } finally {
      database.getAllStorages = origGetAllStorages;
    }
  });

  await t.test('database.deleteRecordingsByPaths batch deletes and respects storage_id filter', async () => {
    const testDbPath = path.join(tmpRoot, 'test-batch.db');
    config.DB_TYPE = 'sqlite';
    process.env.DB_FILE = testDbPath;
    await database.close().catch(() => {});
    await database.init();

    const s1 = await database.addStorage({ name: 'S1', path: path.join(tmpRoot, 's1'), max_gb: 100 });
    const s2 = await database.addStorage({ name: 'S2', path: path.join(tmpRoot, 's2'), max_gb: 100 });
    const cam = await database.addCamera({ name: 'Cam1', ip_address: '1.1.1.1', rtsp_url: 'rtsp://x', storage_id: s1.id });

    await database.addRecording({
      camera_id: cam.id,
      storage_id: s1.id,
      file_path: '/recordings/cam_1/a.mp4',
      timestamp: 1000,
      duration: 180,
    });
    await database.addRecording({
      camera_id: cam.id,
      storage_id: s2.id,
      file_path: '/recordings/cam_1/b.mp4',
      timestamp: 2000,
      duration: 180,
    });
    await database.addRecording({
      camera_id: cam.id,
      storage_id: null,
      file_path: '/recordings/cam_1/c.mp4',
      timestamp: 3000,
      duration: 180,
    });

    // Deleting with storage_id = s1.id should delete a.mp4 (s1) and c.mp4 (NULL), NOT b.mp4 (s2)
    const res = await database.deleteRecordingsByPaths([
      '/recordings/cam_1/a.mp4',
      '/recordings/cam_1/b.mp4',
      '/recordings/cam_1/c.mp4',
    ], s1.id);

    assert.strictEqual(res.deleted, 2);
    const remaining = await database.getRecordingsByCameraId(cam.id);
    assert.strictEqual(remaining.length, 1);
    assert.strictEqual(remaining[0].file_path, '/recordings/cam_1/b.mp4');
  });

  await t.test('recorder startDirWatcher ignores historical files and enqueues previous segment on new segment creation', async () => {
    const watchDir = path.join(tmpRoot, 'watch-cam-1');
    const historicalFile = path.join(watchDir, '2026-11-11_07-44-13.mp4');
    await createFileWithSizeAndTime(historicalFile, 1024, new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));

    const enqueued = [];
    const origEnqueue = postProcessor.enqueueRemuxJob;
    postProcessor.enqueueRemuxJob = (filePath) => {
      enqueued.push(filePath);
    };

    try {
      recorder._startDirWatcher(watchDir);
      // Give fs.watch a brief moment to attach
      await new Promise(r => setTimeout(r, 100));

      // Unlinking historical file should NOT enqueue anything
      await fsp.unlink(historicalFile);
      await new Promise(r => setTimeout(r, 100));
      assert.strictEqual(enqueued.length, 0);

      // Creating .tmp.mp4 should NOT trigger enqueue
      const tmpFile = path.join(watchDir, '2026-11-27_13-00-00.faststart.tmp.mp4');
      await fsp.writeFile(tmpFile, Buffer.alloc(100));
      await new Promise(r => setTimeout(r, 100));
      assert.strictEqual(enqueued.length, 0);

      // Creating segment 1 then segment 2 should enqueue segment 1
      const seg1 = path.join(watchDir, '2026-11-27_13-00-00.mp4');
      const seg2 = path.join(watchDir, '2026-11-27_13-03-00.mp4');
      await fsp.writeFile(seg1, Buffer.alloc(100));
      await new Promise(r => setTimeout(r, 150));
      await fsp.writeFile(seg2, Buffer.alloc(100));
      await new Promise(r => setTimeout(r, 200));

      assert.strictEqual(enqueued.length, 1);
      assert.strictEqual(enqueued[0], seg1);
    } finally {
      postProcessor.enqueueRemuxJob = origEnqueue;
      await recorder.stopAllRecordings();
    }
  });
});
