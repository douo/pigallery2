import * as fs from 'node:fs';
import {promises as fsp} from 'node:fs';
import * as path from 'node:path';
import {ProjectPath} from '../../ProjectPath';
import {Config} from '../../../common/config/private/Config';
import {Logger} from '../../Logger';
import {ThumbnailCacheStatsDTO} from '../../../common/entities/UserStateDTO';
import {SQLConnection} from '../database/SQLConnection';
import {ProjectedDirectoryCacheEntity} from '../database/enitites/ProjectedDirectoryCacheEntity';
import {PhotoProcessing} from './fileprocessing/PhotoProcessing';
import {ObjectManagers} from '../ObjectManagers';
import {IObjectManager} from '../database/IObjectManager';

const LOG_TAG = '[ThumbnailCacheManager]';

interface BetterSqlite3Statement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface BetterSqlite3Db {
  pragma(sql: string): unknown;
  exec(sql: string): void;
  prepare(sql: string): BetterSqlite3Statement;
  transaction<T>(fn: (arg: T) => void): (arg: T) => void;
  close(): void;
}

type BetterSqlite3Ctor = new (filename: string) => BetterSqlite3Db;

interface ThumbEntryRow {
  rel_path: string;
  size_bytes: number;
  last_accessed: number;
}

export class ThumbnailCacheManager implements IObjectManager {
  private static readonly FLUSH_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
  private static readonly CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
  private static readonly EVICT_BATCH_SIZE = 1000;

  private db: BetterSqlite3Db | null = null;
  private dbPath = '';
  private totalBytes = 0;
  private fileCount = 0;
  private protectedCoversCount = 0;
  private pendingTouches = new Map<string, number>();
  private evictingPromise: Promise<{ evictedCount: number; evictedBytes: number }> | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private lastEvictionAt: number | null = null;
  private lastEvictedCount = 0;
  private lastEvictedBytes = 0;

