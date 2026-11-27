'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const config = require('./config');
const database = require('./database');
const logger = require('./logger');
const {
  sanitizeCamId,
  getVideoDuration,
  parseTimestampFromNameOrMtime,
} = require('./utils');

const GB_BYTES = 1024 * 1024 * 1024;
const DB_DELETE_BATCH_SIZE = 200;

let isCleaningUp = false;
let isSyncingDbToDisk = false;

function isTemporaryRecordingFile(fileName) {
  return /\.tmp\.mp4$/i.test(fileName);
}

function parseRecordingTimestamp(fileName, fallbackMtimeMs) {
  const match = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(fileName);
  if (match) {
    const [, y, m, d, H, M, S] = match;
    const ts = new Date(
      Number(y),
      Number(m) - 1,
      Number(d),
      Number(H),
      Number(M),
      Number(S)
    ).getTime();
    if (Number.isFinite(ts)) return ts;
  }
  return fallbackMtimeMs;
}

async function mapWithConcurrency(items, concurrency, worker) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency || 1, items.length));
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) break;
      results[current] = await worker(items[current], current);
    }
  }

  const workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

async function getDiskSpaceInfo(targetPath) {
  if (typeof fsp.statfs !== 'function') return null;
  try {
    const stats = await fsp.statfs(targetPath);
    const bsize = Number(stats.bsize) || 0;
    const blocks = Number(stats.blocks) || 0;
    const bavail = Number(stats.bavail) || 0;
    if (bsize <= 0 || blocks <= 0) return null;
    return {
      totalBytes: blocks * bsize,
      availableBytes: bavail * bsize,
    };
  } catch {
    return null;
  }
}

function getNumericConfig(key, fallback) {
  const val = Number(config[key]);
  return Number.isFinite(val) && val >= 0 ? val : fallback;
}

/** ====== SYNC FILE SYSTEM ↔ DB ====== */
async function syncExistingFilesOnce() {
  logger.log('storage', '[STORAGE] Running one-time sync for existing files...');
  let deletedCount = 0;
  try {
    const storages = await database.getAllStorages();
    for (const storage of storages) {
      if (!storage.path || !fs.existsSync(storage.path)) continue;

      let entries = [];
      try {
        entries = await fsp.readdir(storage.path, { withFileTypes: true });
      } catch (e) {
        continue;
      }

      const camDirs = entries.filter(e => e.isDirectory() && e.name.startsWith('cam_'));

      for (const d of camDirs) {
        const camId = sanitizeCamId(d.name.replace('cam_', ''));
        const camDir = path.join(storage.path, d.name);

        const existingRecordings = await database.getRecordingsByCameraId(camId);
        const existingPaths = new Set(existingRecordings.map(rec => rec.file_path));

        const filesOnDisk = (await fsp.readdir(camDir))
          .filter(f => f.endsWith('.mp4') && !isTemporaryRecordingFile(f));

        for (const file of filesOnDisk) {
          const relativePath = `/recordings/cam_${camId}/${file}`;
          if (existingPaths.has(relativePath)) continue;

          const filePath = path.join(camDir, file);
          try {
            const duration = await getVideoDuration(filePath);
            const timestamp = parseTimestampFromNameOrMtime(filePath);

            if (duration > 0 && Number.isFinite(timestamp)) {
              await database.addRecording({
                camera_id: camId,
                storage_id: storage.id,
                file_path: relativePath,
                timestamp,
                duration
              });
            } else {
              throw new Error('Invalid metadata (duration or timestamp)');
            }
          } catch (e) {
            deletedCount++;
            try {
              await fsp.unlink(filePath);
            } catch (delErr) {
              console.error(`[STORAGE-SYNC] Failed to delete corrupt file ${file}:`, delErr.message);
            }
          }
        }
      }
    }
  } catch (e) {
    console.error('[STORAGE] Error during one-time sync:', e);
  }

  if (deletedCount > 0) {
    logger.log('storage', `[STORAGE-SYNC] Deleted ${deletedCount} corrupt or incomplete file(s).`);
  }
  logger.log('storage', '[STORAGE] One-time sync finished.');
}

