import * as fs from 'node:fs';
import * as path from 'node:path';
import {ProjectPath} from '../../ProjectPath';
import {Logger} from '../../Logger';
import {IObjectManager} from './IObjectManager';
import {SQLConnection} from './SQLConnection';
import {DirectoryEntity} from './enitites/DirectoryEntity';
import {MediaEntity} from './enitites/MediaEntity';
import {ProjectedDirectoryCacheEntity} from './enitites/ProjectedDirectoryCacheEntity';
import {
  AgencySummaryDTO,
  DirUserStateDTO,
  DiscoverSetDTO,
  FavoriteMediaResponseDTO,
  HomeDashboardDTO,
  MediaUserStateDTO,
  UserStateBatchResponseDTO,
} from '../../../common/entities/UserStateDTO';
import {CoverPhotoDTO} from '../../../common/entities/PhotoDTO';
import {SessionContext} from '../SessionContext';
import {DiskManager} from '../fileaccess/DiskManager';
import {GalleryManager} from './GalleryManager';
import {ObjectManagers} from '../ObjectManagers';
import {PhotoProcessing} from '../fileaccess/fileprocessing/PhotoProcessing';
import {ThumbnailSourceType} from '../fileaccess/PhotoWorker';
import {Config} from '../../../common/config/private/Config';

const LOG_TAG = '[UserStateManager]';

interface BetterSqlite3Statement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface BetterSqlite3Db {
  pragma(sql: string): unknown;
  exec(sql: string): void;
  prepare(sql: string): BetterSqlite3Statement;
  close(): void;
}

type BetterSqlite3Ctor = new (filename: string) => BetterSqlite3Db;

interface DirStateRow {
  rel_path: string;
  favorite: number;
  rating: number;
  view_count: number;
  last_viewed_at: number | null;
  custom_cover_name: string | null;
  pinned: number;
  hidden: number;
  updated_at: number;
}

interface MediaStateRow {
  rel_path: string;
  favorite: number;
  rating: number;
  updated_at: number;
}

export class UserStateManager implements IObjectManager {
  private db: BetterSqlite3Db | null = null;
  private dbPath = '';
  private agenciesCache: { ts: number; data: AgencySummaryDTO[] } | null = null;
  private static readonly AGENCIES_CACHE_TTL_MS = 30 * 1000;

  public async init(): Promise<void> {
    this.openDb();
  }

  public async cleanUp(): Promise<void> {
    this.agenciesCache = null;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }

  public async onNewDataVersion(): Promise<void> {
    this.agenciesCache = null;
  }

