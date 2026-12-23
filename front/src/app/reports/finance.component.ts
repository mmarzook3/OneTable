import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { finalize, timeout } from 'rxjs';
import { ApiService, FinanceReport, FinanceTotals } from '../services/api.service';
import { SidebarComponent } from '../shared/sidebar.component';

@Component({
  standalone: true,
  imports: [FormsModule, RouterLink, TranslateModule, SidebarComponent],
  templateUrl: './finance.component.html',
  styleUrl: './finance.component.scss',
})
export class FinanceComponent {
  private api = inject(ApiService);
  private i18n = inject(TranslateService);
  report = signal<FinanceReport | null>(null);
  busy = signal(false);
  error = signal(false);
  from = '';
  to = '';
  location: number | null = null;
  locations: FinanceReport['locations'] = [];
  readonly fields = [
    ['sales','FINANCE.SALES'], ['discounts','FINANCE.DISCOUNTS'], ['tax','FINANCE.TAX'],
    ['delivery','FINANCE.DELIVERY'], ['tips','REPORTS.TIPS'], ['collected','FINANCE.GROSS'],
    ['refunds','FINANCE.REFUNDS'], ['net','FINANCE.NET'], ['orders','REPORTS.TOTAL_ORDERS'],
    ['average','FINANCE.AVG'],
  ] as const;

  ngOnInit() { this.load(1); }

  load(days?: number) {
    if (this.busy()) return;
    this.report.set(null);
    this.error.set(false);
    const params: Record<string,string> = {};
    if (days) params['days'] = String(days);
    else if (this.from && this.to && this.to >= this.from) {
      params['from_date'] = this.from;
      params['to_date'] = this.to;
    } else { this.error.set(true); return; }
    if (this.location != null) params['location_id'] = String(this.location);
    this.busy.set(true);
    this.api.getFinance(params).pipe(timeout(30000), finalize(() => this.busy.set(false))).subscribe({
      next: r => {
        this.from = r.from_date;
        this.to = r.to_date;
        this.locations = r.locations;
        this.report.set(r);
      },
      error: () => this.error.set(true),
    });
  }

  money(value: number | null) {
    if (value == null) return this.i18n.instant('FINANCE.UNKNOWN');
    return new Intl.NumberFormat(this.i18n.currentLang || 'en-GB', {
      style:'currency', currency:this.report()?.currency || 'GBP',
    }).format(value / 100);
  }

  exportCsv(r: FinanceReport) {
    const label = (key: string) => this.i18n.instant(key);
    const amount = (n: number | null) => n == null ? '' : (n / 100).toFixed(2);
    const values = (s: FinanceTotals) => this.fields.map(([k]) => k === 'orders' ? s[k] : amount(s[k]));
    const rows = [
      [label('FINANCE.TITLE'),r.from_date,r.to_date,r.timezone,r.currency,
        r.locations.find(l=>l.id===r.location_id)?.name ?? label('FINANCE.ALL')],
      [label('REPORTS.DATE_RANGE'),...this.fields.map(([,key])=>label(key))],
      [label('REPORTS.SUMMARY'),...values(r.summary)],
      ...r.daily.map(d=>[d.date,...values(d)]),
      [label('FINANCE.OPEN'),amount(r.unsettled)],
      [label('FINANCE.METHODS'),label('FINANCE.GROSS')],
      ...r.methods.map(m=>[m.name,amount(m.amount)]),
      [label('FINANCE.TOP'),label('REPORTS.QUANTITY')],
      ...r.products.map(p=>[p.name,p.quantity]),
      [label('FINANCE.BASIS')],
      [label('FINANCE.PROVIDER')],
    ];
    if (r.summary.unknown_refunds || r.summary.discrepancies || r.summary.estimated || r.summary.missing_tax)
      rows.push([label('FINANCE.REVIEW')]);
    const csv = rows.map(row => row.map(cell => {
      const safe = String(cell).replace(/^\s*[=+@-]/, match => "'" + match);
      return '"' + safe.replace(/"/g,'""') + '"';
    }).join(',')).join('\r\n');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8'}));
    link.download = `scanaki-${r.from_date}-${r.to_date}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}
