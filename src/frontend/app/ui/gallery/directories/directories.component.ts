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
  viewChild,
} from '@angular/core';
import {FormsModule} from '@angular/forms';
import {NgIconComponent} from '@ng-icons/core';
import {SubDirectoryDTO} from '../../../../../common/entities/DirectoryDTO';
import {GridSizes} from '../../../../../common/entities/GridSizes';
import {GalleryNavigatorService} from '../navigator/navigator.service';
import {GalleryDirectoryComponent} from './directory/directory.gallery.component';
import {UserStateService} from '../../../model/user-state.service';

interface TileParams {
  minWidth: number;
  minPerRow: number;
}

type DirFilterMode = 'all' | 'favorite' | 'unviewed' | 'rated' | 'viewed';
type DirSortMode = 'default' | 'name' | 'count' | 'rating' | 'random';

const TILE_PARAMS: Record<GridSizes, TileParams> = {
  [GridSizes.extraSmall]: {minWidth: 118, minPerRow: 3},
  [GridSizes.small]: {minWidth: 150, minPerRow: 2},
  [GridSizes.medium]: {minWidth: 185, minPerRow: 2},
  [GridSizes.large]: {minWidth: 235, minPerRow: 2},
  [GridSizes.extraLarge]: {minWidth: 310, minPerRow: 1},
};

const GAP_PX = 12;
const PORTRAIT_ASPECT = 4 / 3; // height / width (3:4 portrait poster card)
const BUFFER_SCREENS = 1.2;

@Component({
  selector: 'app-gallery-directories',
  templateUrl: './directories.component.html',
  styleUrl: './directories.component.css',
  host: {
    '(window:scroll)': 'onScroll()',
    '(window:resize)': 'onResize()',
  },
  imports: [GalleryDirectoryComponent, FormsModule, NgIconComponent],
})
export class DirectoriesComponent implements AfterViewInit, OnDestroy {
  private readonly navigatorService = inject(GalleryNavigatorService);
  private readonly userStateService = inject(UserStateService);
  private readonly gridHost = viewChild<ElementRef<HTMLElement>>('gridHost');

  readonly directories = input.required<SubDirectoryDTO[]>();

  readonly filterText = signal('');
  readonly filterMode = signal<DirFilterMode>('all');
  readonly sortMode = signal<DirSortMode>('default');
  readonly randomSeed = signal(1);

  readonly containerWidth = signal(typeof window !== 'undefined' ? Math.max(320, window.innerWidth - 24) : 1200);
  readonly viewportTop = signal(0);
  readonly viewportHeight = signal(typeof window !== 'undefined' ? window.innerHeight : 900);
  readonly hostOffsetTop = signal(0);

  private resizeObserver: ResizeObserver | null = null;
  private scrollRaf: number | null = null;

  protected readonly tileParams = computed((): TileParams =>
    TILE_PARAMS[this.navigatorService.girdSize()] ?? TILE_PARAMS[GridSizes.medium]
  );

  readonly columns = computed((): number => {
    const w = this.containerWidth();
    const {minWidth, minPerRow} = this.tileParams();
    return Math.max(minPerRow, Math.floor((w + GAP_PX) / (minWidth + GAP_PX)));
  });

  readonly tileWidth = computed((): number => {
    const cols = this.columns();
    const w = this.containerWidth();
    return Math.max(90, (w - (cols - 1) * GAP_PX) / cols);
  });

  readonly coverSize = computed((): number => Math.ceil(this.tileWidth()));

  readonly rowHeight = computed((): number => Math.round(this.tileWidth() * PORTRAIT_ASPECT) + GAP_PX);

  readonly showToolbar = computed((): boolean => this.directories().length > 4);

