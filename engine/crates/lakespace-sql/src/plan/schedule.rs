//! Task schedules (grammar/pipelines.md §5, NSQL-TASK-002): `EVERY
//! <duration>` and five-field `CRON '<expression>' [TIMEZONE '<zone>']`.
//!
//! - **EVERY.** A fixed interval of elapsed time, unaffected by clock
//!   changes. The first run is one interval after `RESUME`; after that runs
//!   are due every interval from the previous due time. A gateway that
//!   was down does not catch up: the next run is the first one due after
//!   now.
//! - **CRON.** `minute hour day-of-month month day-of-week`, matched
//!   against the wall clock of the IANA zone (UTC without `TIMEZONE`).
//!   Each field is `*`, a value, a range `a-b`, a step `*/n`, `a-b/n` or
//!   `a/n`, or a comma list of those; months and days of the week also
//!   take three-letter names (`JAN`, `MON`), and day of week 7 is Sunday.
//!   When both day fields are restricted (neither starts with `*`), a day
//!   matches either one, as in Vixie cron.
//! - **Clock changes.** A wall time that occurs twice when clocks go back
//!   fires once, at its first occurrence. A wall time that does not occur
//!   when clocks go forward fires once, when the gap ends. A schedule that
//!   must not depend on clock changes uses `EVERY`.

use chrono::{
    DateTime, Datelike, Duration as ChronoDuration, LocalResult, NaiveDateTime, TimeZone, Timelike,
    Utc,
};
use chrono_tz::Tz;

use crate::ast::PropertyValue;
use crate::error::{ErrorCode, LakeSpaceError, Result};

/// The shortest `EVERY` interval.
pub const MIN_EVERY: std::time::Duration = std::time::Duration::from_secs(10);

/// How often a task with `WHEN` and no `SCHEDULE` checks its streams.
pub const WHEN_ONLY_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// How far ahead a cron schedule is searched for its next time; a
/// schedule with no time in this span is refused.
// Gregorian century years can leave eight years between February 29 occurrences.
const HORIZON_DAYS: i64 = 8 * 366;

fn invalid(msg: impl Into<String>) -> LakeSpaceError {
    LakeSpaceError::new(ErrorCode::InvalidProperty, msg)
}

/// A task's schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Schedule {
    Every(std::time::Duration),
    Cron(Cron),
}

impl Schedule {
    /// The schedule of a `SCHEDULE = ...` value.
    pub fn from_property(value: &PropertyValue) -> Result<Self> {
        match value {
            PropertyValue::Every(d) => {
                let every = super::maintenance::seconds(d, "SCHEDULE = EVERY")?;
                Self::every(every)
            }
            PropertyValue::Cron {
                expression,
                timezone,
            } => Ok(Schedule::Cron(Cron::parse(
                expression,
                timezone.as_deref(),
            )?)),
            other => Err(invalid(format!(
                "SCHEDULE is EVERY <duration> or CRON '<expression>', not {other}"
            ))),
        }
    }

    /// An `EVERY` schedule, at least [`MIN_EVERY`].
    pub fn every(every: std::time::Duration) -> Result<Self> {
        if every < MIN_EVERY {
            return Err(invalid(format!(
                "SCHEDULE = EVERY takes at least {} seconds",
                MIN_EVERY.as_secs()
            )));
        }
        ChronoDuration::from_std(every).map_err(|_| invalid("SCHEDULE = EVERY is too long"))?;
        Ok(Schedule::Every(every))
    }

    /// The first run after `now`: one interval later, or the next cron
    /// time. `None` for a cron schedule that never fires again.
    pub fn first_after(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match self {
            Schedule::Every(every) => {
                now.checked_add_signed(ChronoDuration::from_std(*every).ok()?)
            }
            Schedule::Cron(cron) => cron.next_after(now),
        }
    }

    /// The run after the one due at `due`, at or after `now`: missed runs
    /// are skipped, not caught up.
    pub fn following(&self, due: DateTime<Utc>, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        match self {
            Schedule::Every(every) => {
                let step = ChronoDuration::from_std(*every).ok()?;
                let mut next = due.checked_add_signed(step)?;
                if next <= now {
                    let behind = (now - next).num_milliseconds();
                    let steps = behind / step.num_milliseconds().max(1) + 1;
                    next =
                        next.checked_add_signed(step.checked_mul(i32::try_from(steps).ok()?)?)?;
                }
                Some(next)
            }
            Schedule::Cron(cron) => cron.next_after(std::cmp::max(due, now)),
        }
    }
}

/// A five-field cron expression in a time zone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cron {
    pub expression: String,
    pub zone: Tz,
    minutes: u64,
    hours: u32,
    days: u32,
    months: u16,
    weekdays: u8,
    days_restricted: bool,
    weekdays_restricted: bool,
}

const MONTHS: [&str; 12] = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];
const WEEKDAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

