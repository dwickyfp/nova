"""The parts of the paper around the stories: conditions, numbers, checks and the reader's desks."""

from datetime import date, timedelta

import pytest
from fastapi import HTTPException

from app.modules.intelligence.newsroom_contracts import NewsPreferences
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


async def test_each_new_edition_day_takes_the_next_number(room):
    numbers = {row.edition_date: row.number for row in room.editions()}
    assert numbers == {ONLINE_DAY: 1, NATIONAL_DAY: 2, BANDUNG_DAY: 3}

    await room.press(BANDUNG_DAY)

    assert {row.edition_date: row.number for row in room.editions()}[BANDUNG_DAY] == 3
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["edition_number"] == 3
    assert paper["sections"][0]["number"] == 3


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


async def test_a_story_names_the_queries_its_reader_reproduced(room):
    [story] = await room.read("news_manager", BANDUNG_DAY)

    assert story["verified_queries"] == len(story["verification"]) >= 1
    assert story["verification"][0]["metric_label"] == story["metric_label"]
    assert {item["scope"] for item in story["verification"]} <= {"total", "slice", "group"}
    paper = await room.service.newspaper(room.user("news_manager"), day=BANDUNG_DAY)
    assert paper["sections"][0]["checks"] >= story["verified_queries"]


async def test_whole_view_drivers_carry_their_weeks(room):
    stories = await room.read("news_manager", NATIONAL_DAY)
    totals = [story for story in stories if not story["slice"]]
    assert totals and totals[0]["drivers"]
    for driver in totals[0]["drivers"]:
        assert len(driver["weeks"]) == len(totals[0]["baseline_dates"]) + 1
        assert driver["weeks"][-1] == driver["after"]


async def test_the_month_lists_edition_days_without_revealing_unproven_stories(room):
    month = await room.service.editions(room.user("news_manager"), month=BANDUNG_DAY)

    days = {day["date"]: day for day in month["days"]}
    assert days[BANDUNG_DAY.isoformat()]["number"] == 3
    # No proof is kept in this newsroom, so no counts or lead are shown.
    assert all(day["critical"] is None and day["lead"] is None for day in month["days"])

    outsider = await room.service.editions(room.user("news_outsider"), month=BANDUNG_DAY)
    assert outsider["days"] == []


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


async def test_reactions_stop_reordering_when_the_reader_turns_learning_off(room):
    reader = room.user("news_manager")
    stories = await room.read("news_manager", NATIONAL_DAY)
    last = stories[-1]["id"]
    await room.service.react(last, "like", reader)
    await room.service.set_preferences(reader, NewsPreferences(learn=False))

    paper = await room.service.newspaper(reader, day=NATIONAL_DAY)
    reasons = {story["reason"] for section in paper["sections"] for story in section["stories"]}
    assert not any(reason.startswith("Matches stories you liked") for reason in reasons)


async def test_only_a_proven_story_is_marked_read(room):
    reader = room.user("news_manager")
    [story] = await room.read("news_manager", BANDUNG_DAY)

    assert await room.service.mark_read(story["id"], reader) == {"id": story["id"], "read": True}
    paper = await room.service.newspaper(reader, day=BANDUNG_DAY)
    assert paper["read"] == [story["id"]]

    with pytest.raises(HTTPException) as denied:
        await room.service.mark_read(story["id"], room.user("news_jakarta"))
    assert denied.value.status_code == 404
