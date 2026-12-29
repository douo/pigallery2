import {ThumbnailCacheStatsDTO} from '../UserStateDTO';

export interface StatisticDTO {
  directories: number;
  photos: number;
  videos: number;
  diskUsage: number;
  persons: number;
  thumbnailCache?: ThumbnailCacheStatsDTO;
}
