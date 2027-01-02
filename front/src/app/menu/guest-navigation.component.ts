import { Component, input, output } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';

@Component({
  selector: 'app-guest-navigation',
  imports: [TranslateModule],
  template: `
    <nav [attr.aria-label]="'MENU.NAV_MENU' | translate">
      <button type="button" (click)="menu.emit()" [attr.aria-current]="!ordersOpen() ? 'page' : null">
        <svg viewBox="0 0 24 24"><path d="M4 3h6v7H4zM14 3h6v7h-6zM4 14h6v7H4zM14 14h6v7h-6z"/></svg>
        {{ 'MENU.NAV_MENU' | translate }}
      </button>
      <button type="button" (click)="basket.emit()" [disabled]="!hasBasket()" [attr.title]="!hasBasket() ? ('MENU.CART_EMPTY' | translate) : null">
        <svg viewBox="0 0 24 24"><path d="M3 9h18l-2 11H5L3 9ZM6 9l4-6m8 6-4-6M9 13v3m6-3v3"/></svg>
        {{ 'MENU.CART' | translate }} @if (count()) { <b>{{count()}}</b> }
      </button>
      <button type="button" (click)="orders.emit()" [class.ready]="ready()" [attr.aria-current]="ordersOpen() ? 'page' : null">
        <svg viewBox="0 0 24 24"><path d="M5 3h14v18l-3-2-4 2-4-2-3 2V3ZM9 8h6m-6 5h4"/></svg>
        {{ 'MENU.YOUR_ORDERS' | translate }}
        @if (active()) { <b>{{active()}}</b> }
      </button>
      @if (loyalty()) {
        <a [href]="loyalty()" target="_blank" rel="noopener noreferrer">
          <svg viewBox="0 0 24 24"><path d="m12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1Z"/></svg>
          {{ 'SETTINGS.LOYALTY_TAB' | translate }}
        </a>
      }
    </nav>`,
  styles: [`
    nav {display:flex;position:fixed;inset:auto 0 0;z-index:95;padding-bottom:env(safe-area-inset-bottom);
      background:var(--ordering-surface); border-top:1px solid var(--ordering-border);justify-content:center}
    button,a {flex:1;max-width:180px;position:relative;display:flex;align-items:center;justify-content:center;
      flex-direction:column;gap:3px;min-height:64px;cursor:pointer;color:var(--ordering-ink);background:none;
      border:none;text-align:center;text-decoration:none;line-height:1.15;padding:4px;
      font-family:inherit;font-size:.75rem;font-weight:600;overflow-wrap:anywhere;min-width:0}
    svg{width:21px;height:21px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round}
    [aria-current]{box-shadow:inset 0 3px var(--color-primary);background:#fff0df;color:#64260f}
    b{position:absolute;top:5px;left:56%;border-radius:20px;background:#8a351b;color:white;padding:2px 6px}
    .ready b{background:#086642}
    button:disabled{opacity:.6;cursor:default}
  `]
})
export class GuestNavigationComponent {
  ordersOpen = input(false);
  loyalty = input('');
  hasBasket = input(false);
  count = input(0);
  active = input(0);
  ready = input(false);
  menu = output<void>();
  basket = output<void>();
  orders = output<void>();
}
