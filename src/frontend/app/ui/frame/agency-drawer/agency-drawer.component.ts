import {Component, computed, inject, signal} from '@angular/core';
import {RouterLink} from '@angular/router';
import {FormsModule} from '@angular/forms';
import {NgIconComponent} from '@ng-icons/core';
import {UserStateService} from '../../../model/user-state.service';
import {AgencySummaryDTO} from '../../../../../common/entities/UserStateDTO';
import {NavigationService} from '../../../model/navigation.service';

@Component({
  selector: 'app-agency-drawer',
  templateUrl: './agency-drawer.component.html',
  styleUrl: './agency-drawer.component.css',
  imports: [RouterLink, FormsModule, NgIconComponent],
})
export class AgencyDrawerComponent {
  readonly userState = inject(UserStateService);
  private readonly navigation = inject(NavigationService);

  readonly query = signal('');
  readonly showHidden = signal(false);

  readonly currentUrl = this.navigation.url;

  readonly filteredVisible = computed((): AgencySummaryDTO[] => {
    const q = this.query().trim().toLowerCase();
    const list = this.userState.visibleAgencies();
    return q ? list.filter(a => a.name.toLowerCase().includes(q)) : list;
  });

  readonly pinnedAgencies = computed(() => this.filteredVisible().filter(a => a.pinned));
  readonly regularAgencies = computed(() => this.filteredVisible().filter(a => !a.pinned));
  readonly hiddenList = computed(() => {
    const q = this.query().trim().toLowerCase();
    const list = this.userState.hiddenAgencies();
    return q ? list.filter(a => a.name.toLowerCase().includes(q)) : list;
  });

  isActive(agency: AgencySummaryDTO): boolean {
    const decoded = decodeURIComponent(this.currentUrl());
    return decoded === `/gallery/${agency.relPath}` || decoded.startsWith(`/gallery/${agency.relPath}/`);
  }

  togglePin(event: Event, agency: AgencySummaryDTO): void {
    event.preventDefault();
    event.stopPropagation();
    this.userState.updateDirState({relPath: agency.relPath, pinned: !agency.pinned}).catch(console.error);
  }

  toggleHide(event: Event, agency: AgencySummaryDTO): void {
    event.preventDefault();
    event.stopPropagation();
    this.userState.updateDirState({relPath: agency.relPath, hidden: !agency.hidden}).catch(console.error);
  }

  randomInAgency(event: Event, agency: AgencySummaryDTO): void {
    event.preventDefault();
    event.stopPropagation();
    this.userState.closeDrawer();
    this.userState.jumpToRandomSet(agency.relPath).catch(console.error);
  }

  close(): void {
    this.userState.closeDrawer();
  }
}
