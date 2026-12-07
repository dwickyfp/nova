"""The parts of the paper around the stories: conditions, numbers, checks and the reader's desks."""

from datetime import date, timedelta

import pytest
from fastapi import HTTPException

from app.modules.intelligence.newsroom import read_events, story_events
from app.modules.intelligence.newsroom_contracts import NewsConfig, NewsPreferences, ProofGroup
from tests.benchmark.news import dataset, warehouse
from tests.unit._newsroom import Newsroom

BANDUNG_DAY = dataset.LAST_DAY
NATIONAL_DAY = dataset.LAST_DAY - timedelta(days=1)
ONLINE_DAY = dataset.LAST_DAY - timedelta(days=2)


class MemoryPreferences:
    """The preference store's interface, kept per reader in memory."""

    def __init__(self):
        self.saved: dict[str, NewsPreferences] = {}
        self.reads: dict[tuple[str, str], set[str]] = {}

    async def get(self, user):
        return self.saved.get(user["username"], NewsPreferences())

    async def save(self, user, preferences):
        self.saved[user["username"]] = preferences
        return preferences

    async def read(self, user, day: date):
        return set(self.reads.get((user["username"], day.isoformat()), set()))

    async def mark(self, user, day: date, story_id: str):
        self.reads.setdefault((user["username"], day.isoformat()), set()).add(story_id)


@pytest.fixture
async def room(monkeypatch):
    newsroom = Newsroom(monkeypatch)
    newsroom.service.preferences = MemoryPreferences()
    await newsroom.enable()
    for day in (ONLINE_DAY, NATIONAL_DAY, BANDUNG_DAY):
        await newsroom.press(day)
    return newsroom


@pytest.mark.requires_gateway
async def test_each_new_edition_day_takes_the_next_number(room):
    numbers = {row.edition_date: row.number for row in room.editions()}
    assert numbers == {ONLINE_DAY: 1, NATIONAL_DAY: 2, BANDUNG_DAY: 3}

    await room.press(BANDUNG_DAY)

    assert {row.edition_date: row.number for row in room.editions()}[BANDUNG_DAY] == 3
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["edition_number"] == 3
    assert paper["sections"][0]["number"] == 3


@pytest.mark.requires_gateway
async def test_conditions_are_the_whole_view_totals_and_need_the_total_proof(room):
    manager = await room.service.newspaper(room.user("news_manager"), day=NATIONAL_DAY)
    [condition] = manager["sections"][0]["conditions"]
    edition = next(row for row in room.editions() if row.edition_date == NATIONAL_DAY)
    stored = edition.conditions[0]

    assert condition["metric"] == "revenue"
    assert condition["value"] == stored.value
    assert condition["series"][-1]["date"] == NATIONAL_DAY.isoformat()
    assert condition["change"] == pytest.approx(condition["value"] - condition["before"])
    assert "proof" not in condition

    # A reader who sees only part of the rows cannot reproduce the total.
    partial = await room.service.newspaper(room.user("news_bandung"), day=NATIONAL_DAY)
    assert partial["sections"][0]["conditions"] == []


@pytest.mark.requires_gateway
async def test_a_story_names_the_queries_its_reader_reproduced(room):
    [story] = await room.read("news_manager", BANDUNG_DAY)

    assert story["verified_queries"] == len(story["verification"]) >= 1
    assert story["verification"][0]["metric_label"] == story["metric_label"]
    assert {item["scope"] for item in story["verification"]} <= {"total", "slice", "group"}
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["sections"][0]["checks"] >= story["verified_queries"]


@pytest.mark.requires_gateway
async def test_whole_view_drivers_carry_their_weeks(room):
    stories = await room.read("news_manager", NATIONAL_DAY)
    totals = [story for story in stories if not story["slice"]]
    assert totals and totals[0]["drivers"]
    for driver in totals[0]["drivers"]:
        assert len(driver["weeks"]) == len(totals[0]["baseline_dates"]) + 1
        assert driver["weeks"][-1] == driver["after"]


@pytest.mark.requires_gateway
async def test_the_month_lists_edition_days_without_revealing_unproven_stories(room):
    month = await room.service.editions(room.user("news_manager"), month=BANDUNG_DAY)

    days = {day["date"]: day for day in month["days"]}
    assert days[BANDUNG_DAY.isoformat()]["number"] == 3
    # No proof is kept in this newsroom, so no counts or lead are shown.
    assert all(day["critical"] is None and day["lead"] is None for day in month["days"])

    outsider = await room.service.editions(room.user("news_outsider"), month=BANDUNG_DAY)
    assert outsider["days"] == []


@pytest.mark.requires_gateway
async def test_hidden_desks_and_order_belong_to_the_reader(room):
    reader = room.user("news_manager")
    await room.service.set_preferences(
        reader, NewsPreferences(order=[warehouse.VIEW_ID], hidden=[warehouse.VIEW_ID])
    )

    paper = await room.service.newspaper(reader, day=BANDUNG_DAY)
    assert paper["sections"][0]["hidden"] is True
    assert paper["preferences"]["hidden"] == [warehouse.VIEW_ID]
    other = await room.service.newspaper(room.user("news_bandung"), day=BANDUNG_DAY)
    assert other["sections"][0]["hidden"] is False


