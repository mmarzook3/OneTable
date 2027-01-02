"""Regression: POST /menu/{token}/order returns created vs updated correctly."""
import unittest

from pg_client_mixin import PgClientTestCase

from app import models


class TestPublicMenuOrderResponse(PgClientTestCase):
    def setUp(self):
        super().setUp()
        self.tenant = models.Tenant(name="Menu Response Tenant")
        self.session.add(self.tenant)
        self.session.commit()
        self.session.refresh(self.tenant)

        self.floor = models.Floor(name="Main", tenant_id=self.tenant.id)
        self.session.add(self.floor)
        self.session.commit()

        self.table = models.Table(
            name="Take Away",
            tenant_id=self.tenant.id,
            floor_id=self.floor.id,
            is_active=True,
            order_pin="1234",
        )
        self.session.add(self.table)
        self.session.commit()
        self.session.refresh(self.table)

        self.product = models.Product(
            name="Test Dish",
            price_cents=500,
            tenant_id=self.tenant.id,
        )
        self.session.add(self.product)
        self.session.commit()
        self.session.refresh(self.product)

    def test_serving_calories_optional_and_zero_distinct(self):
        from pydantic import ValidationError
        for kcal in (None, 0, 220, None):
            self.product.calories_kcal = kcal
            self.session.add(self.product)
            self.session.commit()
            response = self.client.get(f"/menu/{self.table.token}")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["products"][0]["calories_kcal"], kcal)
        for invalid in (-1, 0.5, 100001):
            with self.assertRaises(ValidationError):
                models.ProductUpdate(calories_kcal=invalid)
        self.assertNotIn("calories_kcal", models.ProductUpdate().model_fields_set)
        self.assertIn("calories_kcal", models.ProductUpdate(calories_kcal=None).model_fields_set)

    def test_popular_requires_five_distinct_paid_non_refunded_orders(self):
        from datetime import datetime, timezone
        def popular():
            menu = self.client.get(f"/menu/{self.table.token}").json()
            return any(p.get("popular") for p in menu["products"])
        for i in range(6):
            order = models.Order(tenant_id=self.tenant.id, table_id=self.table.id,
                location_id=self.table.location_id, paid_at=datetime.now(timezone.utc),
                refunded_amount_cents=500 if i == 0 else 0, status=models.OrderStatus.paid)
            self.session.add(order)
            self.session.flush()
            self.session.add(models.OrderItem(order_id=order.id, product_id=self.product.id,
                product_name=self.product.name, quantity=10, price_cents=500))
            self.session.commit()
            if i == 4:
                self.assertFalse(popular())
        self.assertTrue(popular())

    def test_first_order_created_second_updated_same_order_id(self):
        payload = {
            "items": [{"product_id": self.product.id, "quantity": 1}],
        }
        r1 = self.client.post(f"/menu/{self.table.token}/order", json=payload)
        self.assertEqual(r1.status_code, 200, r1.text)
        b1 = r1.json()
        self.assertEqual(b1["status"], "created")
        order_id = b1["order_id"]

        r2 = self.client.post(
            f"/menu/{self.table.token}/order",
            json={"items": [{"product_id": self.product.id, "quantity": 1}]},
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        b2 = r2.json()
        self.assertEqual(b2["status"], "updated")
        self.assertEqual(b2["order_id"], order_id)


if __name__ == "__main__":
    unittest.main()
