import { Component, inject, signal, computed, linkedSignal, OnInit, OnDestroy, HostListener } from '@angular/core';
import { DomSanitizer, SafeResourceUrl, SafeStyle } from '@angular/platform-browser';
import { FormsModule } from '@angular/forms';
import { CommonModule, SlicePipe } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { Subscription, timeout } from 'rxjs';
import { ApiService, GuestBanner, GuestQuote, Product, ProductQuestion, OrderItemCreate, OrderHistoryItem, TableCartResponse } from '../services/api.service';
import { AudioService } from '../services/audio.service';
import { GuestNavigationComponent } from './guest-navigation.component';
import { RewardProgressComponent } from '../loyalty-public/reward-progress.component';
import type { GuestReward } from '../services/api.service';
import { servingGroups, servingLabel } from './servings';
import { menuBrand } from '../shared/menu-brand';
import { environment } from '../../environments/environment';
import { FocusFirstInputDirective } from '../shared/focus-first-input.directive';
import { LanguagePickerComponent } from '../shared/language-picker.component';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { getSubcategoryLabel as resolveSubcategoryLabel } from '../shared/product-subcategory-label.util';

interface CartItem {
  uiKey?: string;
  product: Product;
  quantity: number;
  notes: string;
  /** Answers to product questions: { question_id: value } */
  customization_answers?: Record<string, string | number | string[]>;
  /** From API after order placed */
  customization_summary?: string | null;
  status?: string;  // Item status from backend
  itemId?: number;  // Backend item ID for editing
  /** Shared draft cart line id (server) */
  lineId?: string;
  sessionId?: string;
  customerName?: string | null;
  paid_cents?: number;
  is_paid?: boolean;
}

interface PlacedOrder {
  scheduled_for?: string | null;
  collection_point?: 'reception' | 'bar' | null;
  id: number;
  items: CartItem[];
  notes: string;
  total: number;
  status: string;
  paid_at?: string | null;
  payment_state?: string | null;
  amount_remaining_cents?: number;
  customer_payment_state?: string;
  can_pay?: boolean;
  can_cancel_order?: boolean;
  payment_block_reason?: string | null;
}

type MenuQuickFilter = 'all' | 'offers' | 'vegetarian' | 'vegan' | 'gluten_free' | 'customisable';

