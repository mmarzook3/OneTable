"""Exercise the pilot HTTP path, including retries, in a disposable network.

Use an empty scanaki_phase3_test schema in a --network none PostgreSQL container.
Share its network namespace with an isolated Redis, a one-CPU backend running
uvicorn app.main:app on 127.0.0.1:19091 and a separate one-CPU load driver.
Set SCANAKI_ISOLATED_TEST_DB=1, DB_HOST=127.0.0.1, DB_NAME=scanaki_phase3_test
and use only synthetic credentials. Discard the containers after each run.
Keep production rate limits on. Never publish the test database or API ports.
"""
import asyncio
from contextlib import AsyncExitStack
import os
from time import perf_counter
from uuid import uuid4

import httpx
from sqlmodel import Session, select

if (not __debug__ or os.getenv("SCANAKI_ISOLATED_TEST_DB") != "1" or os.getenv("DB_HOST") != "127.0.0.1"
        or os.getenv("DB_NAME") != "scanaki_phase3_test"):
    raise SystemExit("Requires disposable pilot database")

from app.db import engine
from app import models as m


def seed():
    assert engine.url.host == "127.0.0.1" and engine.url.database == "scanaki_phase3_test"
    with Session(engine) as session:
        assert session.exec(select(m.Tenant)).first() is None
        tenant = m.Tenant(name="Acceptance", ordering_mode="automatic", require_kds_online=False,
                          ordering_paused=False, immediate_payment_required=True,
                          saas_plan_code="pro", currency_code="GBP")
        session.add(tenant)
        session.commit()
        location = session.exec(select(m.TenantLocation).where(m.TenantLocation.tenant_id == tenant.id)).one()
        products = [m.Product(tenant_id=tenant.id, name=f"Item {i}", category=f"Group {i % 12}",
                              price_cents=500 + i) for i in range(128)]
        tables = [m.Table(tenant_id=tenant.id, location_id=location.id, name=f"Table {i}",
                          is_active=True, is_ordering_enabled=True) for i in range(38)]
        session.add_all(products + tables)
        session.flush()
        urls = ["/menu/" + table.token for table in tables]
        ids = [p.id for p in products]
        session.commit()
        return urls, ids


async def main():
    urls, ids = seed()
    timings = {k: [] for k in ("menu", "order", "retry", "tracking")}
    async with AsyncExitStack() as stack:
        # A shared HTTPX pool queues unrelated customers before their requests reach the API.
        clients = [await stack.enter_async_context(httpx.AsyncClient(
            base_url="http://127.0.0.1:19091", timeout=25, trust_env=False,
            limits=httpx.Limits(max_connections=1, max_keepalive_connections=1),
        )) for _ in range(100)]

        async def guest(i):
            async def call(label, path, **kwargs):
                start = perf_counter()
                res = await clients[i].request("POST" if "json" in kwargs else "GET", path, **kwargs)
                timings[label].append(round((perf_counter() - start) * 1000))
                assert res.status_code == 200, (label, res.status_code)
                return res.json()

            sid = str(uuid4())
            path = urls[i % len(urls)]
            menu = await call("menu", path)
            assert len(menu["products"]) == 128 and menu["ordering_availability"]["allowed"]
            body = {"session_id": sid, "idempotency_key": str(uuid4()), "location_confirmed": True,
                    "ordering_point_assignment_version": menu["ordering_point_assignment_version"],
                    "items": [{"product_id": ids[i], "source": "product", "quantity": 1}]}
            order = await call("order", path + "/order", json=body)
            assert order["payment_required"]
            retry = await call("retry", path + "/order", json=body)
            assert retry["order_id"] == order["order_id"]
            tracked = await call("tracking", path + "/order", params={"session_id": sid})
            assert [row["id"] for row in tracked["orders"]] == [order["order_id"]]
            assert tracked["orders"][0]["items"][0]["price_cents"] == 500 + i
            return order["order_id"]

        results = await asyncio.wait_for(asyncio.gather(
            *(guest(i) for i in range(100)), return_exceptions=True), 120)
        for name, values in timings.items():
            values.sort()
            if values:
                print(name, "count", len(values), "p95 ms", values[(len(values)*95+99)//100-1],
                      "max ms", values[-1])
        errors = [type(r).__name__ for r in results if isinstance(r, BaseException)]
        assert not errors, (len(errors), set(errors))
        assert len(set(results)) == 100
    with Session(engine) as session:
        orders = session.exec(select(m.Order)).all()
        assert len(orders) == len(session.exec(select(m.OrderItem)).all()) == 100
        assert len({order.session_id for order in orders}) == 100
        assert {order.id for order in orders} == set(results)
        assert len({order.table_id for order in orders}) == 38
        assert all(order.requires_prepayment and not order.kitchen_released_at for order in orders)
    print("PASS 400 requests, 100 unique unpaid orders, zero kitchen releases")


if __name__ == "__main__":
    asyncio.run(main())