  private openDb(): BetterSqlite3Db {
    const targetPath = path.join(ProjectPath.DBFolder, 'user-state.sqlite');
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
      CREATE TABLE IF NOT EXISTS dir_state (
        rel_path TEXT PRIMARY KEY,
        favorite INTEGER NOT NULL DEFAULT 0,
        rating INTEGER NOT NULL DEFAULT 0,
        view_count INTEGER NOT NULL DEFAULT 0,
        last_viewed_at INTEGER,
        custom_cover_name TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dir_state_favorite ON dir_state(favorite, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dir_state_viewed ON dir_state(last_viewed_at DESC);

      CREATE TABLE IF NOT EXISTS media_state (
        rel_path TEXT PRIMARY KEY,
        favorite INTEGER NOT NULL DEFAULT 0,
        rating INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_state_favorite ON media_state(favorite, updated_at DESC);
    `);
    this.db = db;
    this.dbPath = targetPath;
    return db;
  }

  /**
   * Normalizes any directory or media relative path into canonical forward-slash form without leading ./ or /.
   * Examples: './sets/StudioA/' -> 'sets/StudioA', '.' -> '.', '/' -> '.'
   */
  public static normalizeRelPath(input: string): string {
    if (!input) {
      return '.';
    }
    const clean = input
      .replace(/\\/g, '/')
      .replace(/^(\.\/)+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    return clean === '' || clean === '.' ? '.' : clean;
  }

  public static dirPathToRel(dirPath: string, dirName: string): string {
    if (dirName === '.' && (dirPath === './' || dirPath === '.' || dirPath === '' || dirPath === '/')) {
      return '.';
    }
    return UserStateManager.normalizeRelPath(path.posix.join(dirPath.replace(/\\/g, '/'), dirName));
  }

  public static mediaPathToRel(dirPath: string, dirName: string, fileName: string): string {
    const dirRel = UserStateManager.dirPathToRel(dirPath, dirName);
    return dirRel === '.' ? fileName : `${dirRel}/${fileName}`;
  }

  private static rowToDirDTO(row: DirStateRow): DirUserStateDTO {
    return {
      relPath: row.rel_path,
      favorite: row.favorite === 1,
      rating: row.rating,
      viewCount: row.view_count,
      lastViewedAt: row.last_viewed_at,
      customCoverName: row.custom_cover_name,
      pinned: row.pinned === 1,
      hidden: row.hidden === 1,
      updatedAt: row.updated_at,
    };
  }

  private static rowToMediaDTO(row: MediaStateRow): MediaUserStateDTO {
    return {
      relPath: row.rel_path,
      favorite: row.favorite === 1,
      rating: row.rating,
      updatedAt: row.updated_at,
    };
  }

  public getBatch(dirPaths: string[], mediaPaths: string[]): UserStateBatchResponseDTO {
    const db = this.openDb();
    const dirs: Record<string, DirUserStateDTO> = {};
    const media: Record<string, MediaUserStateDTO> = {};

    const normDirs = Array.from(new Set(dirPaths.map(p => UserStateManager.normalizeRelPath(p))));
    const normMedia = Array.from(new Set(mediaPaths.map(p => UserStateManager.normalizeRelPath(p))));

    const chunkSize = 500;
    for (let i = 0; i < normDirs.length; i += chunkSize) {
      const chunk = normDirs.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM dir_state WHERE rel_path IN (${placeholders})`).all(...chunk) as DirStateRow[];
      for (const row of rows) {
        dirs[row.rel_path] = UserStateManager.rowToDirDTO(row);
      }
    }

    for (let i = 0; i < normMedia.length; i += chunkSize) {
      const chunk = normMedia.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM media_state WHERE rel_path IN (${placeholders})`).all(...chunk) as MediaStateRow[];
      for (const row of rows) {
        media[row.rel_path] = UserStateManager.rowToMediaDTO(row);
      }
    }

    return {dirs, media};
  }

  public getDirState(relPathInput: string): DirUserStateDTO | null {
    const relPath = UserStateManager.normalizeRelPath(relPathInput);
    const db = this.openDb();
    const row = db.prepare('SELECT * FROM dir_state WHERE rel_path = ?').get(relPath) as DirStateRow | undefined;
    return row ? UserStateManager.rowToDirDTO(row) : null;
  }

  public getCustomCoverMap(dirRelPaths: string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (dirRelPaths.length === 0) {
      return map;
    }
    const db = this.openDb();
    const norm = Array.from(new Set(dirRelPaths.map(p => UserStateManager.normalizeRelPath(p))));
    const chunkSize = 500;
    for (let i = 0; i < norm.length; i += chunkSize) {
      const chunk = norm.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT rel_path, custom_cover_name FROM dir_state WHERE custom_cover_name IS NOT NULL AND rel_path IN (${placeholders})`)
        .all(...chunk) as { rel_path: string; custom_cover_name: string }[];
      for (const row of rows) {
        map.set(row.rel_path, row.custom_cover_name);
      }
    }
    return map;
  }

  /**
   * Returns media relative paths (e.g. 'sets/StudioA/Set01/005.jpg') for all user-pinned custom covers.
   * Used by ThumbnailCacheManager to guarantee custom covers are never evicted.
   */
  public getCustomCoverRelPaths(): string[] {
    const db = this.openDb();
    const rows = db
      .prepare('SELECT rel_path, custom_cover_name FROM dir_state WHERE custom_cover_name IS NOT NULL AND custom_cover_name != \'\'')
      .all() as { rel_path: string; custom_cover_name: string }[];
    return rows.map(r => (r.rel_path === '.' ? r.custom_cover_name : `${r.rel_path}/${r.custom_cover_name}`));
  }

