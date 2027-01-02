import { Component, inject, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslateModule } from '@ngx-translate/core';
import { Observable } from 'rxjs';
import { ApiService, PricePromotion, PricePromotionCreate } from '../services/api.service';

@Component({
  selector: 'app-promo-settings',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslateModule],
  template: `
    <div class="section" data-testid="settings-promos-section">
      <div class="section-header">
        <h2>{{ 'SETTINGS.PROMOS_TITLE' | translate }}</h2>
        <p>{{ 'PROMO_EDITOR.RULES' | translate }}</p>
      </div>

      @if (loading()) {
        <p class="hint">{{ 'COMMON.LOADING' | translate }}</p>
      } @else {
        <div class="form-grid create-form" data-testid="promo-create-form">
          <label>
            <span>{{ 'SETTINGS.PROMOS_NAME' | translate }}</span>
            <input type="text" required maxlength="120" [(ngModel)]="draftName" />
          </label>
          <label>
            <span>{{ 'SETTINGS.PROMOS_PERCENT' | translate }}</span>
            <input type="number" required min="1" max="100" step="1" [(ngModel)]="draftPercent" />
          </label>
          <label>
            <span>{{ 'SETTINGS.PROMOS_CATEGORY' | translate }}</span>
            <input
              type="text"
              required maxlength="120"
              [(ngModel)]="draftCategory"
              [placeholder]="'SETTINGS.PROMOS_CATEGORY_HINT' | translate"
            />
          </label>
          <label>
            <span>{{ 'PROMO_EDITOR.REQUIRES' | translate }}</span>
            <input type="text" maxlength="120" [(ngModel)]="draftRequires" data-testid="promo-requires-category" />
          </label>
          <label>
            <span>{{ 'PROMO_EDITOR.CODE' | translate }}</span>
            <input type="text" maxlength="32" [(ngModel)]="draftCode" data-testid="promo-code"
              autocapitalize="characters" spellcheck="false" />
          </label>
          <label>
            <span>{{ 'SETTINGS.PROMOS_CHANNELS' | translate }}</span>
            <select [disabled]="conditional" [ngModel]="conditional ? 'table' : draftChannels"
              (ngModelChange)="draftChannels = $event">
              <option value="">{{ 'SETTINGS.PROMOS_CHANNELS_ALL' | translate }}</option>
              @for (channel of channels; track channel) {
                <option [value]="channel">{{ channelLabels[channel] | translate }}</option>
              }
            </select>
          </label>
          <label>
            <span>{{ 'SETTINGS.PROMOS_START_TIME' | translate }}</span>
            <input type="time" [(ngModel)]="draftStartTime" />
          </label>
          <label>
            <span>{{ 'SETTINGS.PROMOS_END_TIME' | translate }}</span>
            <input type="time" [(ngModel)]="draftEndTime" />
          </label>
        </div>
        <label class="banner">
          <input type="checkbox" [(ngModel)]="draftBanner" data-testid="promo-show-banner" />
          {{ 'PROMO_EDITOR.BANNER' | translate }}
        </label>
        @if (validationError(); as message) {
          <p class="error" role="alert">{{ message | translate }}</p>
        }
        <div class="actions">
          <button
            type="button"
            class="btn btn-primary"
            [disabled]="saving() || !canCreate()"
            (click)="create()"
            data-testid="promo-create"
          >
            {{ saving() ? ('COMMON.SAVING' | translate) : ('SETTINGS.PROMOS_CREATE' | translate) }}
          </button>
          @if (error()) {
            <span class="error" role="alert">{{ 'COMMON.API_REQUEST_FAILED' | translate }}</span>
          }
          @if (ok()) {
            <span class="ok">{{ 'COMMON.SUCCESS' | translate }}</span>
          }
        </div>

        <h3>{{ 'SETTINGS.PROMOS_LIST' | translate }}</h3>
        @if (!promos().length && !error()) {
          <p class="hint">{{ 'SETTINGS.PROMOS_EMPTY' | translate }}</p>
        } @else {
          <div class="table-wrap">
          <table class="data-table" data-testid="promo-list">
            <thead>
              <tr>
                <th>{{ 'SETTINGS.PROMOS_NAME' | translate }}</th>
                <th>{{ 'SETTINGS.PROMOS_PERCENT' | translate }}</th>
                <th>{{ 'PROMO_EDITOR.TERMS' | translate }}</th>
                <th>{{ 'SETTINGS.PROMOS_ENABLED' | translate }}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              @for (p of promos(); track p.id) {
                <tr [class.disabled-row]="!p.enabled">
                  <td>
                    {{ p.name }}
                    @if (p.show_banner) { <div>{{ 'PROMO_EDITOR.PUBLIC' | translate }}</div> }
                  </td>
                  <td><strong>−{{ p.percent_off }}%</strong> · {{ p.category }}</td>
                  <td>
                    @if (p.requires_category) {
                      <div>{{ 'PROMO_EDITOR.WITH' | translate }} <strong>{{ p.requires_category }}</strong></div>
                    }
                    @if (p.code) {
                      <div>{{ 'PROMO_EDITOR.USE_CODE' | translate }} <code dir="ltr">{{ p.code }}</code></div>
                    }
                    @for (channel of p.channels; track channel; let last = $last) {
                      {{ channelLabels[channel] ? (channelLabels[channel] | translate) : channel }}{{ last ? '' : ', ' }}
                    } @empty {
                      {{ 'SETTINGS.PROMOS_CHANNELS_ALL' | translate }}
                    }
                    @if (p.start_time_local || p.end_time_local) {
                      <div dir="ltr">{{ p.start_time_local || '…' }} – {{ p.end_time_local || '…' }}</div>
                    }
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      [checked]="p.enabled"
                      [disabled]="saving()"
                      [attr.aria-label]="('SETTINGS.PROMOS_ENABLED' | translate) + ' ' + p.name"
                      (change)="toggleEnabled(p, $event)"
                      [attr.data-testid]="'promo-enabled-' + p.id"
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      (click)="disable(p)"
                      [disabled]="saving() || !p.enabled"
                      data-testid="promo-disable"
                    >
                      {{ 'SETTINGS.PROMOS_DISABLE' | translate }}
                    </button>
                  </td>
                </tr>
              }
            </tbody>
          </table>
          </div>
        }
      }
    </div>
  `,
  styles: [
    `
      .section-header h2 {
        margin: 0 0 0.25rem;
      }
      .section-header p,
      .hint {
        color: var(--text-muted, #666);
        margin: 0 0 1rem;
      }
      .form-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
        gap: 0.75rem 1rem;
        margin-bottom: 1rem;
      }
      label {
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
        font-size: 0.9rem;
      }
      input,
      select {
        padding: 0.4rem 0.5rem;
        border: 1px solid var(--border, #ccc);
        border-radius: 4px;
      }
      .banner {
        flex-direction: row;
        align-items: center;
        margin-bottom: 1rem;
      }
      .table-wrap {
        overflow-x: auto;
      }
      td {
        overflow-wrap: anywhere;
      }
      .actions {
        display: flex;
        align-items: center;
        gap: 0.75rem;
        margin-bottom: 1.5rem;
      }
      .error {
        color: #b00020;
      }
      .ok {
        color: #1b7a3d;
      }
      .data-table {
        width: 100%;
        border-collapse: collapse;
      }
      .data-table th,
      .data-table td {
        text-align: left;
        padding: 0.5rem;
        border-bottom: 1px solid var(--border, #e0e0e0);
      }
      .disabled-row {
        opacity: 0.55;
      }
      .btn-sm {
        padding: 0.25rem 0.5rem;
        font-size: 0.85rem;
      }
    `,
  ],
})
export class PromoSettingsComponent implements OnInit {
  private readonly api = inject(ApiService);

