import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslateModule } from '@ngx-translate/core';
import { finalize, timeout } from 'rxjs';
import { ApiService } from '../services/api.service';

@Component({
  standalone: true,
  selector: 'app-launch-checklist',
  imports: [RouterLink, TranslateModule],
  template: `
    <details data-testid="launch-checklist">
      <summary>{{ 'LAUNCH.TITLE' | translate }}
        @if (checks(); as data) { · {{ count() }}/{{ steps.length }}
          @if (data.paused) { <strong>{{ 'LAUNCH.PAUSED' | translate }}</strong> }
        }
      </summary>
      <p>{{ 'LAUNCH.NOTE' | translate }}</p>
      <button class="btn btn-secondary" type="button" (click)="load()" [disabled]="busy()">
        {{ (busy() ? 'REPORTS.LOADING' : error() ? 'COMMON.RETRY' : 'REPORTS.REFRESH') | translate }}
      </button>
      @if (error()) { <p role="alert">{{ 'LAUNCH.ERROR' | translate }}</p> }
      @if (checks(); as data) {
        <ol>
          @for (step of steps; track step[0]) {
            <li>
              <a [routerLink]="step[1]" [attr.data-testid]="'launch-' + step[0]">
                <span>{{ ('LAUNCH.' + step[0]) | translate }}</span>
                <b [class.done]="data.checks[step[0]]">
                  {{ (data.checks[step[0]] ? 'LAUNCH.OK' : 'LAUNCH.CHECK') | translate }}
                </b>
              </a>
            </li>
          }
        </ol>
      }
    </details>
  `,
  styles: [`
    details { border: 1px solid #8a9c9166; border-radius: 12px; padding: 14px 18px; margin-bottom: 20px; }
    summary { cursor: pointer; font-weight: 650; line-height: 2; }
    strong, b { color: #783b08; background: #fff0d6; padding: 4px 9px; border-radius: 6px; font-size: .85rem; }
    strong { margin-inline-start: 8px; display: inline-block; }
    .done { background: #dbf6e9; color: #11543d; }
    ol { padding-inline-start: 22px; }
    a { color: inherit; display: flex; gap: 12px; align-items: center; justify-content: space-between;
        padding: 9px 0; border-bottom: 1px solid #8a9c9133; min-height: 44px; }
    p { line-height: 1.5; margin: 10px 0; }
  `],
})
export class LaunchChecklistComponent {
  private api = inject(ApiService);
  readonly steps = [
    ['profile','/settings'], ['hours','/locations'], ['policies','/settings'],
    ['prices','/products'], ['allergens','/products'], ['staff','/users'],
    ['points','/tables'], ['plaques','/tables'], ['nfc','/tables'],
    ['stripe','/settings'], ['kitchen','/kitchen'], ['printer','/settings'], ['sms','/settings'],
  ] as const;
  checks = signal<{paused: boolean; checks: Record<string, boolean>} | null>(null);
  count = signal(0);
  busy = signal(false);
  error = signal(false);

  ngOnInit() { this.load(); }

  load() {
    this.busy.set(true);
    this.error.set(false);
    this.checks.set(null);
    this.api.getLaunchChecks().pipe(timeout(15000), finalize(() => this.busy.set(false))).subscribe({
      next: result => {
        this.checks.set(result);
        this.count.set(this.steps.filter(([key]) => result.checks[key]).length);
      },
      error: () => this.error.set(true),
    });
  }
}
