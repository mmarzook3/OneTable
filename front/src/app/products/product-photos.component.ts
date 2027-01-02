import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild, inject, input, output, signal } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { firstValueFrom } from 'rxjs';
import { ApiService, Product } from '../services/api.service';
import { MAX_IMAGE_UPLOAD_BYTES } from '../shared/image-upload-limits';

type Photo = { file: File; url: string; target: number; status: 'ready' | 'done' | 'failed' | 'invalid' };

@Component({
  selector: 'app-product-photos',
  imports: [TranslateModule],
  template: `
    <dialog #panel aria-labelledby="batch-title" (cancel)="$event.preventDefault(); close()">
      <h2 id="batch-title">{{ 'MENU.PHOTO_BATCH' | translate }}</h2>
      <p>{{ 'MENU.PHOTO_HINT' | translate }}</p>
      <input type="file" multiple accept="image/jpeg,image/png,image/webp" [disabled]="busy()" (change)="choose($event)">
      @if (tooMany()) { <p role="alert">{{ 'MENU.PHOTO_LIMIT' | translate }}</p> }
      @for (row of rows(); track row) {
        <section>
          @if (row.url) { <img [src]="row.url" alt=""> }
          <div>
            <strong>{{ row.file.name }}</strong>
            @if (row.status === 'invalid') { <p role="alert">{{ 'MENU.PHOTO_INVALID' | translate }}</p> }
            @else if (row.status === 'done') { <p>✓ {{ 'COMMON.SUCCESS' | translate }}</p> }
            @else {
              <select [attr.aria-label]="row.file.name" [disabled]="busy()" (change)="assign(row,+$any($event.target).value)">
                <option value="0" [selected]="!row.target">{{ 'COMMON.SKIP' | translate }}</option>
                @for (p of products(); track p.id) {
                  @if (p.id && !p.image_filename && !uploaded().has(p.id)) {
                    <option [value]="p.id" [selected]="row.target === p.id" [disabled]="used(p.id,row)">{{ p.name }} (#{{p.id}})</option>
                  }
                }
              </select>
              @if (row.status === 'failed') { <p role="alert">{{ 'PRODUCTS.FAILED_TO_UPLOAD_IMAGE' | translate }}</p> }
            }
          </div>
        </section>
      }
      <footer>
        <button type="button" [disabled]="busy()" (click)="close()">{{ 'COMMON.CLOSE' | translate }}</button>
        <button class="send-photos" type="button" [disabled]="busy() || !pending().length" (click)="upload()">
          {{ (busy() ? 'PRODUCTS.UPLOADING' : 'PRODUCTS.UPLOAD_IMAGE') | translate }} ({{ pending().length }})
        </button>
      </footer>
    </dialog>`,
  styles: [`
    dialog { width:min(92vw,560px); max-height:85dvh; border:0; border-radius:18px; color:var(--color-text); background:var(--color-surface); }
    dialog::backdrop {background:#0008}
    section,footer {display:flex; gap:12px; align-items:center; padding-block:12px; border-top:1px solid var(--color-border)}
    img {width:64px;height:64px;object-fit:cover;border-radius:8px}
    section div {min-width:0; flex:1; overflow-wrap:anywhere}
    input,select {width:100%;margin-top:8px; min-height:40px}
    footer {position:sticky;bottom:0;background:inherit;justify-content:space-between}
    button {padding:12px;border:none;border-radius:9px;cursor:pointer}
    .send-photos {background:var(--color-primary);color:white}
    button:disabled {opacity:.5}
  `]
})
export class ProductPhotosComponent implements AfterViewInit, OnDestroy {
  private api = inject(ApiService);
  products = input.required<Product[]>();
  done = output<void>();
  rows = signal<Photo[]>([]);
  uploaded = signal(new Set<number>());
  busy = signal(false);
  tooMany = signal(false);
  private disposed = false;
  @ViewChild('panel') panel!: ElementRef<HTMLDialogElement>;
  ngAfterViewInit() { this.panel.nativeElement.showModal(); }
  close() { if (!this.busy()) this.done.emit(); }
  ngOnDestroy() { this.disposed = true; this.clear(); }
  private clear() {
    for (const row of this.rows()) if (row.url) URL.revokeObjectURL(row.url);
    this.rows.set([]);
  }
  choose(event: Event) {
    const field = event.target as HTMLInputElement;
    const files = Array.from(field.files ?? []);
    field.value = '';
    if (!files.length || this.busy()) return;
    this.clear();
    this.tooMany.set(files.length > 30);
    if (this.tooMany()) return;
    const key = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/[_\s-]+/g, ' ');
    const names = files.map(f => key(f.name.replace(/\.[^.]+$/, '')));
    this.rows.set(files.map((file,i) => {
      const matches = this.products().filter(p => key(p.name) === names[i]);
      const valid = ['image/jpeg','image/png','image/webp'].includes(file.type) && file.size > 0 && file.size <= MAX_IMAGE_UPLOAD_BYTES;
      const match = matches.length === 1 && !matches[0].image_filename && !this.uploaded().has(matches[0].id ?? 0)
        && names.indexOf(names[i]) === names.lastIndexOf(names[i]);
      return {file, url: valid ? URL.createObjectURL(file) : '', target: valid && match ? matches[0].id || 0 : 0,
        status: valid ? 'ready' : 'invalid'};
    }));
  }
  used(id: number, row: Photo) { return this.rows().some(other => other !== row && other.target === id); }
  assign(row: Photo, id: number) {
    if (this.busy() || (id && this.used(id,row))) return;
    row.target = id;
    row.status = 'ready';
    this.rows.update(rows => [...rows]);
  }
  pending() { return this.rows().filter(row => row.target && !this.uploaded().has(row.target) && !this.used(row.target,row)); }
  async upload() {
    if (this.busy()) return;
    this.busy.set(true);
    for (const row of this.pending()) {
      if (this.disposed) break;
      try {
        await firstValueFrom(this.api.uploadProductImage(row.target,row.file,true));
        this.uploaded.update(ids => new Set(ids).add(row.target));
        row.status = 'done';
      } catch { row.status = 'failed'; }
      this.rows.update(rows => [...rows]);
    }
    this.busy.set(false);
  }
}
