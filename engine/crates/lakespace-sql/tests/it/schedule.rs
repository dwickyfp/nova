//! Task schedules (NSQL-TASK-002): `EVERY` and five-field `CRON ...
//! TIMEZONE` fire at the expected instants, across clock changes.
//!
//! Clock changes: a wall time that occurs twice fires once, at its first
//! occurrence; a wall time that does not occur fires when the gap ends.

use chrono::{DateTime, Utc};
use lakespace_sql::ErrorCode;
use lakespace_sql::plan::schedule::{Cron, Schedule};

fn utc(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
}

/// The first `n` times after `from`.
fn times(cron: &Cron, from: &str, n: usize) -> Vec<String> {
    let mut at = utc(from);
    let mut out = vec![];
    for _ in 0..n {
        at = cron.next_after(at).expect("the schedule fires");
        out.push(at.to_rfc3339());
    }
    out
}

fn cron(expression: &str, zone: Option<&str>) -> Cron {
    Cron::parse(expression, zone).unwrap()
}

#[test]
fn cron_fires_on_the_wall_clock_of_its_zone() {
    // Asia/Jakarta is UTC+7 all year.
    assert_eq!(
        times(
            &cron("0 6 * * *", Some("Asia/Jakarta")),
            "2026-06-01T00:00:00Z",
            2
        ),
        ["2026-06-01T23:00:00+00:00", "2026-06-02T23:00:00+00:00"]
    );
    // Without a zone, UTC.
    assert_eq!(
        times(&cron("15 */6 * * *", None), "2026-06-01T00:00:00Z", 3),
        [
            "2026-06-01T00:15:00+00:00",
            "2026-06-01T06:15:00+00:00",
            "2026-06-01T12:15:00+00:00"
        ]
    );
    // Strictly after: a time the schedule fires at is not returned again.
    assert_eq!(
        times(&cron("0 * * * *", None), "2026-06-01T05:00:00Z", 1),
        ["2026-06-01T06:00:00+00:00"]
    );
}

#[test]
fn a_skipped_wall_time_fires_when_the_gap_ends() {
    // New York, 2026-03-08: 02:00 EST jumps to 03:00 EDT.
    let c = cron("30 2 * * *", Some("America/New_York"));
    assert_eq!(
        times(&c, "2026-03-07T00:00:00Z", 3),
        [
            "2026-03-07T07:30:00+00:00", // 02:30 EST
            "2026-03-08T07:00:00+00:00", // 02:30 does not occur: 03:00 EDT
            "2026-03-09T06:30:00+00:00", // 02:30 EDT
        ]
    );
    // Every 20 minutes through the gap: the three skipped times fire once.
    let c = cron("*/20 * * * *", Some("America/New_York"));
    assert_eq!(
        times(&c, "2026-03-08T06:30:00Z", 4),
        [
            "2026-03-08T06:40:00+00:00", // 01:40 EST
            "2026-03-08T07:00:00+00:00", // 02:00..02:40 do not occur: 03:00 EDT
            "2026-03-08T07:20:00+00:00", // 03:20 EDT
            "2026-03-08T07:40:00+00:00",
        ]
    );
}

#[test]
fn a_repeated_wall_time_fires_once_at_its_first_occurrence() {
    // New York, 2026-11-01: 02:00 EDT goes back to 01:00 EST.
    let c = cron("30 1 * * *", Some("America/New_York"));
    assert_eq!(
        times(&c, "2026-10-31T12:00:00Z", 3),
        [
            "2026-11-01T05:30:00+00:00", // 01:30 EDT; not again at 01:30 EST
            "2026-11-02T06:30:00+00:00", // 01:30 EST
            "2026-11-03T06:30:00+00:00",
        ]
    );
    let c = cron("*/30 * * * *", Some("America/New_York"));
    assert_eq!(
        times(&c, "2026-11-01T04:45:00Z", 3),
        [
            "2026-11-01T05:00:00+00:00", // 01:00 EDT
            "2026-11-01T05:30:00+00:00", // 01:30 EDT
            "2026-11-01T07:00:00+00:00", // 02:00 EST; the repeated hour is not run again
        ]
    );
    // From inside the repeated hour the next time is after it.
    assert_eq!(
        times(&c, "2026-11-01T06:10:00Z", 1),
        ["2026-11-01T07:00:00+00:00"]
    );
}