@Component({
  selector: 'app-menu',
  standalone: true,
  imports: [CommonModule, FormsModule, FocusFirstInputDirective, LanguagePickerComponent, TranslateModule, SlicePipe, GuestNavigationComponent, RewardProgressComponent],
  templateUrl: './menu.component.html',
  styleUrl: './menu.component.scss'
})
export class MenuComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private api = inject(ApiService);
  private audio = inject(AudioService);
  private sanitizer = inject(DomSanitizer);
  private translate = inject(TranslateService);
  readonly allergenSymbols: Record<string,string> = {
    celery: '🥬', gluten: '🌾', crustaceans: '🦐', eggs: '🥚', fish: '🐟', lupin: '🌱', milk: '🥛',
    molluscs: '🦪', mustard: '🟡', nuts: '🌰', peanuts: '🥜', sesame: '🌱', soya: '🫘', sulphites: '◈'
  };

  // Core state
  loading = signal(true);
  error = signal(false);
  tableClosed = signal(false);
  closedTableName = signal('');
  closedTenantName = signal('');
  closedTenantLogo = signal<string | null>(null);
  closedTenantId = signal<number | null>(null);
  products = signal<Product[]>([]);
  filteredProducts = signal<Product[]>([]);
  groups = computed(() => servingGroups(this.filteredProducts()));
  suggestions = computed(() => {
    if (!this.orderingAllowed() || !this.cart().some(item => this.isMyCartItem(item))) return [];
    const selected = new Set(this.cart().map(item => this.getProductKey(item.product)));
    return servingGroups(this.products()).filter(group =>
      group.options.length === 1 && !selected.has(this.getProductKey(group.first)) &&
      ['snacks', 'pops / cans', 'sides', 'desserts'].includes(group.first.category?.toLowerCase() ?? '') &&
      group.first.allergen_reviewed && !group.first.name.toLowerCase().includes('need to verify')
    ).sort((a, b) => Number(!!b.first.popular) - Number(!!a.first.popular)).slice(0, 3);
  });
  menuGroupCount = computed(() => servingGroups(this.products()).length);
  servings = signal<Product[]>([]);
  readonly servingLabel = servingLabel;
  choosingMixer = signal(false);
  showMixerStep(active: boolean, panel: HTMLElement) {
    this.choosingMixer.set(active);
    if (!active) this.mixer.set(null);
    panel.scrollTop = 0;
  }
  mixer = signal<Product | null>(null);
  mixerOptions = computed(() => {
    const item = this.selectedProduct();
    if (this.sharedCartEnabled() || item?.category !== 'Spirits' || item.questions?.length) return [];
    return this.products().filter(p => p.category === 'Mixers / Tonics' && !p.questions?.length);
  });
  selectedCategory = signal<string | null>(null);
  selectedSubcategory = signal<string | null>(null);
  availableCategories = signal<string[]>([]);
  categoryCovers = computed(() => {
    const covers = new Map<string, string>();
    for (const product of this.products()) {
      if (!product.category || covers.has(product.category)) continue;
      const url = this.getProductImageUrl(product);
      if (url) covers.set(product.category, url);
    }
    return covers;
  });
  private readonly pubCategories = ['wine', 'prosecco', 'draughts', 'bottled beer',
    'spirits', 'shots', 'mixers / tonics', 'alcopops', 'pops / cans',
    'draught soft drinks', 'dash', 'snacks'];

  guestDescription(product: Product): string {
    const text = product.detailed_description || product.description || '';
    if (!/^Needs venue name confirmation\.?$/i.test(text.trim())) return text;
    return /\(need to verify\)/i.test(product.name) ? '' : this.translate.instant('MENU.CHECK_WITH_STAFF');
  }

  guestLabel(name: string): string {
    return name.replace(/\(need to verify\)/gi, () => '(' + this.translate.instant('MENU.CHECK_WITH_STAFF') + ')');
  }

  categoryPosition(category: string): string | null {
    const index = this.pubCategories.indexOf(category.toLowerCase().trim());
    return index < 0 ? null : `${index % 4 * 100 / 3}% ${Math.floor(index / 4) * 50}%`;
  }
  availableSubcategories = signal<string[]>([]);
  searchQuery = signal('');
  selectedQuickFilter = signal<MenuQuickFilter>('all');
  quickFilterCounts = computed(() => {
    const products = this.products();
    return {
      offers: products.filter((product) => this.matchesQuickFilter(product, 'offers')).length,
      vegetarian: products.filter((product) => this.matchesQuickFilter(product, 'vegetarian')).length,
      vegan: products.filter((product) => this.matchesQuickFilter(product, 'vegan')).length,
      gluten_free: products.filter((product) => this.matchesQuickFilter(product, 'gluten_free')).length,
      customisable: products.filter((product) => this.matchesQuickFilter(product, 'customisable')).length,
    };
  });
  categoryCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const { first: product } of servingGroups(this.products())) {
      if (product.category) counts.set(product.category, (counts.get(product.category) || 0) + 1);
    }
    return counts;
  });

  // Tenant info
  tenantName = signal('');
  tableName = signal('');
  locationName = signal('');
  servicePointType = signal<'table' | 'room'>('table');
  orderingContextLabel = signal('');
  orderingPointAssignmentVersion = signal<number | null>(null);
  tenantLogo = signal<string | null>(null);
  tenantDescription = signal<string | null>(null);
  tenantPhone = signal<string | null>(null);
  tenantWhatsapp = signal<string | null>(null);
  tenantAddress = signal<string | null>(null);
  tenantWebsite = signal<string | null>(null);
  tenantCurrency = signal<string>('£');
  tenantCurrencyCode = signal<string>('GBP');
  immediatePaymentRequired = signal(false);
  smsAvailable = signal(false);
  smsConsent = false;
  smsPhone = '';

  smsInvalid(): boolean {
    return this.smsAvailable() && this.smsConsent &&
      !/^(?:0|\+44)7[1-57-9][0-9]{8}$/.test(this.smsPhone.replace(/[ ()-]/g, ''));
  }

  resetSms(): void {
    this.smsConsent = false;
    this.smsPhone = '';
  }
  tenantPublicBackgroundColor = signal<string | null>(null);
  heroColor = computed(() => menuBrand(this.tenantPublicBackgroundColor()));
  tenantRevolutConfigured = signal(false);
  tenantHeaderBackgroundFilename = signal<string | null>(null);
  orderingMode = signal<'activation_pin' | 'automatic' | 'menu_only'>('activation_pin');
  orderNow = signal(false);
  slots = signal<string[]>([]);
  scheduledFor = signal('');
  orderingAllowed = computed(() => this.orderNow() || this.slots().length > 0);
  serviceZone = 'Europe/London';
  slotLabel(iso: string): string {
    try {
      return new Intl.DateTimeFormat(this.translate.currentLang || 'en', {
        timeZone: this.serviceZone, weekday: 'short', day: 'numeric', month: 'short',
        hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      }).format(new Date(iso));
    } catch { return iso; }
  }
  changeTime(value: string) {
    this.scheduledFor.set(value);
    this.tableConfirmed.set(false);
  }
  orderingMessage = signal('');
  automaticMode = computed(() => this.orderingMode() === 'automatic');
  tableConfirmed = signal(false);

  // Cart & Orders
  cart = signal<CartItem[]>([]);
  /** When true, cart mutations go to the shared table cart API (#349). */
  sharedCartEnabled = signal(false);
  orderNotes = '';
  /** Cart line keys with expanded per-item comment field */
  expandedCommentKeys = signal<Set<string>>(new Set());
  readonly maxNoteLength = 500;
  submitting = signal(false);
  placedOrders = signal<PlacedOrder[]>([]);
  trackingStale = signal(false);
  orderHistory = signal<OrderHistoryItem[]>([]);
  loyaltyUrl = signal('');
  memberCode = '';
  reward = signal<GuestReward | null>(null);
  memberError = signal(false);
  checkingCard = signal(false);
  private cardLookup = 0;
  clearMember(value = '') {
    this.cardLookup++;
    this.memberCode = value;
    this.reward.set(null);
    this.memberError.set(false);
    this.checkingCard.set(false);
  }
  checkMember() {
    if (this.checkingCard() || this.submitting() || !this.loyaltyUrl()) return;
    const code = this.memberCode.trim();
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(code)) {
      this.memberError.set(true);
      return;
    }
    const request = ++this.cardLookup;
    this.checkingCard.set(true);
    this.api.checkGuestCard(this.tableToken, code).pipe(timeout(10000)).subscribe({
      next: reward => {
        if (request !== this.cardLookup || this.destroyed) return;
        this.reward.set(reward);
        this.memberError.set(false);
        this.checkingCard.set(false);
      },
      error: () => {
        if (request !== this.cardLookup || this.destroyed) return;
        this.checkingCard.set(false);
        this.memberError.set(true);
      }
    });
  }
  repeatProducts = computed(() => {
    const matches = new Map<number, Product | null>();
    if (!this.trackingStale() && this.orderingAllowed()) {
      for (const product of this.products()) {
        const id = product.history_product_id;
        // A shared base product can have multiple listings. Never guess a variant.
        if (id) matches.set(id, matches.has(id) ? null : product);
      }
    }
    return matches;
  });
  expandedHistoryId = signal<number | null>(null);
  showSuccessToast = signal(false);
  lastOrderId = signal(0);
  ordersExpanded = signal(true);
  ordersOpen = signal(false);
  activeOrders = computed(() => this.placedOrders().filter(o => !['cancelled','completed','delivered'].includes(this.getTrackingStatus(o))));
  hasReady = computed(() => !this.trackingStale() && this.activeOrders().some(o => this.getTrackingStatus(o) === 'ready'));
  showGuestOrders(open: boolean) {
    this.ordersOpen.set(open);
    if (open) {
      this.ordersExpanded.set(true);
      this.refreshTracking();
    } else {
      this.clearAllMenuFilters();
    }
    window.scrollTo({top: 0, behavior: 'instant'});
  }
  menuExpanded = signal(true);
  private notesSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Product details toggles (legacy)
  showIngredientsFor = signal<number | null>(null);
  showDescriptionFor = signal<number | null>(null);

  // New UI state
  cartExpanded = linkedSignal({ source: computed(() => this.cart().length > 0), computation: () => false });
  checkoutOpen = linkedSignal({ source: this.cartExpanded, computation: () => false });
  receiptRequested = false;
  receiptEmail = '';
  banners = signal<GuestBanner[]>([]);
  promotionCheckout = signal(false);
  promoCode = '';
  private quoteRequest = 0;
  quoting = signal(false);
  quoteError = signal(false);
  quote = signal<GuestQuote | null>(null);
  checkoutItems = computed(() => this.cart().filter(line => this.isMyCartItem(line)));
  checkoutTotal = computed(() => this.quote()?.total_cents ?? this.getTotal());

  invalidateQuote() {
    this.quoteRequest++;
    this.quoting.set(false);
    this.quoteError.set(false);
    this.quote.set(null);
    this.tableConfirmed.set(false);
  }

  reviewOffer() {
    if (this.submitting() || this.quoting() || !this.promotionCheckout()) return;
    this.invalidateQuote();
    const request = this.quoteRequest;
    this.quoting.set(true);
    const lines = this.checkoutItems().map(({product, quantity, customization_answers}) => ({
      product_id: product.id!, source: product._source || undefined, quantity, customization_answers
    }));
    this.api.quoteBasket(this.tableToken, lines, this.promoCode.trim() || undefined).pipe(timeout(10000)).subscribe({
      next: result => {
        if (request !== this.quoteRequest || this.destroyed) return;
        this.quoting.set(false);
        this.quote.set(result);
      },
      error: () => {
        if (request !== this.quoteRequest || this.destroyed) return;
        this.quoting.set(false);
        this.quoteError.set(true);
      }
    });
  }

  changeCheckout(open: boolean, content: HTMLElement) {
    if (this.submitting()) return;
    this.tableConfirmed.set(false);
    this.checkoutOpen.set(open);
    if (!open) this.clearMember();
    this.invalidateQuote();
    if (open) this.reviewOffer();
    content.scrollTop = 0;
    content.focus({preventScroll: true});
  }

  private resetGuestPayment() {
    this.clearMember();
    this.invalidateQuote();
    this.promoCode = '';
    this.banners.set([]);
    this.promotionCheckout.set(false);
    this.changeTime('');
    this.slots.set([]);
    this.orderNow.set(false);
    this.ordersOpen.set(false);
    this.showPaymentModal.set(false); this.showPaymentOptions.set(false);
    this.processingPayment.set(false); this.paymentRequestSending.set(false);
    this.paymentSuccess.set(false); this.customerItemCheckout.set(false);
    this.currentOrderId = 0; this.clientSecret = ''; this.paymentIntentId = '';
    this.clearReceipt();
    this.scopedStripeAttempt = false;
    this.cardElement?.destroy(); this.cardElement = null; this.stripe = null;
    this.stripeConnectedAccountId = null;
    this.pendingOrderIdempotencyKey = null;
    this.checkoutAfterRefresh = null;
  }

  clearReceipt() {
    this.receiptRequested = false;
    this.receiptEmail = '';
  }
  cartPreviews = computed(() => this.cart().filter(item => this.isMyCartItem(item)).slice(-3).map(({product}) =>
    this.products().find(p => p.id === product.id && p._source === product._source) ?? product
  ));
  /** Product ids in cart — grid/featured cards get a light “in cart” background. */
  productIdsInCart = computed(() => {
    const ids = new Set<number>();
    for (const line of this.cart()) {
      const id = line.product.id;
      if (id != null) ids.add(id);
    }
    return ids;
  });
  /** Brief highlight on the menu card after add (same pattern as cart line flash). */
  justAddedProductIds = signal<Set<number>>(new Set());
  /** Brief highlight for a specific cart line (product + customization key). */
  justAddedCartKeys = signal<Set<string>>(new Set());
  selectedProduct = signal<Product | null>(null);
  /** When set, show modal to collect product question answers before adding to cart */
  productToAddWithQuestions = signal<Product | null>(null);
  choiceQuantity = signal(1);
  choiceGroups = computed(() => {
    const answers = this.customizationAnswersForm();
    return (this.productToAddWithQuestions()?.questions ?? []).map(q => {
      const opt = q.options && 'choices' in q.options ? q.options : null;
      const value = answers[q.id];
      const selected = Array.isArray(value) ? value : value == null || String(value).trim() === '' ? [] : [String(value)];
      const min = Math.max(q.required ? 1 : 0, opt?.min_choices ?? 0);
      const choices = this.getChoiceOptions(q).map((label, i) => {
        const file = opt?.image_filenames?.[i];
        const url = file && !file.includes('/') && !file.includes('\\')
          ? `${environment.apiUrl}/uploads/${this.tenantId}/products/${encodeURIComponent(file)}` : null;
        return { label, price: opt?.prices_cents?.[i] ?? 0, checked: selected.includes(label),
          photo: url && !this.unavailablePhotos().has(url) ? url : null };
      });
      const max = q.multi ? opt?.max_choices ?? choices.length : 1;
      const valid = selected.length >= min && selected.length <= max &&
        (q.type !== 'choice' || selected.every(label => choices.some(c => c.label === label)));
      return { q, choices, min, max, count: selected.length, valid };
    });
  });
  choicesValid = computed(() => this.choiceGroups().every(group => group.valid));
  choiceUnitPrice = computed(() => (this.productToAddWithQuestions()?.price_cents ?? 0) +
    this.choiceGroups().reduce((sum, group) => sum +
      group.choices.reduce((subtotal, c) => subtotal + (c.checked ? c.price : 0), 0), 0));
  /** Collected answers for productToAddWithQuestions (question_id -> value) */
  customizationAnswersForm = signal<Record<string, string | number | string[]>>({});

  // Customer identity
  customerName = signal('');
  showNameModal = signal(false);
  nameInputValue = '';

  // Table session
  tableIsActive = signal(true);  // Default true for backward compatibility
  tableRequiresPin = signal(false);
  showPinModal = signal(false);
  pinValue = signal('');
  pinError = signal('');
  private currentPin = '';  // Stored after successful validation

  // Payment options
  showPaymentOptions = signal(false);
  paymentOptionsStep = signal<'choose' | 'stripe' | 'message' | 'success'>('choose');
  paymentMessageTarget = signal<'waiter' | 'cash' | 'card_terminal' | null>(null);
  paymentMessage = signal('');
  paymentRequestSending = signal(false);
  paymentRequestSuccess = signal(false);
  waiterCallCooldown = signal(false);

  // Stripe payment
  showPaymentModal = signal(false);
  paymentAmount = signal(0);
  customerItemCheckout = signal(false);
  cardError = signal('');
  processingPayment = signal(false);
  paymentSuccess = signal(false);
  private stripe: any = null;
  private cardElement: any = null;
  private clientSecret = '';
  private currentOrderId = 0;
  private paymentIntentId = '';
  private scopedStripeAttempt = false;
  private stripeConnectedAccountId: string | null = null;

  // Internal
  private tableToken = '';
  private tenantId = 0;
  private ws: WebSocket | null = null;
  private sessionId = '';
  /** When set (from staff link), PIN is not required; sent with getMenu and submitOrder. */
  private staffAccess: string | null = null;
  private pendingOrderIdempotencyKey: string | null = null;
  private checkoutAfterRefresh: number | null = null;
  private destroyed = false;
  private routeSubscription?: Subscription;
  private trackingTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private trackingReady = false;
  private trackingIdentityRestored = false;
  private menuRequest = 0;
  private menuRequestInFlight = false;
  private trackingRequest = 0;
  private trackingRequestInFlight = false;
  private trackingRefreshQueued = false;
  private historyRequest = 0;

  // Computed
  tableGreeting = computed(() => {
    const name = this.customerName();
    const table = this.tableName();
    if (name) {
      return `Hey, ${name}! · ${table}`;
    }
    return table;
  });

  isPaid = computed(() => {
    const orders = this.placedOrders();
    if (orders.length === 0) return false;
    return this.isOrderPaid(orders[0]);
  });

  ngOnInit() {
    this.routeSubscription = this.route.params.subscribe(params => {
      const token = String(params['token'] || '');
      if (!token || token === this.tableToken) return;
      this.closeProductDetail();
      this.cancelQuestionsModal();
      this.closeTrackingSocket();
      ++this.menuRequest; ++this.trackingRequest; ++this.historyRequest;
      this.menuRequestInFlight = false;
      this.trackingRequestInFlight = false;
      this.trackingRefreshQueued = false;
      this.trackingReady = false;
      this.trackingIdentityRestored = false;
      this.tableToken = token;
      this.placedOrders.set([]); this.orderHistory.set([]); this.cart.set([]);
      this.products.set([]); this.filteredProducts.set([]);
      this.customerName.set(''); this.currentPin = '';
      this.loading.set(true); this.error.set(false); this.tableClosed.set(false);
      this.trackingStale.set(false); this.tableConfirmed.set(false);
      this.loyaltyUrl.set('');
      this.resetGuestPayment();
      this.resetSms();
      this.smsAvailable.set(false);
      this.submitting.set(false);
      this.nameInputValue = '';
      this.orderingPointAssignmentVersion.set(null);
    this.staffAccess =
      this.route.snapshot.queryParams['staff_access'] ??
      (typeof window !== 'undefined' && window.location.search
        ? new URLSearchParams(window.location.search).get('staff_access')
        : null) ??
      null;
    this.initializeSession();
    this.loadMenu();
    });
    this.trackingTimer = setInterval(() => {
      if (!document.hidden) this.refreshTracking();
    }, 15000);
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.routeSubscription?.unsubscribe();
    if (this.trackingTimer) clearInterval(this.trackingTimer);
    this.closeTrackingSocket();
    this.cardElement?.destroy(); this.cardElement = null;
    for (const t of this.notesSyncTimers.values()) {
      clearTimeout(t);
    }
    this.notesSyncTimers.clear();
  }

  // ============================================
  // SESSION & CUSTOMER NAME
  // ============================================
  private initializeSession() {
    const sessionKey = `session_${this.tableToken}`;
    let sessionId = localStorage.getItem(sessionKey);

    if (!sessionId) {
      sessionId = this.generateUUID();
      localStorage.setItem(sessionKey, sessionId);
    }
    this.sessionId = sessionId;
    const savedAssignment = localStorage.getItem(`tracking_assignment_${this.tableToken}`);
    if (savedAssignment && Number.isSafeInteger(Number(savedAssignment))) {
      this.orderingPointAssignmentVersion.set(Number(savedAssignment));
    }

    const nameKey = `customer_name_${this.tableToken}`;
    const customerName = localStorage.getItem(nameKey);

    this.customerName.set(customerName || '');
    this.showNameModal.set(false);
  }

  private generateUUID(): string {
    return crypto.randomUUID();
  }

  skipName() {
    this.showNameModal.set(false);
    this.nameInputValue = '';
  }

  confirmName() {
    const name = this.nameInputValue.trim();
    if (name) {
      this.customerName.set(name);
      localStorage.setItem(`customer_name_${this.tableToken}`, name);
    }
    this.showNameModal.set(false);
    this.nameInputValue = '';
  }

  // ============================================
  // MENU LOADING
  // ============================================
  loadMenu() {
    if (this.destroyed || !this.tableToken || this.menuRequestInFlight) return;
    const request = ++this.menuRequest;
    const token = this.tableToken;
    this.menuRequestInFlight = true;
    this.api.getMenu(token, this.staffAccess ?? undefined).pipe(timeout(10000)).subscribe({
      next: data => {
        if (this.destroyed || request !== this.menuRequest || token !== this.tableToken) return;
        this.menuRequestInFlight = false;
        this.error.set(false);
        const previousAssignment = this.orderingPointAssignmentVersion();
        const assignment = data.ordering_point_assignment_version ?? null;
        if (previousAssignment != null && assignment != null && previousAssignment !== assignment) {
          ++this.trackingRequest; ++this.historyRequest;
          this.trackingRequestInFlight = false; this.trackingRefreshQueued = false;
          this.sessionId = this.generateUUID();
          this.trackingIdentityRestored = false;
          localStorage.setItem(`session_${token}`, this.sessionId);
          localStorage.removeItem(`tracking_${token}`);
          localStorage.removeItem(`orders_${token}`);
          localStorage.removeItem(`customer_name_${token}`);
          sessionStorage.removeItem(`pin_${token}`);
          this.placedOrders.set([]); this.orderHistory.set([]); this.cart.set([]);
          this.customerName.set(''); this.currentPin = ''; this.showNameModal.set(false);
          this.resetGuestPayment();
          this.cancelQuestionsModal();
          this.closeProductDetail();
          this.resetSms();
          this.submitting.set(false);
          this.nameInputValue = '';
        }
        if (assignment != null) localStorage.setItem(`tracking_assignment_${token}`, String(assignment));
        const productsWithSource = data.products.map((product: Product) => ({
          ...product,
          _source: product._source || 'unknown'
        }));
        this.products.set(productsWithSource);
        this.tenantName.set(data.tenant_name);
        const label = data.service_point_label || data.table_name;
        this.tableName.set(label === 'Table ' + data.table_name && /\b(table|bench|room)\b/i.test(data.table_name)
          ? data.table_name : label);
        this.tenantLogo.set(null);
        this.locationName.set(data.location_name || '');
        this.servicePointType.set(data.service_point_type || 'table');
        this.orderingContextLabel.set(
          data.ordering_context_label || `Ordering from ${data.service_point_label || data.table_name}`
        );
        this.orderingPointAssignmentVersion.set(data.ordering_point_assignment_version ?? null);
        this.tenantId = data.tenant_id;
        this.loyaltyUrl.set(data.loyalty_available ? '/loyalty/' + data.tenant_id : '');
        if (!data.loyalty_available) this.clearMember();

        const categories = new Set<string>();
        productsWithSource.forEach((product: Product) => {
          if (product.category) {
            categories.add(product.category);
          }
        });
        this.availableCategories.set(Array.from(categories).sort());

        this.updateSubcategories(null);
        this.applyFilter(null, null);

        if (data.tenant_logo && data.tenant_id) {
          this.tenantLogo.set(`${environment.apiUrl}/uploads/${data.tenant_id}/logo/${data.tenant_logo}`);
        }

        this.tenantDescription.set(data.tenant_description || null);
        this.tenantPhone.set(data.tenant_phone || null);
        this.tenantWhatsapp.set(data.tenant_whatsapp || null);
        this.tenantAddress.set(data.tenant_address || null);
        this.tenantWebsite.set(data.tenant_website || null);
        const code = (data.tenant_currency_code || 'GBP').toUpperCase();
        this.tenantCurrencyCode.set(code);
        this.tenantCurrency.set(data.tenant_currency || '£');
        this.immediatePaymentRequired.set(data.tenant_immediate_payment_required || false);
        this.smsAvailable.set(data.sms_available === true);
        if (!this.smsAvailable()) this.resetSms();
        this.orderingMode.set(data.ordering_mode || 'activation_pin');
        this.orderNow.set(data.ordering_availability?.allowed !== false);
        this.serviceZone = data.service_timezone || 'Europe/London';
        this.banners.set(data.promotion_banners ?? []);
        this.promotionCheckout.set(this.automaticMode() && !!data.promotion_checkout);
        this.slots.set(this.automaticMode() ? data.scheduled_slots ?? [] : []);
        if (!this.slots().includes(this.scheduledFor()) && (this.scheduledFor() || !this.orderNow())) {
          this.changeTime(this.orderNow() ? '' : this.slots()[0] ?? '');
        }
        this.orderingMessage.set(data.ordering_availability?.customer_message || '');
        this.tenantPublicBackgroundColor.set(data.tenant_public_background_color ?? null);
        this.tenantHeaderBackgroundFilename.set(data.tenant_header_background_filename ?? null);

        if (data.tenant_stripe_publishable_key) {
          this.api.setTenantStripeKey(data.tenant_stripe_publishable_key);
        }
        this.stripeConnectedAccountId = data.tenant_stripe_connected_account_id || null;
        this.tenantRevolutConfigured.set(!!data.tenant_revolut_configured);

        // Table session status
        this.tableIsActive.set(data.table_is_active !== false);  // Default true for backward compatibility
        this.tableRequiresPin.set(data.table_requires_pin === true);
        this.sharedCartEnabled.set(data.table_shared_cart === true);

        // The active shared-order pointer is not the customer's identity.
        // Payment or staff changes can replace it while their food is still active.
        const storedOrderId = localStorage.getItem(`active_order_${this.tableToken}`);
        const currentOrderId = data.active_order_id ? String(data.active_order_id) : null;

        if (currentOrderId && storedOrderId && storedOrderId !== currentOrderId) {
          sessionStorage.removeItem(`pin_${this.tableToken}`);
          this.currentPin = '';
          this.cart.set([]);
          localStorage.setItem(`active_order_${this.tableToken}`, currentOrderId);
        } else if (currentOrderId) {
          // Same session -- restore stored PIN
          localStorage.setItem(`active_order_${this.tableToken}`, currentOrderId);
          const storedPin = sessionStorage.getItem(`pin_${this.tableToken}`);
          if (storedPin) {
            this.currentPin = storedPin;
          }
        }

        if (this.sharedCartEnabled()) {
          this.loadSharedCart();
        } else if (!this.trackingReady && !this.cart().length) {
          this.restoreDraft();
        }

        this.trackingReady = true;
        this.loadStoredOrders();
        this.loadOrderHistory();
        this.connectWebSocket();
        this.loading.set(false);
      },
      error: (err) => {
        if (this.destroyed || request !== this.menuRequest || token !== this.tableToken) return;
        this.menuRequestInFlight = false;
        if (err.status === 403 && err.error?.detail?.code === 'TABLE_CLOSED') {
          const detail = err.error.detail;
          this.tableClosed.set(true);
          this.closedTableName.set(detail.table_name || '');
          this.closedTenantName.set(detail.tenant_name || '');
          this.closedTenantId.set(detail.tenant_id || null);
          this.tenantPublicBackgroundColor.set(detail.tenant_public_background_color ?? null);
          this.tenantHeaderBackgroundFilename.set(detail.tenant_header_background_filename ?? null);
          if (detail.tenant_logo && detail.tenant_id) {
            this.closedTenantLogo.set(
              `${environment.apiUrl}/uploads/${detail.tenant_id}/logo/${detail.tenant_logo}`
            );
          }
        } else {
          this.error.set(true);
          this.trackingStale.set(true);
          if (err.status == null || err.status === 0 || err.status >= 500) this.loadFromLocalStorageFallback();
        }
        this.loading.set(false);
      }
    });
  }

  // ============================================
  // WEBSOCKET
  // ============================================
  connectWebSocket() {
    if (this.destroyed || this.tableClosed() || this.ws || !this.tableToken) return;
    
    let wsUrl = environment.wsUrl;
    // Handle relative URLs (e.g. '/ws')
    if (wsUrl.startsWith('/')) {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${protocol}//${window.location.host}${wsUrl}`;
    }
    // Handle absolute HTTP URLs
    else if (wsUrl.startsWith('http')) {
      wsUrl = wsUrl.replace(/^http/, 'ws').replace(/^https/, 'wss');
    }

    // environment.wsUrl already includes /ws, so we just append the path
    // If environment.wsUrl is absolute (e.g. ws://host:port/ws), it works
    // If it was relative, we fixed it above
    this.ws = new WebSocket(`${wsUrl}/table/${this.tableToken}`);
    const socket = this.ws;
    socket.onopen = () => {
      if (!this.destroyed && this.ws === socket) this.refreshTracking();
    };
    this.ws.onmessage = (event) => {
      if (this.destroyed || this.ws !== socket) return;
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'table_closed') {
          // Staff has closed this table -- show the closed screen
          this.tableIsActive.set(false);
          this.tableClosed.set(true);
          this.closedTenantName.set(this.tenantName());
          this.closedTenantLogo.set(this.tenantLogo());
          this.closedTableName.set(this.tableName());
          // Clear stored session data for this table
          sessionStorage.removeItem(`pin_${this.tableToken}`);
          this.currentPin = '';
          this.ws?.close();
          return;
        } else if (['status_update', 'item_status_update', 'item_removed', 'item_updated',
            'order_cancelled', 'items_added', 'new_order', 'order_updated', 'order_paid'].includes(data.type)) {
          // A table-wide event is only an invalidation hint, never an owned order snapshot.
          if (this.placedOrders().some(order => order.id === data.order_id)) this.audio.playCustomerStatusChange();
          this.refreshTracking();
        } else if (data.type === 'cart_updated') {
          if (this.sharedCartEnabled()) {
            this.loadSharedCart();
          }
        }
      } catch { }
    };
    this.ws.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      if (this.destroyed || this.tableClosed()) return;
      this.trackingStale.set(true);
      this.reconnectTimer = setTimeout(() => this.connectWebSocket(), 5000);
    };
  }

  private closeTrackingSocket() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.onclose = null; this.ws.onmessage = null; this.ws.onopen = null;
      this.ws.close(); this.ws = null;
    }
  }

  @HostListener('window:online')
  @HostListener('window:focus')
  @HostListener('document:visibilitychange')
  refreshTracking() {
    if (this.destroyed || !this.tableToken || document.hidden || this.tableClosed()) return;
    if (!this.trackingReady || this.error()) { this.loadMenu(); return; }
    this.loadStoredOrders();
    this.loadOrderHistory();
  }

  saveOrders() {
    try {
      localStorage.setItem(`tracking_${this.tableToken}`, JSON.stringify({
        sessionId: this.sessionId, assignmentVersion: this.orderingPointAssignmentVersion(),
        orders: this.placedOrders(), savedAt: Date.now(),
      }));
      localStorage.removeItem(`orders_${this.tableToken}`);
    } catch { /* Authoritative online tracking continues if browser storage is full. */ }
  }

  // ============================================
  // CATEGORY FILTERING
  // ============================================
  selectCategory(category: string | null) {
    this.selectedCategory.set(category);
    this.selectedSubcategory.set(null);
    this.updateSubcategories(category);
    this.applyFilter(category, null);
    // Scroll to top of products section
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  selectSubcategory(subcategoryCode: string | null) {
    this.selectedSubcategory.set(subcategoryCode);
    this.applyFilter(this.selectedCategory(), subcategoryCode);
  }

  updateMenuSearch(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
    this.applyFilter(this.selectedCategory(), this.selectedSubcategory());
  }

  clearMenuSearch(): void {
    this.searchQuery.set('');
    this.applyFilter(this.selectedCategory(), this.selectedSubcategory());
  }

  selectQuickFilter(filter: MenuQuickFilter): void {
    this.selectedQuickFilter.set(filter);
    this.applyFilter(this.selectedCategory(), this.selectedSubcategory());
  }

  clearAllMenuFilters(): void {
    this.searchQuery.set('');
    this.selectedQuickFilter.set('all');
    this.selectedCategory.set(null);
    this.selectedSubcategory.set(null);
    this.updateSubcategories(null);
    this.applyFilter(null, null);
  }

  categoryProductCount(category: string): number {
    return this.categoryCounts().get(category) || 0;
  }

  updateSubcategories(category: string | null) {
    if (!category) {
      this.availableSubcategories.set([]);
      return;
    }

    const subcategoryCodes = new Set<string>();

    this.products().forEach((product: Product) => {
      if (product.category === category) {
        if (product.subcategory_codes && product.subcategory_codes.length > 0) {
          product.subcategory_codes.forEach(code => subcategoryCodes.add(code));
        } else {
          if (product.subcategory) {
            const wineTypeCode = this.getWineTypeCodeFromString(product.wine_type || product.subcategory);
            if (wineTypeCode) {
              subcategoryCodes.add(wineTypeCode);
            }
            if (product.subcategory.includes('Wine by Glass')) {
              subcategoryCodes.add('WINE_BY_GLASS');
            }
            const otherCodes = this.extractOtherSubcategoryCodes(product.subcategory);
            otherCodes.forEach(code => subcategoryCodes.add(code));
          }
        }
      }
    });

    const orderedCodes = [
      'WINE_RED', 'WINE_WHITE', 'WINE_SPARKLING', 'WINE_ROSE', 'WINE_SWEET', 'WINE_FORTIFIED',
      'HOT_DRINKS', 'COLD_DRINKS', 'ALCOHOLIC', 'NON_ALCOHOLIC', 'BEER', 'COCKTAILS', 'SOFT_DRINKS',
      'APPETIZERS', 'SALADS', 'SOUPS', 'BREAD_DIPS',
      'MEAT', 'FISH', 'POULTRY', 'VEGETARIAN', 'VEGAN', 'PASTA', 'RICE', 'PIZZA',
      'CAKES', 'ICE_CREAM', 'FRUIT', 'CHEESE',
      'VEGETABLES', 'POTATOES', 'BREAD',
      'WINE_BY_GLASS'
    ];

    const subcategories: string[] = [];
    orderedCodes.forEach(code => {
      if (subcategoryCodes.has(code)) {
        subcategories.push(code);
      }
    });

    this.availableSubcategories.set(subcategories);
  }

  extractOtherSubcategoryCodes(subcategory: string): string[] {
    const codes: string[] = [];
    const subcatLower = subcategory.toLowerCase();

    if (subcategory === 'Appetizers' || subcatLower.includes('appetizers')) codes.push('APPETIZERS');
    if (subcategory === 'Salads' || subcatLower.includes('salads')) codes.push('SALADS');
    if (subcategory === 'Soups' || subcatLower.includes('soups')) codes.push('SOUPS');
    if (subcategory === 'Bread & Dips' || (subcatLower.includes('bread') && subcatLower.includes('dips'))) codes.push('BREAD_DIPS');
    if (subcategory === 'Meat') codes.push('MEAT');
    if (subcategory === 'Fish') codes.push('FISH');
    if (subcategory === 'Poultry') codes.push('POULTRY');
    if (subcategory === 'Vegetarian') codes.push('VEGETARIAN');
    if (subcategory === 'Vegan') codes.push('VEGAN');
    if (subcategory === 'Pasta') codes.push('PASTA');
    if (subcategory === 'Rice') codes.push('RICE');
    if (subcategory === 'Pizza') codes.push('PIZZA');
    if (subcategory === 'Cakes') codes.push('CAKES');
    if (subcategory === 'Ice Cream') codes.push('ICE_CREAM');
    if (subcategory === 'Fruit') codes.push('FRUIT');
    if (subcategory === 'Cheese') codes.push('CHEESE');
    if (subcategory === 'Hot Drinks') codes.push('HOT_DRINKS');
    if (subcategory === 'Cold Drinks') codes.push('COLD_DRINKS');
    if (subcategory === 'Alcoholic') codes.push('ALCOHOLIC');
    if (subcategory === 'Non-Alcoholic') codes.push('NON_ALCOHOLIC');
    if (subcategory === 'Beer') codes.push('BEER');
    if (subcategory === 'Cocktails') codes.push('COCKTAILS');
    if (subcategory === 'Soft Drinks') codes.push('SOFT_DRINKS');
    if (subcategory === 'Vegetables') codes.push('VEGETABLES');
    if (subcategory === 'Potatoes') codes.push('POTATOES');
    if (subcategory === 'Bread') codes.push('BREAD');

    return codes;
  }

  getWineTypeCodeFromString(wineType: string | undefined): string | null {
    if (!wineType) return null;
    if (wineType === 'Red Wine') return 'WINE_RED';
    if (wineType === 'White Wine') return 'WINE_WHITE';
    if (wineType === 'Sparkling Wine') return 'WINE_SPARKLING';
    if (wineType === 'Rosé Wine') return 'WINE_ROSE';
    if (wineType === 'Sweet Wine') return 'WINE_SWEET';
    if (wineType === 'Fortified Wine') return 'WINE_FORTIFIED';
    return null;
  }

  applyFilter(category: string | null, subcategoryCode: string | null) {
    let filtered = this.products();

    if (category) {
      filtered = filtered.filter(p => p.category === category);
    }

    if (subcategoryCode) {
      if (subcategoryCode === 'WINE_BY_GLASS') {
        filtered = filtered.filter(p =>
          p.subcategory_codes?.includes('WINE_BY_GLASS') ||
          (p.subcategory && p.subcategory.includes('Wine by Glass'))
        );
      } else {
        filtered = filtered.filter(p => {
          if (p.subcategory_codes && p.subcategory_codes.includes(subcategoryCode)) {
            return true;
          }
          const wineTypeCode = this.getWineTypeCodeFromString(p.wine_type);
          return wineTypeCode === subcategoryCode;
        });
      }
    }

    const query = this.searchQuery().trim().toLocaleLowerCase();
    if (query) {
      filtered = filtered.filter((product) =>
        [
          product.name,
          product.description,
          product.detailed_description,
          product.ingredients,
          product.category,
          product.subcategory,
          product.winery,
          product.grape_variety,
          product.country,
          product.region,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLocaleLowerCase().includes(query)),
      );
    }

    const quickFilter = this.selectedQuickFilter();
    if (quickFilter !== 'all') {
      filtered = filtered.filter((product) => this.matchesQuickFilter(product, quickFilter));
    }

    filtered = filtered.map(p => ({
      ...p,
      _source: p._source || 'unknown'
    }));

    this.filteredProducts.set(filtered);
  }

  private matchesQuickFilter(product: Product, filter: Exclude<MenuQuickFilter, 'all'>): boolean {
    if (filter === 'offers') {
      return !!product.promo_label ||
        (product.list_price_cents != null && product.list_price_cents > product.price_cents);
    }
    if (filter === 'vegetarian') return this.isVegetarian(product);
    if (filter === 'vegan') return this.isVegan(product);
    if (filter === 'gluten_free') return this.isGlutenFree(product);
    return (product.questions?.length || 0) > 0;
  }

  getSubcategoryLabel(subcategoryCode: string): string {
    return resolveSubcategoryLabel(subcategoryCode, this.translate);
  }

  // ============================================
  // PRODUCT HELPERS
  // ============================================
  /** Safe URL for tenant logo (needed for SVG, which Angular may block in img src). */
  getLogoSafeUrl(url: string | null): SafeResourceUrl | null {
    if (!url) return null;
    return this.sanitizer.bypassSecurityTrustResourceUrl(url);
  }

  headerBackgroundStyle(): SafeStyle | null {
    const fn = this.tenantHeaderBackgroundFilename();
    if (!fn || !this.tenantId) return null;
    const url = this.api.getTenantHeaderBackgroundUrl(fn, this.tenantId);
    return url ? this.sanitizer.bypassSecurityTrustStyle('url("' + url + '")') : null;
  }

  /** Build WhatsApp wa.me link from phone string (e.g. +34 612 345 678 -> https://wa.me/34612345678). */
  getWhatsAppUrl(phone: string): string {
    const digits = (phone || '').replace(/\D/g, '');
    return `https://wa.me/${digits}`;
  }

  private unavailablePhotos = signal(new Set<string>());

  hidePhoto(url: string) {
    this.unavailablePhotos.update(urls => new Set(urls).add(url));
  }

  groupPhoto(options: Product[]): string | null {
    for (const item of options) {
      const url = this.getProductImageUrl(item);
      if (url) return url;
    }
    return null;
  }

  getProductImageUrl(product: Product): string | null {
    const file = product.image_filename;
    if (!file || !product.tenant_id) return null;
    const path = file.startsWith('providers/') ? file : `${product.tenant_id}/products/${file}`;
    const url = `${environment.apiUrl}/uploads/${path}`;
    return this.unavailablePhotos().has(url) ? null : url;
  }

  getProductKey(product: Product, customizationAnswers?: Record<string, string | number | string[]>): string {
    if (!product) return 'null-product';
    const source = product._source || 'unknown';
    const id = product.id ?? 'no-id';
    const name = product.name || 'no-name';
    const price = product.price_cents ?? 0;
    const answersKey = customizationAnswers && Object.keys(customizationAnswers).length > 0
      ? JSON.stringify(customizationAnswers)
      : '';
    return `${source}-${id}-${name}-${price}${answersKey ? '-' + answersKey : ''}`;
  }

  private cartUiSequence = 0;
  private cartUiPrefix = Math.random().toString(36).slice(2);

  getCartRenderKey(item: CartItem): string {
    return item.lineId || (item.uiKey ??= `local-cart-${this.cartUiPrefix}-${++this.cartUiSequence}`);
  }

  getCartLineKey(item: Pick<CartItem, 'product' | 'customization_answers' | 'notes' | 'lineId' | 'sessionId'>): string {
    if (item.lineId) {
      return `line:${item.lineId}`;
    }
    const notePart = (item.notes || '').trim();
    const sess = item.sessionId || this.sessionId || '';
    return `${this.getProductKey(item.product, item.customization_answers)}|${notePart}|${sess}`;
  }

  isMyCartItem(item: CartItem): boolean {
    if (!item.sessionId) return true;
    return item.sessionId === this.sessionId;
  }

  private applySharedCartResponse(res: TableCartResponse): void {
    if (!res.shared) {
      this.sharedCartEnabled.set(false);
      return;
    }
    this.sharedCartEnabled.set(true);
    const mapped: CartItem[] = (res.items || []).map(line => ({
      lineId: line.line_id,
      sessionId: line.session_id,
      customerName: line.customer_name ?? null,
      product: {
        id: line.product_id,
        name: line.product_name,
        price_cents: line.price_cents,
        _source: (line.source as Product['_source']) || undefined,
      } as Product,
      quantity: line.quantity,
      notes: line.notes || '',
      customization_answers: line.customization_answers || undefined,
    }));
    this.cart.set(mapped);
  }

  loadSharedCart(): void {
    if (!this.tableToken) return;
    this.api.getTableCart(this.tableToken).subscribe({
      next: res => this.applySharedCartResponse(res),
      error: () => {
        // Fall back to local cart if shared cart API fails
        this.sharedCartEnabled.set(false);
      },
    });
  }

  private syncCartFromResponse(res: TableCartResponse, flashProduct?: Product, flashKey?: string): void {
    this.applySharedCartResponse(res);
    if (flashProduct && flashKey) {
      this.flashProductAdded(flashProduct, flashKey);
    }
  }

  toggleCartItemComment(item: CartItem): void {
    const key = this.getCartLineKey(item);
    this.expandedCommentKeys.update(set => {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  isCartItemCommentExpanded(item: CartItem): boolean {
    return this.expandedCommentKeys().has(this.getCartLineKey(item));
  }

  updateCartItemNotes(item: CartItem, notes: string): void {
    const trimmed = notes.slice(0, this.maxNoteLength);
    const renderKey = this.getCartRenderKey(item);
    const current = this.cart().find(i => this.getCartRenderKey(i) === renderKey);
    if (!current) return;
    const oldKey = this.getCartLineKey(current);
    if (!this.isMyCartItem(item)) {
      return;
    }
    this.cart.update(items =>
      items.map(i => (this.getCartRenderKey(i) === renderKey ? { ...i, notes: trimmed } : i))
    );
    this.expandedCommentKeys.update(set => {
      if (!set.has(oldKey)) return set;
      const next = new Set(set);
      next.delete(oldKey);
      next.add(this.getCartLineKey({ ...current, notes: trimmed }));
      return next;
    });
    if (this.sharedCartEnabled() && item.lineId) {
      const lineId = item.lineId;
      const prev = this.notesSyncTimers.get(lineId);
      if (prev) clearTimeout(prev);
      this.notesSyncTimers.set(
        lineId,
        setTimeout(() => {
          this.notesSyncTimers.delete(lineId);
          this.api
            .updateTableCartItem(this.tableToken, lineId, {
              session_id: this.sessionId,
              notes: trimmed,
            })
            .subscribe({
              next: res => this.applySharedCartResponse(res),
              error: () => this.loadSharedCart(),
            });
        }, 400)
      );
    }
  }

  getWineTypeClass(wineType: string): string {
    const type = wineType.toLowerCase();
    if (type.includes('red')) return 'red';
    if (type.includes('white')) return 'white';
    if (type.includes('sparkling')) return 'sparkling';
    if (type.includes('rosé') || type.includes('rose')) return 'rose';
    if (type.includes('sweet')) return 'sweet';
    if (type.includes('fortified')) return 'fortified';
    return 'other';
  }

  getWineTypeLabel(wineType: string): string {
    if (wineType.includes('Red')) return 'Tinto';
    if (wineType.includes('White')) return 'Blanco';
    if (wineType.includes('Sparkling')) return 'Espumoso';
    if (wineType.includes('Rosé') || wineType.includes('Rose')) return 'Rosado';
    if (wineType.includes('Sweet')) return 'Dulce';
    if (wineType.includes('Fortified')) return 'Generoso';
    return wineType;
  }

  // ============================================
  // DIETARY INFO HELPERS
  // ============================================
  hasDietaryInfo(product: Product): boolean {
    return this.isVegetarian(product) || this.isVegan(product) || this.isGlutenFree(product);
  }

  isVegetarian(product: Product): boolean {
    if (product.dietary_tags?.includes('vegetarian') || product.dietary_tags?.includes('vegan')) {
      return true;
    }
    const ingredients = product.ingredients?.toLowerCase() || '';
    const subcategory = product.subcategory?.toLowerCase() || '';
    return subcategory.includes('vegetarian') ||
      ingredients.includes('vegetariano') ||
      ingredients.includes('vegetarian');
  }

  isVegan(product: Product): boolean {
    if (product.dietary_tags?.includes('vegan')) return true;
    const ingredients = product.ingredients?.toLowerCase() || '';
    const subcategory = product.subcategory?.toLowerCase() || '';
    return subcategory.includes('vegan') ||
      ingredients.includes('vegano') ||
      ingredients.includes('vegan');
  }

  isGlutenFree(product: Product): boolean {
    if (product.dietary_tags?.includes('gluten_free')) return true;
    const ingredients = product.ingredients?.toLowerCase() || '';
    return ingredients.includes('sin gluten') ||
      ingredients.includes('gluten-free') ||
      ingredients.includes('gluten free');
  }

  // ============================================
  // PRODUCT DETAIL (legacy toggles + new modal)
  // ============================================
  toggleIngredients(productId: number) {
    this.showIngredientsFor.update(current => current === productId ? null : productId);
  }

  toggleDescription(productId: number) {
    this.showDescriptionFor.update(current => current === productId ? null : productId);
  }

  openProductDetail(product: Product, options: Product[] = [product]) {
    this.choosingMixer.set(false);
    this.servings.set(options);
    this.mixer.set(null);
    this.selectedProduct.set(product);
    document.body.style.overflow = 'hidden';
  }

  closeProductDetail() {
    this.servings.set([]);
    this.mixer.set(null);
    this.selectedProduct.set(null);
    document.body.style.overflow = '';
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.productToAddWithQuestions()) {
      this.cancelQuestionsModal();
      return;
    }
    if (this.selectedProduct()) {
      this.closeProductDetail();
    }
  }

  // ============================================
  // CART OPERATIONS
  // ============================================
  addToCart(product: Product, customizationAnswers?: Record<string, string | number | string[]>, quantity = 1) {
    const newLine: CartItem = {
      product,
      quantity,
      notes: '',
      customization_answers: customizationAnswers,
      sessionId: this.sessionId,
      customerName: this.customerName() || null,
    };
    const lineKey = this.getCartLineKey(newLine);

    if (this.sharedCartEnabled()) {
      this.api
        .addTableCartItem(this.tableToken, {
          session_id: this.sessionId,
          customer_name: this.customerName() || undefined,
          product_id: product.id!,
          quantity,
          source: product._source || undefined,
          customization_answers:
            customizationAnswers && Object.keys(customizationAnswers).length
              ? customizationAnswers
              : undefined,
        })
        .subscribe({
          next: res => this.syncCartFromResponse(res, product, lineKey),
          error: () => {
            this.loadSharedCart();
            alert(this.translate.instant('COMMON.API_REQUEST_FAILED'));
          },
        });
      return;
    }

    this.cart.update(items => {
      const existing = items.find(i => this.getCartLineKey(i) === lineKey);
      if (existing) {
        return items.map(i =>
          this.getCartLineKey(i) === lineKey ? { ...i, quantity: i.quantity + quantity } : i
        );
      }
      return [...items, newLine];
    });
    this.flashProductAdded(product, lineKey);
  }

  /** Open questions modal for a product that has customization questions. */
  addToCartWithQuestions(product: Product) {
    if (product.questions && product.questions.length > 0) {
      this.choiceQuantity.set(1);
      this.productToAddWithQuestions.set(product);
      this.customizationAnswersForm.set({});
      return;
    }
    this.addToCart(product);
  }

  setCustomizationAnswer(questionId: number, value: string | number) {
    this.customizationAnswersForm.update(prev => ({ ...prev, [questionId]: value }));
  }

  /** Multi-select choice: toggle one option; keeps sorted unique list. */
  toggleMultiChoiceAnswer(questionId: number, option: string, checked: boolean): void {
    this.customizationAnswersForm.update(prev => {
      const cur = prev[questionId];
      let arr = Array.isArray(cur) ? [...cur] : [];
      if (checked) {
        if (!arr.includes(option)) arr.push(option);
      } else {
        arr = arr.filter(x => x !== option);
      }
      arr.sort();
      return { ...prev, [questionId]: arr };
    });
  }

  isChoiceSingleSelect(q: ProductQuestion): boolean {
    return q.type === 'choice' && !q.multi;
  }

  isChoiceOptionsArray(q: { type: string; options?: unknown }): boolean {
    return q.type === 'choice' && Array.isArray(q.options);
  }

  getChoiceOptions(q: ProductQuestion): string[] {
    if (Array.isArray(q.options)) return q.options as string[];
    if (q.options && typeof q.options === 'object' && 'choices' in q.options) {
      const c = (q.options as { choices?: string[] }).choices;
      return Array.isArray(c) ? c : [];
    }
    return [];
  }

  confirmAddWithQuestions() {
    const product = this.productToAddWithQuestions();
    if (!product || !this.orderingAllowed() || !this.choicesValid()) return;
    const answers = this.customizationAnswersForm();
    this.addToCart({ ...product, price_cents: this.choiceUnitPrice() },
      Object.keys(answers).length ? answers : undefined, this.choiceQuantity());
    this.productToAddWithQuestions.set(null);
    this.customizationAnswersForm.set({});
    if (this.selectedProduct()?.id === product.id) {
      this.closeProductDetail();
    }
  }

  cancelQuestionsModal() {
    this.productToAddWithQuestions.set(null);
    this.customizationAnswersForm.set({});
  }

  /** Add to cart from product detail sheet; close detail if no questions. */
  addToCartFromDetail() {
    const product = this.selectedProduct();
    if (!product || !this.orderingAllowed()) return;
    const extra = this.choosingMixer() ? this.mixer() : null;
    this.addToCartWithQuestions(product);
    if (extra && this.mixerOptions().includes(extra)) this.addToCart(extra);
    if (!product.questions?.length) {
      this.closeProductDetail();
    }
  }

  incrementItem(item: CartItem) {
    if (!this.isMyCartItem(item)) return;
    const lineKey = this.getCartLineKey(item);
    if (this.sharedCartEnabled() && item.lineId) {
      this.api
        .updateTableCartItem(this.tableToken, item.lineId, {
          session_id: this.sessionId,
          quantity: item.quantity + 1,
        })
        .subscribe({
          next: res => this.syncCartFromResponse(res, item.product, lineKey),
          error: () => this.loadSharedCart(),
        });
      return;
    }
    this.cart.update(items =>
      items.map(i => (this.getCartLineKey(i) === lineKey ? { ...i, quantity: i.quantity + 1 } : i))
    );
    this.flashProductAdded(item.product, lineKey);
  }

  decrementItem(item: CartItem) {
    if (!this.isMyCartItem(item)) return;
    const lineKey = this.getCartLineKey(item);
    if (this.sharedCartEnabled() && item.lineId) {
      if (item.quantity <= 1) {
        this.api.deleteTableCartItem(this.tableToken, item.lineId, this.sessionId).subscribe({
          next: res => this.applySharedCartResponse(res),
          error: () => this.loadSharedCart(),
        });
      } else {
        this.api
          .updateTableCartItem(this.tableToken, item.lineId, {
            session_id: this.sessionId,
            quantity: item.quantity - 1,
          })
          .subscribe({
            next: res => this.applySharedCartResponse(res),
            error: () => this.loadSharedCart(),
          });
      }
      return;
    }
    if (item.quantity <= 1) {
      this.cart.update(items => items.filter(i => this.getCartLineKey(i) !== lineKey));
    } else {
      this.cart.update(items =>
        items.map(i => (this.getCartLineKey(i) === lineKey ? { ...i, quantity: i.quantity - 1 } : i))
      );
    }
  }

  isProductInMenuCart(product: Product): boolean {
    const id = product.id;
    if (id == null) return false;
    return this.productIdsInCart().has(id);
  }

  isProductJustAdded(product: Product): boolean {
    const id = product.id;
    if (id == null) return false;
    return this.justAddedProductIds().has(id);
  }

  isCartLineJustAdded(item: CartItem): boolean {
    return this.justAddedCartKeys().has(this.getCartLineKey(item));
  }

  /** Subtle tint while in cart + short pulse when quantity changes from the menu. */
  private flashProductAdded(product: Product, cartLineKey: string): void {
    const pid = product.id;
    if (pid != null) {
      this.justAddedProductIds.update(s => new Set(s).add(pid));
      setTimeout(() => {
        this.justAddedProductIds.update(s => {
          const next = new Set(s);
          next.delete(pid);
          return next;
        });
      }, 1200);
    }
    this.justAddedCartKeys.update(s => new Set(s).add(cartLineKey));
    setTimeout(() => {
      this.justAddedCartKeys.update(s => {
        const next = new Set(s);
        next.delete(cartLineKey);
        return next;
      });
    }, 1200);
  }

  private draftKey(): string {
    return `scanaki.basket.${this.tableToken}.${this.sessionId}.${this.orderingPointAssignmentVersion()}`;
  }

  @HostListener('window:pagehide')
  saveDraft(): void {
    if (!this.trackingReady || !this.automaticMode() || this.sharedCartEnabled() ||
        this.submitting() || this.staffAccess || !this.cart().length) return;
    // Never store notes, phone numbers, checkout credentials or free-text answers.
    const lines = this.cart().filter(item => this.isMyCartItem(item));
    if (lines.some(item => item.customization_answers || item.notes) || this.orderNotes.trim()) return;
    try {
      sessionStorage.setItem(this.draftKey(), JSON.stringify({
        expires: Date.now() + 1800000,
        lines: lines.map(({product,quantity}) => [this.getProductKey(product), quantity, product.price_cents]),
      }));
    } catch { /* Browser storage may be unavailable. */ }
  }

  private restoreDraft(): void {
    if (!this.automaticMode() || this.staffAccess) return;
    try {
      const key = this.draftKey();
      const raw = sessionStorage.getItem(key);
      sessionStorage.removeItem(key);
      if (!raw) return;
      const draft = JSON.parse(raw);
      if (!Number.isFinite(draft.expires) || draft.expires <= Date.now() || !Array.isArray(draft.lines)) return;
      const lines: CartItem[] = [];
      for (const [id, quantity, price] of draft.lines) {
        const product = this.products().find(p => this.getProductKey(p) === id);
        if (!product || product.questions?.length || product.price_cents !== price ||
            !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) return;
        lines.push({ product, quantity, notes: '', sessionId: this.sessionId });
      }
      this.cart.set(lines);
      this.tableConfirmed.set(false);
    } catch { /* Discard incomplete drafts. */ }
  }

  getTotalItems(): number {
    return this.cart().reduce((sum, item) => sum + (this.isMyCartItem(item) ? item.quantity : 0), 0);
  }

  getTotal(): number {
    return this.cart().reduce((sum, item) =>
      sum + (this.isMyCartItem(item) ? item.product.price_cents * item.quantity : 0), 0);
  }

  formatPrice(priceCents: number): string {
    const currencyCode = this.tenantCurrencyCode() || 'GBP';
    const locale = navigator.language || 'en-US';
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currencyCode,
      currencyDisplay: 'symbol',
    }).format(priceCents / 100);
  }

  sortItems(items: CartItem[]): CartItem[] {
    return [...items].sort((a, b) => {
      if (a.itemId && b.itemId) {
        return b.itemId - a.itemId;
      }
      if (a.itemId && !b.itemId) return -1;
      if (!a.itemId && b.itemId) return 1;
      return 0;
    });
  }

  // ============================================
  // ORDER SUBMISSION
  // ============================================
  submitOrder() {
    if (!this.orderingAllowed()) {
      alert(this.orderingMessage() || 'Ordering is unavailable right now.');
      return;
    }
    if (this.automaticMode() && !this.tableConfirmed()) {
      alert(this.translate.instant('MENU.CONFIRM_TABLE_REQUIRED', { table: this.tableName() }));
      return;
    }
    // Check if table is active
    if (!this.tableIsActive()) {
      alert('This table is not accepting orders. Please ask staff for assistance.');
      return;
    }

    // Check if PIN is required and we don't have one
    if (this.tableRequiresPin() && !this.currentPin) {
      this.showPinModal.set(true);
      this.pinValue.set('');
      this.pinError.set('');
      return;
    }

    // Proceed with order submission
    this.doSubmitOrder();
  }

  // PIN Modal handlers
  confirmPin() {
    const pin = this.pinValue().trim();
    if (pin.length !== 4 || !/^\d+$/.test(pin)) {
      this.pinError.set('Please enter a 4-digit PIN');
      return;
    }
    this.currentPin = pin;
    sessionStorage.setItem(`pin_${this.tableToken}`, pin);
    this.showPinModal.set(false);
    this.doSubmitOrder();
  }

  cancelPinModal() {
    this.showPinModal.set(false);
    this.pinValue.set('');
    this.pinError.set('');
  }

  private async doSubmitOrder() {
    if (this.submitting() || this.smsInvalid()) return;
    if (this.promotionCheckout() && !this.quote()) return;
    if (this.memberCode && !this.reward()) return;
    const member = this.reward() ? this.memberCode.trim() : undefined;
    const offered = this.quote();
    const code = this.promoCode.trim();
    const myLines = this.cart().filter(item => this.isMyCartItem(item));
    if (myLines.length === 0) {
      alert(this.translate.instant('MENU.PLACE_OWN_ITEMS_ONLY'));
      return;
    }
    const items: OrderItemCreate[] = myLines.map(item => ({
      product_id: item.product.id!,
      quantity: item.quantity,
      notes: item.notes?.trim() || undefined,
      source: item.product._source || undefined,
      customization_answers: item.customization_answers && Object.keys(item.customization_answers).length > 0 ? item.customization_answers : undefined
    }));

    this.submitting.set(true);
    const token = this.tableToken;
    const session = this.sessionId;
    const current = () => !this.destroyed && token === this.tableToken && session === this.sessionId;
    if (this.nameInputValue.trim()) this.confirmName();
    // Try to get location (optional, non-blocking)
    let latitude: number | null = null;
    let longitude: number | null = null;

    try {
      if ('geolocation' in navigator) {
        const position = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            timeout: 5000,
            maximumAge: 60000
          });
        });
        latitude = position.coords.latitude;
        longitude = position.coords.longitude;
      }
    } catch {
      // Location denied or unavailable - continue without it
    }

    if (!current()) return;
    this.pendingOrderIdempotencyKey ??= this.generateUUID();
    this.api.submitOrder(this.tableToken, {
      ...(this.smsAvailable() && this.smsConsent
        ? { sms_consent: true, sms_phone: this.smsPhone.trim() } : {}),
      items,
      notes: this.orderNotes.trim() || undefined,
      session_id: this.sessionId,
      customer_name: this.customerName() || undefined,
      pin: this.currentPin || undefined,
      staff_access: this.staffAccess ?? undefined,
      latitude,
      longitude,
      idempotency_key: this.pendingOrderIdempotencyKey,
      ordering_point_assignment_version: this.orderingPointAssignmentVersion(),
      location_confirmed: this.automaticMode() ? this.tableConfirmed() : true,
      scheduled_for: this.scheduledFor() || undefined,
      loyalty_token: member,
      ...(offered ? { expected_total_cents: offered.total_cents, promo_code: code || undefined } : {}),
    }).subscribe({
      next: (response: any) => {
        if (!current()) return;
        const orderId = response.order_id;
        this.clearMember();
        this.invalidateQuote();
        this.promoCode = '';
        this.resetSms();
        this.pendingOrderIdempotencyKey = null;

        if (response.session_id && response.session_id !== this.sessionId) {
          console.warn('Session ID mismatch - order may belong to different session');
        }

        if (response.customer_name && response.customer_name !== this.customerName()) {
          this.customerName.set(response.customer_name);
          localStorage.setItem(`customer_name_${this.tableToken}`, response.customer_name);
        }

        this.orderNotes = '';
        this.tableConfirmed.set(false);
        this.expandedCommentKeys.set(new Set());
        this.lastOrderId.set(orderId);
        this.showSuccessToast.set(!response.schedule_conflict);
        this.changeTime(this.orderNow() ? '' : this.slots()[0] ?? '');
        this.ordersOpen.set(true);
        window.scrollTo({top: 0, behavior: 'instant'});
        this.checkoutOpen.set(false);
        this.cartExpanded.set(false);
        setTimeout(() => this.showSuccessToast.set(false), 3000);
        this.ordersExpanded.set(true);
        this.submitting.set(false);

        if (this.sharedCartEnabled()) {
          // Backend already dropped this session's draft lines; refresh to keep others'
          this.loadSharedCart();
        } else {
          this.cart.set([]);
        }

        this.checkoutAfterRefresh = !response.schedule_conflict && (response.payment_required || this.immediatePaymentRequired())
          ? orderId : null;
        this.loadStoredOrders();
        if (response.schedule_conflict) {
          const original = response.scheduled_for ? this.slotLabel(response.scheduled_for) : this.translate.instant('MENU.SCHEDULE_NOW');
          alert(this.translate.instant('MENU.SCHEDULE_RESTORED') + ' · ' + original);
        }
      },
      error: (err) => {
        if (!current()) return;
        this.submitting.set(false);
        const detail = err.error?.detail;
        if (offered && (detail?.code === 'TOTAL_CHANGED' || err.status === 422)) {
          this.reviewOffer();
        }
        if (detail?.code === 'SLOT_UNAVAILABLE') {
          this.changeTime('');
          this.loadMenu();
        }
        const errorMsg = typeof detail === 'string'
          ? detail
          : detail?.customer_message || 'Failed to place order.';

        if (err.status === 429) {
          this.currentPin = '';
          sessionStorage.removeItem(`pin_${this.tableToken}`);
          this.pinError.set(errorMsg);
          this.showPinModal.set(true);
          return;
        }

        // Check if it's a PIN error
        if (errorMsg.includes('PIN') || errorMsg.includes('pin')) {
          // Clear the stored PIN and show modal again
          this.currentPin = '';
          sessionStorage.removeItem(`pin_${this.tableToken}`);
          this.pinError.set(errorMsg);
          this.showPinModal.set(true);
        } else if (errorMsg.includes('active') || errorMsg.includes('accepting')) {
          alert('This table is not accepting orders. Please ask staff for assistance.');
        } else {
          alert(errorMsg);
        }
      }
    });
  }

  // ============================================
  // ORDER MANAGEMENT
  // ============================================
  getStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Pending',
      preparing: 'Preparing',
      ready: 'Ready',
      partially_delivered: 'Partially Delivered',
      paid: 'Paid',
      completed: 'Done',
      cancelled: 'Cancelled'
    };
    return labels[status] || status;
  }

  isOrderPaid(order: PlacedOrder): boolean {
    if (order.customer_payment_state != null) return order.customer_payment_state === 'paid';
    return order.status === 'paid' || !!order.paid_at || order.payment_state === 'paid';
  }

  canPayOrder(order: PlacedOrder): boolean {
    return !this.trackingStale() && !this.isOrderPaid(order) && order.status !== 'cancelled'
      && order.can_pay !== false && order.amount_remaining_cents !== 0;
  }

  trackingLabel(order: PlacedOrder): string {
    const status = this.getTrackingStatus(order);
    if (order.collection_point && status === 'completed') return 'COLLECTION.COLLECTED';
    if (order.collection_point && status === 'ready' && !this.trackingStale()) {
      return order.collection_point === 'bar' ? 'COLLECTION.READY_BAR' : 'COLLECTION.READY_RECEPTION';
    }
    return 'ORDER_STATUS.' + status;
  }

  getTrackingStatus(order: PlacedOrder): string {
    if (order.status === 'cancelled') return 'cancelled';
    const items = order.items.filter(item => item.status !== 'cancelled');
    if (!items.length) return 'cancelled';
    if (items.every(item => item.status === 'delivered')) return 'completed';
    if (items.some(item => item.status === 'delivered')) return 'partially_delivered';
    if (items.every(item => item.status === 'ready')) return 'ready';
    if (items.some(item => item.status === 'preparing' || item.status === 'ready')) return 'preparing';
    return 'pending';
  }

  /**
   * Human-readable customization for cart / active order row.
   * Prefer API snapshot when present (placed items).
   */
  formatCustomizationSummary(
    answers: Record<string, string | number | string[]> | undefined,
    summary?: string | null
  ): string {
    const s = summary?.trim();
    if (s) return s;
    if (!answers || Object.keys(answers).length === 0) return '';
    const parts: string[] = [];
    for (const v of Object.values(answers)) {
      if (Array.isArray(v)) parts.push(v.join(', '));
      else parts.push(String(v));
    }
    return parts.join(' · ');
  }

  getItemStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      pending: 'Pending',
      preparing: 'Preparing',
      ready: 'Ready',
      delivered: 'Delivered',
      cancelled: 'Cancelled'
    };
    return labels[status] || status;
  }

  getSortedOrderItems(items: CartItem[]): CartItem[] {
    return this.sortItems(items);
  }

  // ============================================
  // ORDER STORAGE
  // ============================================
  loadStoredOrders() {
    if (this.destroyed || !this.trackingReady || !this.tableToken || !this.sessionId) return;
    if (this.trackingRequestInFlight) { this.trackingRefreshQueued = true; return; }
    const request = ++this.trackingRequest;
    const token = this.tableToken;
    const session = this.sessionId;
    this.trackingRequestInFlight = true;
    const current = () => !this.destroyed && request === this.trackingRequest && token === this.tableToken && session === this.sessionId;
    const finish = () => {
      this.trackingRequestInFlight = false;
      if (this.trackingRefreshQueued) { this.trackingRefreshQueued = false; this.loadStoredOrders(); }
    };
    this.api.getCurrentOrder(token, session).pipe(timeout(10000)).subscribe({
      next: (response) => {
        if (!current()) return;
        const rows = Array.isArray(response.orders) ? response.orders : response.order ? [response.order] : [];
        const restored: PlacedOrder[] = rows.filter((row: any) => row.items?.length > 0).map((row: any) => {
          const activeItems = row.items.filter((item: any) => !item.removed_by_customer && !item.removed_by_user_id);
          return {
            id: row.id,
            items: this.sortItems(activeItems.map((item: any) => ({
              product: {
                id: item.product_id,
                name: item.product_name,
                price_cents: item.price_cents
              } as Product,
              quantity: item.quantity,
              notes: item.notes || '',
              customization_answers: item.customization_answers || undefined,
              customization_summary: item.customization_summary ?? undefined,
              status: item.status,
              itemId: item.id,
              paid_cents: item.paid_cents,
              is_paid: item.is_paid,
            } as CartItem))),
            notes: row.notes || '',
            total: row.total_cents,
            status: row.order_status || row.status,
            paid_at: row.paid_at || null,
            payment_state: row.payment_state || null,
            amount_remaining_cents: row.amount_remaining_cents,
            customer_payment_state: row.customer_payment_state,
            collection_point: row.collection_point,
            scheduled_for: row.scheduled_for,
            can_pay: row.can_pay,
            can_cancel_order: row.can_cancel_order,
            payment_block_reason: row.payment_block_reason || null,
          };
        });
        this.placedOrders.set(restored);
        if (restored.length && !this.trackingIdentityRestored) {
          this.showNameModal.set(false);
          this.trackingIdentityRestored = true;
        }
        this.trackingStale.set(false);
        const checkout = restored.find(order => order.id === this.checkoutAfterRefresh);
        if (checkout) {
          this.checkoutAfterRefresh = null;
          if (!this.showPaymentOptions()) this.startCheckout(checkout);
        }
        this.saveOrders();
        finish();
      },
      error: (error) => {
        if (!current()) return;
        this.trackingStale.set(true);
        if (error.status == null || error.status === 0 || error.status >= 500) this.loadFromLocalStorageFallback();
        else {
          this.placedOrders.set([]); this.orderHistory.set([]);
          localStorage.removeItem(`tracking_${token}`);
          if (error.status === 403 || error.status === 404 || error.status === 409) this.trackingReady = false;
        }
        finish();
      }
    });
  }

  private loadFromLocalStorageFallback() {
    try {
      const stored = localStorage.getItem(`tracking_${this.tableToken}`);
      if (!stored) return;
      const cache = JSON.parse(stored);
      if (cache.sessionId !== this.sessionId || cache.assignmentVersion !== this.orderingPointAssignmentVersion()
          || !Array.isArray(cache.orders) || typeof cache.savedAt !== 'number'
          || Date.now() - cache.savedAt < 0 || Date.now() - cache.savedAt > 86400000) return;
      this.placedOrders.set(cache.orders.filter((order: PlacedOrder) => Array.isArray(order.items)));
      if (this.placedOrders().length && !this.trackingIdentityRestored) {
        this.showNameModal.set(false);
        this.trackingIdentityRestored = true;
      }
      this.trackingStale.set(true);
    } catch { /* Never use an unscoped or malformed legacy cache. */ }
  }

  loadOrderHistory() {
    if (this.destroyed || !this.trackingReady || !this.tableToken || !this.sessionId) return;
    const request = ++this.historyRequest;
    const token = this.tableToken;
    const session = this.sessionId;
    this.api.getOrderHistory(this.tableToken, this.sessionId, 10).subscribe({
      next: (orders) => {
        if (!this.destroyed && request === this.historyRequest && token === this.tableToken && session === this.sessionId) this.orderHistory.set(orders);
      },
      error: () => {
        if (!this.destroyed && request === this.historyRequest && token === this.tableToken && session === this.sessionId) this.orderHistory.set([]);
      },
    });
  }

  toggleHistoryOrder(id: number) {
    this.expandedHistoryId.update(prev => prev === id ? null : id);
  }

  formatHistoryDate(iso: string): string {
    const d = new Date(iso);
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    if (isToday) {
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString(undefined, { dateStyle: 'short' }) + ' ' +
      d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  canCancelOrder(order: PlacedOrder): boolean {
    // Can cancel if order is pending and has no items in preparing/ready/delivered status
    if (order.can_cancel_order === false || order.items.some(item => item.is_paid)
      || this.isOrderPaid(order) || order.status === 'completed' || order.status === 'cancelled') {
      return false;
    }
    // Check if any items are being prepared, ready, or delivered
    const hasNonPendingItems = order.items.some(item =>
      item.status === 'preparing' || item.status === 'ready' || item.status === 'delivered'
    );
    return !hasNonPendingItems;
  }

  cancelOrder(orderId: number) {
    if (!confirm('Are you sure you want to cancel this entire order?')) {
      return;
    }

    this.api.cancelOrder(this.tableToken, orderId, this.sessionId).subscribe({
      next: () => {
        this.loadStoredOrders();
        this.loadOrderHistory();
        alert('Order cancelled');
      },
      error: (err) => {
        const errorMsg = err.error?.detail || 'Failed to cancel order';
        if (errorMsg.includes('delivered')) {
          alert('Cannot cancel order with delivered items');
        } else if (errorMsg.includes('preparing') || errorMsg.includes('ready')) {
          alert('Cannot cancel order with items that are being prepared or ready');
        } else {
          alert(errorMsg);
        }
      }
    });
  }

  removeItemFromOrder(orderId: number, itemId: number) {
    if (!confirm('Are you sure you want to remove this item from your order?')) {
      return;
    }

    const currentOrder = this.placedOrders().find(o => o.id === orderId);
    const itemToRemove = currentOrder?.items.find(item => item.itemId === itemId);
    const productId = itemToRemove?.product.id;

    this.api.removeOrderItem(this.tableToken, orderId, itemId, this.sessionId).subscribe({
      next: () => {
        this.loadStoredOrders();
        if (productId) {
          this.cart.update(items => items.filter(i => i.product.id !== productId));
        }
      },
      error: (err) => {
        const errorMsg = err.error?.detail || 'Failed to remove item';
        if (errorMsg.includes('delivered')) {
          alert('Cannot remove items that have already been delivered');
        } else {
          alert(errorMsg);
        }
      }
    });
  }

  updateItemQuantity(orderId: number, itemId: number, quantity: number) {
    if (quantity <= 0) {
      alert('Quantity must be at least 1');
      return;
    }
    this.api.updateOrderItemQuantity(this.tableToken, orderId, itemId, quantity, this.sessionId).subscribe({
      next: () => {
        this.loadStoredOrders();
      },
      error: (err) => {
        const errorMsg = err.error?.detail || 'Failed to update quantity';
        if (errorMsg.includes('preparing') || errorMsg.includes('ready') || errorMsg.includes('delivered')) {
          alert('Cannot modify items that are being prepared, ready, or delivered');
        } else {
          alert(errorMsg);
        }
      }
    });
  }

  // ============================================
  // PAYMENT
  // ============================================
  startCheckout(order: PlacedOrder) {
    if (!this.canPayOrder(order)) return;
    this.clearReceipt();
    this.currentOrderId = order.id;
    this.customerItemCheckout.set(order.customer_payment_state != null);
    this.paymentAmount.set(order.amount_remaining_cents ?? order.total);
    this.paymentOptionsStep.set('choose');
    this.paymentMessage.set('');
    this.paymentMessageTarget.set(null);
    this.paymentRequestSuccess.set(false);
    this.showPaymentOptions.set(true);
  }

  // --- Payment options handlers ---

  selectPayOnline() {
    // Show loading state in the payment options sheet while we create the intent
    this.paymentRequestSending.set(true);
    this.doStripeCheckout();
  }

  selectPayRevolut() {
    if (this.customerItemCheckout()) return;
    if (!this.currentOrderId || !this.tableToken) return;
    this.paymentRequestSending.set(true);
    this.api.createRevolutOrder(this.currentOrderId, this.tableToken).subscribe({
      next: (res) => {
        if (res.checkout_url) {
          window.location.href = res.checkout_url;
        } else {
          this.paymentRequestSending.set(false);
          alert('Invalid response from payment provider.');
        }
      },
      error: (err) => {
        this.paymentRequestSending.set(false);
        alert(err.error?.detail || 'Failed to start Revolut payment.');
      },
    });
  }

  selectPayCash() {
    this.paymentMessageTarget.set('cash');
    this.paymentOptionsStep.set('message');
  }

  selectPayCard() {
    this.paymentMessageTarget.set('card_terminal');
    this.paymentOptionsStep.set('message');
  }

  selectCallWaiter() {
    this.paymentMessageTarget.set('waiter');
    this.paymentOptionsStep.set('message');
  }

  submitPaymentRequest() {
    const target = this.paymentMessageTarget();
    const message = this.paymentMessage().trim() || undefined;
    this.paymentRequestSending.set(true);

    if (target === 'waiter') {
      this.api.callWaiter(this.tableToken, message).subscribe({
        next: () => {
          this.paymentRequestSending.set(false);
          this.paymentOptionsStep.set('success');
          this.paymentRequestSuccess.set(true);
          // Cooldown to prevent spamming
          this.waiterCallCooldown.set(true);
          setTimeout(() => this.waiterCallCooldown.set(false), 30000);
        },
        error: (err) => {
          this.paymentRequestSending.set(false);
          alert(err.error?.detail || 'Failed to call waiter.');
        }
      });
    } else if (target === 'cash' || target === 'card_terminal') {
      this.api.requestPayment(this.tableToken, this.currentOrderId, target, message).subscribe({
        next: () => {
          this.paymentRequestSending.set(false);
          this.paymentOptionsStep.set('success');
          this.paymentRequestSuccess.set(true);
        },
        error: (err) => {
          this.paymentRequestSending.set(false);
          alert(err.error?.detail || 'Failed to request payment.');
        }
      });
    }
  }

  closePaymentOptions() {
    if (this.paymentRequestSending()) return;
    this.showPaymentOptions.set(false);
    this.paymentMessage.set('');
    this.paymentMessageTarget.set(null);
  }

  backToPaymentOptions() {
    this.paymentOptionsStep.set('choose');
    this.paymentMessage.set('');
    this.paymentMessageTarget.set(null);
  }

  // --- Stripe flow (existing, now triggered from payment options) ---

  private async doStripeCheckout() {
    const orderId = this.currentOrderId;
    const token = this.tableToken;
    const session = this.sessionId;
    const current = () => !this.destroyed && orderId === this.currentOrderId && token === this.tableToken && session === this.sessionId;
    // Verify Stripe publishable key is configured before proceeding
    const stripeKey = this.api.getStripePublishableKey();
    if (!stripeKey) {
      this.paymentRequestSending.set(false);
      alert('Online payments are not configured. Please ask staff for assistance.');
      return;
    }
    this.processingPayment.set(true);
    // Reset stale state from previous attempts
    this.paymentSuccess.set(false);
    this.cardError.set('');
    this.api.createPaymentIntent(orderId, token, null, session).subscribe({
      next: async (response: any) => {
        if (!current()) return;
        if (response.status === 'paid') {
          this.processingPayment.set(false);
          this.paymentRequestSending.set(false);
          this.showPaymentOptions.set(false);
          this.showPaymentModal.set(false);
          this.paymentSuccess.set(true);
          this.loadStoredOrders();
          this.loadOrderHistory();
          return;
        }
        this.clientSecret = response.client_secret;
        this.paymentIntentId = response.payment_intent_id;
        this.scopedStripeAttempt = response.payment_scope === 'session_items';
        this.paymentAmount.set(response.amount);
        this.processingPayment.set(false);
        this.paymentRequestSending.set(false);
        // Close payment options and show stripe modal
        this.showPaymentOptions.set(false);
        this.showPaymentModal.set(true);
        await this.loadStripe();
      },
      error: (err) => {
        if (!current()) return;
        this.processingPayment.set(false);
        this.paymentRequestSending.set(false);
        alert(err.error?.detail || 'Failed to create payment');
      }
    });
  }

  async loadStripe() {
    if (this.stripe) {
      this.mountCard();
      return;
    }
    // Check if Stripe.js is already available globally
    if ((window as any).Stripe) {
      this.stripe = (window as any).Stripe(
        this.api.getStripePublishableKey(),
        this.stripeConnectedAccountId ? { stripeAccount: this.stripeConnectedAccountId } : undefined,
      );
      this.mountCard();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://js.stripe.com/v3/';
    script.onload = () => {
      this.stripe = (window as any).Stripe(
        this.api.getStripePublishableKey(),
        this.stripeConnectedAccountId ? { stripeAccount: this.stripeConnectedAccountId } : undefined,
      );
      this.mountCard();
    };
    script.onerror = () => {
      this.cardError.set('Failed to load payment system. Please check your connection and try again.');
    };
    document.head.appendChild(script);
  }

  mountCard() {
    if (!this.stripe) return;
    const elements = this.stripe.elements();
    this.cardElement = elements.create('card', {
      style: {
        base: {
          fontSize: '16px',
          color: '#1C1917',
          '::placeholder': { color: '#78716C' }
        }
      }
    });
    // Retry mounting until the DOM element is available (Angular may need a tick to render)
    const tryMount = (attempts: number) => {
      const container = document.getElementById('card-element');
      if (container) {
        container.innerHTML = '';
        this.cardElement.mount('#card-element');
        this.cardElement.on('change', (e: any) => this.cardError.set(e.error ? e.error.message : ''));
      } else if (attempts > 0) {
        setTimeout(() => tryMount(attempts - 1), 150);
      } else {
        this.cardError.set('Could not load card input. Please close and try again.');
      }
    };
    setTimeout(() => tryMount(5), 100);
  }

  async processPayment() {
    if (!this.stripe || !this.cardElement || this.processingPayment() || this.paymentSuccess()) return;
    const receipt = this.receiptRequested ? this.receiptEmail.trim() : '';
    if (this.receiptRequested && (receipt.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receipt))) {
      this.cardError.set(this.translate.instant('AUTH.INVALID_EMAIL'));
      return;
    }
    const orderId = this.currentOrderId;
    const token = this.tableToken;
    const session = this.sessionId;
    const intentId = this.paymentIntentId;
    const current = () => !this.destroyed && orderId === this.currentOrderId && token === this.tableToken &&
      session === this.sessionId && intentId === this.paymentIntentId;
    this.processingPayment.set(true);
    this.cardError.set('');
    const { error, paymentIntent } = await this.stripe.confirmCardPayment(this.clientSecret, {
      payment_method: { card: this.cardElement },
      // Clear any previously supplied address on an opted-out retry.
      receipt_email: receipt,
    }).catch(() => ({error: {message: this.translate.instant('COMMON.API_REQUEST_FAILED')}}));
    if (error) {
      if (!current()) return;
      this.cardError.set(error.message);
      this.processingPayment.set(false);
    } else if (paymentIntent?.status === 'succeeded') {
      // Settle the captured order even when the guest has changed tables.
      if (current()) this.clearReceipt();
      this.api.confirmPayment(
        orderId,
        token,
        intentId,
        null,
        session,
      ).subscribe({
        next: () => {
          if (!current()) return;
          this.processingPayment.set(false);
          this.paymentSuccess.set(true);
          this.loadStoredOrders();
          this.loadOrderHistory();
        },
        error: () => {
          if (!current()) return;
          this.processingPayment.set(false);
          this.cardError.set('Payment confirmed but failed to update order.');
        }
      });
    } else if (current()) {
      this.processingPayment.set(false);
      this.cardError.set(this.translate.instant('PAYMENTS.PROCESSING'));
      this.loadStoredOrders();
    }
  }

  cancelPayment() {
    if (this.processingPayment()) return;
    this.clearReceipt();
    if (this.scopedStripeAttempt && this.paymentIntentId && !this.paymentSuccess()) {
      const token = this.tableToken;
      const session = this.sessionId;
      this.api.cancelCustomerPayment(this.currentOrderId, token, this.paymentIntentId, session).subscribe({
        next: () => {
          if (!this.destroyed && token === this.tableToken && session === this.sessionId) this.refreshTracking();
        },
        error: () => {
          if (!this.destroyed && token === this.tableToken && session === this.sessionId) {
            this.trackingStale.set(true);
            alert(this.translate.instant('MENU.PAYMENT_CANCEL_UNCONFIRMED'));
          }
        },
      });
    }
    this.showPaymentModal.set(false);
    this.cardError.set('');
    this.paymentSuccess.set(false);
    document.body.style.overflow = '';
  }

  finishPayment() {
    this.showPaymentModal.set(false);
    this.paymentSuccess.set(false);
    document.body.style.overflow = '';
    this.loadStoredOrders();
  }
}
