"""Kitchen start time and payment release are independent gates."""

from datetime import datetime, timezone

from sqlalchemy import and_, or_

from . import models


def kitchen_eligible(order: models.Order) -> bool:
    return (
        (order.scheduled_for is None or order.scheduled_for <= datetime.now(timezone.utc))
        and (not order.requires_prepayment or order.kitchen_released_at is not None)
    )


def kitchen_eligible_filter():
    order = models.Order
    return and_(
        or_(order.scheduled_for.is_(None), order.scheduled_for <= datetime.now(timezone.utc)),
        or_(order.requires_prepayment.is_(False), order.kitchen_released_at.is_not(None)),
    )
