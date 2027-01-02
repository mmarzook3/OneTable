import { Component, computed, input, signal } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { TranslateModule } from '@ngx-translate/core';
import type { GuestReward } from '../services/api.service';

@Component({
  selector: 'app-reward-progress',
  imports: [TranslateModule, CurrencyPipe],
  template: `
    @let p = program();
    <section class="reward-card" data-testid="reward-card">
      <strong>{{ p.program_name }}</strong>
      <p>{{ (p.mode === 'stamps' ? 'SETTINGS.LOYALTY_MODE_STAMPS' : 'SETTINGS.LOYALTY_MODE_POINTS') | translate }}
        · {{ balance() }} / {{ p.redemption_threshold }}</p>
      @if (stamps().length) {
        <div class="stamps" aria-hidden="true">
          @for (n of stamps(); track n) {
            <span [class.earned]="n <= balance()">{{ n <= balance() ? '✓' : n }}</span>
          }
        </div>
      } @else {
        <progress [value]="balance()" [max]="p.redemption_threshold" [attr.aria-label]="'LOYALTY_PUBLIC.BALANCE' | translate"></progress>
      }
      @if (p.reward_discount_cents > 0) {
        <p>{{ 'MENU.CLUB_REWARD' | translate }} · {{ p.reward_discount_cents / 100 | currency:currency() }}</p>
      }
      @if (balance() >= p.redemption_threshold) {
        <strong role="status">{{ 'MENU.CLUB_READY' | translate }}</strong>
      }
      @if (token()) {
        <details>
          <summary>{{ 'MENU.CLUB_SECRET' | translate }}</summary>
          <code>{{ token() }}</code>
          <button type="button" (click)="copy()">{{ (copied() ? 'COMMON.SUCCESS' : 'COMMON.COPY') | translate }}</button>
        </details>
      }
    </section>`,
  styles: [`
    .reward-card { margin:1rem auto; padding:1.2rem; max-width:440px; background:#164b40;color:#fff;
      border-radius:18px;text-align:left;overflow-wrap:anywhere;box-shadow:0 8px 22px #112c2320; }
    strong { font-size:1.1rem;line-height:1.5 }
    p { margin:.55rem 0;color:#f4f8ef }
    .stamps { display:flex;gap:8px;flex-wrap:wrap;margin:16px 0 }
    span { width:36px;height:36px;display:grid;place-items:center;border-radius:50%;border:1px dashed #aacabc }
    .earned { background:#ffdb91;color:#163b2e;font-size:1.2rem;font-weight:bold;border-style:solid }
    progress { width:100%;accent-color:#ffdb91 }
    details { border-top:1px solid #ffffff57;padding-top:.7rem;margin-top:.7rem }
    summary,button { cursor:pointer;padding:.5rem 0 }
    code { display:block;user-select:all;line-height:1.6 }
    button { border:0;background:#fff;color:#164b40;padding:.7rem 1.1rem;margin-top:.6rem;border-radius:10px }
  `]
})
export class RewardProgressComponent {
  program = input.required<Omit<GuestReward,'balance'>>();
  currency = input('GBP');
  balance = input.required<number>();
  token = input('');
  copied = signal(false);
  stamps = computed(() => {
    const p = this.program();
    return p.mode === 'stamps' && p.redemption_threshold <= 20
      ? Array.from({length:p.redemption_threshold},(_,i) => i + 1) : [];
  });
  async copy() {
    try { await navigator.clipboard.writeText(this.token()); this.copied.set(true); }
    catch { this.copied.set(false); }
  }
}
