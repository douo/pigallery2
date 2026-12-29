import {Injectable, Injector, computed, inject, signal} from '@angular/core';
import {Router} from '@angular/router';
import {NetworkService} from './network/network.service';
import {
  AgencySummaryDTO,
  DirUserStateDTO,
  DiscoverSetDTO,
  FavoriteMediaResponseDTO,
  HomeDashboardDTO,
  MediaUserStateDTO,
  UserStateBatchResponseDTO,
} from '../../../common/entities/UserStateDTO';
import {Config} from '../../../common/config/public/Config';
import {NotificationService} from './notification.service';

@Injectable({providedIn: 'root'})
export class UserStateService {
  private readonly network = inject(NetworkService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  private notify(level: 'info' | 'success', msg: string): void {
    try {
      const svc = this.injector.get(NotificationService, null);
      if (svc) {
        svc[level](msg);
      }
    } catch {
      // ignore in headless/mocked test environments
    }
  }

  private readonly _dirStates = signal<Map<string, DirUserStateDTO>>(new Map());
  private readonly _mediaStates = signal<Map<string, MediaUserStateDTO>>(new Map());
  public readonly dirStates = this._dirStates.asReadonly();
  public readonly mediaStates = this._mediaStates.asReadonly();

  public readonly agencies = signal<AgencySummaryDTO[]>([]);
  public readonly agenciesLoaded = signal(false);
  public readonly drawerOpen = signal(false);

  // Lightbox wheel behavior preference (persisted in localStorage, defaults to Config.Gallery.Lightbox.wheelNavigates)
  public readonly wheelNavigates = signal<boolean>(this.readWheelPref());

  public readonly visibleAgencies = computed(() => this.agencies().filter(a => !a.hidden));
  public readonly hiddenAgencies = computed(() => this.agencies().filter(a => a.hidden));

  private readWheelPref(): boolean {
    try {
      const saved = localStorage.getItem('PG9_WHEEL_NAV');
      if (saved === '0') {
        return false;
      }
      if (saved === '1') {
        return true;
      }
    } catch {
      // ignore
    }
    return Config.Gallery.Lightbox.wheelNavigates !== false;
  }

  public toggleWheelMode(): void {
    const next = !this.wheelNavigates();
    this.wheelNavigates.set(next);
    try {
      localStorage.setItem('PG9_WHEEL_NAV', next ? '1' : '0');
    } catch {
      // ignore
    }
    this.notify('info', next ? '滚轮模式：翻页' : '滚轮模式：缩放');
  }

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
    const base = (dirPath || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    const name = (dirName || '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (!base || base === '.') {
      return name || '.';
    }
    return name ? `${base}/${name}` : base;
  }

  public static mediaPathToRel(dirPath: string, dirName: string, fileName: string): string {
    const dirRel = UserStateService.dirPathToRel(dirPath, dirName);
    return dirRel === '.' ? fileName : `${dirRel}/${fileName}`;
  }

  public getDirState(relPath: string): DirUserStateDTO | undefined {
    return this._dirStates().get(UserStateService.normalizeRelPath(relPath));
  }

  public getMediaState(relPath: string): MediaUserStateDTO | undefined {
    return this._mediaStates().get(UserStateService.normalizeRelPath(relPath));
  }

  public toggleDrawer(): void {
    const next = !this.drawerOpen();
    this.drawerOpen.set(next);
    if (next && !this.agenciesLoaded()) {
      this.loadAgencies().catch(console.error);
    }
  }

  public closeDrawer(): void {
    this.drawerOpen.set(false);
  }

  public async loadBatch(dirPaths: string[], mediaPaths: string[]): Promise<void> {
    if (dirPaths.length === 0 && mediaPaths.length === 0) {
      return;
    }
    const normDirs = dirPaths.map(p => UserStateService.normalizeRelPath(p));
    const normMedia = mediaPaths.map(p => UserStateService.normalizeRelPath(p));
    const CHUNK = 300;
    const chunks: Array<{dirs: string[]; media: string[]}> = [];
    for (let i = 0; i < normDirs.length; i += CHUNK) {
      chunks.push({dirs: normDirs.slice(i, i + CHUNK), media: []});
    }
    for (let i = 0; i < normMedia.length; i += CHUNK) {
      chunks.push({dirs: [], media: normMedia.slice(i, i + CHUNK)});
    }
    try {
      const mergedDirs: Record<string, DirUserStateDTO> = {};
      const mergedMedia: Record<string, MediaUserStateDTO> = {};
      for (const chunk of chunks) {
        const res = await this.network.postJson<UserStateBatchResponseDTO>('/user-state/batch', chunk);
        if (res?.dirs) {
          Object.assign(mergedDirs, res.dirs);
        }
        if (res?.media) {
          Object.assign(mergedMedia, res.media);
        }
      }
      if (Object.keys(mergedDirs).length > 0) {
        this._dirStates.update(prev => {
          const next = new Map(prev);
          for (const [k, v] of Object.entries(mergedDirs)) {
            next.set(k, v);
          }
          return next;
        });
      }
      if (Object.keys(mergedMedia).length > 0) {
        this._mediaStates.update(prev => {
          const next = new Map(prev);
          for (const [k, v] of Object.entries(mergedMedia)) {
            next.set(k, v);
          }
          return next;
        });
      }
    } catch (err) {
      console.error('Failed to batch load user states', err);
    }
  }

  public async updateDirState(patch: {
    relPath: string;
    favorite?: boolean;
    rating?: number;
    pinned?: boolean;
    hidden?: boolean;
    customCoverName?: string | null;
  }): Promise<DirUserStateDTO | null> {
    const relPath = UserStateService.normalizeRelPath(patch.relPath);
    try {
      const updated = await this.network.putJson<DirUserStateDTO>('/user-state/dir', {...patch, relPath});
      if (updated) {
        this._dirStates.update(prev => {
          const next = new Map(prev);
          next.set(updated.relPath, updated);
          return next;
        });
        if (patch.pinned !== undefined || patch.hidden !== undefined) {
          this.agencies.update(list => {
            const mapped = list.map(a =>
              a.relPath === updated.relPath ? {...a, pinned: updated.pinned, hidden: updated.hidden} : a
            );
            mapped.sort((a, b) => {
              if (a.pinned !== b.pinned) {
                return a.pinned ? -1 : 1;
              }
              if (b.setCount !== a.setCount) {
                return b.setCount - a.setCount;
              }
              return a.name.localeCompare(b.name, 'zh');
            });
            return mapped;
          });
        }
      }
      return updated;
    } catch (err) {
      console.error('Failed to update dir state', err);
      return null;
    }
  }

  public async toggleDirFavorite(relPath: string): Promise<DirUserStateDTO | null> {
    const cur = this.getDirState(relPath);
    return this.updateDirState({relPath, favorite: !(cur?.favorite ?? false)});
  }

  public async setDirRating(relPath: string, rating: number): Promise<DirUserStateDTO | null> {
    const cur = this.getDirState(relPath);
    const nextRating = cur?.rating === rating ? 0 : rating;
    return this.updateDirState({relPath, rating: nextRating});
  }

  public async setDirCustomCover(relPath: string, coverFileName: string): Promise<DirUserStateDTO | null> {
    const res = await this.updateDirState({relPath, customCoverName: coverFileName});
    if (res) {
      this.notify('success', '已设为本套封面（受缓存保护）');
    }
    return res;
  }

  public async recordDirView(relPath: string): Promise<void> {
    const norm = UserStateService.normalizeRelPath(relPath);
    if (!norm || norm === '.' || norm === 'sets') {
      return;
    }
    try {
      const updated = await this.network.postJson<DirUserStateDTO>('/user-state/dir/view', {relPath: norm});
      if (updated) {
        this._dirStates.update(prev => {
          const next = new Map(prev);
          next.set(updated.relPath, updated);
          return next;
        });
      }
    } catch {
      // silent
    }
  }

  public async updateMediaState(patch: {
    relPath: string;
    favorite?: boolean;
    rating?: number;
  }): Promise<MediaUserStateDTO | null> {
    const relPath = UserStateService.normalizeRelPath(patch.relPath);
    try {
      const updated = await this.network.putJson<MediaUserStateDTO>('/user-state/media', {...patch, relPath});
      if (updated) {
        this._mediaStates.update(prev => {
          const next = new Map(prev);
          next.set(updated.relPath, updated);
          return next;
        });
      }
      return updated;
    } catch (err) {
      console.error('Failed to update media state', err);
      return null;
    }
  }

  public async toggleMediaFavorite(relPath: string): Promise<MediaUserStateDTO | null> {
    const cur = this.getMediaState(relPath);
    return this.updateMediaState({relPath, favorite: !(cur?.favorite ?? false)});
  }

  public async setMediaRating(relPath: string, rating: number): Promise<MediaUserStateDTO | null> {
    const cur = this.getMediaState(relPath);
    const nextRating = cur?.rating === rating ? 0 : rating;
    return this.updateMediaState({relPath, rating: nextRating});
  }

  public async loadAgencies(force = false): Promise<AgencySummaryDTO[]> {
    if (this.agenciesLoaded() && !force) {
      return this.agencies();
    }
    try {
      const list = await this.network.getJson<AgencySummaryDTO[]>('/discover/agencies');
      this.agencies.set(list ?? []);
      this.agenciesLoaded.set(true);
      return list ?? [];
    } catch (err) {
      console.error('Failed to load agencies', err);
      return [];
    }
  }

  public async getHomeDashboard(): Promise<HomeDashboardDTO> {
    const data = await this.network.getJson<HomeDashboardDTO>('/discover/home');
    if (data?.agencies) {
      this.agencies.set(data.agencies);
      this.agenciesLoaded.set(true);
    }
    this.absorbDiscoverStates([...(data?.recentlyViewed ?? []), ...(data?.favoriteSets ?? []), ...(data?.randomSets ?? [])]);
    return data;
  }

  public async getRandomSets(opts: {
    scope?: string;
    unviewedOnly?: boolean;
    favoriteOnly?: boolean;
    minRating?: number;
    limit?: number;
  } = {}): Promise<DiscoverSetDTO[]> {
    const params: Record<string, unknown> = {
      limit: opts.limit ?? 24,
    };
    if (opts.scope) {
      params['scope'] = encodeURIComponent(opts.scope);
    }
    if (opts.unviewedOnly) {
      params['unviewedOnly'] = '1';
    }
    if (opts.favoriteOnly) {
      params['favoriteOnly'] = '1';
    }
    if (opts.minRating && opts.minRating > 0) {
      params['minRating'] = opts.minRating;
    }
    const sets = await this.network.getJson<DiscoverSetDTO[]>('/discover/random-sets', params);
    this.absorbDiscoverStates(sets ?? []);
    return sets ?? [];
  }

  public async jumpToRandomSet(scope?: string, unviewedOnly = false): Promise<void> {
    try {
      const params: Record<string, unknown> = {};
      if (scope) {
        params['scope'] = encodeURIComponent(scope);
      }
      if (unviewedOnly) {
        params['unviewedOnly'] = '1';
      }
      const set = await this.network.getJson<DiscoverSetDTO | null>('/discover/random-one', params);
      if (set?.relPath) {
        await this.router.navigate(['/gallery', set.relPath]);
      } else {
        this.notify('info', '当前筛选条件下暂无可随机跳转的套图');
      }
    } catch (err) {
      console.error('Random jump failed', err);
    }
  }

  public async getFavoriteSets(limit = 200, offset = 0): Promise<{ sets: DiscoverSetDTO[]; total: number }> {
    const res = await this.network.getJson<{ sets: DiscoverSetDTO[]; total: number }>('/user-state/favorites', {
      type: 'sets',
      limit,
      offset,
    });
    this.absorbDiscoverStates(res?.sets ?? []);
    return res ?? {sets: [], total: 0};
  }

  public async getFavoriteMedia(limit = 300, offset = 0): Promise<FavoriteMediaResponseDTO> {
    const res = await this.network.getJson<FavoriteMediaResponseDTO>('/user-state/favorites', {
      type: 'media',
      limit,
      offset,
    });
    if (res?.states) {
      this._mediaStates.update(prev => {
        const next = new Map(prev);
        for (const [k, v] of Object.entries(res.states)) {
          next.set(k, v);
        }
        return next;
      });
    }
    return res ?? {media: [], states: {}, total: 0};
  }

  public async getHistory(limit = 100): Promise<DiscoverSetDTO[]> {
    const list = await this.network.getJson<DiscoverSetDTO[]>('/user-state/history', {limit});
    this.absorbDiscoverStates(list ?? []);
    return list ?? [];
  }

  private absorbDiscoverStates(sets: DiscoverSetDTO[]): void {
    const toMerge = sets.filter(s => !!s.state);
    if (toMerge.length === 0) {
      return;
    }
    this._dirStates.update(prev => {
      const next = new Map(prev);
      for (const s of toMerge) {
        if (s.state) {
          next.set(s.relPath, s.state);
        }
      }
      return next;
    });
  }
}
