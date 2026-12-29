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
import {SubDirectoryDTO} from '../../../../../../common/entities/DirectoryDTO';
import {RouterLink} from '@angular/router';
import {Utils} from '../../../../../../common/Utils';
import {Media} from '../../Media';
import {Thumbnail, ThumbnailManagerService} from '../../thumbnailManager.service';
import {QueryService} from '../../../../model/query.service';
import {CoverPhotoDTO} from '../../../../../../common/entities/PhotoDTO';
import {IconComponent} from '../../../../icon.component';
import {NgIconComponent} from '@ng-icons/core';
import {UserStateService} from '../../../../model/user-state.service';

@Component({
  selector: 'app-gallery-directory',
  templateUrl: './directory.gallery.component.html',
  styleUrl: './directory.gallery.component.css',
  imports: [RouterLink, IconComponent, NgIconComponent],
})
export class GalleryDirectoryComponent implements AfterViewInit, OnDestroy {
  private readonly thumbnailService = inject(ThumbnailManagerService);
  private readonly userStateService = inject(UserStateService);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  queryService = inject(QueryService);

  readonly directory = input.required<SubDirectoryDTO>();
  readonly coverSize = input.required<number>();
  readonly thumbnail = signal<Thumbnail | null>(null);
  readonly inViewport = signal(false);

  private observer: IntersectionObserver | null = null;

  public readonly directoryPath = computed((): string => Utils.concatUrls(this.directory().path, this.directory().name));

  public readonly relPath = computed((): string => UserStateService.dirPathToRel(this.directory().path, this.directory().name));

  public readonly userState = computed(() => this.userStateService.dirStates().get(this.relPath()));

  public readonly isFavorite = computed((): boolean => this.userState()?.favorite === true);
  public readonly rating = computed((): number => this.userState()?.rating ?? 0);
  public readonly isViewed = computed((): boolean => (this.userState()?.viewCount ?? 0) > 0);

  public readonly countLabel = computed((): string => {
    const cache = this.directory().cache;
    if (!cache) {
      return '';
    }
    const direct = cache.mediaCount ?? 0;
    const recursive = cache.recursiveMediaCount ?? direct;
    if (direct > 0) {
      return `${direct}P`;
    }
    if (recursive > 0) {
      return recursive >= 1000 ? `${(recursive / 1000).toFixed(1)}k图` : `${recursive}图`;
    }
    return '';
  });

  public get SamplePhoto(): CoverPhotoDTO | undefined {
    return this.directory().cache?.cover ?? undefined;
  }

  constructor() {
    effect((onCleanup) => {
      const visible = this.inViewport();
      const size = this.coverSize();
      const dir = this.directory();
      const cover = dir.cache?.cover ?? undefined;

      if (!visible || !cover) {
        if (!cover) {
          this.thumbnail.set(null);
        }
        return;
      }
      const th = untracked(() => this.thumbnailService.getThumbnail(new Media(cover, size, Math.round(size * 1.333))));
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
      {rootMargin: '380px 0px'}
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
    this.userStateService.toggleDirFavorite(this.relPath()).catch(console.error);
  }
}