  public async updateDirState(patch: {
    relPath: string;
    favorite?: boolean;
    rating?: number;
    pinned?: boolean;
    hidden?: boolean;
    customCoverName?: string | null;
  }): Promise<DirUserStateDTO> {
    const relPath = UserStateManager.normalizeRelPath(patch.relPath);
    const db = this.openDb();
    const existing = db.prepare('SELECT * FROM dir_state WHERE rel_path = ?').get(relPath) as DirStateRow | undefined;
    const now = Date.now();

    const favorite = patch.favorite !== undefined ? (patch.favorite ? 1 : 0) : (existing?.favorite ?? 0);
    const rating = patch.rating !== undefined ? Math.max(0, Math.min(5, Math.round(patch.rating))) : (existing?.rating ?? 0);
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing?.pinned ?? 0);
    const hidden = patch.hidden !== undefined ? (patch.hidden ? 1 : 0) : (existing?.hidden ?? 0);
    const customCoverName = patch.customCoverName !== undefined ? (patch.customCoverName || null) : (existing?.custom_cover_name ?? null);
    const viewCount = existing?.view_count ?? 0;
    const lastViewedAt = existing?.last_viewed_at ?? null;

    db.prepare(`
      INSERT INTO dir_state (rel_path, favorite, rating, view_count, last_viewed_at, custom_cover_name, pinned, hidden, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        favorite = excluded.favorite,
        rating = excluded.rating,
        custom_cover_name = excluded.custom_cover_name,
        pinned = excluded.pinned,
        hidden = excluded.hidden,
        updated_at = excluded.updated_at
    `).run(relPath, favorite, rating, viewCount, lastViewedAt, customCoverName, pinned, hidden, now);

    if (patch.pinned !== undefined || patch.hidden !== undefined || patch.customCoverName !== undefined) {
      this.agenciesCache = null;
    }

    // If a custom cover was pinned, proactively ensure its cover thumbnail exists and refresh protection set
    if (patch.customCoverName) {
      const mediaAbs = path.join(ProjectPath.ImageFolder, ...relPath.split('/'), patch.customCoverName);
      if (fs.existsSync(mediaAbs)) {
        const size = Config.Media.Photo.thumbnailSizes[0] ?? 280;
        PhotoProcessing.generateThumbnail(mediaAbs, size, ThumbnailSourceType.Photo, false).catch(err => {
          Logger.warn(LOG_TAG, 'Failed warming custom cover thumbnail:', err);
        });
      }
      ObjectManagers.getInstance().ThumbnailCacheManager?.loadProtectedCoverPaths().catch(() => undefined);
    }

