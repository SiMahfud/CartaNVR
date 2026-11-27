// lib/database.js

const sqlite3 = require('sqlite3');
// const mysql = require('mysql2/promise'); // Lazy loaded in init()
const bcrypt = require('bcryptjs');
const config = require('./config');
const dbEmitter = require('./db-events');

let db;
let isMysql;
let initialized = false;

async function init() {
  if (initialized) return;

  isMysql = config.DB_TYPE === 'mysql';

  if (isMysql) {
    const mysql = require('mysql2/promise');
    db = await mysql.createPool(config.MYSQL_CONFIG);

    // MySQL Initial Schema
    await db.execute(`CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL
    )`);

    await db.execute(`CREATE TABLE IF NOT EXISTS storages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      path VARCHAR(255) NOT NULL UNIQUE,
      max_gb INT NOT NULL
    )`);

    await db.execute(`CREATE TABLE IF NOT EXISTS cameras (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      ip_address VARCHAR(255) NOT NULL,
      rtsp_url VARCHAR(255) NOT NULL,
      storage_id INT,
      is_hevc TINYINT(1) DEFAULT 0,
      enabled TINYINT(1) DEFAULT 1,
      stream_method VARCHAR(20) DEFAULT 'dash',
      has_audio TINYINT(1) DEFAULT 0
    )`);

    // MySQL Migration
    const [columns] = await db.execute("SHOW COLUMNS FROM cameras LIKE 'enabled'");
    if (columns.length === 0) {
      await db.execute("ALTER TABLE cameras ADD COLUMN enabled TINYINT(1) DEFAULT 1");
    }

    const [methodCol] = await db.execute("SHOW COLUMNS FROM cameras LIKE 'stream_method'");
    if (methodCol.length === 0) {
      await db.execute("ALTER TABLE cameras ADD COLUMN stream_method VARCHAR(20) DEFAULT 'dash'");
    }

    const [audioCol] = await db.execute("SHOW COLUMNS FROM cameras LIKE 'has_audio'");
    if (audioCol.length === 0) {
      await db.execute("ALTER TABLE cameras ADD COLUMN has_audio TINYINT(1) DEFAULT 0");
    }

    await db.execute(`CREATE TABLE IF NOT EXISTS recordings (
      id INT AUTO_INCREMENT PRIMARY KEY,
      camera_id INT NOT NULL,
      storage_id INT,
      file_path VARCHAR(255) NOT NULL UNIQUE,
      timestamp BIGINT NOT NULL,
      duration FLOAT NOT NULL,
      INDEX idx_recordings_timestamp (timestamp),
      INDEX idx_recordings_camera_id (camera_id),
      INDEX idx_recordings_storage_id (storage_id)
    )`);

    // MySQL Migration: add storage_id to recordings if not exists
    try {
      await db.execute('ALTER TABLE recordings ADD COLUMN storage_id INT AFTER camera_id');
    } catch (e) {
      if (e.code !== 'ER_DUP_FIELDNAME') throw e;
    }
    try {
      await db.execute('CREATE INDEX idx_recordings_storage_id ON recordings(storage_id)');
    } catch (e) {
      if (e.code !== 'ER_DUP_KEYNAME') throw e;
    }
    try {
      // Backfill: set storage_id from camera's current storage_id for existing recordings
      await db.execute('UPDATE recordings r JOIN cameras c ON r.camera_id = c.id SET r.storage_id = c.storage_id WHERE r.storage_id IS NULL');
    } catch (e) {
      // Ignore backfill errors if any
    }

    await db.execute(`CREATE TABLE IF NOT EXISTS settings (
      setting_key VARCHAR(255) PRIMARY KEY,
      setting_value TEXT
    )`);

    await db.execute(`CREATE TABLE IF NOT EXISTS remote_nodes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      url VARCHAR(255) NOT NULL,
      label VARCHAR(255) NOT NULL,
      api_key VARCHAR(255) NOT NULL
    )`);
  } else {
    const dbFile = process.env.DB_FILE || (process.env.NODE_ENV === 'test' ? './nvr_test.db' : './nvr.db');
    // Use verbose mode only in development for better performance in production
    if (process.env.NODE_ENV === 'development') {
      sqlite3.verbose();
    }
    db = new sqlite3.Database(dbFile);
    await new Promise((resolve, reject) => {
      db.serialize(() => {
        // Enable foreign key enforcement
        db.run('PRAGMA foreign_keys = ON');
        db.run(`CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE,
          password TEXT NOT NULL
        )`);
        db.run(`CREATE TABLE IF NOT EXISTS storages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE,
          max_gb INTEGER NOT NULL
        )`);
        db.run(`CREATE TABLE IF NOT EXISTS cameras (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          ip_address TEXT NOT NULL,
          rtsp_url TEXT NOT NULL,
          storage_id INTEGER,
          is_hevc BOOLEAN DEFAULT 0,
          enabled BOOLEAN DEFAULT 1,
          stream_method TEXT DEFAULT 'dash',
          has_audio BOOLEAN DEFAULT 0,
          FOREIGN KEY(storage_id) REFERENCES storages(id) ON DELETE SET NULL
        )`);
        db.run(`CREATE TABLE IF NOT EXISTS recordings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          camera_id INTEGER NOT NULL,
          storage_id INTEGER,
          file_path TEXT NOT NULL UNIQUE,
          timestamp INTEGER NOT NULL,
          duration REAL NOT NULL,
          FOREIGN KEY(camera_id) REFERENCES cameras(id) ON DELETE CASCADE,
          FOREIGN KEY(storage_id) REFERENCES storages(id) ON DELETE SET NULL
        )`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_recordings_timestamp ON recordings(timestamp)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_recordings_camera_id ON recordings(camera_id)`);
        db.run(`CREATE INDEX IF NOT EXISTS idx_recordings_storage_id ON recordings(storage_id)`);

        db.run(`CREATE TABLE IF NOT EXISTS settings (
          setting_key TEXT PRIMARY KEY,
          setting_value TEXT
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS remote_nodes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          url TEXT NOT NULL,
          label TEXT NOT NULL,
          api_key TEXT NOT NULL
        )`);

        // Migrations for SQLite
        db.all("PRAGMA table_info(cameras)", (err, columns) => {
          if (!err && columns) {
            if (!columns.some(col => col.name === 'storage_id')) {
              db.run('ALTER TABLE cameras ADD COLUMN storage_id INTEGER REFERENCES storages(id) ON DELETE SET NULL');
            }
            if (!columns.some(col => col.name === 'is_hevc')) {
              db.run('ALTER TABLE cameras ADD COLUMN is_hevc BOOLEAN DEFAULT 0');
            }
            if (!columns.some(col => col.name === 'enabled')) {
              db.run('ALTER TABLE cameras ADD COLUMN enabled BOOLEAN DEFAULT 1');
            }
            if (!columns.some(col => col.name === 'stream_method')) {
              db.run("ALTER TABLE cameras ADD COLUMN stream_method TEXT DEFAULT 'dash'");
            }
            if (!columns.some(col => col.name === 'has_audio')) {
              db.run("ALTER TABLE cameras ADD COLUMN has_audio BOOLEAN DEFAULT 0");
            }
          }

          // Migration: add storage_id to recordings if not exists
          db.all("PRAGMA table_info(recordings)", (err2, recCols) => {
            if (!err2 && recCols) {
              if (!recCols.some(col => col.name === 'storage_id')) {
                db.run('ALTER TABLE recordings ADD COLUMN storage_id INTEGER REFERENCES storages(id) ON DELETE SET NULL', () => {
                  db.run('CREATE INDEX IF NOT EXISTS idx_recordings_storage_id ON recordings(storage_id)', () => {
                    // Backfill: set storage_id from camera's current storage_id for existing recordings
                    db.run('UPDATE recordings SET storage_id = (SELECT storage_id FROM cameras WHERE cameras.id = recordings.camera_id) WHERE storage_id IS NULL', () => {
                      resolve();
                    });
                  });
                });
              } else {
                resolve();
              }
            } else {
              resolve();
            }
          });
        });
      });
    });
  }
  initialized = true;
}

function checkInitialized() {
  if (!initialized) {
    throw new Error('Database not initialized. Call init() first.');
  }
}

// Remove immediate initialization
// init().catch(err => console.error('Database initialization failed:', err));

// --- Helper for queries ---
async function runQuery(sql, params = []) {
  checkInitialized();
  if (isMysql) {
    const [rows] = await db.execute(sql, params);
    return rows;
  } else {
    return new Promise((resolve, reject) => {
      db.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }
}

async function runGet(sql, params = []) {
  checkInitialized();
  if (isMysql) {
    const [rows] = await db.execute(sql, params);
    return rows[0] || null;
  } else {
    return new Promise((resolve, reject) => {
      db.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
  }
}

async function runInsert(sql, params = []) {
  checkInitialized();
  if (isMysql) {
    const [result] = await db.execute(sql, params);
    return result.insertId;
  } else {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve(this.lastID);
      });
    });
  }
}

async function runUpdate(sql, params = []) {
  checkInitialized();
  if (isMysql) {
    const [result] = await db.execute(sql, params);
    return result.affectedRows;
  } else {
    return new Promise((resolve, reject) => {
      db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve(this.changes);
      });
    });
  }
}

// --- Fungsi untuk User ---

async function findUserByUsername(username) {
  return runGet('SELECT * FROM users WHERE username = ?', [username]);
}

async function findUserById(id) {
  return runGet('SELECT * FROM users WHERE id = ?', [id]);
}

async function createUser(user) {
  const hashedPassword = await bcrypt.hash(user.password, 10);
  const id = await runInsert('INSERT INTO users (username, password) VALUES (?, ?)', [user.username, hashedPassword]);
  return { id, username: user.username };
}

// --- Fungsi untuk Storage ---

async function getAllStorages() {
  return runQuery('SELECT * FROM storages ORDER BY name ASC');
}

async function addStorage(storage) {
  const { name, path, max_gb } = storage;
  const id = await runInsert('INSERT INTO storages (name, path, max_gb) VALUES (?, ?, ?)', [name, path, max_gb]);
  return { id, ...storage };
}

async function updateStorage(id, storage) {
  const { name, path, max_gb } = storage;
  await runUpdate('UPDATE storages SET name = ?, path = ?, max_gb = ? WHERE id = ?', [name, path, max_gb, id]);
  return { id, ...storage };
}

async function deleteStorage(id) {
  await runUpdate('DELETE FROM storages WHERE id = ?', [id]);
  return { id };
}

// --- Fungsi untuk rekaman ---

async function addRecording(recording) {
  const { camera_id, storage_id, file_path, timestamp, duration } = recording;
  const sql = isMysql
    ? 'INSERT IGNORE INTO recordings (camera_id, storage_id, file_path, timestamp, duration) VALUES (?, ?, ?, ?, ?)'
    : 'INSERT OR IGNORE INTO recordings (camera_id, storage_id, file_path, timestamp, duration) VALUES (?, ?, ?, ?, ?)';

  const id = await runInsert(sql, [camera_id, storage_id || null, file_path, timestamp, duration]);
  return { id, ...recording };
}

async function getRecordings(cameraId, startTime, endTime) {
  const query = `
      SELECT r.file_path as file, r.timestamp, r.duration, r.storage_id,
             s.path as storage_path
      FROM recordings r
      LEFT JOIN storages s ON r.storage_id = s.id
      WHERE r.camera_id = ? AND r.timestamp >= ? AND r.timestamp <= ?
      ORDER BY r.timestamp ASC
  `;
  const rows = await runQuery(query, [cameraId, startTime, endTime]);
  return rows.map(row => {
    const pathParts = row.file.replace(/\\/g, '/').split('/');
    const camFolderIndex = pathParts.findIndex(part => part.startsWith('cam_'));
    if (camFolderIndex === -1) {
      return { ...row, file: '' };
    }
    const relativePath = pathParts.slice(camFolderIndex).join('/');
    return {
      file: `/api/recordings/${relativePath}${row.storage_id ? `?storage_id=${row.storage_id}` : ''}`,
      timestamp: row.timestamp,
      duration: row.duration,
      storage_id: row.storage_id,
    };
  });
}

async function getRecordingsByCameraId(cameraId) {
  return runQuery('SELECT r.file_path, r.storage_id, s.path as storage_path FROM recordings r LEFT JOIN storages s ON r.storage_id = s.id WHERE r.camera_id = ?', [cameraId]);
}

async function getRecordingPathsByCameraId(cameraId) {
  return runQuery('SELECT file_path FROM recordings WHERE camera_id = ?', [cameraId]);
}

async function getRecordingsByStorageId(storageId) {
  return runQuery('SELECT r.*, s.path as storage_path FROM recordings r LEFT JOIN storages s ON r.storage_id = s.id WHERE r.storage_id = ?', [storageId]);
}

async function getStorageById(id) {
  return runGet('SELECT * FROM storages WHERE id = ?', [id]);
}

async function deleteRecordingByPath(filePath) {
  const changes = await runUpdate('DELETE FROM recordings WHERE file_path = ?', [filePath]);
  return { deleted: changes };
}

async function deleteRecordingsByPaths(filePaths, storageId = null) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { deleted: 0 };
  }

  const CHUNK_SIZE = 200;
  let totalDeleted = 0;

  for (let i = 0; i < filePaths.length; i += CHUNK_SIZE) {
    const chunk = filePaths.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');

    if (storageId !== null && storageId !== undefined) {
      const sql = `DELETE FROM recordings WHERE file_path IN (${placeholders}) AND (storage_id = ? OR storage_id IS NULL)`;
      totalDeleted += await runUpdate(sql, [...chunk, storageId]);
    } else {
      const sql = `DELETE FROM recordings WHERE file_path IN (${placeholders})`;
      totalDeleted += await runUpdate(sql, chunk);
    }
  }

  return { deleted: totalDeleted };
}

async function deleteAllRecordingsFromDB() {
  const changes = await runUpdate('DELETE FROM recordings');
  return { deleted: changes };
}

// --- Fungsi untuk kamera ---

async function getAllCameras() {
  const rows = await runQuery('SELECT c.*, s.name as storage_name, s.path as storage_path FROM cameras c LEFT JOIN storages s ON c.storage_id = s.id ORDER BY c.name ASC');
  return rows.map(c => ({ ...c, is_hevc: !!c.is_hevc, enabled: !!c.enabled, has_audio: !!c.has_audio }));
}

async function addCamera(camera) {
  const { name, ip_address, rtsp_url, storage_id, is_hevc, enabled, stream_method, has_audio } = camera;
  const id = await runInsert('INSERT INTO cameras (name, ip_address, rtsp_url, storage_id, is_hevc, enabled, stream_method, has_audio) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    name ?? null,
    ip_address ?? null,
    rtsp_url ?? null,
    storage_id ?? null,
    is_hevc ? 1 : 0,
    enabled !== false ? 1 : 0,
    stream_method || 'dash',
    has_audio ? 1 : 0
  ]);
  return { id, ...camera };
}

async function getCameraById(id) {
  const row = await runGet('SELECT c.*, s.name as storage_name, s.path as storage_path FROM cameras c LEFT JOIN storages s ON c.storage_id = s.id WHERE c.id = ?', [id]);
  if (row) {
    return { ...row, is_hevc: !!row.is_hevc, enabled: !!row.enabled, has_audio: !!row.has_audio };
  }
  return null;
}

async function updateCamera(id, camera) {
  const { name, rtsp_url, storage_id, is_hevc, enabled, stream_method, has_audio } = camera;
  await runUpdate('UPDATE cameras SET name = ?, rtsp_url = ?, storage_id = ?, is_hevc = ?, enabled = ?, stream_method = ?, has_audio = ? WHERE id = ?', [
    name ?? null,
    rtsp_url ?? null,
    storage_id ?? null,
    is_hevc ? 1 : 0,
    enabled ? 1 : 0,
    stream_method || 'dash',
    has_audio ? 1 : 0,
    id
  ]);
  return { id, ...camera };
}

async function deleteCamera(id) {
  await runUpdate('DELETE FROM cameras WHERE id = ?', [id]);
  return { id };
}

async function deleteRecordingsByCameraId(cameraId) {
  const changes = await runUpdate('DELETE FROM recordings WHERE camera_id = ?', [cameraId]);
  return { deleted: changes };
}

// --- Fungsi untuk Settings ---

async function getSetting(key) {
  const row = await runGet('SELECT setting_value FROM settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : null;
}

async function getAllSettings() {
  const rows = await runQuery('SELECT * FROM settings');
  const settings = {};
  rows.forEach(row => {
    settings[row.setting_key] = row.setting_value;
  });
  return settings;
}

async function setSetting(key, value) {
  checkInitialized();
  if (isMysql) {
    await db.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?', [key, value, value]);
  } else {
    await runUpdate('INSERT OR REPLACE INTO settings (setting_key, setting_value) VALUES (?, ?)', [key, value]);
  }
  dbEmitter.emit('settingChanged', key, value);
}

// --- Fungsi untuk Remote Nodes ---

async function getAllRemoteNodes() {
  return runQuery('SELECT * FROM remote_nodes ORDER BY label ASC');
}

async function addRemoteNode(node) {
  const { url, label, api_key } = node;
  const id = await runInsert('INSERT INTO remote_nodes (url, label, api_key) VALUES (?, ?, ?)', [url, label, api_key]);
  dbEmitter.emit('remoteNodesChanged');
  return { id, ...node };
}

async function updateRemoteNode(id, node) {
  const { url, label, api_key } = node;
  await runUpdate('UPDATE remote_nodes SET url = ?, label = ?, api_key = ? WHERE id = ?', [url, label, api_key, id]);
  dbEmitter.emit('remoteNodesChanged');
  return { id, ...node };
}

async function deleteRemoteNode(id) {
  await runUpdate('DELETE FROM remote_nodes WHERE id = ?', [id]);
  dbEmitter.emit('remoteNodesChanged');
  return { id };
}

async function close() {
  if (!initialized) return;
  if (isMysql) {
    await db.end();
  } else {
    return new Promise((resolve, reject) => {
      db.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  initialized = false;
}

module.exports = {
  init,
  events: dbEmitter,
  // DB Type export for testing
  get DB_TYPE() { return isMysql ? 'mysql' : 'sqlite'; },
  // User functions
  findUserByUsername,
  findUserById,
  createUser,
  // Storage functions
  getAllStorages,
  getStorageById,
  addStorage,
  updateStorage,
  deleteStorage,
  // Camera functions
  getAllCameras,
  addCamera,
  getCameraById,
  updateCamera,
  deleteCamera,
  deleteRecordingsByCameraId,
  // Recording functions
  addRecording,
  getRecordings,
  deleteRecordingByPath,
  deleteRecordingsByPaths,
  getRecordingsByCameraId,
  getRecordingPathsByCameraId,
  getRecordingsByStorageId,
  deleteAllRecordingsFromDB,
  // Settings functions
  getSetting,
  getAllSettings,
  setSetting,
  // Remote Nodes functions
  getAllRemoteNodes,
  addRemoteNode,
  updateRemoteNode,
  deleteRemoteNode,
  // Helper
  isInitialized: () => initialized,
  // Close function
  close,
};
