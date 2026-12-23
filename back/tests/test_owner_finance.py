from datetime import datetime, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo

from sqlmodel import select
from app import models as m
from app.owner_finance import settlement_day
from pg_client_mixin import PgClientTestCase
from test_multi_location_ordering import _headers


def test_legacy_midnight_and_explicit_zone():
    london = ZoneInfo('Europe/London')
    stamp = datetime(2026, 7, 1, 23)
    assert settlement_day(stamp, london) == '2026-07-02'
    assert settlement_day(stamp.replace(tzinfo=london), london) == '2026-07-01'


class TestFinance(PgClientTestCase):
    def setUp(self):
        super().setUp()
        self.venue = m.Tenant(name="Finance", timezone="Europe/London", currency_code="GBP")
        self.other = m.Tenant(name="Other")
        self.session.add_all([self.venue, self.other])
        self.session.commit()
        self.location = self.session.exec(select(m.TenantLocation).where(
            m.TenantLocation.tenant_id == self.venue.id)).first()
        self.owner = self.user(m.UserRole.owner)
        self.product = m.Product(tenant_id=self.venue.id, name="Tea", price_cents=500)
        self.session.add(self.product)
        self.session.commit()

    def user(self, role):
        user = m.User(tenant_id=self.venue.id, role=role, email=f"{uuid4().hex}@scanaki.uk",
                      hashed_password="unused", full_name="Test")
        self.session.add(user)
        self.session.commit()
        return user

    def sale(self, **values):
        data = dict(tenant_id=self.venue.id, location_id=self.location.id, status=m.OrderStatus.paid,
                    paid_at=datetime(2026, 7, 1, 23, tzinfo=timezone.utc), payment_method="cash")
        order = m.Order(**(data | values))
        self.session.add(order)
        self.session.flush()
        self.session.add(m.OrderItem(order_id=order.id, product_id=self.product.id,
            product_name="Tea", quantity=2, price_cents=450, discount_cents=50, tax_amount_cents=150))
        self.session.commit()
        return order

    def leg(self, order, method, amount, void=False):
        self.session.add(m.OrderPayment(tenant_id=order.tenant_id, order_id=order.id,
            amount_cents=amount, payment_method=method, paid_at=datetime(2026, 7, 2, 10, tzinfo=timezone.utc),
            voided_at=datetime(2026, 7, 2, 11, tzinfo=timezone.utc) if void else None))
        self.session.commit()

    def report(self, **values):
        params = dict(from_date="2026-07-02", to_date="2026-07-02") | values
        response = self.client.get('/reports/finance', headers=_headers(self.owner), params=params)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertIn('no-store', response.headers['cache-control'])
        return response.json()

    def test_reconciliation(self):
        order = self.sale(loyalty_discount_cents=100, tip_amount_cents=120,
                          refunded_amount_cents=200, payment_state='partially_refunded')
        self.leg(order, 'cash', 400)
        self.leg(order, 'terminal', 520)
        self.leg(order, 'cash', 100, True)
        self.sale(tenant_id=self.other.id, location_id=None)
        self.sale(deleted_at=datetime.now(timezone.utc))
        self.sale(paid_at=datetime(2026, 7, 2, 23, tzinfo=timezone.utc))
        self.sale(paid_at=datetime(2026, 7, 1, 22, 59, tzinfo=timezone.utc))
        self.leg(self.sale(paid_at=None, status=m.OrderStatus.pending), 'cash', 50)
        data = self.report(location_id=self.location.id)
        self.assertEqual(data['unsettled'], 50)
        self.assertEqual(data['summary'], dict(orders=1, sales=800, average=800, discounts=200,
            tips=120, tax=150, delivery=0, collected=920, refunds=200, net=720,
            unknown_refunds=0, missing_tax=0, discrepancies=0, estimated=0))
        self.assertEqual(data['products'], [dict(name="Tea", quantity=2)])
        self.assertEqual({p['name']:p['amount'] for p in data['methods']}, {'cash':400,'terminal':520})
        self.assertEqual(self.report()['summary']['orders'], 1)

    def test_provider_and_unknown_refund(self):
        self.sale(payment_amount_cents=900, payment_method="stripe", refunded_amount_cents=900)
        self.assertEqual(self.report()['summary']['net'], 0)
        order = self.sale(payment_method="stripe", payment_amount_cents=950)
        order.refunded_amount_cents = None
        self.session.add(order)
        self.session.commit()
        data = self.report()['summary']
        self.assertIsNone(data['net'])
        self.assertEqual(data['collected'],1850)
        self.assertEqual(data['unknown_refunds'],1)
        self.assertEqual(data['discrepancies'],1)

    def test_dst_and_daily(self):
        for hour in [0, 1]:
            self.sale(paid_at=datetime(2026,10,25,hour,30, tzinfo=timezone.utc))
        self.sale(paid_at=datetime(2026,10,26,0, tzinfo=timezone.utc))
        data = self.report(from_date='2026-10-24', to_date='2026-10-25')
        self.assertEqual([d['orders'] for d in data['daily']], [0,2])
        self.assertEqual(data['summary']['net'],1800)

    def test_access_and_dates(self):
        path='/reports/finance'
        self.assertEqual(self.client.get(path).status_code,401)
        for role in (m.UserRole.waiter,m.UserRole.kitchen,m.UserRole.bartender):
            self.assertEqual(self.client.get(path,headers=_headers(self.user(role))).status_code,403)
        foreign=self.session.exec(select(m.TenantLocation).where(m.TenantLocation.tenant_id==self.other.id)).first()
        self.assertEqual(self.client.get(path,headers=_headers(self.owner),params={'location_id':foreign.id}).status_code,404)
        for params in [dict(days=367),dict(from_date='2026-01-02'),dict(from_date='2026-01-02',to_date='2026-01-01')]:
            self.assertEqual(self.client.get(path,headers=_headers(self.owner),params=params).status_code,422)
        self.assertEqual(self.report()['summary']['orders'],0)

    def test_delivery_and_missing_tax(self):
        order = self.sale(order_channel=m.OrderChannel.satisfecho_delivery, delivery_fee_cents=250)
        item = self.session.exec(select(m.OrderItem).where(m.OrderItem.order_id == order.id)).one()
        item.tax_amount_cents = None
        self.session.add(item)
        self.session.commit()
        result = self.report()['summary']
        self.assertIsNone(result['tax'])
        self.assertEqual(result['missing_tax'], 1)
        self.assertEqual(result['delivery'], 250)
        self.assertEqual(result['net'], 1150)
