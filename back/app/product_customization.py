"""
Product question options parsing, answer validation, and human-readable summaries (issue #50).
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from sqlmodel import Session, select

from . import models

# Max text answer length (public menu); aligns with light hardening in docs/0031.
MAX_TEXT_CUSTOMIZATION_LEN = 500


def choice_options_is_multi(options: dict | list | None) -> bool:
    if isinstance(options, dict):
        return bool(options.get("multi"))
    return False


def choice_options_allowed_list(options: dict | list | None) -> list[str]:
    """Return allowed choice strings (single-select list or multi dict)."""
    if options is None:
        return []
    if isinstance(options, list):
        return [str(x).strip() for x in options if str(x).strip()]
    if isinstance(options, dict):
        raw = options.get("choices")
        if not isinstance(raw, list):
            return []
        return [str(x).strip() for x in raw if str(x).strip()]
    return []


MAX_CENTS = 2_147_483_647


def validate_choice_options(options: dict | list | None) -> dict | list:
    data = options if isinstance(options, dict) else {"choices": options}
    if data.keys() - {"choices", "multi", "prices_cents", "image_filenames", "min_choices", "max_choices"}:
        raise HTTPException(422, "Unknown choice option")
    raw = data.get("choices")
    if not isinstance(raw, list) or not raw or any(
        not isinstance(x, str) or not x.strip() for x in raw
    ):
        raise HTTPException(422, "Choices must be non-empty strings")
    choices = [x.strip() for x in raw]
    if len(set(choices)) != len(choices):
        raise HTTPException(422, "Choices must be unique")
    if isinstance(options, list):
        return choices

    multi = data.get("multi", False)
    if not isinstance(multi, bool):
        raise HTTPException(422, "multi must be boolean")
    limit = len(choices) if multi else 1
    low = data.get("min_choices", 0)
    high = data.get("max_choices", limit)
    if type(low) is not int or type(high) is not int or not (0 <= low <= high <= limit and high > 0):
        raise HTTPException(422, "Invalid choice limits")
    for key in ("prices_cents", "image_filenames"):
        if key in data and (not isinstance(data[key], list) or len(data[key]) != len(choices)):
            raise HTTPException(422, f"{key} must have one entry per choice")
    prices = data.get("prices_cents", [])
    if any(type(p) is not int or not 0 <= p <= MAX_CENTS for p in prices):
        raise HTTPException(422, "Choice prices must be non-negative integer cents")
    if sum(sorted(prices, reverse=True)[:high]) > MAX_CENTS:
        raise HTTPException(422, "Choice prices exceed the supported amount")
    for name in data.get("image_filenames", []):
        if not isinstance(name, str) or (name and (
            name.startswith(".") or not name.isascii()
            or not all(c.isalnum() or c in "._-" for c in name)
            or not name.lower().endswith((".jpg", ".jpeg", ".png", ".webp", ".avif"))
        )):
            raise HTTPException(422, "Invalid product image filename")
    return {**data, "choices": choices, "multi": multi}


def validate_and_normalize_customization_answers(
    session: Session,
    tenant_id: int,
    product_id: int | None,
    raw_answers: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, str | None, int]:
    """Return canonical answers, kitchen summary and full-price extras per unit."""
    if product_id is None:
        if raw_answers:
            raise HTTPException(422, "This product has no customization questions")
        return None, None, 0
    questions = session.exec(
        select(models.ProductQuestion).where(
            models.ProductQuestion.tenant_id == tenant_id,
            models.ProductQuestion.product_id == product_id,
        ).order_by(models.ProductQuestion.sort_order, models.ProductQuestion.id)
    ).all()

    answers = raw_answers or {}
    unknown = sorted(answers.keys() - {str(q.id) for q in questions})
    price = 0
    if unknown:
        raise HTTPException(
            status_code=422,
            detail=f"Unknown question id(s): {', '.join(unknown)}",
        )

    normalized: dict[str, Any] = {}
    summary_parts: list[str] = []

    for q in questions:
        if q.id is None:
            continue
        qid = str(q.id)
        val = answers.get(qid)

        if q.type == models.ProductQuestionType.text:
            if val is None or val == "":
                if q.required:
                    raise HTTPException(
                        status_code=422,
                        detail=f'Missing answer for question "{q.label}"',
                    )
                continue
            if not isinstance(val, str):
                raise HTTPException(
                    status_code=422,
                    detail=f'Question "{q.label}" expects text',
                )
            text = val.strip()
            if len(text) > MAX_TEXT_CUSTOMIZATION_LEN:
                raise HTTPException(
                    status_code=422,
                    detail=f'Answer for "{q.label}" is too long',
                )
            if not text and q.required:
                raise HTTPException(
                    status_code=422,
                    detail=f'Missing answer for question "{q.label}"',
                )
            if text:
                normalized[qid] = text
                summary_parts.append(f"{q.label}: {text}")

        elif q.type == models.ProductQuestionType.scale:
            allowed = q.options if isinstance(q.options, dict) else None
            if not allowed or "min" not in allowed or "max" not in allowed:
                continue
            try:
                mn = int(allowed["min"])
                mx = int(allowed["max"])
            except (TypeError, ValueError):
                continue
            if val is None:
                if q.required:
                    raise HTTPException(
                        status_code=422,
                        detail=f'Missing answer for question "{q.label}"',
                    )
                continue
            try:
                num = int(val)
            except (TypeError, ValueError):
                raise HTTPException(
                    status_code=422,
                    detail=f'Question "{q.label}" expects a number',
                ) from None
            if num < mn or num > mx:
                raise HTTPException(
                    status_code=422,
                    detail=f'Answer for "{q.label}" must be between {mn} and {mx}',
                )
            normalized[qid] = num
            summary_parts.append(f"{q.label}: {num}")

        elif q.type == models.ProductQuestionType.choice:
            options = validate_choice_options(q.options)
            data = options if isinstance(options, dict) else {"choices": options}
            choices = data["choices"]
            multi = data.get("multi", False)
            minimum = max(int(bool(q.required)), data.get("min_choices", 0))
            maximum = data.get("max_choices", len(choices) if multi else 1)
            if val is None or val == "" or val == []:
                picked = []
            elif multi and isinstance(val, list):
                picked = val
            elif not multi and isinstance(val, str):
                picked = [val]
            else:
                raise HTTPException(422, f'Invalid answer type for "{q.label}"')
            if not minimum <= len(picked) <= maximum:
                raise HTTPException(422, f'Select {minimum} to {maximum} choices for "{q.label}"')
            if not picked:
                continue
            if any(not isinstance(x, str) for x in picked):
                raise HTTPException(422, f'Invalid choice for "{q.label}"')
            selected = sorted(x.strip() for x in picked)
            if len(set(selected)) != len(selected) or not set(selected).issubset(choices):
                raise HTTPException(422, f'Invalid or duplicate choice for "{q.label}"')
            if "prices_cents" in data:
                prices = dict(zip(choices, data["prices_cents"]))
                price += sum(prices[x] for x in selected)
                if price > MAX_CENTS:
                    raise HTTPException(422, "Unit price exceeds the supported amount")
            normalized[qid] = selected if multi else selected[0]
            summary_parts.append(f"{q.label}: {', '.join(selected)}")

    if not normalized:
        return None, None, price
    summary = " · ".join(summary_parts)
    if len(summary) > 1024:
        summary = summary[:1021] + "..."
    return normalized, summary, price


def add_choice_extras(applied: dict, extras: int) -> None:
    """Keep the base promotion intact, including the null list price when no promo applies."""
    if (applied["list_price_cents"] or applied["price_cents"]) + extras > MAX_CENTS:
        raise HTTPException(422, "Unit price exceeds the supported amount")
    applied["price_cents"] += extras
    if applied["list_price_cents"] is not None:
        applied["list_price_cents"] += extras


def customization_dicts_equal(a: dict[str, Any] | None, b: dict[str, Any] | None) -> bool:
    """Deep equality for merge logic (sorted multi-select lists)."""
    if not a and not b:
        return True
    if not a or not b:
        return False
    if set(a.keys()) != set(b.keys()):
        return False
    for k in a:
        va, vb = a[k], b[k]
        if isinstance(va, list) and isinstance(vb, list):
            if sorted(va) != sorted(vb):
                return False
        elif va != vb:
            return False
    return True
