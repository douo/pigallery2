import {CoverPhotoDTO} from './PhotoDTO';
import {MediaDTO} from './MediaDTO';

export interface DirUserStateDTO {
  relPath: string;
  favorite: boolean;
  rating: number;
  viewCount: number;
  lastViewedAt: number | null;
  customCoverName: string | null;
  pinned: boolean;
  hidden: boolean;
  updatedAt: number;
}

export interface MediaUserStateDTO {
  relPath: string;
  favorite: boolean;
  rating: number;
  updatedAt: number;
}

export interface UserStateBatchResponseDTO {
  dirs: Record<string, DirUserStateDTO>;
  media: Record<string, MediaUserStateDTO>;
}

export interface AgencySummaryDTO {
  name: string;
  relPath: string;
  group: string;
  setCount: number;
  photoCount: number;
  cover: CoverPhotoDTO | null;
  pinned: boolean;
  hidden: boolean;
}

export interface DiscoverSetDTO {
  name: string;
  path: string;
  relPath: string;
  mediaCount: number;
  recursiveMediaCount?: number;
  cover: CoverPhotoDTO | null;
  state?: DirUserStateDTO;
}

export interface FavoriteMediaResponseDTO {
  media: MediaDTO[];
  states: Record<string, MediaUserStateDTO>;
  total: number;
}

export interface ThumbnailCacheStatsDTO {
  totalBytes: number;
  fileCount: number;
  protectedCovers: number;
  maxBytes: number;
  targetBytes: number;
  maxFiles: number;
  evicting: boolean;
  lastEvictionAt: number | null;
  lastEvictedCount: number;
  lastEvictedBytes: number;
}

export interface HomeDashboardDTO {
  recentlyViewed: DiscoverSetDTO[];
  favoriteSets: DiscoverSetDTO[];
  randomSets: DiscoverSetDTO[];
  agencies: AgencySummaryDTO[];
  stats: {
    totalDirs: number;
    totalPhotos: number;
    favoriteSetCount: number;
    favoriteMediaCount: number;
    viewedSetCount: number;
  };
}