    return {
      relPath,
      favorite: favorite === 1,
      rating,
      viewCount,
      lastViewedAt,
      customCoverName,
      pinned: pinned === 1,
      hidden: hidden === 1,
      updatedAt: now,
    };
  }

  public recordDirView(relPathInput: string): DirUserStateDTO {
    const relPath = UserStateManager.normalizeRelPath(relPathInput);
    const db = this.openDb();
    const now = Date.now();
    const existing = db.prepare('SELECT * FROM dir_state WHERE rel_path = ?').get(relPath) as DirStateRow | undefined;
    // Debounce duplicate view increments within 30s
    const shouldIncrement = !existing?.last_viewed_at || (now - existing.last_viewed_at > 30 * 1000);
    const viewCount = (existing?.view_count ?? 0) + (shouldIncrement ? 1 : 0);

    db.prepare(`
      INSERT INTO dir_state (rel_path, favorite, rating, view_count, last_viewed_at, custom_cover_name, pinned, hidden, updated_at)
      VALUES (?, 0, 0, ?, ?, NULL, 0, 0, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        view_count = excluded.view_count,
        last_viewed_at = excluded.last_viewed_at,
        updated_at = excluded.updated_at
    `).run(relPath, viewCount, now, now);

    const row = db.prepare('SELECT * FROM dir_state WHERE rel_path = ?').get(relPath) as DirStateRow;
    return UserStateManager.rowToDirDTO(row);
  }

  public updateMediaState(patch: { relPath: string; favorite?: boolean; rating?: number }): MediaUserStateDTO {
    const relPath = UserStateManager.normalizeRelPath(patch.relPath);
    const db = this.openDb();
    const existing = db.prepare('SELECT * FROM media_state WHERE rel_path = ?').get(relPath) as MediaStateRow | undefined;
    const now = Date.now();

    const favorite = patch.favorite !== undefined ? (patch.favorite ? 1 : 0) : (existing?.favorite ?? 0);
    const rating = patch.rating !== undefined ? Math.max(0, Math.min(5, Math.round(patch.rating))) : (existing?.rating ?? 0);

    db.prepare(`
      INSERT INTO media_state (rel_path, favorite, rating, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        favorite = excluded.favorite,
        rating = excluded.rating,
        updated_at = excluded.updated_at
    `).run(relPath, favorite, rating, now);

    return {
      relPath,
      favorite: favorite === 1,
      rating,
      updatedAt: now,
    };
  }

  public getHiddenDirPrefixes(): string[] {
    const db = this.openDb();
    const rows = db.prepare('SELECT rel_path FROM dir_state WHERE hidden = 1').all() as { rel_path: string }[];
    return rows.map(r => r.rel_path);
  }

  public getViewedDirSet(): Set<string> {
    const db = this.openDb();
    const rows = db.prepare('SELECT rel_path FROM dir_state WHERE view_count > 0').all() as { rel_path: string }[];
    return new Set(rows.map(r => r.rel_path));
  }

  private static makeCover(name: string, dirPath: string, dirName: string): CoverPhotoDTO {
    return {
      name,
      directory: {path: dirPath, name: dirName},
    } as unknown as CoverPhotoDTO;
  }

  private resolveCover(dir: { path: string; name: string }, defaultCover: CoverPhotoDTO | null, customCoverName?: string | null): CoverPhotoDTO | null {
    if (customCoverName) {
      return UserStateManager.makeCover(customCoverName, dir.path, dir.name);
    }
    return defaultCover;
  }

  private async resolveDiscoverSetsByRelPaths(session: SessionContext, relPaths: string[], stateMap: Map<string, DirUserStateDTO>): Promise<DiscoverSetDTO[]> {
    if (relPaths.length === 0) {
      return [];
    }
    const conn = await SQLConnection.getConnection();
    const byKey = new Map<string, DiscoverSetDTO>();
    const parsed = relPaths.map(rel => ({rel, ...GalleryManager.parseRelativeDirPath(rel)}));
    const chunkSize = 200;

    for (let i = 0; i < parsed.length; i += chunkSize) {
      const chunk = parsed.slice(i, i + chunkSize);
      const qb = conn
        .getRepository(DirectoryEntity)
        .createQueryBuilder('dir')
        .leftJoin('dir.cache', 'cache', 'cache.projectionKey = :pk AND cache.valid = 1', {pk: session.user.projectionKey})
        .leftJoin('cache.cover', 'cover')
        .leftJoin('cover.directory', 'coverDir')
        .select([
          'dir.name AS name',
          'dir.path AS path',
          'cache.mediaCount AS mediaCount',
          'cache.recursiveMediaCount AS recursiveMediaCount',
          'cover.name AS coverName',
          'coverDir.path AS coverDirPath',
          'coverDir.name AS coverDirName',
        ]);
      chunk.forEach((item, idx) => {
        qb.orWhere(`(dir.name = :n${idx} AND dir.path = :p${idx})`, {[`n${idx}`]: item.name, [`p${idx}`]: item.parent});
      });

      const rows = await qb.getRawMany<{
        name: string;
        path: string;
        mediaCount: number | null;
        recursiveMediaCount: number | null;
        coverName: string | null;
        coverDirPath: string | null;
        coverDirName: string | null;
      }>();

      for (const r of rows) {
        const rel = UserStateManager.dirPathToRel(r.path, r.name);
        const state = stateMap.get(rel);
        const defaultCover: CoverPhotoDTO | null = r.coverName && r.coverDirPath != null && r.coverDirName != null
          ? UserStateManager.makeCover(r.coverName, r.coverDirPath, r.coverDirName)
          : null;
        byKey.set(rel, {
          name: r.name,
          path: r.path,
          relPath: rel,
          mediaCount: Number(r.mediaCount ?? 0),
          recursiveMediaCount: Number(r.recursiveMediaCount ?? r.mediaCount ?? 0),
          cover: this.resolveCover({path: r.path, name: r.name}, defaultCover, state?.customCoverName),
          state,
        });
      }
    }

    const ordered: DiscoverSetDTO[] = [];
    for (const rel of relPaths) {
      const found = byKey.get(rel);
      if (found) {
        ordered.push(found);
      }
    }
    return ordered;
  }

  public async getFavoriteSets(session: SessionContext, limit = 200, offset = 0): Promise<{ sets: DiscoverSetDTO[]; total: number }> {
    const db = this.openDb();
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM dir_state WHERE favorite = 1').get() as { cnt: number };
    const rows = db
      .prepare('SELECT * FROM dir_state WHERE favorite = 1 ORDER BY updated_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as DirStateRow[];
    const stateMap = new Map<string, DirUserStateDTO>();
    const relPaths = rows.map(r => {
      const dto = UserStateManager.rowToDirDTO(r);
      stateMap.set(dto.relPath, dto);
      return dto.relPath;
    });
    const sets = await this.resolveDiscoverSetsByRelPaths(session, relPaths, stateMap);
    return {sets, total: totalRow?.cnt ?? 0};
  }

  public async getRecentlyViewedSets(session: SessionContext, limit = 100): Promise<DiscoverSetDTO[]> {
    const db = this.openDb();
    const rows = db
      .prepare('SELECT * FROM dir_state WHERE last_viewed_at IS NOT NULL ORDER BY last_viewed_at DESC LIMIT ?')
      .all(limit) as DirStateRow[];
    const stateMap = new Map<string, DirUserStateDTO>();
    const relPaths = rows.map(r => {
      const dto = UserStateManager.rowToDirDTO(r);
      stateMap.set(dto.relPath, dto);
      return dto.relPath;
    });
    return this.resolveDiscoverSetsByRelPaths(session, relPaths, stateMap);
  }

  public async getFavoriteMedia(session: SessionContext, limit = 200, offset = 0): Promise<FavoriteMediaResponseDTO> {
    const db = this.openDb();
    const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM media_state WHERE favorite = 1').get() as { cnt: number };
    const rows = db
      .prepare('SELECT * FROM media_state WHERE favorite = 1 ORDER BY updated_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as MediaStateRow[];
    const states: Record<string, MediaUserStateDTO> = {};
    const paths = rows.map(r => {
      const dto = UserStateManager.rowToMediaDTO(r);
      states[dto.relPath] = dto;
      return dto.relPath;
    });
    const resolved = await ObjectManagers.getInstance().GalleryManager.getMediaList(session, paths);
    const media = resolved.filter((m): m is MediaEntity => m !== null);
    return {media, states, total: totalRow?.cnt ?? 0};
  }

  /**
   * Lists agencies cleanly for the sidebar drawer & home dashboard.
   * For the NAS layout (/sets/<87 agencies>, /SOD_Pics, /徐若瑄...), promotes /sets/* children to first-class agencies
   * while keeping non-'sets' top-level branches accessible too. Falls back to all top-level dirs if no 'sets' folder exists.
   */
  public async getAgencies(session: SessionContext): Promise<AgencySummaryDTO[]> {
    if (this.agenciesCache && Date.now() - this.agenciesCache.ts < UserStateManager.AGENCIES_CACHE_TTL_MS) {
      return this.agenciesCache.data;
    }

    const conn = await SQLConnection.getConnection();
    const pk = session.user.projectionKey;

    const queryChildrenOf = async (parentRel: string, groupLabel: string): Promise<AgencySummaryDTO[]> => {
      const parsed = GalleryManager.parseRelativeDirPath(parentRel);
      const parent = await conn
        .getRepository(DirectoryEntity)
        .createQueryBuilder('d')
        .where('d.name = :name AND d.path = :path', {name: parsed.name, path: parsed.parent})
        .select(['d.id'])
        .getOne();
      if (!parent) {
        return [];
      }

      const rows = await conn
        .getRepository(DirectoryEntity)
        .createQueryBuilder('d')
        .where('d.parent = :pid', {pid: parent.id})
        .leftJoin('d.cache', 'cache', 'cache.projectionKey = :pk AND cache.valid = 1', {pk})
        .leftJoin('cache.cover', 'cover')
        .leftJoin('cover.directory', 'coverDir')
        .select([
          'd.id AS id',
          'd.name AS name',
          'd.path AS path',
          'cache.mediaCount AS mediaCount',
          'cache.recursiveMediaCount AS recursiveMediaCount',
          'cover.name AS coverName',
          'coverDir.path AS coverDirPath',
          'coverDir.name AS coverDirName',
          '(SELECT COUNT(*) FROM directory_entity child WHERE child.parentId = d.id) AS childDirCount',
        ])
        .getRawMany<{
          id: number;
          name: string;
          path: string;
          mediaCount: number | null;
          recursiveMediaCount: number | null;
          coverName: string | null;
          coverDirPath: string | null;
          coverDirName: string | null;
          childDirCount: number | null;
        }>();

      return rows.map(r => {
        const relPath = UserStateManager.dirPathToRel(r.path, r.name);
        const cover: CoverPhotoDTO | null = r.coverName && r.coverDirPath != null && r.coverDirName != null
          ? UserStateManager.makeCover(r.coverName, r.coverDirPath, r.coverDirName)
          : null;
        return {
          name: r.name,
          relPath,
          group: groupLabel,
          setCount: Number(r.childDirCount ?? 0),
          photoCount: Number(r.recursiveMediaCount ?? r.mediaCount ?? 0),
          cover,
          pinned: false,
          hidden: false,
        };
      });
    };

    const topLevel = await queryChildrenOf('.', '专题');
    const setsTop = topLevel.find(d => d.name === 'sets');
    let combined: AgencySummaryDTO[];

    if (setsTop) {
      const setsAgencies = await queryChildrenOf('sets', '机构套图');
      const others = topLevel.filter(d => d.name !== 'sets');
      combined = [...setsAgencies, ...others];
    } else {
      combined = topLevel;
    }

    // Merge user pinned/hidden/custom cover state
    const batch = this.getBatch(combined.map(a => a.relPath), []);
    for (const agency of combined) {
      const st = batch.dirs[agency.relPath];
      if (st) {
        agency.pinned = st.pinned;
        agency.hidden = st.hidden;
        if (st.customCoverName) {
          const parsed = GalleryManager.parseRelativeDirPath(agency.relPath);
          agency.cover = UserStateManager.makeCover(st.customCoverName, parsed.parent, parsed.name);
        }
      }
    }

    // Sort: pinned first, then by setCount desc, then photoCount desc, then name
    combined.sort((a, b) => {
      if (a.pinned !== b.pinned) {
        return a.pinned ? -1 : 1;
      }
      if (b.setCount !== a.setCount) {
        return b.setCount - a.setCount;
      }
      if (b.photoCount !== a.photoCount) {
        return b.photoCount - a.photoCount;
      }
      return a.name.localeCompare(b.name, 'zh');
    });

    this.agenciesCache = {ts: Date.now(), data: combined};
    return combined;
  }

  /**
   * Picks random leaf photo sets (directories containing direct media > 0) quickly via SQLite.
   */
  public async getRandomSets(
    session: SessionContext,
    options: {
      scope?: string;
      unviewedOnly?: boolean;
      favoriteOnly?: boolean;
      minRating?: number;
      limit?: number;
    } = {}
  ): Promise<DiscoverSetDTO[]> {
    const limit = Math.max(1, Math.min(60, options.limit ?? 24));
    const conn = await SQLConnection.getConnection();
    const pk = session.user.projectionKey;

    if (options.favoriteOnly || (options.minRating && options.minRating > 0)) {
      const db = this.openDb();
      const where: string[] = [];
      const params: unknown[] = [];
      if (options.favoriteOnly) {
        where.push('favorite = 1');
      }
      if (options.minRating && options.minRating > 0) {
        where.push('rating >= ?');
        params.push(options.minRating);
      }
      if (options.unviewedOnly) {
        where.push('view_count = 0');
      }
      if (options.scope) {
        const normScope = UserStateManager.normalizeRelPath(options.scope);
        if (normScope !== '.') {
          where.push('(rel_path = ? OR rel_path LIKE ?)');
          params.push(normScope, normScope + '/%');
        }
      }
      const rows = db
        .prepare(`SELECT * FROM dir_state WHERE ${where.join(' AND ')} ORDER BY RANDOM() LIMIT ?`)
        .all(...params, limit) as DirStateRow[];
      const stateMap = new Map<string, DirUserStateDTO>();
      const rels = rows.map(r => {
        const dto = UserStateManager.rowToDirDTO(r);
        stateMap.set(dto.relPath, dto);
        return dto.relPath;
      });
      return this.resolveDiscoverSetsByRelPaths(session, rels, stateMap);
    }

    const hiddenPrefixes = this.getHiddenDirPrefixes();
    const viewedSet = options.unviewedOnly ? this.getViewedDirSet() : null;
    // Fetch a slightly larger candidate pool so hidden/viewed filtering still yields `limit` items
    const sampleLimit = Math.min(200, limit * (options.unviewedOnly ? 4 : 2));

    const qb = conn
      .getRepository(DirectoryEntity)
      .createQueryBuilder('dir')
      .innerJoin('dir.cache', 'cache', 'cache.projectionKey = :pk AND cache.valid = 1 AND cache.mediaCount > 0', {pk})
      .leftJoin('cache.cover', 'cover')
      .leftJoin('cover.directory', 'coverDir')
      .select([
        'dir.name AS name',
        'dir.path AS path',
        'cache.mediaCount AS mediaCount',
        'cache.recursiveMediaCount AS recursiveMediaCount',
        'cover.name AS coverName',
        'coverDir.path AS coverDirPath',
        'coverDir.name AS coverDirName',
      ]);

    if (options.scope) {
      const normScope = UserStateManager.normalizeRelPath(options.scope);
      if (normScope !== '.') {
        const prefix = DiskManager.normalizeDirPath(normScope) + path.sep;
        qb.andWhere('(dir.path = :exactPrefix OR dir.path LIKE :subPrefix)', {
          exactPrefix: prefix,
          subPrefix: prefix + '%',
        });
      }
    }

    qb.orderBy('RANDOM()').limit(sampleLimit);

    let rows = await qb.getRawMany<{
      name: string;
      path: string;
      mediaCount: number;
      recursiveMediaCount: number;
      coverName: string | null;
      coverDirPath: string | null;
      coverDirName: string | null;
    }>();

    // Fallback when ProjectedDirectoryCacheEntity hasn't been filled for all dirs yet: query directly via MediaEntity
    if (rows.length === 0) {
      const fb = conn
        .getRepository(DirectoryEntity)
        .createQueryBuilder('dir')
        .where('EXISTS (SELECT 1 FROM media_entity m WHERE m.directoryId = dir.id)')
        .select(['dir.id AS id', 'dir.name AS name', 'dir.path AS path'])
        .orderBy('RANDOM()')
        .limit(sampleLimit);
      if (options.scope) {
        const normScope = UserStateManager.normalizeRelPath(options.scope);
        if (normScope !== '.') {
          const prefix = DiskManager.normalizeDirPath(normScope) + path.sep;
          fb.andWhere('(dir.path = :exactPrefix OR dir.path LIKE :subPrefix)', {
            exactPrefix: prefix,
            subPrefix: prefix + '%',
          });
        }
      }
      const fbDirs = await fb.getRawMany<{ id: number; name: string; path: string }>();
      const fbRows: typeof rows = [];
      for (const d of fbDirs) {
        const mediaRow = await conn
          .getRepository(MediaEntity)
          .createQueryBuilder('m')
          .where('m.directory = :id', {id: d.id})
          .orderBy('m.name', 'ASC')
          .select(['m.name AS name'])
          .limit(1)
          .getRawOne<{ name: string }>();
        const cntRow = await conn
          .getRepository(MediaEntity)
          .createQueryBuilder('m')
          .where('m.directory = :id', {id: d.id})
          .select(['COUNT(*) AS cnt'])
          .getRawOne<{ cnt: number }>();
        fbRows.push({
          name: d.name,
          path: d.path,
          mediaCount: Number(cntRow?.cnt ?? 0),
          recursiveMediaCount: Number(cntRow?.cnt ?? 0),
          coverName: mediaRow?.name ?? null,
          coverDirPath: d.path,
          coverDirName: d.name,
        });
      }
      rows = fbRows;
    }

    const filtered: typeof rows = [];
    for (const r of rows) {
      const rel = UserStateManager.dirPathToRel(r.path, r.name);
      if (!options.scope && hiddenPrefixes.some(hp => rel === hp || rel.startsWith(hp + '/'))) {
        continue;
      }
      if (viewedSet && viewedSet.has(rel)) {
        continue;
      }
      filtered.push(r);
      if (filtered.length >= limit) {
        break;
      }
    }

    const rels = filtered.map(r => UserStateManager.dirPathToRel(r.path, r.name));
    const batch = this.getBatch(rels, []);

    return filtered.map(r => {
      const rel = UserStateManager.dirPathToRel(r.path, r.name);
      const state = batch.dirs[rel];
      const defaultCover: CoverPhotoDTO | null = r.coverName && r.coverDirPath != null && r.coverDirName != null
        ? UserStateManager.makeCover(r.coverName, r.coverDirPath, r.coverDirName)
        : null;
      return {
        name: r.name,
        path: r.path,
        relPath: rel,
        mediaCount: Number(r.mediaCount ?? 0),
        recursiveMediaCount: Number(r.recursiveMediaCount ?? r.mediaCount ?? 0),
        cover: this.resolveCover({path: r.path, name: r.name}, defaultCover, state?.customCoverName),
        state,
      };
    });
  }

  public async getHomeDashboard(session: SessionContext): Promise<HomeDashboardDTO> {
    const db = this.openDb();
    const gm = ObjectManagers.getInstance().GalleryManager;

    const [recentlyViewed, favRes, randomSets, agencies, totalDirs, totalPhotos] = await Promise.all([
      this.getRecentlyViewedSets(session, 12),
      this.getFavoriteSets(session, 12, 0),
      this.getRandomSets(session, {limit: 12}),
      this.getAgencies(session),
      gm.countDirectories(),
      gm.countPhotos(),
    ]);

    const favMediaRow = db.prepare('SELECT COUNT(*) AS cnt FROM media_state WHERE favorite = 1').get() as { cnt: number };
    const viewedRow = db.prepare('SELECT COUNT(*) AS cnt FROM dir_state WHERE view_count > 0').get() as { cnt: number };

    return {
      recentlyViewed,
      favoriteSets: favRes.sets,
      randomSets,
      agencies,
      stats: {
        totalDirs,
        totalPhotos,
        favoriteSetCount: favRes.total,
        favoriteMediaCount: favMediaRow?.cnt ?? 0,
        viewedSetCount: viewedRow?.cnt ?? 0,
      },
    };
  }
}
