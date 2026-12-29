import {Component, OnInit, computed, inject, signal, viewChild} from '@angular/core';
import {ActivatedRoute} from '@angular/router';
import {FormsModule} from '@angular/forms';
import {NgIconComponent} from '@ng-icons/core';
import {FrameComponent} from '../frame/frame.component';
import {SetCardComponent} from './set-card/set-card.component';
import {UserStateService} from '../../model/user-state.service';
import {DiscoverSetDTO} from '../../../../common/entities/UserStateDTO';
import {MediaDTO} from '../../../../common/entities/MediaDTO';
import {GalleryGridComponent} from '../gallery/grid/grid.gallery.component';
import {GalleryLightboxComponent} from '../gallery/lightbox/lightbox.gallery.component';
import {MediaGroup} from '../gallery/navigator/sorting.service';

export type DiscoverPageMode = 'discover' | 'favorites' | 'history';

@Component({
  selector: 'app-discover-page',
  templateUrl: './discover-page.component.html',
  styleUrl: './discover-page.component.css',
  imports: [
    FrameComponent,
    SetCardComponent,
    FormsModule,
    NgIconComponent,
    GalleryGridComponent,
    GalleryLightboxComponent,
  ],
})
export class DiscoverPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  readonly userState = inject(UserStateService);
  readonly grid = viewChild(GalleryGridComponent);

  readonly mode = signal<DiscoverPageMode>('discover');
  readonly loading = signal(true);
  readonly sets = signal<DiscoverSetDTO[]>([]);

  // Favorites tab toggle: sets vs single photos
  readonly favTab = signal<'sets' | 'media'>('sets');
  readonly favoriteMedia = signal<MediaDTO[]>([]);
  readonly favoriteMediaGroups = computed((): MediaGroup[] => {
    const list = this.favoriteMedia();
    return list.length > 0 ? [{name: '', media: list}] : [];
  });

  // Discover filter controls
  readonly scope = signal('');
  readonly unviewedOnly = signal(false);
  readonly favoriteOnly = signal(false);
  readonly minRating = signal(0);

  readonly pageTitle = computed((): string => {
    switch (this.mode()) {
      case 'favorites':
        return '我的收藏';
      case 'history':
        return '最近浏览';
      default:
        return '随机探索';
    }
  });

  ngOnInit(): void {
    const routeMode = (this.route.snapshot.data['mode'] as DiscoverPageMode) || 'discover';
    this.mode.set(routeMode);
    if (routeMode === 'discover') {
      this.userState.loadAgencies().catch(console.error);
    }
    this.load().catch(console.error);
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const m = this.mode();
      if (m === 'discover') {
        const res = await this.userState.getRandomSets({
          scope: this.scope() || undefined,
          unviewedOnly: this.unviewedOnly(),
          favoriteOnly: this.favoriteOnly(),
          minRating: this.minRating(),
          limit: 24,
        });
        this.sets.set(res);
      } else if (m === 'favorites') {
        if (this.favTab() === 'sets') {
          const res = await this.userState.getFavoriteSets(200, 0);
          this.sets.set(res.sets);
        } else {
          const res = await this.userState.getFavoriteMedia(300, 0);
          this.favoriteMedia.set(res.media);
        }
      } else {
        const res = await this.userState.getHistory(120);
        this.sets.set(res);
      }
    } finally {
      this.loading.set(false);
    }
  }

  setFavTab(tab: 'sets' | 'media'): void {
    if (this.favTab() === tab) {
      return;
    }
    this.favTab.set(tab);
    this.load().catch(console.error);
  }

  toggleUnviewed(): void {
    this.unviewedOnly.update(v => !v);
    this.load().catch(console.error);
  }

  toggleFavoriteOnly(): void {
    this.favoriteOnly.update(v => !v);
    this.load().catch(console.error);
  }

  onScopeChange(val: string): void {
    this.scope.set(val);
    this.load().catch(console.error);
  }

  onMinRatingChange(val: number): void {
    this.minRating.set(Number(val) || 0);
    this.load().catch(console.error);
  }

  jumpLucky(): void {
    this.userState.jumpToRandomSet(this.scope() || undefined, this.unviewedOnly()).catch(console.error);
  }
}
