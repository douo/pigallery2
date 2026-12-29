import {Component, OnInit, computed, inject, signal} from '@angular/core';
import {RouterLink} from '@angular/router';
import {NgIconComponent} from '@ng-icons/core';
import {FrameComponent} from '../../frame/frame.component';
import {SetCardComponent} from '../set-card/set-card.component';
import {UserStateService} from '../../../model/user-state.service';
import {AgencySummaryDTO, DiscoverSetDTO, HomeDashboardDTO} from '../../../../../common/entities/UserStateDTO';
import {Media} from '../../gallery/Media';

@Component({
  selector: 'app-home-dashboard',
  templateUrl: './home.component.html',
  styleUrl: './home.component.css',
  imports: [FrameComponent, SetCardComponent, RouterLink, NgIconComponent],
})
export class HomeComponent implements OnInit {
  readonly userState = inject(UserStateService);

  readonly loading = signal(true);
  readonly refreshingRandom = signal(false);
  readonly dashboard = signal<HomeDashboardDTO | null>(null);
  readonly showAllAgencies = signal(false);

  readonly visibleAgencies = computed((): AgencySummaryDTO[] => {
    const list = (this.dashboard()?.agencies ?? []).filter(a => !a.hidden);
    return this.showAllAgencies() ? list : list.slice(0, 18);
  });

  readonly totalVisibleAgencies = computed((): number =>
    (this.dashboard()?.agencies ?? []).filter(a => !a.hidden).length
  );

  ngOnInit(): void {
    this.load().catch(console.error);
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const data = await this.userState.getHomeDashboard();
      this.dashboard.set(data);
    } finally {
      this.loading.set(false);
    }
  }

  async refreshRandom(): Promise<void> {
    if (this.refreshingRandom()) {
      return;
    }
    this.refreshingRandom.set(true);
    try {
      const randomSets = await this.userState.getRandomSets({limit: 12});
      this.dashboard.update(d => (d ? {...d, randomSets} : d));
    } finally {
      this.refreshingRandom.set(false);
    }
  }

  agencyToDiscoverSet(a: AgencySummaryDTO): DiscoverSetDTO {
    return {
      name: a.name,
      path: '',
      relPath: a.relPath,
      mediaCount: 0,
      recursiveMediaCount: a.photoCount,
      cover: a.cover,
    };
  }

  agencyCoverUrl(a: AgencySummaryDTO): string | null {
    if (!a.cover) {
      return null;
    }
    return new Media(a.cover, 240, 320).getThumbnailPath();
  }
}
