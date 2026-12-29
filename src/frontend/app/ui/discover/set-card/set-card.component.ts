import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import {RouterLink} from '@angular/router';
import {NgIconComponent} from '@ng-icons/core';
import {DiscoverSetDTO} from '../../../../../common/entities/UserStateDTO';
import {Media} from '../../gallery/Media';
import {Thumbnail, ThumbnailManagerService} from '../../gallery/thumbnailManager.service';
import {UserStateService} from '../../../model/user-state.service';
import {IconComponent} from '../../../icon.component';

@Component({
  selector: 'app-set-card',
  templateUrl: './set-card.component.html',
  styleUrl: './set-card.component.css',
  imports: [RouterLink, NgIconComponent, IconComponent],
})
export class SetCardComponent implements AfterViewInit, OnDestroy {
  private readonly thumbnailService = inject(ThumbnailManagerService);
  private readonly userStateService = inject(UserStateService);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly item = input.required<DiscoverSetDTO>();
  readonly compact = input(false);
  readonly thumbnail = signal<Thumbnail | null>(null);
  readonly inViewport = signal(false);

  private observer: IntersectionObserver | null = null;

  readonly liveState = computed(() =>
    this.userStateService.dirStates().get(this.item().relPath) ?? this.item().state
  );

  readonly isFavorite = computed(() => this.liveState()?.favorite === true);
  readonly rating = computed(() => this.liveState()?.rating ?? 0);
  readonly isViewed = computed(() => (this.liveState()?.viewCount ?? 0) > 0);

  readonly agencyTag = computed((): string => {
    const parts = this.item().relPath.split('/');
    if (parts.length >= 3 && parts[0] === 'sets') {
      return parts[1];
    }
    if (parts.length >= 2) {
      return parts[0];
    }
    return '';
  });

  readonly countLabel = computed((): string => {
    const d = this.item();
    const count = d.mediaCount > 0 ? d.mediaCount : (d.recursiveMediaCount ?? 0);
    return count > 0 ? `${count}P` : '';
  });

  constructor() {
    effect((onCleanup) => {
      const visible = this.inViewport();
      const cover = this.item().cover;
      if (!visible || !cover) {
        if (!cover) {
          this.thumbnail.set(null);
        }
        return;
      }
      const th = untracked(() => this.thumbnailService.getThumbnail(new Media(cover, 240, 320)));
      this.thumbnail.set(th);
      onCleanup(() => th.destroy());
    });
  }

  ngAfterViewInit(): void {
    if (typeof IntersectionObserver === 'undefined') {
      this.inViewport.set(true);
      return;
    }
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            this.inViewport.set(true);
            this.observer?.disconnect();
            this.observer = null;
            break;
          }
        }
      },
      {rootMargin: '320px 0px'}
    );
    this.observer.observe(this.hostEl.nativeElement);
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  onToggleFavorite(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.userStateService.toggleDirFavorite(this.item().relPath).catch(console.error);
  }
}
