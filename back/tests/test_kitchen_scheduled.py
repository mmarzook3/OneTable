from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from pg_client_mixin import PgClientTestCase

from app import guest_payment_service, models, print_service
from app.kitchen_feed_routes import _build_kitchen_order_feed


class TestKitchenScheduled(PgClientTestCase):
    def setUp(self):
        super().setUp()
        self.now = datetime.now(timezone.utc)
        self.future = self.now + timedelta(hours=1)
        tenant = models.Tenant(name="Scheduled kitchen")
        self.session.add(tenant)
        self.session.flush()
        self.tenant_id = tenant.id
        self.product = models.Product(
            tenant_id=tenant.id, name="Soup", category="Main Course", price_cents=500,
        )
        self.session.add(self.product)
        self.session.flush()

    def order(self, scheduled_for=None, *, prepaid=False, released=False):
        order = models.Order(
            tenant_id=self.tenant_id, scheduled_for=scheduled_for,
            requires_prepayment=prepaid, kitchen_released_at=self.now if released else None,
            paid_at=self.now if released else None,
            status=models.OrderStatus.paid if released else models.OrderStatus.pending,
        )
        self.session.add(order)
        self.session.flush()
        item = models.OrderItem(
            order_id=order.id, product_id=self.product.id, product_name=self.product.name,
            price_cents=500, quantity=1,
        )
        self.session.add(item)
        self.session.flush()
        return order, item

    def job(self, order, kind="kitchen", **kwargs):
        return print_service.create_job(
            self.session, tenant_id=self.tenant_id, user_id=None,
            job_type=kind, order_id=order.id, **kwargs,
        )

    def test_feed_filters_before_fifo_limit_and_keeps_payment_gate(self):
        self.order(self.future)
        paid, _ = self.order(self.future, prepaid=True, released=True)
        self.order(self.now, prepaid=True)
        immediate, _ = self.order()
        due, _ = self.order(self.now, prepaid=True, released=True)
        self.session.commit()
        feed = _build_kitchen_order_feed(self.tenant_id, 2, self.session)
        self.assertEqual([row["id"] for row in feed], [immediate.id, due.id])
        paid.scheduled_for = self.now
        self.session.commit()
        feed = _build_kitchen_order_feed(self.tenant_id, 3, self.session)
        self.assertEqual({row["id"] for row in feed}, {paid.id, immediate.id, due.id})

    def test_kitchen_print_requires_both_gates_but_receipts_do_not(self):
        future, _ = self.order(self.future, prepaid=True, released=True)
        unpaid, _ = self.order(self.now, prepaid=True)
        for order in (future, unpaid):
            for automatic in (False, True):
                with self.assertRaises(HTTPException) as error:
                    self.job(order, first_kitchen_swipe=automatic, payload={"plain_text": "Soup"})
                self.assertEqual(error.exception.status_code, 409)
            self.assertEqual(self.job(order, "receipt").job_type, "receipt")
        future.scheduled_for = self.now
        self.assertEqual(self.job(future).job_type, "kitchen")

    def test_rescheduled_jobs_held_at_claim_and_recovery(self):
        agent, _ = print_service.create_agent(
            self.session, tenant_id=self.tenant_id, device_id="scheduled-test",
        )
        order, _ = self.order()
        kitchen = self.job(order)
        order.scheduled_for = self.future
        receipt = self.job(order, "receipt")
        claimed = print_service.claim_pending_jobs(self.session, agent, limit=1)
        self.assertEqual([job.id for job in claimed], [receipt.id])
        order.scheduled_for = self.now
        self.session.commit()
        claimed = print_service.claim_pending_jobs(self.session, agent)
        self.assertEqual([job.id for job in claimed], [kitchen.id])
        order.scheduled_for = self.future
        self.session.commit()
        recovered = print_service.list_claimed_jobs(self.session, agent)
        self.assertEqual([job.id for job in recovered], [receipt.id])

    def test_payment_replay_does_not_announce_future_release(self):
        order, item = self.order(self.future, prepaid=True, released=True)
        attempt = models.GuestPaymentAttempt(
            tenant_id=self.tenant_id, order_id=order.id, session_hash="test",
            item_ids=[item.id], amount_cents=500, currency="gbp", account_binding="test",
            state="succeeded", stripe_payment_intent_id=f"pi_scheduled_{order.id}",
        )
        self.session.add(attempt)
        self.session.commit()
        intent = {
            "id": attempt.stripe_payment_intent_id, "status": "succeeded",
            "amount": 500, "amount_received": 500, "currency": "gbp",
            "metadata": {
                "order_id": str(order.id), "tenant_id": str(self.tenant_id),
                "guest_payment_attempt_id": attempt.id, "payment_account_snapshot": "test",
            },
        }
        result = guest_payment_service.settle(self.session, attempt.id, intent)
        self.assertTrue(result["order_fully_paid"])
        self.assertFalse(result["kitchen_released"])
        order.scheduled_for = self.now
        self.session.commit()
        self.assertTrue(guest_payment_service.settle(self.session, attempt.id, intent)["kitchen_released"])
