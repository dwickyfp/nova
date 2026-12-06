"""The comparison the policy equivalence check (ADR-003 D1.7) rests on."""

from __future__ import annotations

import pytest

from app.integrations.ranger.equivalence import classify, normalize, nova_mask, ranger_mask
from tests.policy_equivalence.corpus import corpora, fixed, generated


@pytest.mark.parametrize(
    ("ranger", "nova"),
    [
        ("region = 'north'", "(CAST(\"region\" AS VARCHAR) = 'north')"),
        ("amount > 100", "(CAST(amount AS DECIMAL(10,2)) > 100)"),
        ("id > 10 AND c IS NOT NULL", "((CAST(id AS INTEGER) > 10) AND (c IS NOT NULL))"),
        ("c BETWEEN 1 AND 50", "t.c BETWEEN 1 AND 50"),
        ("c IN ('a', 'b')", "sales.public.t.c IN ('a', 'b')"),
        ("amount > 100", "amount > 100.00"),
    ],
)
def test_spellings_of_one_expression_are_equal(ranger, nova):
    assert normalize(ranger) == normalize(nova)


@pytest.mark.parametrize(
    ("left", "right"),
    [
        ("region = 'north'", "region = 'North'"),  # string literals keep their case
        ("a > 1 AND b < 2", "a > 1 OR b < 2"),
        ("amount > 100", "amount > 10"),
        ("c LIKE 'a%'", "c LIKE 'b%'"),
    ],
)
def test_different_expressions_stay_different(left, right):
    assert normalize(left) != normalize(right)


def test_mask_descriptors_meet_on_both_sides():
    shape = {"type": "MASK", "expr": "cast(regexp_replace(c, '([0-9])', '0') as INT)"}
    engine = nova_mask("lakespace$mask_shape(CAST(c AS INTEGER))")
    assert ranger_mask(shape, "c") == engine == "shape"
    assert ranger_mask({"type": "MASK_HASH", "expr": "x"}, "c") == "hash"
    # On a column that is not text StarRocks reads NULL (the cast overflows).
    assert ranger_mask({"type": "MASK_HASH", "expr": "x"}, "c", text=False) == "null"
    assert nova_mask("encode(sha256(CAST(CAST(c AS VARCHAR) AS VARCHAR)), 'hex')") == "hash"
    assert ranger_mask({"type": "MASK_DATE_SHOW_YEAR", "expr": "x"}, "c") == "year"
    assert nova_mask("lakespace$mask_year(CAST(c AS DATE))") == "year"
    assert ranger_mask({"type": "CUSTOM", "expr": "NULL"}, "c") == nova_mask("NULL") == "null"
    assert ranger_mask({"type": "CUSTOM", "expr": "'***'"}, "c") == nova_mask(
        "CAST('***' AS VARCHAR)") == "custom:'***'"
    # CUSTOM `{col}` is the value itself, as LakeSpace's identity branch.
    assert ranger_mask({"type": "CUSTOM", "expr": "c"}, "c") is None
    assert nova_mask(None) is None


def _decision(table=True, row_filter=None, masks=None, columns=None):
    return {"table": table, "row_filter": row_filter, "masks": masks or {},
            "columns": columns or {"id": table}}


def test_classes_name_what_differs():
    case = {"table": "t"}
    same = classify(case, _decision(row_filter="a > 1"),
                    {"activate": True, "table": True, "row_filter": "(a > 1)", "masks": {}}, True)
    assert same == []
    found = classify(
        case,
        _decision(masks={"c": {"type": "MASK_NULL", "expr": "NULL"}}),
        {"activate": True, "table": True, "row_filter": "a > 1",
         "masks": {"c": "lakespace$mask_shape(c)"}},
        True,
    )
    assert [name for name, _ in found] == ["row_filter", "mask:null->shape"]
    assert classify(case, _decision(table=False), {"activate": True, "table": True}, True)[0][0] \
        == "table_access:False->True"
    assert classify(case, _decision(), {"activate": True, "table": True}, False) == [
        ("activation:False->True", {})
    ]


def test_corpora_are_reproducible_and_cover_every_form():
    assert generated(7).snapshot() == generated(7).snapshot()
    kinds = {item["dataMaskInfo"]["dataMaskType"]
             for policy in fixed().policies for item in policy.get("dataMaskPolicyItems", [])}
    assert kinds == {"MASK", "MASK_HASH", "MASK_NULL", "MASK_NONE", "MASK_DATE_SHOW_YEAR",
                     "CUSTOM"}
    assert fixed().inherits and any(c.inherits for c in corpora(25))
    assert fixed().inherited("sub") == {"an"}
