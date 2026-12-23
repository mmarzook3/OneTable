"""Restaurant-owner first-login onboarding for platform-provisioned tenants."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, func
from sqlmodel import Session, select

from . import models, security
from .contact_validation import normalize_email_address, normalize_phone_e164
from .db import get_session
from .onetable_ordering import DAY_NAMES
from .security import get_current_user
from .settings import settings
from .tenant_payment_credentials import tenant_stripe_secret


router = APIRouter()


def _require_owner(
    current_user: Annotated[models.User, Depends(get_current_user)],
) -> models.User:
    if current_user.role != models.UserRole.owner or current_user.tenant_id is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Restaurant owner account required",
        )
    return current_user


def _count(session: Session, model: type, tenant_id: int) -> int:
    value = session.exec(
        select(func.count()).select_from(model).where(model.tenant_id == tenant_id)  # type: ignore[arg-type]
    ).one()
    return int(value or 0)


def _tenant_for_owner(session: Session, owner: models.User) -> models.Tenant:
    tenant = session.get(models.Tenant, owner.tenant_id)
    if tenant is None:
        raise HTTPException(status_code=404, detail="Restaurant not found")
    return tenant


def _advance(tenant: models.Tenant, step: int) -> None:
    tenant.onboarding_step = max(int(tenant.onboarding_step or 0), step)
    if tenant.onboarding_status != "completed":
        tenant.onboarding_status = "in_progress"
        tenant.onboarding_started_at = tenant.onboarding_started_at or datetime.now(timezone.utc)


def _state(
    session: Session,
    tenant: models.Tenant,
    owner: models.User,
) -> models.RestaurantOnboardingState:
    tenant_id = int(tenant.id)
    return models.RestaurantOnboardingState(
        status=tenant.onboarding_status,
        current_step=int(tenant.onboarding_step or 0),
        must_change_password=bool(owner.must_change_password),
        restaurant_name=tenant.name,
        business_type=tenant.business_type.value if tenant.business_type else None,
        owner_name=owner.full_name,
        owner_email=owner.email,
        business_email=tenant.email,
        phone=tenant.phone,
        address=tenant.address,
        currency_code=tenant.currency_code or "GBP",
        timezone=tenant.timezone or "Europe/London",
        ordering_mode=tenant.ordering_mode or "menu_only",
        ordering_service_hours=tenant.ordering_service_hours,
        floor_count=_count(session, models.Floor, tenant_id),
        table_count=_count(session, models.Table, tenant_id),
        product_count=_count(session, models.Product, tenant_id),
        payment_configured=bool(
            tenant.stripe_publishable_key and tenant_stripe_secret(tenant)
        ),
    )


@router.get("/launch")
def launch_checks(
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> dict:
    """Owner setup evidence only. Do not return staff contacts or payment keys."""
    from .onetable_ordering import latest_kds_pulse_at
    from .location_service import effective_hours, resolved_kitchen_station_id
    from .order_sms import enabled
    from .print_service import agent_to_dict
    from .tenant_payment_credentials import stripe_api_options, tenant_stripe_webhook_secret

    t = _tenant_for_owner(session, owner)
    tid = t.id
    def rows(model):
        return session.exec(select(model).where(model.tenant_id == tid)).all()

    inventory = {p.id: p for p in rows(models.Product)}
    catalog = [p for p in rows(models.TenantProduct) if p.is_active and
               (p.product_id not in inventory or inventory[p.product_id].is_available)]
    linked = {p.product_id for p in catalog}
    products = [p for p in inventory.values() if p.is_available and p.id not in linked]
    menu = products + catalog
    reviewed = all(p.allergen_reviewed for p in products) and all(
        p.product_id in inventory and inventory[p.product_id].allergen_reviewed for p in catalog)
    points = [p for p in rows(models.Table) if p.is_ordering_enabled]
    locations = {loc.id: loc for loc in rows(models.TenantLocation) if loc.is_active}
    serving = {p.location_id for p in points} or set(locations) or {None}
    stations = {s.id for s in rows(models.KitchenStation)}
    routed = all((lid is None or lid in locations) and
                 resolved_kitchen_station_id(t, locations.get(lid)) in stations for lid in serving)
    prices = bool(menu) and all(p.name.strip() and p.price_cents > 0
                                and 'need to verify' not in p.name.lower() for p in menu)
    for override in rows(models.LocationMenuProduct):
        location = locations.get(override.location_id)
        if (location and location.id in serving and location.menu_mode == 'override'
                and override.enabled is not False and override.price_cents_override is not None
                and override.price_cents_override <= 0):
            prices = False
    hours = all((lid is None or lid in locations) and
                effective_hours(t, locations.get(lid), kind='ordering') for lid in serving)
    plaques = session.exec(select(models.SmartPlaque).where(
        models.SmartPlaque.assigned_tenant_id == tid,
        models.SmartPlaque.table_id.in_([p.id for p in points]),
    )).all()
    seen = [d.last_seen_at for d in rows(models.KitchenDevice) if not d.revoked_at]
    pulse = latest_kds_pulse_at(tid)
    if pulse:
        seen.append(pulse)
    timeout = max(30, min(900, t.kds_heartbeat_timeout_seconds or 120))
    now = datetime.now(timezone.utc)
    try:
        options = stripe_api_options(t)
        connect = 'stripe_account' in options
        publishable = settings.stripe_publishable_key if connect else (
            t.stripe_publishable_key or settings.stripe_publishable_key)
        webhook = settings.stripe_guest_webhook_secret if connect else (
            tenant_stripe_webhook_secret(t) or settings.stripe_guest_webhook_secret)
        stripe = bool((publishable or '').startswith('pk_live_')
                      and options['api_key'].startswith(('sk_live_', 'rk_live_'))
                      and (webhook or '').startswith('whsec_'))
    except ValueError:
        stripe = False
    return {'paused': t.ordering_paused, 'checks': {
        'profile': bool(t.email and t.phone and t.address),
        'hours': hours,
        'policies': bool(t.public_terms_of_service_url and t.public_privacy_policy_url),
        'prices': prices,
        'allergens': bool(menu) and reviewed,
        'staff': any(u.role == models.UserRole.kitchen for u in rows(models.User)),
        'points': bool(points) and all(p.token for p in points),
        'plaques': bool(points) and len(plaques) == len(points),
        'nfc': bool(points) and sum(bool(p.nfc_verified_at) for p in plaques) == len(points),
        'stripe': stripe,
        'kitchen': routed and any(
            0 <= (now - stamp.astimezone(timezone.utc)).total_seconds() <= timeout for stamp in seen),
        'printer': any(agent_to_dict(a)['online'] for a in rows(models.PrintAgent)),
        'sms': t.ordering_mode == 'automatic' and enabled(tid),
    }}


@router.get("/status", response_model=models.RestaurantOnboardingState)
def onboarding_status(
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    if tenant.onboarding_status == "not_started":
        _advance(tenant, 0)
        session.add(tenant)
        session.commit()
        session.refresh(tenant)
    return _state(session, tenant, owner)


@router.put("/password", response_model=models.RestaurantOnboardingState)
def onboarding_password(
    body: models.RestaurantOnboardingPassword,
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    if owner.must_change_password:
        owner.hashed_password = security.get_password_hash(body.new_password)
        owner.must_change_password = False
        owner.temporary_password_issued_at = None
        session.exec(
            delete(models.PasswordResetToken).where(
                models.PasswordResetToken.user_id == owner.id,
                models.PasswordResetToken.used_at.is_(None),
            )
        )
        session.add(owner)
    _advance(tenant, 1)
    session.add(tenant)
    session.commit()
    session.refresh(owner)
    session.refresh(tenant)
    return _state(session, tenant, owner)


@router.put("/business", response_model=models.RestaurantOnboardingState)
def onboarding_business(
    body: models.RestaurantOnboardingBusiness,
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    business_email = None
    if body.business_email and body.business_email.strip():
        try:
            business_email = normalize_email_address(body.business_email)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid business email address") from exc
    phone = None
    if body.phone and body.phone.strip():
        try:
            phone = normalize_phone_e164(body.phone, settings.default_phone_country)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid phone number") from exc

    tenant.name = body.restaurant_name.strip()
    tenant.business_type = body.business_type
    tenant.email = business_email
    tenant.phone = phone
    tenant.address = (body.address or "").strip() or None
    owner.full_name = (body.owner_name or "").strip() or None
    _advance(tenant, 2)
    session.add(owner)
    session.add(tenant)
    session.commit()
    session.refresh(owner)
    session.refresh(tenant)
    return _state(session, tenant, owner)


@router.put("/operations", response_model=models.RestaurantOnboardingState)
def onboarding_operations(
    body: models.RestaurantOnboardingOperations,
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    requested_days = {day.strip().lower() for day in body.days_open}
    if not requested_days or requested_days - set(DAY_NAMES):
        raise HTTPException(status_code=400, detail="Select at least one valid opening day")
    try:
        opening = datetime.strptime(body.opening_time, "%H:%M").time()
        closing = datetime.strptime(body.closing_time, "%H:%M").time()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Opening times must use HH:MM") from exc
    if opening == closing:
        raise HTTPException(status_code=400, detail="Opening and closing times must differ")

    hours = {
        day: (
            {"open": body.opening_time, "close": body.closing_time, "closed": False}
            if day in requested_days
            else {"closed": True}
        )
        for day in DAY_NAMES
    }
    tenant.ordering_service_hours = hours
    tenant.opening_hours = json.dumps(hours)
    tenant.currency_code = "GBP"
    tenant.timezone = "Europe/London"
    tenant.default_language = "en"
    tenant.country_code = "GB"
    _advance(tenant, 3)
    session.add(tenant)
    session.commit()
    session.refresh(tenant)
    return _state(session, tenant, owner)


@router.post("/tables", response_model=models.RestaurantOnboardingState)
def onboarding_tables(
    body: models.RestaurantOnboardingTables,
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    existing_tables = session.exec(
        select(models.Table).where(models.Table.tenant_id == tenant.id)
    ).all()
    if not existing_tables:
        from .saas_billing import ensure_table_capacity

        ensure_table_capacity(session, int(tenant.id), additional_tables=body.table_count)
        floor = session.exec(
            select(models.Floor).where(models.Floor.tenant_id == tenant.id).limit(1)
        ).first()
        if floor is None:
            floor = models.Floor(
                tenant_id=int(tenant.id),
                name=body.floor_name.strip(),
                sort_order=1,
                seating_zone="indoor",
            )
            session.add(floor)
            session.flush()
        rows = [
            models.Table(
                tenant_id=int(tenant.id),
                floor_id=floor.id,
                name=f"{body.table_prefix}{number}".strip(),
                seat_count=body.seats_per_table,
            )
            for number in range(1, body.table_count + 1)
        ]
        session.add_all(rows)
    _advance(tenant, 4)
    session.add(tenant)
    session.commit()
    session.refresh(tenant)
    return _state(session, tenant, owner)


@router.put("/progress", response_model=models.RestaurantOnboardingState)
def onboarding_progress(
    body: models.RestaurantOnboardingProgress,
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    _advance(tenant, body.current_step)
    session.add(tenant)
    session.commit()
    session.refresh(tenant)
    return _state(session, tenant, owner)


@router.post("/complete", response_model=models.RestaurantOnboardingState)
def onboarding_complete(
    owner: Annotated[models.User, Depends(_require_owner)],
    session: Session = Depends(get_session),
) -> models.RestaurantOnboardingState:
    tenant = _tenant_for_owner(session, owner)
    if owner.must_change_password:
        raise HTTPException(status_code=409, detail="Choose a permanent password first")
    if not tenant.ordering_service_hours:
        raise HTTPException(status_code=409, detail="Set the restaurant opening hours first")
    if _count(session, models.Table, int(tenant.id)) < 1:
        raise HTTPException(status_code=409, detail="Create at least one table first")

    payment_ready = bool(tenant.stripe_publishable_key and tenant_stripe_secret(tenant))
    menu_ready = _count(session, models.Product, int(tenant.id)) > 0
    tenant.ordering_mode = "automatic" if payment_ready and menu_ready else "menu_only"
    tenant.immediate_payment_required = payment_ready
    tenant.onboarding_status = "completed"
    tenant.onboarding_step = 5
    tenant.onboarding_completed_at = datetime.now(timezone.utc)
    session.add(tenant)
    session.commit()
    session.refresh(tenant)
    return _state(session, tenant, owner)