#[test]
fn clock_changes_in_the_southern_hemisphere() {
    // Sydney, 2026-04-05: 03:00 AEDT goes back to 02:00 AEST.
    let c = cron("30 2 * * *", Some("Australia/Sydney"));
    assert_eq!(
        times(&c, "2026-04-04T00:00:00Z", 2),
        [
            "2026-04-04T15:30:00+00:00", // 2026-04-05 02:30 AEDT
            "2026-04-05T16:30:00+00:00", // 2026-04-06 02:30 AEST
        ]
    );
    // Sydney, 2026-10-04: 02:00 AEST jumps to 03:00 AEDT.
    assert_eq!(
        times(&c, "2026-10-02T00:00:00Z", 3),
        [
            "2026-10-02T16:30:00+00:00", // 2026-10-03 02:30 AEST
            "2026-10-03T16:00:00+00:00", // 2026-10-04 02:30 does not occur: 03:00 AEDT
            "2026-10-04T15:30:00+00:00", // 2026-10-05 02:30 AEDT
        ]
    );
}

#[test]
fn cron_fields_take_lists_ranges_steps_and_names() {
    // Weekdays at 09:00 and 17:30 is two expressions in cron; one here.
    let c = cron("0 9 * * MON-FRI", Some("UTC"));
    // 2026-06-05 is a Friday.
    assert_eq!(
        times(&c, "2026-06-05T10:00:00Z", 2),
        ["2026-06-08T09:00:00+00:00", "2026-06-09T09:00:00+00:00"]
    );
    // Day of week 7 is Sunday; months by name.
    assert_eq!(
        times(&cron("0 0 * jan,FEB 7", None), "2026-01-01T00:00:00Z", 1),
        ["2026-01-04T00:00:00+00:00"]
    );
    // `a/n` and `a-b/n`.
    assert_eq!(
        times(&cron("10/25 1-5/2 * * *", None), "2026-06-01T00:00:00Z", 4),
        [
            "2026-06-01T01:10:00+00:00",
            "2026-06-01T01:35:00+00:00",
            "2026-06-01T03:10:00+00:00",
            "2026-06-01T03:35:00+00:00"
        ]
    );
    // Both day fields restricted: either matches (the 13th, or a Friday).
    assert_eq!(
        times(&cron("0 0 13 * FRI", None), "2026-02-10T00:00:00Z", 3),
        [
            "2026-02-13T00:00:00+00:00", // Friday the 13th
            "2026-02-20T00:00:00+00:00", // a Friday
            "2026-02-27T00:00:00+00:00",
        ]
    );
    // One restricted, the other `*`: both must match.
    assert_eq!(
        times(&cron("0 0 */10 * MON", None), "2026-06-01T00:00:00Z", 1),
        ["2026-08-31T00:00:00+00:00"]
    );
    assert_eq!(
        times(&cron("0 0 29 FEB *", None), "2096-03-01T00:00:00Z", 1),
        ["2104-02-29T00:00:00+00:00"]
    );
    assert_eq!(
        times(
            &cron("1/4294967295 * * * *", None),
            "2026-06-01T00:00:00Z",
            1
        ),
        ["2026-06-01T00:01:00+00:00"]
    );
    // February 29th, in a leap year.
    assert_eq!(
        times(&cron("0 12 29 2 *", None), "2026-03-01T00:00:00Z", 1),
        ["2028-02-29T12:00:00+00:00"]
    );
}

#[test]
fn a_schedule_that_cannot_fire_or_parse_is_refused() {
    for (expression, zone) in [
        ("0 0 31 2 *", None),             // never
        ("0 0 * *", None),                // four fields
        ("60 * * * *", None),             // minute out of range
        ("0 24 * * *", None),             // hour out of range
        ("*/0 * * * *", None),            // step 0
        ("5-1 * * * *", None),            // backwards range
        ("0 0 * * MOO", None),            // unknown name
        ("0 0 * * *", Some("Mars/Base")), // unknown zone
    ] {
        let e = Cron::parse(expression, zone).unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidProperty, "{expression}: {e}");
    }
}

#[test]
fn every_runs_at_fixed_intervals_and_does_not_catch_up() {
    let s = Schedule::every(std::time::Duration::from_secs(300)).unwrap();
    let now = utc("2026-03-08T06:58:00Z");
    // The first run is one interval after RESUME, clock changes or not.
    assert_eq!(s.first_after(now).unwrap(), utc("2026-03-08T07:03:00Z"));
    // On time: the next is one interval after the due time.
    let due = utc("2026-03-08T07:03:00Z");
    assert_eq!(
        s.following(due, utc("2026-03-08T07:03:01Z")).unwrap(),
        utc("2026-03-08T07:08:00Z")
    );
    // Down for 22 minutes: the missed runs are skipped, the grid is kept.
    assert_eq!(
        s.following(due, utc("2026-03-08T07:25:00Z")).unwrap(),
        utc("2026-03-08T07:28:00Z")
    );
    let e = Schedule::every(std::time::Duration::from_secs(5)).unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidProperty);
    // A cron schedule's following run is its next time after now.
    let c = Schedule::Cron(cron("0 * * * *", None));
    assert_eq!(
        c.following(utc("2026-06-01T05:00:00Z"), utc("2026-06-01T07:20:00Z"))
            .unwrap(),
        utc("2026-06-01T08:00:00Z")
    );
}