/// One field's allowed values as a bit set.
fn field(text: &str, what: &str, lo: u32, hi: u32, names: &[&str]) -> Result<u64> {
    let bad = || invalid(format!("the cron {what} field '{text}' is not valid"));
    let value = |s: &str| -> Result<u32> {
        if let Some(i) = names.iter().position(|n| n.eq_ignore_ascii_case(s)) {
            return Ok(lo + i as u32);
        }
        let v: u32 = s.parse().map_err(|_| bad())?;
        if v < lo || v > hi {
            return Err(invalid(format!(
                "the cron {what} field takes {lo} to {hi}, not {v}"
            )));
        }
        Ok(v)
    };
    let mut bits = 0u64;
    for item in text.split(',') {
        let (range, step) = match item.split_once('/') {
            Some((r, s)) => {
                let step: u32 = s.parse().map_err(|_| bad())?;
                if step == 0 {
                    return Err(bad());
                }
                (r, Some(step))
            }
            None => (item, None),
        };
        let (start, end) = if range == "*" {
            (lo, hi)
        } else if let Some((a, b)) = range.split_once('-') {
            let (a, b) = (value(a)?, value(b)?);
            if a > b {
                return Err(bad());
            }
            (a, b)
        } else {
            let a = value(range)?;
            // `a/n` runs from a to the end of the field.
            (a, if step.is_some() { hi } else { a })
        };
        let mut v = start;
        while v <= end {
            bits |= 1 << v;
            let Some(next) = v.checked_add(step.unwrap_or(1)) else {
                break;
            };
            v = next;
        }
    }
    Ok(bits)
}

impl Cron {
    /// Parses `expression` in `zone` (an IANA name; UTC without one).
    pub fn parse(expression: &str, zone: Option<&str>) -> Result<Self> {
        let zone: Tz = match zone {
            None => Tz::UTC,
            Some(z) => z
                .parse()
                .map_err(|_| invalid(format!("'{z}' is not an IANA time zone")))?,
        };
        let parts: Vec<&str> = expression.split_whitespace().collect();
        let [minute, hour, day, month, weekday] = parts.as_slice() else {
            return Err(invalid(
                "a cron expression has five fields: minute hour day-of-month month day-of-week",
            )
            .with_hint("for example CRON '0 6 * * MON-FRI'"));
        };
        let weekdays = field(weekday, "day-of-week", 0, 7, &WEEKDAYS)?;
        let cron = Cron {
            expression: parts.join(" "),
            zone,
            minutes: field(minute, "minute", 0, 59, &[])?,
            hours: field(hour, "hour", 0, 23, &[])? as u32,
            days: field(day, "day-of-month", 1, 31, &[])? as u32,
            months: field(month, "month", 1, 12, &MONTHS)? as u16,
            // 7 is Sunday too.
            weekdays: ((weekdays | (weekdays >> 7)) & 0x7f) as u8,
            days_restricted: !day.starts_with('*'),
            weekdays_restricted: !weekday.starts_with('*'),
        };
        if cron.next_after(Utc::now()).is_none() {
            return Err(invalid(format!(
                "the cron schedule '{}' never fires",
                cron.expression
            )));
        }
        Ok(cron)
    }

    /// The zone's IANA name.
    pub fn zone_name(&self) -> &'static str {
        self.zone.name()
    }

    fn day_matches(&self, t: &NaiveDateTime) -> bool {
        let dom = self.days & (1 << t.day()) != 0;
        let dow = self.weekdays & (1 << t.weekday().num_days_from_sunday()) != 0;
        match (self.days_restricted, self.weekdays_restricted) {
            (true, true) => dom || dow,
            _ => dom && dow,
        }
    }

    /// The instant a matching wall time stands for: its first occurrence
    /// when clocks go back, the end of the gap when they go forward.
    fn instant(&self, local: NaiveDateTime) -> Option<DateTime<Utc>> {
        match self.zone.from_local_datetime(&local) {
            LocalResult::Single(t) => Some(t.with_timezone(&Utc)),
            LocalResult::Ambiguous(a, b) => Some(std::cmp::min(a, b).with_timezone(&Utc)),
            LocalResult::None => {
                let mut m = local;
                for _ in 0..(24 * 60) {
                    m += ChronoDuration::minutes(1);
                    match self.zone.from_local_datetime(&m) {
                        LocalResult::Single(t) => return Some(t.with_timezone(&Utc)),
                        LocalResult::Ambiguous(a, b) => {
                            return Some(std::cmp::min(a, b).with_timezone(&Utc));
                        }
                        LocalResult::None => {}
                    }
                }
                None
            }
        }
    }

    /// The first time strictly after `after` the schedule fires.
    pub fn next_after(&self, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let local = after.with_timezone(&self.zone).naive_local();
        // A skipped minute maps to the end of the gap and a repeated minute
        // to its first occurrence. Earlier wall times cannot fire after now.
        let mut m = local.with_second(0)?.with_nanosecond(0)?;
        let end = local
            .checked_add_signed(ChronoDuration::days(HORIZON_DAYS))
            .unwrap_or(NaiveDateTime::MAX);
        while m <= end {
            if self.months & (1 << m.month()) == 0 {
                let (y, mo) = if m.month() == 12 {
                    (m.year() + 1, 1)
                } else {
                    (m.year(), m.month() + 1)
                };
                m = chrono::NaiveDate::from_ymd_opt(y, mo, 1)?.and_hms_opt(0, 0, 0)?;
                continue;
            }
            if !self.day_matches(&m) {
                m = m.date().succ_opt()?.and_hms_opt(0, 0, 0)?;
                continue;
            }
            if self.hours & (1 << m.hour()) == 0 {
                m = m.with_minute(0)? + ChronoDuration::hours(1);
                continue;
            }
            if self.minutes & (1 << m.minute()) == 0 {
                m += ChronoDuration::minutes(1);
                continue;
            }
            if let Some(t) = self.instant(m)
                && t > after
            {
                return Some(t);
            }
            m += ChronoDuration::minutes(1);
        }
        None
    }
}
