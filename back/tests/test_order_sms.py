import json
import tempfile
from pathlib import Path
from app.settings import Settings
import uuid
from datetime import datetime, timezone
from unittest.mock import patch

import httpx
from sqlalchemy import text
from sqlmodel import select
from app import models, order_sms
import test_public_menu_order_response as base


class TestOrderSms(base.TestPublicMenuOrderResponse):
    def setUp(self):
        super().setUp()
        self.tenant.ordering_mode = 'automatic'
        self.tenant.require_kds_online = False
        self.tenant.ordering_paused = False
        self.session.add(self.tenant)
        self.session.commit()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        config = Path(tmp.name) / 'config.env'
        values = dict(SCANAKI_SMS_TENANT=str(self.tenant.id),
                         SCANAKI_SMS_URL='https://gateway.invalid', SCANAKI_SMS_USER='fixture',
                         SCANAKI_SMS_PASSWORD='fixture', SCANAKI_SMS_SIM='1')
        config.write_text(''.join(f'{key}={value}\n' for key, value in values.items()))
        env = patch.object(order_sms, 'settings', Settings(_env_file=config))
        env.start()
        self.addCleanup(env.stop)
        self.url = '/menu/' + self.table.token + '/order'
        self.body = dict(items=[dict(product_id=self.product.id, quantity=1, source='product')],
                         session_id=str(uuid.uuid4()), idempotency_key=str(uuid.uuid4()),
                         location_confirmed=True, ordering_point_assignment_version=1,
                         sms_consent=True, sms_phone='07700 900123')
        self.calls = []

    def test_first_order_created_second_updated_same_order_id(self):
        self.tenant.ordering_mode = 'activation_pin'
        self.session.add(self.tenant)
        self.session.commit()
        super().test_first_order_created_second_updated_same_order_id()

    def create(self):
        result = self.client.post(self.url, json=self.body)
        self.assertEqual(result.status_code, 200, result.text)
        self.order = self.session.get(models.Order, result.json()['order_id'])
        self.items = self.session.exec(select(models.OrderItem).where(
            models.OrderItem.order_id == self.order.id)).all()

    def pay(self):
        self.order.paid_at = self.order.kitchen_released_at = datetime.now(timezone.utc)
        self.order.payment_state = 'succeeded'
        self.session.add(self.order)
        self.session.commit()

    def tick(self, outcome=202):
        def gateway(request):
            body = json.loads(request.content)
            self.calls.append(body)
            assert request.url.path == '/messages'
            assert body['phoneNumbers'] == ['+447700900123']
            assert body['simNumber'] == 1 and 5 <= body['ttl'] <= 900
            if isinstance(outcome, Exception):
                raise outcome
            return httpx.Response(outcome, json={'id': body['id'], 'state': 'Pending'})
        self.session.execute(text("UPDATE order_sms SET next_check=now()"))
        self.session.commit()
        for _ in range(3):
            if not order_sms.process_one(self.connection, httpx.MockTransport(gateway)):
                break

    def test_no_consent(self):
        self.body['sms_consent'] = False
        self.create()
        self.assertEqual(self.session.execute(text('SELECT count(*) FROM order_sms')).scalar(), 0)

    def test_invalid_and_disabled(self):
        self.assertEqual(self.client.post(self.url, json={**self.body,'sms_phone':'123'}).status_code, 422)
        with patch.object(order_sms.settings, 'sms_tenant', '999999'):
            self.assertEqual(self.client.post(self.url, json=self.body).status_code, 409)
        with patch.object(order_sms.settings, 'sms_url', 'http://gateway.invalid'):
            self.assertFalse(order_sms.enabled(self.tenant.id))

    def test_payment_and_ready_once(self):
        self.create()
        self.assertEqual(self.client.post(self.url, json=self.body).status_code, 200)
        values = self.session.execute(text('SELECT phone_ciphertext FROM order_sms')).scalars().all()
        self.assertEqual(len(values), 2)
        self.assertTrue(all('7700900123' not in v for v in values))
        self.tick()
        self.assertFalse(self.calls)
        self.pay()
        self.tick()
        self.assertEqual(len(self.calls), 1)
        self.assertIn('Payment received', self.calls[0]['textMessage']['text'])
        self.order.collection_point = 'bar'
        for item in self.items:
            item.status = models.OrderItemStatus.ready
            item.status_updated_at = datetime.now(timezone.utc)
            self.session.add(item)
        self.session.add(self.order)
        self.session.commit()
        self.tick()
        self.tick()
        self.assertEqual(len(self.calls), 2)
        self.assertIn('the bar', self.calls[1]['textMessage']['text'])
        self.assertEqual(self.session.execute(text('SELECT count(phone_ciphertext) FROM order_sms')).scalar(), 0)

    def test_reception_and_outage(self):
        self.create()
        self.pay()
        self.tick(httpx.ConnectError('offline'))
        self.tick()
        self.assertEqual(self.calls[0]['id'], self.calls[1]['id'])
        self.order.collection_point = 'reception'
        self.items[0].status = models.OrderItemStatus.ready
        self.items[0].status_updated_at = datetime.now(timezone.utc)
        self.session.add_all([self.order, self.items[0]])
        self.session.commit()
        self.tick()
        self.assertIn('reception', self.calls[-1]['textMessage']['text'])

    def test_ambiguous_timeout_never_resubmitted(self):
        self.create()
        self.pay()
        self.tick(httpx.ReadTimeout('unknown'))
        self.tick()
        self.assertEqual(len(self.calls), 1)

    def test_refunded_and_expired(self):
        self.create()
        self.pay()
        self.order.refunded_amount_cents = 500
        self.session.add(self.order)
        self.session.commit()
        self.tick()
        self.assertFalse(self.calls)
        self.assertEqual(self.session.execute(text('SELECT count(phone_ciphertext) FROM order_sms')).scalar(), 0)

    def test_retry_limit(self):
        self.create()
        self.pay()
        for _ in range(6):
            self.tick(429)
        self.assertEqual(len(self.calls), 4)

    def test_stale_notifications_are_discarded(self):
        self.create()
        self.pay()
        self.session.execute(text("UPDATE order_sms SET consent_at=now()-interval '2 days'"))
        self.session.commit()
        self.tick()
        self.assertFalse(self.calls)