async function periodicSyncDbToDisk() {
  if (isSyncingDbToDisk) return;
  isSyncingDbToDisk = true;
  try {
    const statConcurrency = Math.max(1, getNumericConfig('STORAGE_STAT_CONCURRENCY', 32));
    const cameras = await database.getAllCameras();
    for (const camera of cameras) {
      const camId = sanitizeCamId(camera.id);
      const recs = await database.getRecordingsByCameraId(camId);
      const missingPaths = [];

      await mapWithConcurrency(recs, statConcurrency, async (rec) => {
        // Use the recording's own storage_path (from its storage_id),
        // falling back to camera's current storage_path
        const storagePath = rec.storage_path || camera.storage_path;
        if (!storagePath) return;

        const fileName = path.basename(rec.file_path);
        const absPath = path.join(storagePath, `cam_${camId}`, fileName);

        try {
          await fsp.access(absPath);
        } catch {
          missingPaths.push(rec.file_path);
        }
      });

      if (missingPaths.length > 0) {
        try {
          await database.deleteRecordingsByPaths(missingPaths);
          logger.log('storage', `[STORAGE-SYNC] Removed ${missingPaths.length} dead DB entries for cam_${camId}.`);
        } catch (e) {
          logger.log('storage', `[STORAGE-SYNC] Failed to remove dead DB entries for cam_${camId}:`, e.message);
        }
      }
    }
  } catch (e) {
    console.error('[STORAGE] periodicSyncDbToDisk error:', e);
  } finally {
    isSyncingDbToDisk = false;
  }
}

