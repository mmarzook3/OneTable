"""
Seed demo floor and tables T01–T10 for every tenant (including partial sets).
Idempotent: creates missing T01–T10, corrects seat_count when wrong, ensures
Take Away; does not delete tables or change tokens/orders.
Use the model defaults for newly created floors and service points.

Usage (from repo root, with back as cwd or PYTHONPATH):
  cd back && python -m app.seeds.seed_demo_tables

Or via Docker:
  docker compose exec back python -m app.seeds.seed_demo_tables
"""

from sqlalchemy import text
from sqlmodel import Session

from app.db import engine
from app.models import Floor, Table

FLOOR_NAME = "Main"
# T01–T05: 4 seats; T06–T10: 2 seats (10 demo tables per tenant)
TABLE_SPECS = [
    ("T01", 4),
    ("T02", 4),
    ("T03", 4),
    ("T04", 4),
    ("T05", 4),
    ("T06", 2),
    ("T07", 2),
    ("T08", 2),
    ("T09", 2),
    ("T10", 2),
]


def _seed_tenant_tables(session, tenant_id: int) -> None:
    """Ensure one floor and T01–T10 exist for the given tenant."""
    result = session.execute(
        text("SELECT id FROM floor WHERE tenant_id = :tid AND name = :name"),
        {"tid": tenant_id, "name": FLOOR_NAME},
    )
    row = result.fetchone()
    if row:
        floor_id = row[0]
    else:
        floor = Floor(tenant_id=tenant_id, name=FLOOR_NAME)
        session.add(floor)
        session.commit()
        floor_id = floor.id
        print(f"Tenant {tenant_id}: created floor {FLOOR_NAME} (id={floor_id})")

    result = session.execute(
        text('SELECT name, id, seat_count FROM "table" WHERE tenant_id = :tid'),
        {"tid": tenant_id},
    )
    existing = {row[0]: (row[1], row[2]) for row in result.fetchall()}

    created = 0
    updated = 0
    for name, seat_count in TABLE_SPECS:
        if name not in existing:
            session.add(Table(tenant_id=tenant_id, name=name, floor_id=floor_id, seat_count=seat_count))
            created += 1
        else:
            _id, current_seats = existing[name]
            if current_seats != seat_count:
                session.execute(
                    text('UPDATE "table" SET seat_count = :seat_count, floor_id = :floor_id WHERE id = :id'),
                    {"seat_count": seat_count, "floor_id": floor_id, "id": _id},
                )
                updated += 1

    if created or updated:
        session.commit()
        if created:
            print(f"Tenant {tenant_id}: created {created} tables (T01–T10).")
        if updated:
            print(f"Tenant {tenant_id}: updated {updated} table(s) seat counts.")

    _ensure_take_away_table(session, tenant_id, floor_id)


def _ensure_take_away_table(session, tenant_id: int, floor_id: int) -> None:
    """Ensure an active 'Take Away' table exists for landing/demo ordering."""
    result = session.execute(
        text(
            '''SELECT id FROM "table"
               WHERE tenant_id = :tid AND lower(trim(name)) = :name'''
        ),
        {"tid": tenant_id, "name": "take away"},
    )
    if result.fetchone():
        return
    session.add(Table(tenant_id=tenant_id, name="Take Away", floor_id=floor_id, seat_count=2, is_active=True))
    session.commit()
    print(f"Tenant {tenant_id}: created Take Away table for demo ordering.")


def run() -> None:
    with Session(engine) as session:
        result = session.execute(text("SELECT id FROM tenant ORDER BY id"))
        tenant_ids = [row[0] for row in result.fetchall()]
        if not tenant_ids:
            print("No tenants found. Create a tenant (e.g. via register) first.")
            return

        # Repair every tenant: empty and partial T01–T10 sets (create missing,
        # fix seat_count). Idempotent; never deletes tables.
        for tenant_id in tenant_ids:
            _seed_tenant_tables(session, tenant_id)

    print("Done.")


if __name__ == "__main__":
    run()
