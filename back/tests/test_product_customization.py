"""Unit tests for product customization helpers (issue #50)."""

import pytest
from fastapi import HTTPException

from app.product_customization import (
    validate_choice_options,
    choice_options_allowed_list,
    choice_options_is_multi,
    customization_dicts_equal,
)


def test_choice_options_single_list():
    assert validate_choice_options(["a", "b"]) == ["a", "b"]
    assert choice_options_is_multi(["a", "b"]) is False
    assert choice_options_allowed_list(["a", "b"]) == ["a", "b"]


def test_choice_options_multi_dict():
    opts = {"choices": ["x", "y"], "multi": True}
    assert validate_choice_options(opts) == opts
    assert choice_options_is_multi(opts) is True
    assert choice_options_allowed_list(opts) == ["x", "y"]


@pytest.mark.parametrize("bad", [
    {"prices_cents": [0]}, {"prices_cents": [False, 100]}, {"prices_cents": [-1, 0]},
    {"prices_cents": [1.5, 0]}, {"choices": ["x", " x"]}, {"multi": "true"},
    {"image_filenames": [""]}, {"image_filenames": ["", "../other.jpg"]},
    {"max_choices": 3}, {"min_choices": 2, "max_choices": 1}, {"max_choices": True},
    {"multi": False, "max_choices": 2},
])
def test_invalid_choice_metadata(bad):
    with pytest.raises(HTTPException) as error:
        validate_choice_options({"choices": ["x", "y"], "multi": True, **bad})
    assert error.value.status_code == 422


def test_customization_dicts_equal_multi_order():
    a = {"1": ["b", "a"]}
    b = {"1": ["a", "b"]}
    assert customization_dicts_equal(a, b) is True


def test_customization_dicts_equal_mismatch():
    assert customization_dicts_equal({"1": "x"}, {"1": "y"}) is False
