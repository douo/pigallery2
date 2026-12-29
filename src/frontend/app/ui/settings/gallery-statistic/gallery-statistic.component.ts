import {Component, computed, inject, signal} from '@angular/core';
import {SettingsService} from '../settings.service';
import {NgIconComponent} from '@ng-icons/core';
import {FileSizePipe} from '../../../pipes/FileSizePipe';
import {NetworkService} from '../../../model/network/network.service';
import {NotificationService} from '../../../model/notification.service';
import {ThumbnailCacheStatsDTO} from '../../../../../common/entities/UserStateDTO';

@Component({
  selector: 'app-settings-gallery-statistic',
  templateUrl: './gallery-statistic.component.html',
  styleUrl: './gallery-statistic.component.css',
  imports: [NgIconComponent, FileSizePipe],
})
export class GalleryStatisticComponent {
  settingsService = inject(SettingsService);
  private readonly network = inject(NetworkService);
  private readonly notification = inject(NotificationService);

  readonly evictingNow = signal(false);

  readonly cacheStats = computed((): ThumbnailCacheStatsDTO | undefined => this.settingsService.statistic()?.thumbnailCache);

  readonly usagePercent = computed((): number => {
    const c = this.cacheStats();
    if (!c || c.maxBytes <= 0) {
      return 0;
    }
    return Math.min(100, Math.round((c.totalBytes / c.maxBytes) * 1000) / 10);
  });

  async triggerEviction(): Promise<void> {
    if (this.evictingNow()) {
      return;
    }
    this.evictingNow.set(true);
    try {
      const res = await this.network.postJson<ThumbnailCacheStatsDTO & { evictedCount?: number; evictedBytes?: number }>('/admin/cache/evict', {});
      await this.settingsService.loadStatistic();
      const count = res?.evictedCount ?? 0;
      const mb = ((res?.evictedBytes ?? 0) / 1024 / 1024).toFixed(1);
      this.notification.success(count > 0 ? `LRU 清理完成：已淘汰 ${count} 个冷缩略图（释放 ${mb} MiB），封面全部保留` : '缓存未超目标水位或无冷内页可清理');
    } catch (err) {
      this.notification.error('执行缩略图 LRU 清理失败: ' + String(err));
    } finally {
      this.evictingNow.set(false);
    }
  }
}
