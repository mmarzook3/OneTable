"""Opt-in notifications for single-session prepaid QR orders."""
import asyncio
import logging
import re
from datetime import datetime, timezone
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
from fastapi import HTTPException
from sqlalchemy import text
from sqlmodel import Session, select

from . import models
from .db import engine
from .settings import settings
from .tenant_payment_credentials import encrypt_payment_secret, decrypt_payment_secret

logger = logging.getLogger(__name__)


def enabled(tenant_id):
    try:
        url = urlsplit(settings.sms_url)
        if url.port == 0:
            return False
    except ValueError:
        return False
    return bool(url.scheme == 'https' and url.hostname and not url.username
                and not url.query and not url.fragment
                and str(tenant_id) == settings.sms_tenant
                and settings.sms_user and settings.sms_password.get_secret_value()
                and settings.sms_sim in ('1', '2'))


def recipient(data, tenant_id, mode):
    if not data.sms_consent:
        return None
    if mode != 'automatic' or not enabled(tenant_id):
        raise HTTPException(409, 'SMS unavailable. Uncheck SMS to continue.')
    number = re.sub(r'[ ()-]', '', data.sms_phone or '')
    if number.startswith('07'):
        number = '+44' + number[1:]
    if not re.fullmatch(r'\+447[1-57-9][0-9]{8}', number):
        raise HTTPException(422, 'Enter a valid UK mobile number.')
    return encrypt_payment_secret(number)


def subscribe(session, order, ciphertext):
    for event in ('paid', 'ready'):
        session.execute(text("""
            INSERT INTO order_sms(tenant_id, order_id, event, message_id, phone_ciphertext)
            VALUES (:tenant,:oid,:event,:mid,:phone) ON CONFLICT DO NOTHING
        """), dict(tenant=order.tenant_id, oid=order.id, event=event,
                   mid=str(uuid4()), phone=ciphertext))


def claim(session):
    row = session.execute(text("""
        SELECT * FROM order_sms WHERE state IN ('waiting','sending') AND next_check <= now()
        ORDER BY next_check, order_id, event LIMIT 1 FOR UPDATE SKIP LOCKED
    """)).mappings().first()
    if not row:
        return None
    mid = str(row['message_id'])
    def finish(state):
        session.execute(text("""
            UPDATE order_sms SET state=:state, phone_ciphertext=NULL WHERE message_id=:mid
        """), dict(state=state, mid=mid))
        return False
    if row['state'] == 'sending':
        # A crashed sender may already have reached the phone.
        return finish('uncertain')
    order = session.exec(select(models.Order).where(
        models.Order.id == row['order_id'], models.Order.tenant_id == row['tenant_id']
    )).first()
    now = datetime.now(timezone.utc)
    if (not order or order.deleted_at or order.cancelled_at or order.refunded_amount_cents
            or order.status in ('completed', 'cancelled') or order.payment_state == 'refunded'
            or not order.requires_prepayment or order.order_channel != 'table'
            or not enabled(row['tenant_id']) or (now-row['consent_at']).total_seconds() > 86400):
        return finish('expired')
    session.execute(text("UPDATE order_sms SET next_check=now()+interval '5 seconds' WHERE message_id=:mid"),
                    dict(mid=mid))
    if not (order.paid_at and order.kitchen_released_at and order.payment_state == 'succeeded'):
        return False
    stamp = order.paid_at
    message = f'Scanaki: Payment received for order #{order.id}.'
    if row['event'] == 'ready':
        if order.collection_point not in ('reception', 'bar'):
            return False
        lines = session.exec(select(models.OrderItem).where(
            models.OrderItem.order_id == order.id, models.OrderItem.removed_by_customer == False,
            models.OrderItem.removed_by_user_id.is_(None), models.OrderItem.status != 'cancelled'
        )).all()
        if not lines or any(i.status != 'ready' for i in lines):
            return False
        stamp = max((i.status_updated_at for i in lines if i.status_updated_at), default=None)
        if not stamp:
            return finish('expired')
        point = 'the bar' if order.collection_point == 'bar' else 'reception'
        message = f'Scanaki: Order #{order.id} is ready to collect at {point}.'
    age = (now - stamp.replace(tzinfo=timezone.utc)).total_seconds()
    ttl = int(900 - age)
    if ttl < 5:
        return finish('expired')
    session.execute(text("""
        UPDATE order_sms SET state='sending', attempts=attempts+1,
        next_check=now()+interval '2 minutes' WHERE message_id=:mid
    """), dict(mid=mid))
    return (mid, row['phone_ciphertext'], message, ttl, row['attempts']+1)


def process_one(db=engine, transport=None):
    with Session(db) as session, session.begin():
        job = claim(session)
    if not job:
        return job is not None
    mid, encrypted, message, ttl, attempt = job
    state = 'uncertain'
    try:
        with httpx.Client(transport=transport, timeout=8, trust_env=False,
                          auth=(settings.sms_user, settings.sms_password.get_secret_value())) as client:
            response = client.post(settings.sms_url.rstrip('/')+'/messages', json={
                'id': mid, 'phoneNumbers': [decrypt_payment_secret(encrypted)],
                'textMessage': {'text': message}, 'ttl': ttl,
                'simNumber': int(settings.sms_sim), 'withDeliveryReport': True,
            })
            if response.status_code == 429:
                state = 'waiting'
            elif 400 <= response.status_code < 500:
                state = 'failed'
            elif response.is_success and response.json().get('id') == mid:
                state = 'failed' if response.json().get('state') == 'Failed' else 'accepted'
    except (httpx.ConnectError, httpx.ConnectTimeout):
        state = 'waiting'
    except (httpx.HTTPError, ValueError, KeyError, AttributeError):
        pass  # Ambiguous submission: never blindly send a second text.
    if state == 'waiting' and attempt >= 4:
        state = 'failed'
    with Session(db) as session, session.begin():
        session.execute(text("""
            UPDATE order_sms SET state=:state,
                phone_ciphertext=CASE WHEN :retry THEN phone_ciphertext END,
                next_check=now()+make_interval(secs => :delay)
            WHERE message_id=:mid AND state='sending'
        """), dict(mid=mid, state=state, retry=state == 'waiting', delay=15*2**(attempt-1)))
    if state in ('failed', 'uncertain'):
        logger.warning('Order SMS %s: %s', mid, state)
    return True


async def worker():
    while True:
        try:
            if await asyncio.to_thread(process_one):
                continue
        except Exception:
            logger.error('Order SMS worker unavailable')
        await asyncio.sleep(3)
