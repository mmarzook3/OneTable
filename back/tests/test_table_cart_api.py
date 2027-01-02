"""API: shared table draft cart for activated dine-in tables (#349)."""
from __future__ import annotations

import unittest
from unittest.mock import patch

from fastapi import HTTPException
from sqlmodel import select

from pg_client_mixin import PgClientTestCase

from app import models
from app.delivery_order_service import _resolve_product_lines
from app.main import _validate_product_question_options


class FakeRedis:
    def __init__(self):
        self.store: dict[str, str] = {}

    def get(self, key):
        return self.store.get(key)

    def setex(self, key, _ttl, value):
        self.store[key] = value

    def delete(self, key):
        self.store.pop(key, None)

    def publish(self, *_args, **_kwargs):
        return 0

    def ping(self):
        return True

    def ttl(self, key):
        return -2


class TestTableCartApi(PgClientTestCase):
    def setUp(self):
        super().setUp()
        self.fake_redis = FakeRedis()
        self.tenant = models.Tenant(name="Cart Tenant")
        self.session.add(self.tenant)
        self.session.commit()
        self.session.refresh(self.tenant)

        self.floor = models.Floor(name="Main", tenant_id=self.tenant.id)
        self.session.add(self.floor)
        self.session.commit()
        self.session.refresh(self.floor)

        self.table = models.Table(
            name="T01",
            tenant_id=self.tenant.id,
            floor_id=self.floor.id,
            is_active=True,
            order_pin="4829",
        )
        self.session.add(self.table)
        self.session.commit()
        self.session.refresh(self.table)

        self.take_away = models.Table(
            name="Take Away",
            tenant_id=self.tenant.id,
            floor_id=self.floor.id,
            is_active=True,
            order_pin=None,
        )
        self.session.add(self.take_away)
        self.session.commit()
        self.session.refresh(self.take_away)

        self.product = models.Product(
            name="Shared Dish",
            price_cents=750,
            tenant_id=self.tenant.id,
        )
        self.session.add(self.product)
        self.session.commit()
        self.session.refresh(self.product)

        self._redis_patch = patch("app.main.get_redis", return_value=self.fake_redis)
        self._redis_patch.start()

    def tearDown(self):
        self._redis_patch.stop()
        super().tearDown()

    def _extras(self):
        self.product.category = "Food"
        question = models.ProductQuestion(
            tenant_id=self.tenant.id, product_id=self.product.id, label="Extras",
            type=models.ProductQuestionType.choice,
            options={"choices": ["B", "A", "C"], "multi": True,
                     "prices_cents": [125, 25, 0], "min_choices": 1, "max_choices": 2},
        )
        self.session.add(question)
        self.session.add(models.PricePromotion(
            tenant_id=self.tenant.id, name="Food offer", category="Food", percent_off=20,
        ))
        self.session.commit()
        return str(question.id)

    def test_draft_and_order_merge_charge_extras_after_base_discount(self):
        key = self._extras()
        sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        line = {"product_id": self.product.id, "source": "product", "quantity": 1,
                "customization_answers": {key: ["B", "A"]}}
        url = f"/menu/{self.table.token}"
        with patch("app.main.location_svc.effective_line_price", return_value=1000):
            draft = self.client.post(url + "/cart/items", json={**line, "session_id": sid})
            self.assertEqual(draft.status_code, 200, draft.text)
            item = draft.json()["items"][0]
            self.assertEqual(item["price_cents"], 950)
            self.assertEqual(item["customization_answers"], {key: ["A", "B"]})
            other = {**line, "customization_answers": {key: ["A", "B"]}}
            response = self.client.post(url + "/order", json={
                "session_id": sid, "pin": "4829", "items": [line, other],
            })
        self.assertEqual(response.status_code, 200, response.text)
        saved = self.session.exec(select(models.OrderItem).where(
            models.OrderItem.order_id == response.json()["order_id"]
        )).one()
        self.assertEqual((saved.quantity, saved.price_cents, saved.list_price_cents,
                          saved.discount_cents), (2, 950, 1150, 200))

    def test_draft_rejects_invalid_answers_and_forged_price(self):
        key = self._extras()
        line = {"product_id": self.product.id, "source": "product", "session_id": "aaaaaaaa"}
        url = f"/menu/{self.table.token}/cart/items"
        for value in ([], ["A", "A"], ["A", "B", "C"], ["unknown"], [{"price_cents": 0}]):
            response = self.client.post(url, json={**line, "customization_answers": {key: value}})
            self.assertEqual(response.status_code, 422, response.text)
        valid = {**line, "customization_answers": {key: ["B"]}}
        self.assertEqual(self.client.post(url, json={**valid, "price_cents": 0}).status_code, 422)
        self.assertFalse(self.fake_redis.store)

    def test_delivery_plain_and_customized_lines(self):
        row = {"product_id": self.product.id, "quantity": 2}
        plain, error = _resolve_product_lines(self.session, tenant_id=self.tenant.id, lines=[row])
        self.assertIsNone(error)
        self.assertEqual(plain[0].extras, 0)
        key = self._extras()
        row.update(source="product", customization_answers={key: ["B"]})
        lines, error = _resolve_product_lines(self.session, tenant_id=self.tenant.id, lines=[row])
        self.assertIsNone(error)
        self.assertEqual((lines[0].quantity, lines[0].extras, lines[0].summary), (2, 125, "Extras: B"))

    def test_image_must_belong_to_tenant_and_exist(self):
        self.product.image_filename = "dish.jpg"
        self.session.commit()
        opts = {"choices": ["A", "B"], "image_filenames": ["dish.jpg", ""]}
        with patch("app.main.UPLOADS_DIR") as root:
            image = (root / str(self.tenant.id) / "products" / "dish.jpg")
            image.is_file.return_value = True
            validate = _validate_product_question_options
            kind = models.ProductQuestionType.choice
            self.assertEqual(validate(kind, opts, self.session, self.tenant.id)["image_filenames"],
                             ["dish.jpg", ""])
            with self.assertRaises(HTTPException):
                validate(kind, opts, self.session, -1)
            image.is_file.return_value = False
            with self.assertRaises(HTTPException):
                validate(kind, opts, self.session, self.tenant.id)

    def test_menu_flags_shared_cart(self):
        r = self.client.get(f"/menu/{self.table.token}")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json().get("table_shared_cart"))

        r2 = self.client.get(f"/menu/{self.take_away.token}")
        self.assertEqual(r2.status_code, 200)
        self.assertFalse(r2.json().get("table_shared_cart"))

    def test_two_sessions_see_same_cart(self):
        body_a = {
            "session_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "customer_name": "Alice",
            "product_id": self.product.id,
            "quantity": 1,
            "source": "product",
        }
        r = self.client.post(f"/menu/{self.table.token}/cart/items", json=body_a)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["shared"])
        self.assertEqual(len(r.json()["items"]), 1)

        body_b = {
            "session_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "customer_name": "Bob",
            "product_id": self.product.id,
            "quantity": 2,
            "source": "product",
        }
        r2 = self.client.post(f"/menu/{self.table.token}/cart/items", json=body_b)
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertEqual(len(r2.json()["items"]), 2)

        got = self.client.get(f"/menu/{self.table.token}/cart")
        self.assertEqual(got.status_code, 200)
        names = {i["customer_name"] for i in got.json()["items"]}
        self.assertEqual(names, {"Alice", "Bob"})

    def test_take_away_local_only(self):
        got = self.client.get(f"/menu/{self.take_away.token}/cart")
        self.assertEqual(got.status_code, 200)
        self.assertFalse(got.json()["shared"])

        r = self.client.post(
            f"/menu/{self.take_away.token}/cart/items",
            json={
                "session_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                "product_id": self.product.id,
                "quantity": 1,
                "source": "product",
            },
        )
        self.assertEqual(r.status_code, 400)