  loading = signal(true);
  saving = signal(false);
  error = signal(false);
  ok = signal(false);
  promos = signal<PricePromotion[]>([]);

  draftName = '';
  draftPercent = 20;
  readonly channelLabels: Record<string, string> = {
    table: 'PROMO_EDITOR.TABLE',
    satisfecho_delivery: 'PROMO_EDITOR.DELIVERY',
    marketplace: 'PROMO_EDITOR.MARKETPLACE',
  };
  readonly channels = Object.keys(this.channelLabels);
  draftCategory = '';
  draftRequires = '';
  draftCode = '';
  draftBanner = false;
  draftChannels = '';
  draftStartTime = '';
  draftEndTime = '';

  ngOnInit(): void {
    this.reload();
  }

  get conditional(): boolean {
    return !!(this.draftCode.trim() || this.draftRequires.trim());
  }

  validationError(): string | null {
    const code = this.draftCode.trim();
    const requires = this.draftRequires.trim();
    if (code && !/^[A-Z0-9_-]{1,32}$/.test(code)) return 'PROMO_EDITOR.INVALID_CODE';
    if (requires && requires.toLowerCase() === this.draftCategory.trim().toLowerCase()) {
      return 'PROMO_EDITOR.DISTINCT';
    }
    if (code && this.draftName.toUpperCase().includes(code)) {
      return 'PROMO_EDITOR.PRIVATE';
    }
    if (!Number.isInteger(this.draftPercent) || this.draftPercent < 1 || this.draftPercent > 100) {
      return 'PROMO_EDITOR.INVALID_PERCENT';
    }
    return null;
  }

  canCreate(): boolean {
    return !!this.draftName.trim() && !!this.draftCategory.trim() && !this.validationError();
  }

  reload(): void {
    this.loading.set(true);
    this.api.listPromos().subscribe({
      next: (rows) => {
        this.promos.set(rows);
        this.loading.set(false);
      },
      error: () => {
        this.error.set(true);
        this.ok.set(false);
        this.loading.set(false);
      },
    });
  }

  create(): void {
    if (this.saving() || !this.canCreate()) return;
    const body: PricePromotionCreate = {
      name: this.draftName.trim(),
      percent_off: this.draftPercent,
      category: this.draftCategory.trim(),
      code: this.draftCode.trim() || null,
      requires_category: this.draftRequires.trim() || null,
      show_banner: this.draftBanner,
      enabled: true,
      stackable: false,
      promo_type: 'percent_off_category',
    };
    const channel = this.conditional ? 'table' : this.draftChannels;
    if (channel) body.channels = [channel];
    if (this.draftStartTime.trim()) {
      body.start_time_local = this.draftStartTime.trim();
    }
    if (this.draftEndTime.trim()) {
      body.end_time_local = this.draftEndTime.trim();
    }
    this.save(this.api.createPromo(body), () => {
      this.draftName = '';
      this.draftCode = '';
      this.draftRequires = '';
      this.draftBanner = false;
    });
  }

  toggleEnabled(p: PricePromotion, event: Event): void {
    const input = event.target as HTMLInputElement;
    const enabled = input.checked;
    input.checked = p.enabled;
    this.save(this.api.updatePromo(p.id, { enabled }));
  }

  disable(p: PricePromotion): void {
    this.save(this.api.deletePromo(p.id));
  }

  private save(request: Observable<unknown>, onSuccess?: () => void): void {
    this.saving.set(true);
    this.ok.set(false);
    this.error.set(false);
    request.subscribe({
      next: () => {
        this.saving.set(false);
        this.ok.set(true);
        onSuccess?.();
        this.reload();
      },
      error: () => {
        this.saving.set(false);
        this.error.set(true);
      },
    });
  }
}
