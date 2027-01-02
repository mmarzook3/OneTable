from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import time
from types import SimpleNamespace
from unittest.mock import patch

from sqlalchemy import event
from sqlmodel import select

from pg_client_mixin import PgClientTestCase

from app import models, security
from app.onetable_ordering import ordering_availability
from app.security import get_password_hash
from app.tenant_payment_credentials import encrypt_payment_secret


def _bearer_headers(user: models.User) -> dict[str, str]:
    token = security.create_access_token(
        {
            "sub": user.email,
            "tenant_id": user.tenant_id,
            "provider_id": None,
            "token_version": user.token_version,
        },
        expires_delta=timedelta(minutes=30),
    )
    return {"Authorization": f"Bearer {token}"}


class TestScanakiMvp(PgClientTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tenant = models.Tenant(
            name="Scanaki Test Pub",
            ordering_mode="automatic",
            immediate_payment_required=True,
            require_kds_online=False,
            strict_fifo_kds=True,
            currency_code="GBP",
            timezone="Europe/London",
            stripe_publishable_key="pk_test_one_table",
            stripe_secret_key_encrypted=encrypt_payment_secret("sk_test_one_table"),
            stripe_webhook_secret_encrypted=encrypt_payment_secret("whsec_one_table"),
        )
        self.session.add(self.tenant)
        self.session.commit()
        self.session.refresh(self.tenant)

        self.owner = models.User(
            email="one-table-test@amvara.de",
            hashed_password=get_password_hash("test-password-strong"),
            full_name="Test Owner",
            tenant_id=self.tenant.id,
            role=models.UserRole.owner,
        )
        self.session.add(self.owner)
        floor = models.Floor(name="Main", tenant_id=self.tenant.id)
        self.session.add(floor)
        self.session.commit()
        self.session.refresh(self.owner)
        self.session.refresh(floor)

        self.table = models.Table(
            name="Table 12",
            tenant_id=self.tenant.id,
            floor_id=floor.id,
            is_active=False,
        )
        self.product = models.Product(
            name="Burger",
            price_cents=1295,
            tenant_id=self.tenant.id,
        )
        self.session.add(self.table)
        self.session.add(self.product)
        self.session.commit()
        self.session.refresh(self.table)
        self.session.refresh(self.product)

    def test_tax_list_preserves_explicit_configuration_only(self):
        headers = _bearer_headers(self.owner)
        with patch("app.seeds.seed_spanish_taxes.seed_spanish_taxes") as seed:
            for current in ("true", "false"):
                r = self.client.get("/taxes", params={"current_only":current}, headers=headers)
                self.assertEqual(r.status_code, 200, r.text)
                self.assertEqual(r.json(), [])
            seed.assert_not_called()
        self.session.refresh(self.tenant)
        self.assertIsNone(self.tenant.default_tax_id)
        tax = models.Tax(tenant_id=self.tenant.id, name="Fixture", rate_percent=5,
                         valid_from=datetime.now(timezone.utc).date() - timedelta(days=1))
        self.session.add(tax)
        self.session.commit()
        self.assertEqual([t["id"] for t in self.client.get("/taxes", headers=headers).json()], [tax.id])

    def test_seed_tables_uses_current_floor_and_table_defaults(self):
        from app.seeds.seed_demo_tables import _seed_tenant_tables
        demo = models.Tenant(name="Seed fixture", is_demo=True)
        self.session.add(demo)
        self.session.commit()
        _seed_tenant_tables(self.session, demo.id)
        _seed_tenant_tables(self.session, demo.id)
        floors = self.session.exec(select(models.Floor).where(models.Floor.tenant_id == demo.id)).all()
        self.assertEqual(len(floors), 1)
        self.assertTrue(floors[0].is_active)
        tables = self.session.exec(select(models.Table).where(models.Table.tenant_id == demo.id)).all()
        self.assertEqual(len(tables), 11)
        self.assertEqual(len({t.token for t in tables}), 11)
        self.assertTrue(all(t.floor_id == floors[0].id and t.assignment_version == 1 for t in tables))
        self.assertEqual([t.name for t in tables if t.is_active], ["Take Away"])

    def test_structured_allergens_and_sold_out_toggle(self) -> None:
        headers = _bearer_headers(self.owner)
        update = self.client.put(
            f"/products/{self.product.id}",
            headers=headers,
            json={
                "is_available": False,
                "allergens": ["milk", "eggs"],
                "dietary_tags": ["vegetarian"],
                "allergen_notes": "Prepared in a shared kitchen.",
                "description": "Freshly prepared burger",
            },
        )
        self.assertEqual(update.status_code, 200, update.text)
        self.assertFalse(update.json()["is_available"])
        self.assertEqual(update.json()["allergens"], ["eggs", "milk"])

        hidden_menu = self.client.get(f"/menu/{self.table.token}")
        self.assertEqual(hidden_menu.status_code, 200, hidden_menu.text)
        self.assertNotIn(self.product.id, [row["id"] for row in hidden_menu.json()["products"]])

        available = self.client.put(
            f"/products/{self.product.id}",
            headers=headers,
            json={"is_available": True},
        )
        self.assertEqual(available.status_code, 200, available.text)
        visible_menu = self.client.get(f"/menu/{self.table.token}")
        product = next(row for row in visible_menu.json()["products"] if row["id"] == self.product.id)
        self.assertEqual(product["allergens"], ["eggs", "milk"])
        self.assertEqual(product["dietary_tags"], ["vegetarian"])
        self.assertEqual(product["allergen_notes"], "Prepared in a shared kitchen.")

    def test_invalid_allergen_code_is_rejected(self) -> None:
        response = self.client.put(
            f"/products/{self.product.id}",
            headers=_bearer_headers(self.owner),
            json={"allergens": ["not-a-real-allergen"]},
        )
        self.assertEqual(response.status_code, 400, response.text)

    def _create_checkout(self, key: str = "checkout-test-0001") -> int:
        response = self.client.post(
            f"/menu/{self.table.token}/order",
            json={
                "items": [
                    {
                        "product_id": self.product.id,
                        "source": "product",
                        "quantity": 1,
                    }
                ],
                "session_id": "browser-session-1234",
                "customer_name": "Guest",
                "idempotency_key": key,
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["payment_required"])
        return int(response.json()["order_id"])

    def _start_payment(self, order_id: int) -> None:
        fake_intent = SimpleNamespace(
            id=f"pi_{order_id}", client_secret=f"pi_{order_id}_secret", status="requires_payment_method"
        )
        with patch("stripe.PaymentIntent.create", return_value=fake_intent) as create:
            response = self.client.post(
                f"/orders/{order_id}/create-payment-intent",
                params={
                    "table_token": self.table.token,
                    "session_id": "browser-session-1234",
                },
            )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["amount"], 1295)
        self.assertEqual(create.call_args.kwargs["currency"], "gbp")
        self.assertEqual(create.call_args.kwargs["idempotency_key"], f"one-table-order-{self.tenant.id}-{order_id}")

    def _webhook_event(self, event_type: str, order_id: int) -> dict:
        return {
            "id": f"evt_{event_type}_{order_id}",
            "type": event_type,
            "data": {
                "object": {
                    "id": f"pi_{order_id}",
                    "status": "succeeded" if event_type == "payment_intent.succeeded" else "requires_payment_method",
                    "amount": 1295,
                    "currency": "gbp",
                    "metadata": {
                        "order_id": str(order_id),
                        "tenant_id": str(self.tenant.id),
                        "table_id": str(self.table.id),
                    },
                }
            },
        }

    def _signed_webhook(self, event: dict) -> tuple[bytes, str]:
        payload = json.dumps(event, separators=(",", ":")).encode("utf-8")
        timestamp = int(time.time())
        signature = hmac.new(
            b"whsec_one_table",
            f"{timestamp}.".encode("ascii") + payload,
            hashlib.sha256,
        ).hexdigest()
        return payload, f"t={timestamp},v1={signature}"

    def test_automatic_paid_loyalty_is_scoped_and_earned_once(self):
        program = models.LoyaltyProgram(tenant_id=self.tenant.id, enabled=True,
            mode="stamps", earn_units_per_order=1, redemption_threshold=5)
        self.session.add(program)
        self.session.commit()
        join = self.client.post(f"/public/tenants/{self.tenant.id}/loyalty/join",
            json={"display_name":"Test member","phone":"+447700900123"})
        self.assertEqual(join.status_code, 200)
        token = join.json()["membership"]["member_token"]
        url = f"/menu/{self.table.token}"
        lookup = self.client.post(url+"/loyalty-card", json={"member_token":token})
        self.assertEqual(lookup.status_code, 200)
        self.assertEqual(lookup.json()["balance"], 0)
        self.assertNotIn("member_token",lookup.json())
        data = dict(items=[dict(product_id=self.product.id, source="product", quantity=1)],
                    session_id="browser-session-1234", idempotency_key="loyalty-test-0001",
                    location_confirmed=True, loyalty_token=token)
        self.assertEqual(self.client.post(url+"/order",json={**data,"loyalty_token":"x"*32}).status_code,404)
        created = self.client.post(url+"/order", json=data)
        self.assertEqual(created.status_code,200)
        oid = created.json()["order_id"]
        self.assertNotIn(token,created.text)
        self._start_payment(oid)
        payload, signature = self._signed_webhook(self._webhook_event("payment_intent.succeeded",oid))
        for _ in range(2):
            paid = self.client.post(f"/payments/stripe/webhook/{self.tenant.id}",content=payload,
                                    headers={"Stripe-Signature":signature})
            self.assertEqual(paid.status_code,200)
        self.assertEqual(self.client.post(url+"/loyalty-card",json={"member_token":token}).json()["balance"],1)
        program.enabled = False
        self.session.add(program)
        self.session.commit()
        self.assertEqual(self.client.post(url+"/loyalty-card",json={"member_token":token}).status_code,404)

    def test_scheduled_checkout_needs_both_payment_and_release_time(self):
        self.tenant.scheduled_ordering_enabled = True
        self.tenant.ordering_service_hours = {
            d: {"open": "00:00", "close": "23:59"}
            for d in "monday tuesday wednesday thursday friday saturday sunday".split()
        }
        self.session.add(self.tenant)
        self.session.commit()
        url = f"/menu/{self.table.token}"
        menu = self.client.get(url).json()
        slot = menu["scheduled_slots"][-1]
        data = dict(items=[dict(product_id=self.product.id, source="product", quantity=1)],
                    session_id="browser-session-1234", idempotency_key="scheduled-test-0001",
                    ordering_point_assignment_version=menu["ordering_point_assignment_version"],
                    location_confirmed=True, scheduled_for=slot)
        for change in (dict(location_confirmed=False), dict(ordering_point_assignment_version=9999),
                       dict(scheduled_for="2001-01-01T12:00:00Z"), dict(scheduled_for=slot[:19])):
            self.assertIn(self.client.post(url+"/order", json={**data, **change}).status_code, (400,409,422))
        response = self.client.post(url+"/order", json=data)
        self.assertEqual(response.status_code, 200, response.text)
        oid = response.json()["order_id"]
        self.assertEqual(oid, self.client.post(url+"/order", json=data).json()["order_id"])
        retry = self.client.post(url+"/order", json={**data, "scheduled_for": None})
        self.assertEqual(retry.json()["order_id"], oid)
        self.assertTrue(retry.json()["schedule_conflict"])
        self.assertEqual(datetime.fromisoformat(retry.json()["scheduled_for"]), datetime.fromisoformat(slot))
        self.assertEqual(self.client.post(url+"/order", json={**data, "session_id": "unrelated-session"}).status_code, 409)
        headers = _bearer_headers(self.owner)
        def feed():
            response = self.client.get("/orders", params={"kitchen_released_only": True}, headers=headers)
            self.assertEqual(response.status_code, 200)
            return [row["id"] for row in response.json()]
        self.assertNotIn(oid, feed())
        self._start_payment(oid)
        payload, signature = self._signed_webhook(self._webhook_event("payment_intent.succeeded", oid))
        paid = self.client.post(f"/payments/stripe/webhook/{self.tenant.id}", content=payload,
                                headers={"Stripe-Signature": signature})
        self.assertEqual(paid.status_code, 200, paid.text)
        self.assertNotIn(oid, feed())
        order = self.session.get(models.Order, oid)
        self.assertIsNotNone(order.paid_at)
        self.assertEqual(order.scheduled_for, datetime.fromisoformat(slot))
        self.assertEqual(self.client.put(f"/orders/{oid}/kitchen-status",
            json={"status":"preparing"}, headers=headers).status_code, 409)
        order.scheduled_for = datetime.now(timezone.utc) - timedelta(seconds=1)
        self.session.add(order)
        self.session.commit()
        self.assertIn(oid, feed())

    def test_new_checkout_combines_matching_lines_without_reloading_the_order(self):
        url = f"/menu/{self.table.token}/order"
        item = {"product_id": self.product.id, "source": "product", "quantity": 1}
        body = {"items": [item, {**item, "quantity": 2}, {**item, "notes": "No onions"}],
                "session_id": "independent-guest", "idempotency_key": "fast-order-retry",
                "customer_name": "Guest", "location_confirmed": True}
        reads = []

        def record(conn, cursor, statement, *args):
            if statement.lstrip().upper().startswith("SELECT"):
                reads.append(" ".join(statement.lower().split()))

        event.listen(self.connection, "before_cursor_execute", record)
        try:
            response = self.client.post(url, json=body)
        finally:
            event.remove(self.connection, "before_cursor_execute", record)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(any(" from orderitem " in q or ' from "order" where "order".id =' in q for q in reads))
        checkout = response.json()
        self.assertTrue(checkout["payment_required"])
        self.assertEqual(checkout["customer_name"], "Guest")
        retry = self.client.post(url, json=body)
        self.assertEqual(retry.json()["order_id"], checkout["order_id"])
        self.assertEqual(self.client.post(url, json={**body, "session_id": "other-browser"}).status_code, 409)
        lines = self.session.exec(select(models.OrderItem).where(
            models.OrderItem.order_id == checkout["order_id"])).all()
        self.assertEqual({line.notes: line.quantity for line in lines}, {None: 3, "No onions": 1})
        self.assertEqual(sum(line.price_cents * line.quantity for line in lines), 5180)

    def test_menu_batches_catalog_and_promotion_reads(self):
        provider = models.Provider(name="Sample supplier", tenant_id=self.tenant.id)
        self.session.add(provider)
        self.session.flush()
        for i in range(4):
            catalog = models.ProductCatalog(name=f"Tea {i}", normalized_name=f"tea {i}")
            self.session.add(catalog)
            self.session.flush()
            supplier = models.ProviderProduct(catalog_id=catalog.id, provider_id=provider.id,
                external_id=f"item{i}", name=catalog.name, image_filename=f"tea{i}.png")
            self.session.add(supplier)
            self.session.flush()
            self.session.add(models.TenantProduct(tenant_id=self.tenant.id, catalog_id=catalog.id,
                provider_product_id=supplier.id, name=catalog.name, price_cents=300+i))
        self.session.commit()
        reads = []

        def record(conn, cursor, statement, *args):
            reads.append(" ".join(statement.lower().split()))

        event.listen(self.connection, "before_cursor_execute", record)
        try:
            response = self.client.get(f"/menu/{self.table.token}")
        finally:
            event.remove(self.connection, "before_cursor_execute", record)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(len(response.json()["products"]), 5)
        for table in ("productcatalog", "providerproduct", "provider", "price_promotion"):
            self.assertEqual(sum(f" from {table} " in q for q in reads), 1, table)

    def test_automatic_checkout_is_retry_safe_and_hidden_until_paid(self) -> None:
        order_id = self._create_checkout()
        duplicate_id = self._create_checkout()
        self.assertEqual(duplicate_id, order_id)

        headers = _bearer_headers(self.owner)
        hidden = self.client.get(
            "/orders", params={"kitchen_released_only": True}, headers=headers
        )
        self.assertEqual(hidden.status_code, 200, hidden.text)
        self.assertNotIn(order_id, [row["id"] for row in hidden.json()])

        self._start_payment(order_id)
        item = self.session.exec(
            select(models.OrderItem).where(models.OrderItem.order_id == order_id)
        ).first()
        assert item is not None
        locked = self.client.put(
            f"/menu/{self.table.token}/order/{order_id}/items/{item.id}",
            params={"session_id": "browser-session-1234"},
            json={"quantity": 2},
        )
        self.assertEqual(locked.status_code, 409, locked.text)

        event = self._webhook_event("payment_intent.succeeded", order_id)
        payload, signature = self._signed_webhook(event)
        with patch("app.main.publish_order_update") as publish:
            first = self.client.post(
                f"/payments/stripe/webhook/{self.tenant.id}",
                content=payload,
                headers={"Stripe-Signature": signature},
            )
            second = self.client.post(
                f"/payments/stripe/webhook/{self.tenant.id}",
                content=payload,
                headers={"Stripe-Signature": signature},
            )
        self.assertEqual(first.status_code, 200, first.text)
        self.assertTrue(first.json()["kitchen_released"])
        self.assertEqual(second.status_code, 200, second.text)
        self.assertFalse(second.json()["kitchen_released"])
        self.assertEqual(
            len([call for call in publish.call_args_list if call.args[1]["type"] == "new_order"]),
            1,
        )

        self.session.expire_all()
        order = self.session.get(models.Order, order_id)
        assert order is not None
        self.assertEqual(order.payment_state, "succeeded")
        self.assertIsNotNone(order.paid_at)
        self.assertIsNotNone(order.kitchen_released_at)

        visible = self.client.get(
            "/orders", params={"kitchen_released_only": True}, headers=headers
        )
        self.assertEqual(visible.status_code, 200, visible.text)
        self.assertIn(order_id, [row["id"] for row in visible.json()])

    def test_failed_and_cancelled_payments_never_reach_kitchen(self) -> None:
        cases = (
            ("payment_intent.payment_failed", "checkout-test-failed", "failed"),
            ("payment_intent.canceled", "checkout-test-cancelled", "cancelled"),
        )
        for event_type, idempotency_key, expected_state in cases:
            with self.subTest(event_type=event_type):
                order_id = self._create_checkout(idempotency_key)
                self._start_payment(order_id)
                event = self._webhook_event(event_type, order_id)
                with patch("stripe.Webhook.construct_event", return_value=event):
                    response = self.client.post(
                        f"/payments/stripe/webhook/{self.tenant.id}",
                        content=b"signed payload",
                        headers={"Stripe-Signature": "t=1,v1=test"},
                    )
                self.assertEqual(response.status_code, 200, response.text)
                self.session.expire_all()
                order = self.session.get(models.Order, order_id)
                assert order is not None
                self.assertEqual(order.payment_state, expected_state)
                self.assertIsNone(order.kitchen_released_at)

    def test_kitchen_heartbeat_automatically_gates_checkout(self) -> None:
        self.tenant.require_kds_online = True
        self.session.add(self.tenant)
        self.session.commit()
        blocked = ordering_availability(self.session, self.tenant)
        self.assertFalse(blocked["allowed"])
        self.assertEqual(blocked["code"], "KDS_OFFLINE")

        response = self.client.post(
            "/tenant/kitchen-devices/heartbeat",
            headers=_bearer_headers(self.owner),
            json={
                "device_key": "kitchen-tablet-00000001",
                "name": "Kitchen tablet",
                "display_route": "kitchen",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.session.expire_all()
        available = ordering_availability(self.session, self.tenant)
        self.assertTrue(available["allowed"])
        self.assertTrue(available["kds_online"])

    def test_priority_kitchen_pulse_uses_redis_without_device_db_write(self) -> None:
        headers = _bearer_headers(self.owner)
        with patch("app.onetable_ordering.record_kds_pulse", return_value=True) as record:
            response = self.client.post(
                "/tenant/kitchen-devices/pulse",
                headers=headers,
                json={
                    "device_key": "priority-pulse-device-0001",
                    "name": "Priority pulse",
                    "display_route": "kitchen",
                },
            )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["online"])
        record.assert_called_once()
        row = self.session.exec(
            select(models.KitchenDevice).where(
                models.KitchenDevice.device_key == "priority-pulse-device-0001"
            )
        ).first()
        self.assertIsNone(row)

    def test_recent_priority_pulse_satisfies_kds_gate(self) -> None:
        self.tenant.require_kds_online = True
        self.session.add(self.tenant)
        self.session.commit()
        with patch(
            "app.onetable_ordering.latest_kds_pulse_at",
            return_value=datetime.now(timezone.utc),
        ):
            available = ordering_availability(self.session, self.tenant)
        self.assertTrue(available["allowed"])
        self.assertTrue(available["kds_online"])

    def test_kitchen_heartbeat_diagnostics_survive_recovery(self) -> None:
        headers = _bearer_headers(self.owner)
        device_key = "kitchen-diagnostic-000001"
        recorded = self.client.post(
            "/tenant/kitchen-devices/diagnostics",
            headers=headers,
            json={
                "device_key": device_key,
                "events": [
                    {
                        "source": "web",
                        "outcome": "failure",
                        "occurred_at": datetime.now(timezone.utc).isoformat(),
                        "status_code": 504,
                        "duration_ms": 30000,
                        "consecutive_failures": 1,
                        "network_type": "wifi",
                        "network_validated": True,
                        "detail": "Gateway timeout while the order status pool was saturated.",
                    },
                    {
                        "source": "web",
                        "outcome": "recovered",
                        "occurred_at": datetime.now(timezone.utc).isoformat(),
                        "status_code": 200,
                        "duration_ms": 45,
                        "consecutive_failures": 1,
                        "network_type": "wifi",
                        "network_validated": True,
                        "detail": "Heartbeat recovered.",
                    },
                ],
            },
        )
        self.assertEqual(recorded.status_code, 200, recorded.text)
        self.assertEqual(recorded.json()["count"], 2)

        diagnostics = self.client.get(
            "/tenant/kitchen-devices/diagnostics",
            headers=headers,
        )
        self.assertEqual(diagnostics.status_code, 200, diagnostics.text)
        rows = [row for row in diagnostics.json() if row["device_key"] == device_key]
        self.assertEqual(len(rows), 2)
        self.assertEqual({row["outcome"] for row in rows}, {"failure", "recovered"})

    def test_server_records_a_late_heartbeat_gap(self) -> None:
        headers = _bearer_headers(self.owner)
        device_key = "kitchen-gap-test-000001"
        first = self.client.post(
            "/tenant/kitchen-devices/heartbeat",
            headers=headers,
            json={"device_key": device_key, "name": "Gap test", "display_route": "kitchen"},
        )
        self.assertEqual(first.status_code, 200, first.text)
        device = self.session.exec(
            select(models.KitchenDevice).where(models.KitchenDevice.device_key == device_key)
        ).one()
        device.last_seen_at = datetime.now(timezone.utc) - timedelta(seconds=150)
        self.session.add(device)
        self.session.commit()

        recovered = self.client.post(
            "/tenant/kitchen-devices/heartbeat",
            headers=headers,
            json={"device_key": device_key, "name": "Gap test", "display_route": "kitchen"},
        )
        self.assertEqual(recovered.status_code, 200, recovered.text)
        self.assertGreaterEqual(recovered.json()["server_gap_seconds"], 149)
        row = self.session.exec(
            select(models.KitchenHeartbeatDiagnostic).where(
                models.KitchenHeartbeatDiagnostic.device_key == device_key,
                models.KitchenHeartbeatDiagnostic.outcome == "heartbeat_gap",
            )
        ).one()
        self.assertIn("gap between successful heartbeats", row.detail or "")

    def test_pause_and_service_hours_are_enforced(self) -> None:
        self.tenant.ordering_paused = True
        self.tenant.ordering_pause_reason = "Kitchen is catching up."
        self.session.add(self.tenant)
        self.session.commit()
        paused = ordering_availability(self.session, self.tenant)
        self.assertEqual(paused["code"], "PAUSED")

        self.tenant.ordering_paused = False
        self.tenant.ordering_service_hours = {
            "monday": {"open": "11:00", "close": "12:00"}
        }
        self.session.add(self.tenant)
        self.session.commit()
        closed = ordering_availability(
            self.session,
            self.tenant,
            now=datetime(2026, 8, 24, 13, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(closed["code"], "OUTSIDE_SERVICE_HOURS")

    def test_table_qr_nfc_and_plaque_lifecycle(self) -> None:
        headers = _bearer_headers(self.owner)
        with patch(
            "app.main.settings.public_app_base_url",
            "https://orders.one-table.test",
        ):
            tables = self.client.get("/tables", headers=headers)
            self.assertEqual(tables.status_code, 200, tables.text)
            row = next(item for item in tables.json() if item["id"] == self.table.id)
            self.assertEqual(row["menu_url"], row["nfc_payload"])
            self.assertTrue(row["menu_url"].endswith(f"/menu/{self.table.token}"))

            renamed = self.client.put(
                f"/tables/{self.table.id}",
                headers=headers,
                json={"name": "Renamed Table 12"},
            )
            self.assertEqual(renamed.status_code, 200, renamed.text)
            self.assertEqual(renamed.json()["token"], self.table.token)

            pdf = self.client.get("/tables/plaque-contact-sheet.pdf", headers=headers)
            self.assertEqual(pdf.status_code, 200, pdf.text)
            self.assertEqual(pdf.headers["content-type"], "application/pdf")
            self.assertTrue(pdf.content.startswith(b"%PDF"))

            old_token = self.table.token
            rotated = self.client.post(f"/tables/{self.table.id}/rotate-token", headers=headers)
            self.assertEqual(rotated.status_code, 200, rotated.text)
            self.assertNotEqual(rotated.json()["token"], old_token)
            self.assertEqual(rotated.json()["plaque_status"], "needs_reprint")
            self.assertEqual(rotated.json()["menu_url"], rotated.json()["nfc_payload"])
            revoked = self.client.get(f"/menu/{old_token}")
            self.assertEqual(revoked.status_code, 404, revoked.text)

            other_tenant = models.Tenant(name="Other Scanaki Tenant")
            self.session.add(other_tenant)
            self.session.commit()
            self.session.refresh(other_tenant)
            other_table = models.Table(name="Private Table", tenant_id=other_tenant.id)
            self.session.add(other_table)
            self.session.commit()
            self.session.refresh(other_table)
            isolated = self.client.post(
                f"/tables/{other_table.id}/rotate-token",
                headers=headers,
            )
            self.assertEqual(isolated.status_code, 404, isolated.text)
