"""Conditional QR table offers, without a database or HTTP server."""

from datetime import datetime, timezone
from unittest import TestCase
from unittest.mock import Mock

from fastapi import HTTPException
from sqlmodel import Session

from app import models, promo_service as service


class TestPromoConditions(TestCase):
    def setUp(self):
        self.session = Mock(spec=Session)
        self.session.get.return_value = None
        self.offers = []
        self.session.exec.return_value.all.return_value = self.offers

    def offer(self, percent=20, **fields):
        promo = models.PricePromotion(
            id=len(self.offers) + 1, tenant_id=1, name="Lunch special",
            category="Pizza", percent_off=percent, **fields,
        )
        self.offers.append(promo)
        return promo

    def checkout(self, *categories, code=None):
        return service.checkout_promos(
            self.session, tenant_id=1, categories=set(categories), code=code
        )

    def test_combo_only_discount_target_lines_at_checkout(self):
        ordinary = self.offer(10)
        combo = self.offer(requires_category="Drinks")
        self.offer(30, code="SAVE")
        for channel in (None, "table", "marketplace", "satisfecho_delivery"):
            self.assertEqual(
                service.eligible_promos(self.session, tenant_id=1, channel=channel), [ordinary]
            )
        self.assertEqual(self.checkout("Pizza"), [ordinary])
        offers = self.checkout(" PIZZA ", "drinks")
        self.assertEqual(offers, [ordinary, combo])
        for channel, category, expected in (
            ("table", "Pizza", 800), ("table", "Drinks", 1000),
            ("marketplace", "Pizza", 900), ("satisfecho_delivery", "Pizza", 900),
        ):
            line = service.resolve_line_price(
                self.session, tenant_id=1, list_price_cents=1000, product_category=category,
                channel=channel, eligible=offers,
            )
            self.assertEqual(line["price_cents"], expected)

    def test_code_without_combo(self):
        promo = self.offer(code="SAVE")
        self.assertEqual(self.checkout("Pizza"), [])
        self.assertEqual(self.checkout("Pizza", code="SAVE"), [promo])

    def test_code_must_win_a_basket_line(self):
        self.offer(20)
        self.offer(15, code="LESS")
        self.offer(20, code="TIE")
        self.offer(code="OLD", ends_at=datetime(2000, 1, 1, tzinfo=timezone.utc))
        self.offer(50, code="OTHER", channels=["marketplace"])
        combo = self.offer(30, code="SAVE", requires_category="Drinks")
        for code in ("", "BAD!", "UNKNOWN", "OLD", "OTHER", "LESS", "TIE", "SAVE"):
            with self.subTest(code=code), self.assertRaises(HTTPException) as error:
                self.checkout("Pizza", code=code)
            self.assertEqual(error.exception.status_code, 422)
        with self.assertRaises(HTTPException) as error:
            self.checkout("Drinks", code="SAVE")
        self.assertEqual(error.exception.status_code, 422)
        offers = self.checkout("Pizza", "Drinks", code=" save ")
        self.assertIs(service.pick_best_percent_promo(offers, product_category="Pizza"), combo)

    def test_public_fields_and_staff_patch(self):
        promo = self.offer()
        body = models.PricePromotionCreate(
            name="Lunch special", category="Pizza", percent_off=20,
            code="SAVE_2-X", requires_category=" Drinks ", show_banner=True,
        )
        service.validate_and_apply_body(promo, body, creating=True)
        self.offer(show_banner=False)
        self.offer(show_banner=True, channels=["marketplace"])
        self.offer(show_banner=True, ends_at=datetime(2000, 1, 1, tzinfo=timezone.utc))
        self.assertEqual(service.public_banners(self.session, 1), [{
            "name": "Lunch special", "category": "Pizza", "requires_category": "Drinks",
            "percent_off": 20, "code_required": True,
        }])
        self.assertNotIn("SAVE_2-X", str(service.promo_snapshot(promo)))
        service.validate_and_apply_body(
            promo, models.PricePromotionUpdate(percent_off=25), creating=False
        )
        staff = service.promo_to_dict(promo)
        self.assertEqual(staff["code"], "SAVE_2-X")
        self.assertEqual(staff["requires_category"], "Drinks")
        self.assertTrue(staff["show_banner"])
        service.validate_and_apply_body(
            promo, models.PricePromotionUpdate(code=None, requires_category=None, show_banner=False),
            creating=False,
        )
        self.assertIsNone(promo.code)
        self.assertIsNone(promo.requires_category)
        self.assertEqual(service.public_banners(self.session, 1), [])

    def test_staff_validation_checks_merged_fields(self):
        for changes in (
            {"category": " drinks "}, {"requires_category": "PIZZA"},
            {"channels": ["table", "marketplace"]}, {"code": "BAD CODE"},
            {"code": "X" * 33}, {"requires_category": "X" * 121},
        ):
            promo = self.offer(requires_category="Drinks")
            # Exercise service validation independently of request schema limits.
            body = models.PricePromotionUpdate.model_construct(**changes)
            with self.subTest(changes=changes), self.assertRaises(HTTPException) as error:
                service.validate_and_apply_body(promo, body, creating=False)
            self.assertEqual(error.exception.status_code, 400)
