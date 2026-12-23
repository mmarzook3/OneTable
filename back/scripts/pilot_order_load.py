"""Run only in the disposable, network-isolated pilot PostgreSQL environment."""
import asyncio
import logging
from collections import Counter
import os
import time
from uuid import uuid4

import httpx
from sqlmodel import Session, select

if (os.getenv('SCANAKI_ISOLATED_TEST_DB') != '1' or os.getenv('DB_HOST') != '127.0.0.1'
        or os.getenv('DB_NAME') != 'scanaki_phase3_test'):
    raise SystemExit('Requires the isolated test database')

from app import models as m
from app.db import engine
from app.main import app
from app.settings import settings


async def main():
    logging.disable(logging.INFO)
    assert engine.url.database == 'scanaki_phase3_test' and engine.url.host == '127.0.0.1'
    assert settings.rate_limit_enabled and settings.rate_limit_public_menu_per_minute == 30
    with Session(engine) as s:
        assert not s.exec(select(m.Tenant)).first()
        t = m.Tenant(name='Load test', ordering_mode='automatic', require_kds_online=False,
                     ordering_paused=False, immediate_payment_required=True, saas_plan_code='pro')
        s.add(t)
        s.commit()
        loc = s.exec(select(m.TenantLocation).where(m.TenantLocation.tenant_id == t.id)).one()
        p = m.Product(tenant_id=t.id, name='Test', price_cents=500, is_available=True)
        tables = [m.Table(tenant_id=t.id, location_id=loc.id, name=f'Table {i}',
                          is_active=True, is_ordering_enabled=True) for i in range(38)]
        s.add_all([p, *tables])
        s.commit()
        tokens = [table.token for table in tables]
        pid = p.id
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost') as client:
        async def submit(i):
            start = time.monotonic()
            response = await client.post('/menu/' + tokens[i % 38] + '/order', json={
                'session_id': str(uuid4()), 'idempotency_key': str(uuid4()),
                'location_confirmed': True, 'ordering_point_assignment_version': 1,
                'items': [{'product_id': pid, 'source': 'product', 'quantity': 1}],
            })
            return response.status_code, round((time.monotonic()-start)*1000)
        rows = await asyncio.wait_for(asyncio.gather(*(submit(i) for i in range(100))), 90)
    with Session(engine) as s:
        orders = s.exec(select(m.Order)).all()
        items = s.exec(select(m.OrderItem)).all()
        print('100 submissions, statuses', dict(Counter(r[0] for r in rows)),
              'p95 ms', sorted(r[1] for r in rows)[94], 'orders', len(orders), 'lines', len(items))
        assert len(orders) == len(items) == len({o.session_id for o in orders}) == 100
        assert all(o.requires_prepayment and not o.kitchen_released_at for o in orders)
        assert all(r[0] == 200 for r in rows)


asyncio.run(main())