  public async init(): Promise<void> {
    this.openDb();
    this.refreshCountersFromDb();

    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        try {
          this.flushPendingTouches();
        } catch (err) {
          Logger.warn(LOG_TAG, 'Failed flushing pending thumbnail access times:', err);
        }
      }, ThumbnailCacheManager.FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }

    if (!this.checkTimer) {
      this.checkTimer = setInterval(() => {
        this.evictIfNeeded().catch(err => {
          Logger.warn(LOG_TAG, 'Periodic thumbnail LRU check failed:', err);
        });
      }, ThumbnailCacheManager.CHECK_INTERVAL_MS);
      this.checkTimer.unref();
    }

    // Reconcile disk vs ledger asynchronously so startup is never blocked
    this.reconcilePromise = this.reconcileWithDisk().catch(err => {
      Logger.warn(LOG_TAG, 'Background thumbnail cache reconciliation failed:', err);
    });
  }

  public async cleanUp(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.checkTimer) {
      clearInterval(this.checkTimer);
      this.checkTimer = null;
    }
    if (this.evictingPromise) {
      await this.evictingPromise.catch(() => undefined);
    }
    if (this.reconcilePromise) {
      await this.reconcilePromise.catch(() => undefined);
      this.reconcilePromise = null;
    }
    try {
      this.flushPendingTouches();
    } catch {
      // ignore during shutdown
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }

  private openDb(): BetterSqlite3Db {
    const targetPath = path.join(ProjectPath.DBFolder, 'thumb-lru.sqlite');
    if (this.db && this.dbPath === targetPath) {
      return this.db;
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
    fs.mkdirSync(path.dirname(targetPath), {recursive: true});
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require('better-sqlite3') as BetterSqlite3Ctor;
    const db = new Database(targetPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = MEMORY');
    db.pragma('busy_timeout = 5000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS thumb_entries (
        rel_path TEXT PRIMARY KEY,
        size_bytes INTEGER NOT NULL,
        last_accessed INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_thumb_last_accessed ON thumb_entries(last_accessed ASC);
    `);
    this.db = db;
    this.dbPath = targetPath;
    return db;
  }

  private toRelPath(absThumbPath: string): string | null {
    const rel = path.relative(ProjectPath.TranscodedFolder, absThumbPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    return rel.split(path.sep).join('/');
  }

  private refreshCountersFromDb(): void {
    const db = this.openDb();
    const row = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total FROM thumb_entries').get() as {
      cnt: number;
      total: number;
    } | undefined;
    this.fileCount = row?.cnt ?? 0;
    this.totalBytes = row?.total ?? 0;
  }

  /**
   * Records a thumbnail cache hit in memory (flushed in batches every 3 minutes to avoid SSD wear and bypass relatime).
   */
  public recordAccess(absThumbPath: string): void {
    const rel = this.toRelPath(absThumbPath);
    if (!rel) {
      return;
    }
    this.pendingTouches.set(rel, Date.now());
  }

  /**
   * Records a newly generated thumbnail file and schedules LRU eviction if above configured limits.
   */
  public async recordGenerated(absThumbPath: string): Promise<void> {
    const rel = this.toRelPath(absThumbPath);
    if (!rel) {
      return;
    }
    let sizeBytes = 0;
    try {
      const stat = await fsp.stat(absThumbPath);
      sizeBytes = stat.size;
    } catch {
      return;
    }

    const db = this.openDb();
    const now = Date.now();
    const existing = db.prepare('SELECT size_bytes FROM thumb_entries WHERE rel_path = ?').get(rel) as { size_bytes: number } | undefined;
    db.prepare(`
      INSERT INTO thumb_entries (rel_path, size_bytes, last_accessed, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        last_accessed = excluded.last_accessed
    `).run(rel, sizeBytes, now, now);

    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.size_bytes + sizeBytes);
    } else {
      this.totalBytes += sizeBytes;
      this.fileCount += 1;
    }
    this.pendingTouches.delete(rel);

    const maxBytes = this.getMaxBytes();
    const maxFiles = this.getMaxFiles();
    if (this.totalBytes > maxBytes || this.fileCount > maxFiles) {
      this.evictIfNeeded().catch(err => {
        Logger.warn(LOG_TAG, 'Background thumbnail LRU eviction failed:', err);
      });
    }
  }

  public flushPendingTouches(): void {
    if (this.pendingTouches.size === 0 || !this.db) {
      return;
    }
    const entries = Array.from(this.pendingTouches.entries());
    this.pendingTouches.clear();

    const db = this.openDb();
    const updateStmt = db.prepare('UPDATE thumb_entries SET last_accessed = ? WHERE rel_path = ?');
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO thumb_entries (rel_path, size_bytes, last_accessed, created_at)
      VALUES (?, ?, ?, ?)
    `);
    const tx = db.transaction((items: [string, number][]) => {
      for (const [rel, ts] of items) {
        const res = updateStmt.run(ts, rel);
        if (res.changes === 0) {
          const abs = path.join(ProjectPath.TranscodedFolder, ...rel.split('/'));
          try {
            const st = fs.statSync(abs);
            const ins = insertStmt.run(rel, st.size, ts, Math.round(st.mtimeMs || ts));
            if (ins.changes > 0) {
              this.totalBytes += st.size;
              this.fileCount += 1;
            }
          } catch {
            // file may have been removed concurrently
          }
        }
      }
    });
    tx(entries);
  }

  public getMaxBytes(): number {
    return Math.max(1, Config.Media.Photo.cacheMaxSizeMB) * 1024 * 1024;
  }

  public getTargetBytes(): number {
    const max = this.getMaxBytes();
    const target = Math.max(1, Config.Media.Photo.cacheEvictTargetMB) * 1024 * 1024;
    return Math.min(target, Math.floor(max * 0.9));
  }

  public getMaxFiles(): number {
    return Math.max(100, Config.Media.Photo.cacheMaxInodes);
  }

  public async getStats(refreshProtected = false): Promise<ThumbnailCacheStatsDTO> {
    if (refreshProtected) {
      try {
        const covers = await this.loadProtectedCoverPaths();
        this.protectedCoversCount = covers.size;
      } catch {
        // ignore if DB not ready
      }
    }
    return {
      totalBytes: this.totalBytes,
      fileCount: this.fileCount,
      protectedCovers: this.protectedCoversCount,
      maxBytes: this.getMaxBytes(),
      targetBytes: this.getTargetBytes(),
      maxFiles: this.getMaxFiles(),
      evicting: this.evictingPromise !== null,
      lastEvictionAt: this.lastEvictionAt,
      lastEvictedCount: this.lastEvictedCount,
      lastEvictedBytes: this.lastEvictedBytes,
    };
  }

  /**
   * Builds the set of all directory cover thumbnail paths (standard + user custom covers)
   * which MUST NEVER be deleted by LRU eviction.
   */
  public async loadProtectedCoverPaths(): Promise<Set<string>> {
    const protectedSet = new Set<string>();
    const sizes = Config.Media.Photo.thumbnailSizes;
    const addMediaCovers = (dirPath: string, dirName: string, fileName: string): void => {
      const absMedia = path.join(ProjectPath.ImageFolder, dirPath, dirName, fileName);
      for (const size of sizes) {
        const thumbPath = PhotoProcessing.generateConvertedPath(absMedia, size);
        const rel = this.toRelPath(thumbPath);
        if (rel) {
          protectedSet.add(rel);
        }
      }
    };

    try {
      const conn = await SQLConnection.getConnection();
      const rows = await conn
        .getRepository(ProjectedDirectoryCacheEntity)
        .createQueryBuilder('cache')
        .innerJoin('cache.cover', 'cover')
        .innerJoin('cover.directory', 'coverDir')
        .select([
          'cover.name AS coverName',
          'coverDir.path AS dirPath',
          'coverDir.name AS dirName',
        ])
        .getRawMany<{ coverName: string; dirPath: string; dirName: string }>();
      for (const row of rows) {
        if (row.coverName && row.dirName != null && row.dirPath != null) {
          addMediaCovers(row.dirPath, row.dirName, row.coverName);
        }
      }
    } catch (err) {
      Logger.debug(LOG_TAG, 'Could not query directory covers for protection:', err);
    }

    // Also protect every user-pinned custom cover from user-state.sqlite
    try {
      const userState = ObjectManagers.getInstance().UserStateManager;
      if (userState) {
        const customCovers = userState.getCustomCoverRelPaths();
        for (const item of customCovers) {
          const absMedia = path.join(ProjectPath.ImageFolder, ...item.split('/'));
          for (const size of sizes) {
            const thumbPath = PhotoProcessing.generateConvertedPath(absMedia, size);
            const rel = this.toRelPath(thumbPath);
            if (rel) {
              protectedSet.add(rel);
            }
          }
        }
      }
    } catch (err) {
      Logger.debug(LOG_TAG, 'Could not query custom covers for protection:', err);
    }

    this.protectedCoversCount = protectedSet.size;
    return protectedSet;
  }

  public async evictIfNeeded(forceTargetBytes?: number): Promise<{ evictedCount: number; evictedBytes: number }> {
    const maxBytes = this.getMaxBytes();
    const maxFiles = this.getMaxFiles();
    const force = typeof forceTargetBytes === 'number';
    if (!force && this.totalBytes <= maxBytes && this.fileCount <= maxFiles) {
      return {evictedCount: 0, evictedBytes: 0};
    }

    if (this.evictingPromise) {
      return this.evictingPromise;
    }

    const targetBytes = force ? Math.max(0, forceTargetBytes) : this.getTargetBytes();
    const targetFiles = Math.floor(maxFiles * 0.85);

    this.evictingPromise = this.runEviction(targetBytes, targetFiles)
      .finally(() => {
        this.evictingPromise = null;
      });
    return this.evictingPromise;
  }

  private async runEviction(targetBytes: number, targetFiles: number): Promise<{ evictedCount: number; evictedBytes: number }> {
    this.flushPendingTouches();
    const protectedCovers = await this.loadProtectedCoverPaths();
    const db = this.openDb();
    let evictedCount = 0;
    let evictedBytes = 0;
    let offset = 0;
    const dirsToPrune = new Set<string>();

    const selectStmt = db.prepare(`
      SELECT rel_path, size_bytes, last_accessed
      FROM thumb_entries
      ORDER BY last_accessed ASC, rel_path ASC
      LIMIT ? OFFSET ?
    `);
    const deleteStmt = db.prepare('DELETE FROM thumb_entries WHERE rel_path = ?');
    const deleteBatchTx = db.transaction((paths: string[]) => {
      for (const p of paths) {
        deleteStmt.run(p);
      }
    });

    while (this.totalBytes > targetBytes || this.fileCount > targetFiles) {
      const batch = selectStmt.all(ThumbnailCacheManager.EVICT_BATCH_SIZE, offset) as ThumbEntryRow[];
      if (batch.length === 0) {
        break;
      }

      const toDeleteFromDb: string[] = [];
      let skippedInBatch = 0;

      for (const row of batch) {
        if (this.totalBytes <= targetBytes && this.fileCount <= targetFiles) {
          break;
        }
        if (protectedCovers.has(row.rel_path)) {
          skippedInBatch++;
          continue;
        }
        const absPath = path.join(ProjectPath.TranscodedFolder, ...row.rel_path.split('/'));
        try {
          await fsp.unlink(absPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            skippedInBatch++;
            continue;
          }
        }
        toDeleteFromDb.push(row.rel_path);
        dirsToPrune.add(path.dirname(absPath));
        this.totalBytes = Math.max(0, this.totalBytes - row.size_bytes);
        this.fileCount = Math.max(0, this.fileCount - 1);
        evictedCount++;
        evictedBytes += row.size_bytes;
      }

      if (toDeleteFromDb.length > 0) {
        deleteBatchTx(toDeleteFromDb);
      }

      // Advance offset only by the protected/skipped rows that remain in the ordered table
      offset += skippedInBatch;
      if (toDeleteFromDb.length === 0 && skippedInBatch === batch.length && batch.length < ThumbnailCacheManager.EVICT_BATCH_SIZE) {
        break;
      }
    }

    // Best-effort cleanup of now-empty directories under TranscodedFolder
    await this.pruneEmptyDirs(dirsToPrune);

    if (evictedCount > 0) {
      this.lastEvictionAt = Date.now();
      this.lastEvictedCount = evictedCount;
      this.lastEvictedBytes = evictedBytes;
      Logger.info(
        LOG_TAG,
        `LRU evicted ${evictedCount} thumbnails (${(evictedBytes / 1024 / 1024).toFixed(1)} MiB), ` +
        `remaining: ${(this.totalBytes / 1024 / 1024).toFixed(1)} MiB / ${this.fileCount} files (protected covers: ${protectedCovers.size})`
      );
    }

    return {evictedCount, evictedBytes};
  }

  private async pruneEmptyDirs(dirs: Set<string>): Promise<void> {
    const root = path.resolve(ProjectPath.TranscodedFolder);
    const sorted = Array.from(dirs).sort((a, b) => b.length - a.length);
    for (const startDir of sorted) {
      let current = path.resolve(startDir);
      while (current.startsWith(root + path.sep) && current !== root) {
        try {
          await fsp.rmdir(current);
          current = path.dirname(current);
        } catch {
          break;
        }
      }
    }
  }

  /**
   * Reconciles existing files on disk inside TranscodedFolder with thumb_entries table.
   */
  public async reconcileWithDisk(): Promise<void> {
    const root = ProjectPath.TranscodedFolder;
    if (!fs.existsSync(root)) {
      return;
    }
    const db = this.openDb();
    const existingRows = db.prepare('SELECT rel_path, size_bytes FROM thumb_entries').all() as { rel_path: string; size_bytes: number }[];
    const known = new Map<string, number>();
    for (const row of existingRows) {
      known.set(row.rel_path, row.size_bytes);
    }

    const seen = new Set<string>();
    const toUpsert: { rel: string; size: number; ts: number }[] = [];

    const stack: string[] = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, {withFileTypes: true});
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && !entry.name.includes('.part.')) {
          const rel = this.toRelPath(full);
          if (!rel) {
            continue;
          }
          seen.add(rel);
          if (!known.has(rel)) {
            try {
              const st = await fsp.stat(full);
              toUpsert.push({
                rel,
                size: st.size,
                ts: Math.round(Math.max(st.atimeMs || 0, st.mtimeMs || 0) || Date.now())
              });
            } catch {
              // ignore
            }
          }
        }
      }
    }

    const toRemove: string[] = [];
    for (const rel of known.keys()) {
      if (!seen.has(rel)) {
        toRemove.push(rel);
      }
    }

    if (toUpsert.length > 0 || toRemove.length > 0) {
      const upsertStmt = db.prepare(`
        INSERT INTO thumb_entries (rel_path, size_bytes, last_accessed, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(rel_path) DO UPDATE SET size_bytes = excluded.size_bytes
      `);
      const deleteStmt = db.prepare('DELETE FROM thumb_entries WHERE rel_path = ?');
      const tx = db.transaction(() => {
        for (const item of toUpsert) {
          upsertStmt.run(item.rel, item.size, item.ts, item.ts);
        }
        for (const rel of toRemove) {
          deleteStmt.run(rel);
        }
      });
      tx(undefined);
    }

    this.refreshCountersFromDb();
    await this.loadProtectedCoverPaths();
    Logger.debug(
      LOG_TAG,
      `Reconciled thumbnail cache: ${this.fileCount} files, ${(this.totalBytes / 1024 / 1024).toFixed(1)} MiB, ${this.protectedCoversCount} protected covers`
    );

    if (this.totalBytes > this.getMaxBytes() || this.fileCount > this.getMaxFiles()) {
      await this.evictIfNeeded();
    }
  }
}