  readonly filteredDirectories = computed((): SubDirectoryDTO[] => {
    const dirs = this.directories();
    if (!dirs || dirs.length === 0) {
      return [];
    }
    const q = this.filterText().trim().toLowerCase();
    const mode = this.filterMode();
    const sort = this.sortMode();
    const states = this.userStateService.dirStates();
    const seed = this.randomSeed();

    let list = dirs;
    if (q || mode !== 'all') {
      list = dirs.filter(d => {
        if (q && !d.name.toLowerCase().includes(q)) {
          return false;
        }
        if (mode !== 'all') {
          const rel = UserStateService.dirPathToRel(d.path, d.name);
          const st = states.get(rel);
          if (mode === 'favorite' && !st?.favorite) {
            return false;
          }
          if (mode === 'unviewed' && (st?.viewCount ?? 0) > 0) {
            return false;
          }
          if (mode === 'viewed' && (st?.viewCount ?? 0) === 0) {
            return false;
          }
          if (mode === 'rated' && (st?.rating ?? 0) < 4) {
            return false;
          }
        }
        return true;
      });
    } else {
      list = dirs.slice();
    }

    if (sort === 'name') {
      const collator = new Intl.Collator('zh', {numeric: true});
      list.sort((a, b) => collator.compare(a.name, b.name));
    } else if (sort === 'count') {
      list.sort((a, b) => (b.cache?.recursiveMediaCount ?? b.cache?.mediaCount ?? 0) - (a.cache?.recursiveMediaCount ?? a.cache?.mediaCount ?? 0));
    } else if (sort === 'rating') {
      list.sort((a, b) => {
        const ra = states.get(UserStateService.dirPathToRel(a.path, a.name))?.rating ?? 0;
        const rb = states.get(UserStateService.dirPathToRel(b.path, b.name))?.rating ?? 0;
        return rb - ra || a.name.localeCompare(b.name, 'zh');
      });
    } else if (sort === 'random') {
      // Deterministic Fisher-Yates using randomSeed so scrolling doesn't reshuffle
      let s = seed * 2654435761;
      const rand = (): number => {
        s = (s ^ (s << 13)) >>> 0;
        s = (s ^ (s >>> 17)) >>> 0;
        s = (s ^ (s << 5)) >>> 0;
        return s / 0xffffffff;
      };
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
    }

    return list;
  });

  readonly totalRows = computed((): number => Math.ceil(this.filteredDirectories().length / this.columns()));

  readonly virtualWindow = computed((): {
    items: SubDirectoryDTO[];
    paddingTop: number;
    paddingBottom: number;
  } => {
    const list = this.filteredDirectories();
    const cols = this.columns();
    const totalRows = this.totalRows();
    const rh = this.rowHeight();

    if (list.length === 0) {
      return {items: [], paddingTop: 0, paddingBottom: 0};
    }

    // Small lists render directly without virtualization overhead
    if (list.length <= cols * 6) {
      return {items: list, paddingTop: 0, paddingBottom: 0};
    }

    const relTop = this.viewportTop() - this.hostOffsetTop();
    const vh = this.viewportHeight();
    const bufferPx = vh * BUFFER_SCREENS;

    const firstRow = Math.max(0, Math.floor((relTop - bufferPx) / rh));
    const lastRow = Math.min(totalRows - 1, Math.ceil((relTop + vh + bufferPx) / rh));

    const startIdx = firstRow * cols;
    const endIdx = Math.min(list.length, (lastRow + 1) * cols);

    return {
      items: list.slice(startIdx, endIdx),
      paddingTop: firstRow * rh,
      paddingBottom: Math.max(0, (totalRows - 1 - lastRow) * rh),
    };
  });

  constructor() {
    // Batch load user state whenever directory list changes
    effect(() => {
      const dirs = this.directories();
      untracked(() => {
        this.filterText.set('');
        this.filterMode.set('all');
        if (dirs.length > 0) {
          const rels = dirs.map(d => UserStateService.dirPathToRel(d.path, d.name));
          this.userStateService.loadBatch(rels, []).catch(console.error);
        }
        this.measure();
      });
    });
  }

  ngAfterViewInit(): void {
    this.measure();
    const el = this.gridHost()?.nativeElement;
    if (el && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.measure());
      this.resizeObserver.observe(el);
    }
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    if (this.scrollRaf !== null) {
      cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }
  }

  onScroll(): void {
    if (this.scrollRaf !== null) {
      return;
    }
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = null;
      this.viewportTop.set(window.scrollY || document.documentElement.scrollTop || 0);
      const el = this.gridHost()?.nativeElement;
      if (el) {
        const rect = el.getBoundingClientRect();
        this.hostOffsetTop.set(rect.top + (window.scrollY || 0));
      }
    });
  }

  onResize(): void {
    this.measure();
  }

  setFilterMode(mode: DirFilterMode): void {
    this.filterMode.set(mode);
  }

  setSortMode(mode: DirSortMode): void {
    if (mode === 'random') {
      this.randomSeed.update(v => v + 1);
    }
    this.sortMode.set(mode);
  }

  clearFilter(): void {
    this.filterText.set('');
    this.filterMode.set('all');
  }

  private measure(): void {
    const el = this.gridHost()?.nativeElement;
    if (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        this.containerWidth.set(rect.width);
      }
      this.hostOffsetTop.set(rect.top + (window.scrollY || 0));
    }
    this.viewportHeight.set(window.innerHeight || 900);
    this.viewportTop.set(window.scrollY || document.documentElement.scrollTop || 0);
  }
}
