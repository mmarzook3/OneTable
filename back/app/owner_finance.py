"""Settlement-date reporting. All amounts are integer minor units."""
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from sqlmodel import Session, select

from . import models as m
from .order_discounts import order_level_discount_cents


def settlement_day(stamp: datetime, zone: ZoneInfo) -> str:
    # Legacy TIMESTAMP columns contain UTC values without a timezone marker.
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return stamp.astimezone(zone).date().isoformat()


def _day():
    return dict(orders=0, sales=0, discounts=0, tips=0, delivery=0, tax=0,
                collected=0, refunds=0, unknown_refunds=0, missing_tax=0,
                discrepancies=0, estimated=0)


def _finish(row):
    row['net'] = None if row['unknown_refunds'] else row['collected'] - row['refunds']
    if row['missing_tax']:
        row['tax'] = None
    count = row['orders']
    row['average'] = (row['sales'] + count // 2) // count if count else 0
    return row


def overview(session: Session, user: m.User, start: date | None, end: date | None,
             location_id: int | None, days: int):
    if user.role not in (m.UserRole.owner, m.UserRole.admin) or not user.tenant_id:
        raise HTTPException(403, 'Owner or admin required')
    tenant = session.get(m.Tenant, user.tenant_id)
    if not tenant:
        raise HTTPException(404, 'Restaurant unavailable')
    try:
        zone = ZoneInfo(tenant.timezone or 'UTC')
    except (ValueError, ZoneInfoNotFoundError):
        raise HTTPException(409, 'Restaurant timezone needs correction')
    if (start is None) != (end is None):
        raise HTTPException(422, 'Both dates are required')
    if end is None:
        end = datetime.now(zone).date()
        start = end - timedelta(days=days - 1)
    if start > end or (end - start).days >= 366 or start.year < 1900 or end.year > 9998:
        raise HTTPException(422, 'Choose 1 to 366 days')
    locations = session.exec(select(m.TenantLocation).where(
        m.TenantLocation.tenant_id == tenant.id).order_by(m.TenantLocation.display_name)).all()
    if location_id is not None and location_id not in {l.id for l in locations}:
        raise HTTPException(404, 'Location not found')
    def midnight(d):
        return datetime.combine(d, time.min, zone).astimezone(timezone.utc)
    lower, upper = midnight(start), midnight(end + timedelta(days=1))
    scope = [m.Order.tenant_id == tenant.id, m.Order.deleted_at.is_(None)]
    if location_id is not None:
        scope.append(m.Order.location_id == location_id)
    paid = [*scope, m.Order.paid_at >= lower, m.Order.paid_at < upper]
    orders = session.exec(select(m.Order).where(*paid)).all()
    lines = defaultdict(list)
    for line in session.exec(select(m.OrderItem).join(m.Order, m.Order.id == m.OrderItem.order_id)
                             .where(*paid, m.OrderItem.removed_by_customer.is_(False),
                                    m.OrderItem.removed_by_user_id.is_(None),
                                    m.OrderItem.status != m.OrderItemStatus.cancelled)):
        lines[line.order_id].append(line)
    payments = defaultdict(list)
    for leg in session.exec(select(m.OrderPayment).join(m.Order, m.Order.id == m.OrderPayment.order_id)
                            .where(*paid, m.OrderPayment.tenant_id == tenant.id)):
        payments[leg.order_id].append(leg)
    open_payments = session.exec(select(m.OrderPayment).join(m.Order, m.Order.id == m.OrderPayment.order_id)
        .where(*scope, m.Order.paid_at.is_(None), m.OrderPayment.tenant_id == tenant.id,
               m.OrderPayment.voided_at.is_(None), m.OrderPayment.paid_at >= lower,
               m.OrderPayment.paid_at < upper)).all()
    currency = (tenant.currency_code or 'GBP').upper()
    daily = {(start + timedelta(days=i)).isoformat(): _day() for i in range((end-start).days+1)}
    methods, products = Counter(), Counter()
    for order in orders:
        if order.payment_currency and order.payment_currency.upper() != currency:
            raise HTTPException(409, 'Mixed currencies require reconciliation')
        day = settlement_day(order.paid_at, zone)
        row = daily[day]
        items = lines[order.id]
        subtotal = sum(i.quantity * i.price_cents for i in items)
        discount = min(subtotal, order_level_discount_cents(order))
        tip = order.tip_amount_cents or 0
        fee = order.delivery_fee_cents if order.order_channel == m.OrderChannel.satisfecho_delivery else 0
        due = max(0, subtotal + fee - order_level_discount_cents(order)) + tip
        legs = [p for p in payments[order.id] if p.voided_at is None]
        if legs:
            amount = sum(p.amount_cents for p in legs)
            for p in legs:
                methods[p.payment_method.lower()] += p.amount_cents
        else:
            captured = order.payment_amount_cents if order.payment_method == 'stripe' else None
            if captured is None and payments[order.id]:
                row['discrepancies'] += 1
                continue
            if captured is None:
                row['estimated'] += 1
            amount = due if captured is None else captured
            methods[(order.payment_method or 'other').lower()] += amount
        row['orders'] += 1
        row['sales'] += subtotal - discount
        row['discounts'] += discount + sum(i.quantity * i.discount_cents for i in items)
        row['tips'] += tip
        row['delivery'] += fee
        row['collected'] += amount
        refund = order.refunded_amount_cents
        if refund is None or refund > amount or (
                order.payment_state in ('refunded', 'partially_refunded') and not refund):
            row['unknown_refunds'] += 1
        else:
            row['refunds'] += refund
        if amount != due or order.payment_state == 'requires_staff_reconciliation':
            row['discrepancies'] += 1
        if not items or any(i.tax_amount_cents is None for i in items):
            row['missing_tax'] += 1
        row['tax'] += sum(i.tax_amount_cents or 0 for i in items)
        for i in items:
            products[i.product_name] += i.quantity
    total = {k: sum(row[k] for row in daily.values()) for k in _day()}
    return dict(from_date=start, to_date=end, timezone=zone.key, currency=currency,
                location_id=location_id, locations=[dict(id=l.id, name=l.display_name) for l in locations],
                summary=_finish(total), daily=[dict(date=d, **_finish(r)) for d,r in daily.items()],
                methods=[dict(name=k, amount=v) for k,v in methods.most_common()],
                products=[dict(name=k, quantity=v) for k,v in products.most_common(10)],
                unsettled=sum(p.amount_cents for p in open_payments))