/** ====== CLEANUP STORAGE (ASYNC) ====== */
async function cleanupStorage() {
  if (isCleaningUp) {
    logger.log('storage', '[STORAGE] Cleanup already in progress, skipping overlapping run.');
    return;
  }

  isCleaningUp = true;
  logger.log('storage', '[STORAGE] Running cleanup...');
  try {
    const statConcurrency = Math.max(1, getNumericConfig('STORAGE_STAT_CONCURRENCY', 32));
    const configBufferBytes = getNumericConfig('STORAGE_CLEANUP_BUFFER_GB', 5) * GB_BYTES;
    const configMinFreeBytes = getNumericConfig('STORAGE_MIN_FREE_GB', 10) * GB_BYTES;
    const activeProtectMs = getNumericConfig('STORAGE_ACTIVE_FILE_PROTECT_MS', 5 * 60 * 1000);
    const tmpMaxAgeMs = getNumericConfig('STORAGE_TMP_MAX_AGE_MS', 60 * 60 * 1000);

    const storages = await database.getAllStorages();

    for (const storage of storages) {
      if (!storage.path || !fs.existsSync(storage.path)) continue;

      const maxGb = Number(storage.max_gb);
      const maxStorageBytes = Number.isFinite(maxGb) && maxGb > 0 ? maxGb * GB_BYTES : Infinity;

      let entries = [];
      try {
        entries = await fsp.readdir(storage.path, { withFileTypes: true });
      } catch (e) {
        continue;
      }

      const camDirs = entries.filter(e => e.isDirectory() && e.name.startsWith('cam_'));
      const candidateFiles = [];

      await mapWithConcurrency(camDirs, Math.min(statConcurrency, 16), async (d) => {
        let camId;
        try {
          camId = sanitizeCamId(d.name.replace('cam_', ''));
        } catch {
          return;
        }
        const camDir = path.join(storage.path, d.name);

        let files = [];
        try {
          files = await fsp.readdir(camDir);
        } catch (e) {
          return;
        }

        for (const file of files) {
          if (file.endsWith('.mp4')) {
            candidateFiles.push({
              filePath: path.join(camDir, file),
              fileName: file,
              camId,
              isTmp: isTemporaryRecordingFile(file),
            });
          }
        }
      });

      const nowMs = Date.now();
      let totalSize = 0;
      const allFiles = [];
      let staleTmpDeleted = 0;

      await mapWithConcurrency(candidateFiles, statConcurrency, async (item) => {
        try {
          const stats = await fsp.stat(item.filePath);
          if (item.isTmp) {
            if (nowMs - stats.mtimeMs > tmpMaxAgeMs) {
              try {
                await fsp.unlink(item.filePath);
                staleTmpDeleted++;
              } catch {
                // Ignore unlink errors for tmp files
              }
            }
            return;
          }

          totalSize += stats.size;
          allFiles.push({
            filePath: item.filePath,
            fileName: item.fileName,
            size: stats.size,
            mtime: stats.mtimeMs,
            sortTs: parseRecordingTimestamp(item.fileName, stats.mtimeMs),
            camId: item.camId,
          });
        } catch {
          // Ignore stat errors (e.g. file already removed)
        }
      });

      if (staleTmpDeleted > 0) {
        logger.log('storage', `[STORAGE] Removed ${staleTmpDeleted} stale temporary file(s) in '${storage.name}'.`);
      }

      const diskInfo = await getDiskSpaceInfo(storage.path);
      const minFreeBytes = diskInfo
        ? Math.min(configMinFreeBytes, Math.floor(diskInfo.totalBytes * 0.05))
        : 0;

      const overQuota = Number.isFinite(maxStorageBytes) && totalSize > maxStorageBytes;
      const lowDisk = diskInfo !== null && diskInfo.availableBytes < minFreeBytes;

      if (!overQuota && !lowDisk) continue;

      const quotaBufferBytes = Number.isFinite(maxStorageBytes)
        ? Math.min(configBufferBytes, Math.floor(maxStorageBytes * 0.05))
        : 0;
      const diskBufferBytes = diskInfo
        ? Math.min(configBufferBytes, Math.floor(diskInfo.totalBytes * 0.02))
        : 0;

      const bytesToFreeFromQuota = overQuota
        ? (totalSize - maxStorageBytes) + quotaBufferBytes
        : 0;
      const bytesToFreeFromDisk = lowDisk
        ? (minFreeBytes - diskInfo.availableBytes) + diskBufferBytes
        : 0;

      const bytesToFree = Math.max(bytesToFreeFromQuota, bytesToFreeFromDisk);
      if (bytesToFree <= 0) continue;

      logger.log(
        'storage',
        `[STORAGE] Storage '${storage.name}' cleanup triggered ` +
        `(used: ${(totalSize / GB_BYTES).toFixed(2)} GB / ${Number.isFinite(maxStorageBytes) ? storage.max_gb + ' GB' : 'unlimited'}` +
        `${diskInfo ? `, disk free: ${(diskInfo.availableBytes / GB_BYTES).toFixed(2)} GB` : ''}). ` +
        `Target to free: ${(bytesToFree / GB_BYTES).toFixed(2)} GB.`
      );

      const eligibleFiles = allFiles.filter(f => (nowMs - f.mtime) >= activeProtectMs);
      eligibleFiles.sort((a, b) => a.sortTs - b.sortTs || a.mtime - b.mtime);

      let freedBytes = 0;
      let deletedCount = 0;
      let pendingDbPaths = [];

      for (const oldestFile of eligibleFiles) {
        if (freedBytes >= bytesToFree) break;

        try {
          await fsp.unlink(oldestFile.filePath);
          freedBytes += oldestFile.size;
          deletedCount++;
          pendingDbPaths.push(`/recordings/cam_${oldestFile.camId}/${oldestFile.fileName}`);

          if (pendingDbPaths.length >= DB_DELETE_BATCH_SIZE) {
            await database.deleteRecordingsByPaths(pendingDbPaths, storage.id);
            pendingDbPaths = [];
          }
        } catch (e) {
          logger.log('storage', `[STORAGE] Failed deleting:`, oldestFile.filePath, e.message);
        }
      }

      if (pendingDbPaths.length > 0) {
        await database.deleteRecordingsByPaths(pendingDbPaths, storage.id);
      }

      if (deletedCount > 0) {
        logger.log(
          'storage',
          `[STORAGE] Deleted ${deletedCount} old file(s) (${(freedBytes / GB_BYTES).toFixed(2)} GB freed) in '${storage.name}'.`
        );
      }
    }
  } catch (e) {
    console.error('[STORAGE] cleanupStorage error:', e);
  } finally {
    isCleaningUp = false;
  }
}


module.exports = {
  syncExistingFilesOnce,
  periodicSyncDbToDisk,
  cleanupStorage,
};