@pytest.mark.requires_gateway
async def test_reactions_stop_reordering_when_the_reader_turns_learning_off(room):
    reader = room.user("news_manager")
    stories = await room.read("news_manager", NATIONAL_DAY)
    last = stories[-1]["id"]
    await room.service.react(last, "like", reader)
    await room.service.set_preferences(reader, NewsPreferences(learn=False))

    paper = await room.service.newspaper(reader, day=NATIONAL_DAY)
    reasons = {story["reason"] for section in paper["sections"] for story in section["stories"]}
    assert not any(reason.startswith("Matches stories you liked") for reason in reasons)


@pytest.mark.requires_gateway
async def test_only_a_proven_story_is_marked_read(room):
    reader = room.user("news_manager")
    [story] = await room.read("news_manager", BANDUNG_DAY)

    assert await room.service.mark_read(story["id"], reader) == {"id": story["id"], "read": True}
    paper = await room.service.newspaper(reader, day=BANDUNG_DAY)
    assert paper["read"] == [story["id"]]

    with pytest.raises(HTTPException) as denied:
        await room.service.mark_read(story["id"], room.user("news_jakarta"))
    assert denied.value.status_code == 404


@pytest.mark.requires_gateway
async def test_the_masthead_name_comes_from_the_view_settings(room):
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["sections"][0]["paper_name"] is None

    await room.enable(paper_name="Toko Nusantara Daily")
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["sections"][0]["paper_name"] == "Toko Nusantara Daily"


@pytest.mark.requires_gateway
async def test_city_drivers_carry_map_centres_from_the_city_reference(room):
    stories = await room.read("news_manager", NATIONAL_DAY)
    [total] = [story for story in stories if not story["slice"] and story["drivers"]][:1]
    cities = [d["value"] for d in total["drivers"] if d["dimension"] == "city"]
    if len(cities) >= 2:
        for city in cities:
            lat, lon = total["places"][city]
            assert -11 < lat < 6 and 95 < lon < 141
    # Values that are not known cities never get a place.
    assert all(
        name in {d["value"] for d in total["drivers"]} | {(total["slice"] or {}).get("value")}
        for name in total["places"]
    )
    assert not any(
        d["value"] in total["places"] for d in total["drivers"] if d["dimension"] != "city"
    )


@pytest.mark.requires_gateway
async def test_the_email_wish_is_kept_with_the_reader_preferences(room):
    reader = room.user("news_manager")
    await room.service.set_preferences(reader, NewsPreferences(email_critical=True))

    paper = await room.service.newspaper(reader, day=BANDUNG_DAY)
    assert paper["preferences"]["email_critical"] is True


@pytest.mark.requires_gateway
async def test_a_slice_story_compares_with_its_peers_only_for_a_whole_reader(room):
    [story] = await room.read("news_manager", BANDUNG_DAY)
    assert story["slice"] == {"dimension": "city", "value": "Bandung"}
    assert story["peers"] and "Bandung" not in {peer["value"] for peer in story["peers"]}
    assert len(story["comparison"]) == len(story["series"])
    assert story["places"]["Bandung"] and story["places"]["Jakarta"]
    assert "peer_proof" not in story

    # A reader limited to Bandung still reads the story, without other cities.
    [own] = await room.read("news_bandung", BANDUNG_DAY)
    assert own["id"] == story["id"]
    assert own["peers"] == own["comparison"] == []
    assert own["places"] == {}


def test_business_events_mark_the_day_a_slice_moves_to_a_new_value():

    config = NewsConfig(
        execution_role="r", metrics=["refunds"], count_metric="orders",
        slice_dimensions=["city"], time_dimension="day", event_dimension="courier",
    )
    group = ProofGroup(key="k", metric="orders", dimension="city", event="courier", plan={})
    rows = [
        ["2026-11-16", "Surabaya", "SiCepat", 40],
        ["2026-11-17", "Surabaya", "SiCepat", 38],
        ["2026-11-17", "Surabaya", "JNE Express", 2],
        ["2026-11-18", "Surabaya", "JNE Express", 41],
        ["2026-11-18", "Surabaya", "SiCepat", 1],
        ["2026-11-18", "Malang", "SiCepat", 9],
        ["2026-11-19", "Malang", "SiCepat", 9],
    ]
    parsed = read_events(
        group, config, {"columns": ["day", "city", "courier", "orders"], "rows": rows}
    )
    assert parsed is not None and parsed.digest()[1] == len(rows)
    [event] = story_events(
        parsed.leading["Surabaya"], "courier", date(2026, 11, 1), date(2026, 11, 30)
    )
    assert (event.date, event.value, event.previous) == (
        date(2026, 11, 18), "JNE Express", "SiCepat",
    )
    november = (date(2026, 11, 1), date(2026, 11, 30))
    assert story_events(parsed.leading["Malang"], "courier", *november) == []
    assert read_events(group, config, {"columns": ["day", "city", "orders"], "rows": []}) is None
    assert read_events(group, config, {"columns": [], "rows": [], "truncated": True}) is None
