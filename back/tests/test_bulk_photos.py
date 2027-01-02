from inspect import unwrap
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
import asyncio

from fastapi import HTTPException, UploadFile
from PIL import Image
from starlette.datastructures import Headers

from pg_client_mixin import PgClientTestCase
from app import main, models


class TestPhotos(PgClientTestCase):
    def test_upload_validation_isolation_and_protected_retry(self):
        tenant = models.Tenant(name="Photo fixture")
        self.session.add(tenant)
        self.session.flush()
        item = models.Product(tenant_id=tenant.id, name="Tea", price_cents=250)
        self.session.add(item)
        self.session.flush()
        png = BytesIO()
        Image.new("RGB", (20, 20)).save(png, format="PNG")

        def upload(tid, data):
            photo = UploadFile(BytesIO(data), filename="tea.jpg", headers=Headers({"content-type":"image/jpeg"}))
            return asyncio.run(unwrap(main.upload_product_image)(
                None, item.id, photo, SimpleNamespace(tenant_id=tid), self.session, only_missing=True
            ))

        with TemporaryDirectory() as folder, patch.object(main, "UPLOADS_DIR", Path(folder)):
            for tid, data, expected in [(tenant.id + 1, png.getvalue(), 404), (tenant.id, b"invalid", 400)]:
                with self.assertRaises(HTTPException) as ctx:
                    upload(tid, data)
                self.assertEqual(ctx.exception.status_code, expected)
            self.assertEqual(upload(tenant.id, png.getvalue()).status_code, 200)
            self.assertTrue(item.image_filename.endswith(".png"))
            with self.assertRaises(HTTPException) as ctx:
                upload(tenant.id, png.getvalue())
            self.assertEqual(ctx.exception.status_code, 409)
            self.assertEqual(len(list(Path(folder).rglob("*.png"))), 1)
