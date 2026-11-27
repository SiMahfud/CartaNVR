'use strict';

/**
 * recorder.js
 * 
 * Bertindak sebagai orkestrator utama untuk memulai, menghentikan, dan mengelola
 * semua layanan terkait perekaman.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const database = require('./lib/database');
const logger = require('./lib/logger');
const postProcessor = require('./lib/post-processor.js');
const { syncExistingFilesOnce, periodicSyncDbToDisk, cleanupStorage } = require('./lib/storage.js');
const { startFFmpegForCamera, stopAllFFmpeg } = require('./lib/ffmpeg-manager.js');

const {
  CLEANUP_INTERVAL_MS,
  PERIODIC_SYNC_MS,
} = require('./lib/config');

// State internal modul recorder
const intervals = new Map();
const activeWatchers = new Map();
const lastFilePerDir = new Map();
const MAX_SEEN_FILES_PER_DIR = 100;

/**
 * Memulai watcher ringan (native fs.watch) pada direktori spesifik untuk memantau file video baru.
 * Tidak melakukan scan/lstat file lama saat startup sehingga hemat RAM & I/O untuk storage skala TB.
 * Ketika sebuah file baru dibuat oleh FFmpeg, file sebelumnya dianggap selesai ditulis dan masuk antrian post-processing.
 * @param {string} dirPath Path absolut ke direktori yang akan dipantau.
 */
function startDirWatcher(dirPath) {
  if (activeWatchers.has(dirPath)) return;

  logger.log('recorder', `[WATCHER] Memulai watcher untuk direktori: ${dirPath}`);
  const seenFiles = new Set();

  let watcher;
  try {
    watcher = fs.watch(dirPath, { persistent: true }, (eventType, filename) => {
      // Event 'rename' menandakan file baru dibuat (atau dihapus/direname)
      if (eventType !== 'rename' || !filename) return;
      if (!filename.endsWith('.mp4') || /\.tmp\.mp4$/i.test(filename)) return;

      const newFile = path.join(dirPath, filename);
      if (seenFiles.has(newFile)) return;
      seenFiles.add(newFile);

      fsp.stat(newFile).then((stats) => {
        if (!stats.isFile()) {
          seenFiles.delete(newFile);
          return;
        }

        // Batasi ukuran Set agar memori tetap kecil permanen
        if (seenFiles.size > MAX_SEEN_FILES_PER_DIR) {
          const oldest = seenFiles.values().next().value;
          if (oldest && oldest !== newFile) {
            seenFiles.delete(oldest);
          }
        }

        const previousFile = lastFilePerDir.get(dirPath);
        if (previousFile && previousFile !== newFile) {
          postProcessor.enqueueRemuxJob(previousFile);
        }
        lastFilePerDir.set(dirPath, newFile);
      }).catch(() => {
        // File sudah dihapus (mis. unlink oleh cleanupStorage) atau tidak dapat diakses
        seenFiles.delete(newFile);
      });
    });
  } catch (e) {
    console.error('[WATCHER] Gagal memulai watcher:', dirPath, e.message);
    return;
  }

  watcher.on('error', (e) => {
    console.error('[WATCHER] Error:', dirPath, e.message);
    try {
      watcher.close();
    } catch {}
    if (activeWatchers.get(dirPath) === watcher) {
      activeWatchers.delete(dirPath);
    }
  });

  activeWatchers.set(dirPath, watcher);
}

/**
 * Memulai semua proses perekaman, sinkronisasi, dan cleanup.
 */
async function startAllRecordings() {
  logger.log('recorder', '[RECORDER] Memulai semua layanan...');
  const cameras = await database.getAllCameras();
  if (!cameras || cameras.length === 0) {
    logger.log('recorder', '[RECORDER] Tidak ada kamera ditemukan di database.');
    return;
  }

  // 1. Sinkronisasi file yang mungkin sudah ada sebelumnya.
  await syncExistingFilesOnce();

  // 2. Mulai proses FFmpeg untuk setiap kamera yang enabled.
  cameras.forEach((cam) => {
    if (cam.enabled !== false) {
      startFFmpegForCamera(cam, startDirWatcher);
    } else {
      logger.log('recorder', `[RECORDER] Kamera ${cam.id} (${cam.name}) dinonaktifkan. Mewati...`);
    }
  });

  // 3. Mulai tugas periodik (cleanup dan sync DB).
  if (!intervals.has('cleanup')) {
    cleanupStorage(); // Jalankan sekali saat startup
    const cleanupInterval = setInterval(cleanupStorage, CLEANUP_INTERVAL_MS);
    intervals.set('cleanup', cleanupInterval);
  }

  if (!intervals.has('sync')) {
    const syncInterval = setInterval(periodicSyncDbToDisk, PERIODIC_SYNC_MS);
    intervals.set('sync', syncInterval);
  }
  logger.log('recorder', '[RECORDER] Semua layanan telah dimulai.');
}

/**
 * Menghentikan semua proses yang berjalan dengan aman.
 */
async function stopAllRecordings() {
  logger.log('recorder', '[RECORDER] Menghentikan semua layanan...');
  // 1. Hentikan semua watcher
  for (const [dir, watcher] of activeWatchers.entries()) {
    try {
      watcher.close();
    } catch (e) {
      console.error(`[WATCHER] Gagal menutup watcher untuk ${dir}:`, e.message);
    }
    activeWatchers.delete(dir);
    lastFilePerDir.delete(dir);
  }

  // 2. Hentikan semua tugas periodik
  for (const interval of intervals.values()) {
    clearInterval(interval);
  }
  intervals.clear();

  // 3. Hentikan semua proses FFmpeg
  await stopAllFFmpeg();

  // 4. Hentikan semua proses Post-Processing
  postProcessor.stopAllPostProcessing();

  logger.log('recorder', '[RECORDER] Semua layanan telah dihentikan.');
}

/**
 * Memulai perekaman untuk satu kamera tertentu.
 * @param {object} camera Objek kamera dari database.
 */
function startRecordingForCamera(camera) {
  if (camera.enabled === false) return;
  startFFmpegForCamera(camera, startDirWatcher);
}

/**
 * Menghentikan perekaman untuk satu kamera tertentu.
 * @param {number|string} cameraId ID kamera.
 * @param {string} storagePath Path storage kamera (opsional, untuk menutup watcher).
 */
async function stopRecordingForCamera(cameraId, storagePath) {
  const { stopFFmpegForCamera } = require('./lib/ffmpeg-manager.js');
  const { sanitizeCamId } = require('./lib/utils');

  // 1. Hentikan FFmpeg
  await stopFFmpegForCamera(cameraId);

  // 2. Hentikan watcher jika storagePath diketahui
  if (storagePath) {
    const camId = sanitizeCamId(cameraId);
    const dirPath = path.join(storagePath, `cam_${camId}`);
    const watcher = activeWatchers.get(dirPath);
    if (watcher) {
      try {
        watcher.close();
        activeWatchers.delete(dirPath);
        lastFilePerDir.delete(dirPath);
        logger.log('recorder', `[WATCHER] Watcher untuk ${dirPath} dihentikan.`);
      } catch (e) {
        console.error(`[WATCHER] Gagal menutup watcher untuk ${dirPath}:`, e.message);
      }
    }
  }
}

module.exports = {
  startAllRecordings,
  stopAllRecordings,
  startRecordingForCamera,
  stopRecordingForCamera,
  _startDirWatcher: startDirWatcher,
};
