import * as path from 'node:path';
import {Job} from './Job';
import {DefaultsJobs} from '../../../../common/entities/job/JobDTO';
import {DynamicConfig} from '../../../../common/entities/DynamicConfig';
import {SQLConnection} from '../../database/SQLConnection';
import {ProjectedDirectoryCacheEntity} from '../../database/enitites/ProjectedDirectoryCacheEntity';
import {ProjectPath} from '../../../ProjectPath';
import {Config} from '../../../../common/config/private/Config';
import {PhotoProcessing} from '../../fileaccess/fileprocessing/PhotoProcessing';
import {ThumbnailSourceType} from '../../fileaccess/PhotoWorker';
import {MediaDTOUtils} from '../../../../common/entities/MediaDTO';
import {ObjectManagers} from '../../ObjectManagers';
import {JobProgressStates} from '../../../../common/entities/job/JobProgressDTO';

/**
 * Generates ONLY directory cover thumbnails (e.g. ~25,930 covers ≈ 500MB),
 * leaving inner-page photos (1.22M+) strictly on-demand so SSD space stays bounded.
 */
export class CoverThumbnailWarmupJob extends Job {
  public readonly Name = DefaultsJobs[DefaultsJobs['Cover Thumbnail Warmup']];
  public readonly ConfigTemplate: DynamicConfig[] = [];
  public readonly Supported: boolean = true;

  private coverPaths: string[] = [];
  private loaded = false;

  override get LOG_TAG(): string {
    return '[CoverThumbnailWarmupJob]';
  }

  protected async init(): Promise<void> {
    this.coverPaths = [];
    this.loaded = false;
  }

  protected async step(): Promise<boolean> {
    if (!this.loaded) {
      this.loaded = true;
      const unique = new Set<string>();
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

      for (const r of rows) {
        if (r.coverName && r.dirPath != null && r.dirName != null) {
          unique.add(path.join(ProjectPath.ImageFolder, r.dirPath, r.dirName, r.coverName));
        }
      }

      const customRels = ObjectManagers.getInstance().UserStateManager?.getCustomCoverRelPaths() ?? [];
      for (const rel of customRels) {
        unique.add(path.join(ProjectPath.ImageFolder, ...rel.split('/')));
      }

      this.coverPaths = Array.from(unique);
      this.Progress.Left = this.coverPaths.length;
      this.Progress.log(`Loaded ${this.coverPaths.length} unique cover images to warm up.`);
      return this.coverPaths.length > 0;
    }

    if (this.coverPaths.length === 0) {
      this.Progress.Left = 0;
      return false;
    }

    const size = Config.Media.Photo.thumbnailSizes[0] ?? 280;
    const concurrency = Math.max(1, Config.Media.Photo.concurrentThumbnailGenerations);
    const batch = this.coverPaths.splice(0, concurrency * 4);

    let idx = 0;
    const worker = async (): Promise<void> => {
      while (idx < batch.length && this.Progress.State === JobProgressStates.running) {
        const mediaPath = batch[idx++];
        try {
          if (await PhotoProcessing.convertedPhotoExist(mediaPath, size)) {
            this.Progress.Skipped++;
          } else {
            const type = MediaDTOUtils.isVideoPath(mediaPath)
              ? ThumbnailSourceType.Video
              : ThumbnailSourceType.Photo;
            await PhotoProcessing.generateThumbnail(mediaPath, size, type, false);
            this.Progress.Processed++;
          }
        } catch (err) {
          this.Progress.Skipped++;
          this.Progress.log(`Cover thumbnail failed (${path.basename(mediaPath)}): ${String(err)}`);
        }
        this.Progress.Left = Math.max(0, this.coverPaths.length + (batch.length - idx));
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(concurrency, batch.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    return this.coverPaths.length > 0;
  }
}
