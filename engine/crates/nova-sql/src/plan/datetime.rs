//! Date and time functions (ADR-002 §4) that DataFusion does not provide in
//! the Nova form. The lowering pass turns each canonical call into one of
//! these internal functions, with the unit keyword as a string literal:
//!
//! - `DATE_ADD(unit, n, t)`: calendar arithmetic. Adding months clamps to the
//!   end of the month (`2024-01-31` plus one month is `2024-02-29`). A
//!   sub-day unit on a `DATE` gives a `TIMESTAMP`.
//! - `DATE_DIFF(unit, a, b)`: the number of unit boundaries crossed from `a`
//!   to `b`, as a `BIGINT`. Weeks start on Monday.
//! - `LAST_DAY(t [, unit])`: the last day of the year, quarter, month
//!   (default) or week of `t`, as a `DATE`.
//! - `TIMESTAMP_FROM_PARTS(y, mo, d, h, mi, s [, ns])`: a `TIMESTAMP`; parts
//!   out of range fail instead of carrying over. Nanoseconds are truncated
//!   to the microseconds a `TIMESTAMP` holds.
//! - `CONVERT_TIMEZONE(zone, t)`: the wall-clock `TIMESTAMP` in an IANA zone.
//!   A `TIMESTAMPTZ` is an instant; a `TIMESTAMP` is read in the session time
//!   zone (UTC until session time zones exist).
//! - `TO_DATE`, `TO_TIMESTAMP`, `TO_TIMESTAMPTZ` `(s [, fmt])` and their
//!   `TRY_` forms: with a format (strftime fields, as `TO_VARCHAR`), the text
//!   must match it; without one, the call is a cast. The `TRY_` forms return
//!   `NULL` instead of failing.
//!
//! Error messages never contain the values that failed.

use std::sync::Arc;

use arrow::array::{
    Array, ArrayRef, AsArray, Date32Array, Int64Array, IntervalMonthDayNanoArray, StringArray,
    TimestampMicrosecondArray,
};
use arrow::compute::kernels::numeric::add;
use arrow::compute::{CastOptions, cast, cast_with_options};
use arrow::datatypes::{DataType, Field, FieldRef, Int64Type, IntervalMonthDayNano, TimeUnit};
use arrow::util::display::FormatOptions;
use chrono::{
    DateTime, Datelike, Duration, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone,
};
use datafusion::common::{Result as DfResult, ScalarValue};
use datafusion::logical_expr::{
    ColumnarValue, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature,
    TypeSignature, Volatility,
};

use crate::error::{ErrorCode, NovaError};

use super::semantics::nova;

pub(crate) const DATE_ADD: &str = "nova$date_add";
pub(crate) const DATE_DIFF: &str = "nova$date_diff";
pub(crate) const LAST_DAY: &str = "nova$last_day";
pub(crate) const TIMESTAMP_FROM_PARTS: &str = "nova$timestamp_from_parts";
pub(crate) const CONVERT_TIMEZONE: &str = "nova$convert_timezone";
/// `MASK_YEAR(t)`: Ranger's show-year mask; the first instant of `t`'s year,
/// in `t`'s type.
pub(crate) const MASK_YEAR: &str = "nova$mask_year";

/// The internal name for `TO_DATE`, `TRY_TO_TIMESTAMP` and the like.
pub(crate) fn parse_function(canonical: &str) -> Option<&'static str> {
    Some(match canonical {
        "TO_DATE" => "nova$to_date",
        "TO_TIMESTAMP" => "nova$to_timestamp",
        "TO_TIMESTAMPTZ" => "nova$to_timestamptz",
        "TRY_TO_DATE" => "nova$try_to_date",
        "TRY_TO_TIMESTAMP" => "nova$try_to_timestamp",
        "TRY_TO_TIMESTAMPTZ" => "nova$try_to_timestamptz",
        _ => return None,
    })
}

/// The units `LAST_DAY` takes.
pub(crate) const LAST_DAY_UNITS: &[&str] = &["YEAR", "QUARTER", "MONTH", "WEEK"];

pub(crate) fn udfs() -> Vec<ScalarUDF> {
    let mut out = vec![
        ScalarUDF::new_from_impl(DateAdd::default()),
        ScalarUDF::new_from_impl(DateDiff::default()),
        ScalarUDF::new_from_impl(LastDay::default()),
        ScalarUDF::new_from_impl(FromParts::default()),
        ScalarUDF::new_from_impl(ConvertTimezone::default()),
        ScalarUDF::new_from_impl(MaskYear::default()),
    ];
    for (canonical, target) in [
        ("TO_DATE", Target::Date),
        ("TO_TIMESTAMP", Target::Timestamp),
        ("TO_TIMESTAMPTZ", Target::TimestampTz),
    ] {
        for safe in [false, true] {
            let name = if safe {
                format!("TRY_{canonical}")
            } else {
                canonical.to_owned()
            };
            out.push(ScalarUDF::new_from_impl(ParseTemporal {
                name: parse_function(&name).unwrap(),
                target,
                safe,
                signature: Signature::one_of(
                    vec![TypeSignature::String(1), TypeSignature::String(2)],
                    Volatility::Immutable,
                ),
            }));
        }
    }
    out
}

fn fail(code: ErrorCode, message: impl Into<String>) -> datafusion::error::DataFusionError {
    nova(NovaError::new(code, message))
}

fn mismatch(function: &str, wants: &str) -> datafusion::error::DataFusionError {
    fail(
        ErrorCode::TypeMismatch,
        format!("{} takes {wants}", public_name(function)),
    )
}

/// The canonical name of an internal function, for messages.
fn public_name(internal: &str) -> String {
    internal.trim_start_matches("nova$").to_owned()
}

fn is_temporal(t: &DataType) -> bool {
    matches!(
        t,
        DataType::Date32 | DataType::Date64 | DataType::Timestamp(_, _)
    )
}

fn is_integer(t: &DataType) -> bool {
    t.is_integer() || t.is_null()
}

/// The string literal at `i` (a unit or a zone), from planning-time scalars.
fn literal_arg(args: &ReturnFieldArgs, i: usize) -> Option<String> {
    match args.scalar_arguments.get(i).copied().flatten() {
        Some(ScalarValue::Utf8(Some(s)) | ScalarValue::Utf8View(Some(s))) => Some(s.clone()),
        Some(ScalarValue::LargeUtf8(Some(s))) => Some(s.clone()),
        _ => None,
    }
}

/// The string literal at `i`, at execution.
fn literal_value(args: &ScalarFunctionArgs, i: usize, function: &str) -> DfResult<String> {
    match args.args.get(i) {
        Some(ColumnarValue::Scalar(
            ScalarValue::Utf8(Some(s))
            | ScalarValue::Utf8View(Some(s))
            | ScalarValue::LargeUtf8(Some(s)),
        )) => Ok(s.clone()),
        _ => Err(fail(
            ErrorCode::SyntaxError,
            format!(
                "{} takes a literal as argument {}",
                public_name(function),
                i + 1
            ),
        )),
    }
}

fn arrays(args: &ScalarFunctionArgs) -> DfResult<Vec<ArrayRef>> {
    args.args
        .iter()
        .map(|a| a.to_array(args.number_rows))
        .collect()
}

/// Each value as a wall-clock date-time (a `TIMESTAMPTZ` as its UTC time).
fn naive(array: &ArrayRef) -> DfResult<Vec<Option<NaiveDateTime>>> {
    let nanos = matches!(
        array.data_type(),
        DataType::Timestamp(TimeUnit::Nanosecond, _)
    );
    let unit = if nanos {
        TimeUnit::Nanosecond
    } else {
        TimeUnit::Microsecond
    };
    let ts = cast(array, &DataType::Timestamp(unit, None))?;
    let ints = cast(&ts, &DataType::Int64)?;
    Ok(ints
        .as_primitive::<Int64Type>()
        .iter()
        .map(|v| {
            v.and_then(|v| {
                if nanos {
                    Some(DateTime::from_timestamp_nanos(v).naive_utc())
                } else {
                    DateTime::from_timestamp_micros(v).map(|d| d.naive_utc())
                }
            })
        })
        .collect())
}

fn micros(t: NaiveDateTime) -> i64 {
    t.and_utc().timestamp_micros()
}

fn out_of_range(function: &str) -> datafusion::error::DataFusionError {
    fail(
        ErrorCode::NumericOutOfRange,
        format!("the result of {} is out of range", public_name(function)),
    )
}

fn sub_day(unit: &str) -> bool {
    matches!(
        unit,
        "hour" | "minute" | "second" | "millisecond" | "microsecond" | "nanosecond"
    )
}

/// `n` units as an interval.
fn interval(unit: &str, n: i64) -> Option<IntervalMonthDayNano> {
    let months = |m: i64| i32::try_from(n.checked_mul(m)?).ok();
    let days = |d: i64| i32::try_from(n.checked_mul(d)?).ok();
    let nanos = |ns: i64| n.checked_mul(ns);
    Some(match unit {
        "year" => IntervalMonthDayNano::new(months(12)?, 0, 0),
        "quarter" => IntervalMonthDayNano::new(months(3)?, 0, 0),
        "month" => IntervalMonthDayNano::new(months(1)?, 0, 0),
        "week" => IntervalMonthDayNano::new(0, days(7)?, 0),
        "day" => IntervalMonthDayNano::new(0, days(1)?, 0),
        "hour" => IntervalMonthDayNano::new(0, 0, nanos(3_600_000_000_000)?),
        "minute" => IntervalMonthDayNano::new(0, 0, nanos(60_000_000_000)?),
        "second" => IntervalMonthDayNano::new(0, 0, nanos(1_000_000_000)?),
        "millisecond" => IntervalMonthDayNano::new(0, 0, nanos(1_000_000)?),
        "microsecond" => IntervalMonthDayNano::new(0, 0, nanos(1_000)?),
        "nanosecond" => IntervalMonthDayNano::new(0, 0, n),
        _ => return None,
    })
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct DateAdd {
    signature: Signature,
}

impl Default for DateAdd {
    fn default() -> Self {
        DateAdd {
            signature: Signature::any(3, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for DateAdd {
    fn name(&self) -> &str {
        DATE_ADD
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(arg_types[2].clone())
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        let (n, t) = (&args.arg_fields[1], &args.arg_fields[2]);
        if !is_integer(n.data_type()) || !is_temporal(t.data_type()) {
            return Err(mismatch(
                DATE_ADD,
                "a unit, an integer and a date or timestamp",
            ));
        }
        let unit = literal_arg(&args, 0).unwrap_or_default();
        let out = match t.data_type() {
            DataType::Date32 | DataType::Date64 if sub_day(&unit) => {
                DataType::Timestamp(TimeUnit::Microsecond, None)
            }
            DataType::Date64 => DataType::Date32,
            other => other.clone(),
        };
        Ok(Arc::new(Field::new("date_add", out, true)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let unit = literal_value(&args, 0, DATE_ADD)?;
        let target = args.return_field.data_type().clone();
        let a = arrays(&args)?;
        let n = cast(&a[1], &DataType::Int64)?;
        let steps: IntervalMonthDayNanoArray = n
            .as_primitive::<Int64Type>()
            .iter()
            .map(|v| {
                v.map(|v| interval(&unit, v).ok_or_else(|| out_of_range(DATE_ADD)))
                    .transpose()
            })
            .collect::<DfResult<_>>()?;
        let t = cast(&a[2], &target)?;
        let out = add(&t, &steps).map_err(|_| out_of_range(DATE_ADD))?;
        Ok(ColumnarValue::Array(out))
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct DateDiff {
    signature: Signature,
}

impl Default for DateDiff {
    fn default() -> Self {
        DateDiff {
            signature: Signature::any(3, Volatility::Immutable),
        }
    }
}

fn quarter_index(t: NaiveDateTime) -> i64 {
    i64::from(t.year()) * 4 + i64::from(t.month0() / 3)
}

fn week_start(t: NaiveDateTime) -> NaiveDate {
    let d = t.date();
    d - Duration::days(i64::from(d.weekday().num_days_from_monday()))
}

fn epoch_nanos(t: NaiveDateTime) -> i128 {
    let u = t.and_utc();
    i128::from(u.timestamp()) * 1_000_000_000 + i128::from(u.timestamp_subsec_nanos())
}

/// Unit boundaries crossed from `a` to `b`.
fn boundaries(unit: &str, a: NaiveDateTime, b: NaiveDateTime) -> Option<i64> {
    let per = |ns: i128| -> Option<i64> {
        i64::try_from(epoch_nanos(b).div_euclid(ns) - epoch_nanos(a).div_euclid(ns)).ok()
    };
    match unit {
        "year" => Some(i64::from(b.year()) - i64::from(a.year())),
        "quarter" => Some(quarter_index(b) - quarter_index(a)),
        "month" => Some(
            (i64::from(b.year()) * 12 + i64::from(b.month0()))
                - (i64::from(a.year()) * 12 + i64::from(a.month0())),
        ),
        "week" => Some((week_start(b) - week_start(a)).num_days() / 7),
        "day" => Some((b.date() - a.date()).num_days()),
        "hour" => per(3_600_000_000_000),
        "minute" => per(60_000_000_000),
        "second" => per(1_000_000_000),
        "millisecond" => per(1_000_000),
        "microsecond" => per(1_000),
        "nanosecond" => per(1),
        _ => None,
    }
}

impl ScalarUDFImpl for DateDiff {
    fn name(&self) -> &str {
        DATE_DIFF
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Int64)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        if !is_temporal(args.arg_fields[1].data_type())
            || !is_temporal(args.arg_fields[2].data_type())
        {
            return Err(mismatch(DATE_DIFF, "a unit and two dates or timestamps"));
        }
        Ok(Arc::new(Field::new("date_diff", DataType::Int64, true)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let unit = literal_value(&args, 0, DATE_DIFF)?;
        let a = arrays(&args)?;
        let (from, to) = (naive(&a[1])?, naive(&a[2])?);
        let out: Int64Array = from
            .into_iter()
            .zip(to)
            .map(|(x, y)| match (x, y) {
                (Some(x), Some(y)) => boundaries(&unit, x, y)
                    .map(Some)
                    .ok_or_else(|| out_of_range(DATE_DIFF)),
                _ => Ok(None),
            })
            .collect::<DfResult<_>>()?;
        Ok(ColumnarValue::Array(Arc::new(out)))
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct LastDay {
    signature: Signature,
}

impl Default for LastDay {
    fn default() -> Self {
        LastDay {
            signature: Signature::any(2, Volatility::Immutable),
        }
    }
}

fn last_day(unit: &str, d: NaiveDate) -> Option<NaiveDate> {
    let first_of = |y: i32, m: u32| NaiveDate::from_ymd_opt(y, m, 1);
    let end_before = |y: i32, m: u32| -> Option<NaiveDate> {
        let next = if m > 12 {
            first_of(y + 1, m - 12)?
        } else {
            first_of(y, m)?
        };
        next.pred_opt()
    };
    match unit {
        "year" => NaiveDate::from_ymd_opt(d.year(), 12, 31),
        "quarter" => end_before(d.year(), (d.month0() / 3 + 1) * 3 + 1),
        "month" => end_before(d.year(), d.month() + 1),
        "week" => Some(d + Duration::days(6 - i64::from(d.weekday().num_days_from_monday()))),
        _ => None,
    }
}

impl ScalarUDFImpl for LastDay {
    fn name(&self) -> &str {
        LAST_DAY
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Date32)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        if !is_temporal(args.arg_fields[1].data_type()) {
            return Err(mismatch(LAST_DAY, "a date or timestamp"));
        }
        Ok(Arc::new(Field::new("last_day", DataType::Date32, true)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let unit = literal_value(&args, 0, LAST_DAY)?;
        let a = arrays(&args)?;
        let out: Date32Array = naive(&a[1])?
            .into_iter()
            .map(|t| {
                t.map(|t| {
                    last_day(&unit, t.date())
                        .map(|d| (d - NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()).num_days())
                        .and_then(|n| i32::try_from(n).ok())
                        .ok_or_else(|| out_of_range(LAST_DAY))
                })
                .transpose()
            })
            .collect::<DfResult<_>>()?;
        Ok(ColumnarValue::Array(Arc::new(out)))
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct FromParts {
    signature: Signature,
}

impl Default for FromParts {
    fn default() -> Self {
        FromParts {
            signature: Signature::one_of(
                vec![
                    TypeSignature::Uniform(6, vec![DataType::Int64]),
                    TypeSignature::Uniform(7, vec![DataType::Int64]),
                ],
                Volatility::Immutable,
            ),
        }
    }
}

fn from_parts(p: &[i64]) -> Option<NaiveDateTime> {
    let u = |i: usize| u32::try_from(p[i]).ok();
    let date = NaiveDate::from_ymd_opt(i32::try_from(p[0]).ok()?, u(1)?, u(2)?)?;
    let nanos = if p.len() > 6 { u(6)? } else { 0 };
    if nanos >= 1_000_000_000 {
        return None;
    }
    let time = NaiveTime::from_hms_nano_opt(u(3)?, u(4)?, u(5)?, nanos)?;
    Some(date.and_time(time))
}

impl ScalarUDFImpl for FromParts {
    fn name(&self) -> &str {
        TIMESTAMP_FROM_PARTS
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Timestamp(TimeUnit::Microsecond, None))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let a = arrays(&args)?;
        let parts: Vec<_> = a
            .iter()
            .map(|c| c.as_primitive::<Int64Type>().clone())
            .collect();
        let out: TimestampMicrosecondArray = (0..args.number_rows)
            .map(|r| {
                if parts.iter().any(|c| c.is_null(r)) {
                    return Ok(None);
                }
                let row: Vec<i64> = parts.iter().map(|c| c.value(r)).collect();
                from_parts(&row).map(|t| Some(micros(t))).ok_or_else(|| {
                    fail(
                        ErrorCode::InvalidCast,
                        "timestamp_from_parts was given parts that are not a valid timestamp",
                    )
                })
            })
            .collect::<DfResult<_>>()?;
        Ok(ColumnarValue::Array(Arc::new(out)))
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct ConvertTimezone {
    signature: Signature,
}

impl Default for ConvertTimezone {
    fn default() -> Self {
        ConvertTimezone {
            signature: Signature::any(2, Volatility::Immutable),
        }
    }
}

fn zone(name: &str) -> DfResult<chrono_tz::Tz> {
    name.parse().map_err(|_| {
        nova(
            NovaError::new(
                ErrorCode::InvalidCast,
                "convert_timezone needs a time zone name",
            )
            .with_hint("use an IANA zone such as 'Europe/Berlin' or 'UTC'"),
        )
    })
}

/// The session zone a `TIMESTAMP` is read in; `None` for UTC.
fn session_zone(args: &ScalarFunctionArgs) -> DfResult<Option<chrono_tz::Tz>> {
    match &args.config_options.execution.time_zone {
        None => Ok(None),
        Some(z) => zone(z.as_str()).map(Some),
    }
}

/// The UTC time of wall-clock `t` in `zone`. A time the zone skips (a DST
/// gap) or shows twice (an overlap) has no single instant, so it fails
/// rather than being moved.
fn instant(zone: chrono_tz::Tz, t: NaiveDateTime) -> DfResult<NaiveDateTime> {
    match zone.from_local_datetime(&t) {
        LocalResult::Single(d) => Ok(d.naive_utc()),
        LocalResult::None | LocalResult::Ambiguous(..) => Err(nova(
            NovaError::new(
                ErrorCode::InvalidCast,
                "a local time in a daylight-saving gap or overlap has no single instant",
            )
            .with_hint("write the instant as a TIMESTAMPTZ with its UTC offset"),
        )),
    }
}

impl ScalarUDFImpl for ConvertTimezone {
    fn name(&self) -> &str {
        CONVERT_TIMEZONE
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(DataType::Timestamp(TimeUnit::Microsecond, None))
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        if !is_temporal(args.arg_fields[1].data_type()) {
            return Err(mismatch(CONVERT_TIMEZONE, "a zone name and a timestamp"));
        }
        if let Some(z) = literal_arg(&args, 0) {
            zone(&z)?;
        }
        let unit = match args.arg_fields[1].data_type() {
            DataType::Timestamp(TimeUnit::Nanosecond, _) => TimeUnit::Nanosecond,
            _ => TimeUnit::Microsecond,
        };
        Ok(Arc::new(Field::new(
            "convert_timezone",
            DataType::Timestamp(unit, None),
            true,
        )))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let tz = zone(&literal_value(&args, 0, CONVERT_TIMEZONE)?)?;
        let target = args.return_field.data_type().clone();
        let a = arrays(&args)?;
        // A TIMESTAMP is a wall-clock time in the session zone; a TIMESTAMPTZ
        // is already an instant.
        let session = match a[1].data_type() {
            DataType::Timestamp(_, None) => session_zone(&args)?,
            _ => None,
        };
        let local: Vec<Option<i64>> = naive(&a[1])?
            .into_iter()
            .map(|t| {
                t.map(|t| {
                    let t = match session {
                        Some(s) => instant(s, t)?,
                        None => t,
                    };
                    let wall = tz.from_utc_datetime(&t).naive_local().and_utc();
                    match target {
                        DataType::Timestamp(TimeUnit::Nanosecond, _) => wall
                            .timestamp_nanos_opt()
                            .ok_or_else(|| out_of_range(CONVERT_TIMEZONE)),
                        _ => Ok(wall.timestamp_micros()),
                    }
                })
                .transpose()
            })
            .collect::<DfResult<_>>()?;
        let ints: ArrayRef = Arc::new(Int64Array::from(local));
        Ok(ColumnarValue::Array(cast(&ints, &target)?))
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct MaskYear {
    signature: Signature,
}

impl Default for MaskYear {
    fn default() -> Self {
        MaskYear {
            signature: Signature::any(1, Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for MaskYear {
    fn name(&self) -> &str {
        MASK_YEAR
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(arg_types[0].clone())
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> DfResult<FieldRef> {
        let t = args.arg_fields[0].data_type();
        if !is_temporal(t) {
            return Err(mismatch(MASK_YEAR, "a date or timestamp"));
        }
        Ok(Arc::new(Field::new("mask_year", t.clone(), true)))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let a = arrays(&args)?;
        let starts: Vec<Option<i64>> = naive(&a[0])?
            .into_iter()
            .map(|t| {
                t.and_then(|t| NaiveDate::from_ymd_opt(t.year(), 1, 1))
                    .map(|d| micros(d.and_time(NaiveTime::MIN)))
            })
            .collect();
        let ts: ArrayRef = Arc::new(TimestampMicrosecondArray::from(starts));
        Ok(ColumnarValue::Array(cast(&ts, a[0].data_type())?))
    }
}

#[derive(Debug, PartialEq, Eq, Hash, Clone, Copy)]
enum Target {
    Date,
    Timestamp,
    TimestampTz,
}

impl Target {
    fn data_type(self) -> DataType {
        match self {
            Target::Date => DataType::Date32,
            Target::Timestamp => DataType::Timestamp(TimeUnit::Microsecond, None),
            Target::TimestampTz => DataType::Timestamp(TimeUnit::Microsecond, Some("UTC".into())),
        }
    }
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct ParseTemporal {
    name: &'static str,
    target: Target,
    safe: bool,
    signature: Signature,
}

/// One value parsed with a strftime format, as days or microseconds.
fn parse_with(target: Target, s: &str, fmt: &str) -> Option<i64> {
    match target {
        Target::Date => NaiveDate::parse_from_str(s, fmt)
            .ok()
            .map(|d| (d - NaiveDate::from_ymd_opt(1970, 1, 1).unwrap()).num_days()),
        Target::Timestamp => NaiveDateTime::parse_from_str(s, fmt)
            .ok()
            .or_else(|| {
                NaiveDate::parse_from_str(s, fmt)
                    .ok()
                    .map(|d| d.and_time(NaiveTime::MIN))
            })
            .map(micros),
        Target::TimestampTz => DateTime::parse_from_str(s, fmt)
            .ok()
            .map(|d| d.timestamp_micros())
            // Without an offset in the format, the text is in the session
            // time zone (UTC for now).
            .or_else(|| parse_with(Target::Timestamp, s, fmt)),
    }
}

impl ScalarUDFImpl for ParseTemporal {
    fn name(&self) -> &str {
        self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> DfResult<DataType> {
        Ok(self.target.data_type())
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> DfResult<ColumnarValue> {
        let a = arrays(&args)?;
        let target = self.target.data_type();
        let failed = || {
            fail(
                ErrorCode::InvalidCast,
                format!(
                    "a value is not a valid {} for {}",
                    match self.target {
                        Target::Date => "date",
                        Target::Timestamp => "timestamp",
                        Target::TimestampTz => "timestamptz",
                    },
                    public_name(self.name)
                ),
            )
        };
        if a.len() == 1 {
            let options = CastOptions {
                safe: self.safe,
                format_options: FormatOptions::default(),
            };
            let out = cast_with_options(&a[0], &target, &options).map_err(|_| failed())?;
            return Ok(ColumnarValue::Array(out));
        }
        let text = cast(&a[0], &DataType::Utf8)?;
        let fmt = cast(&a[1], &DataType::Utf8)?;
        let (text, fmt): (&StringArray, &StringArray) = (text.as_string(), fmt.as_string());
        let values: Vec<Option<i64>> = text
            .iter()
            .zip(fmt.iter())
            .map(|(s, f)| match (s, f) {
                (Some(s), Some(f)) => match parse_with(self.target, s, f) {
                    Some(v) => Ok(Some(v)),
                    None if self.safe => Ok(None),
                    None => Err(failed()),
                },
                _ => Ok(None),
            })
            .collect::<DfResult<_>>()?;
        let out: ArrayRef = match self.target {
            Target::Date => Arc::new(Date32Array::from(
                values
                    .into_iter()
                    .map(|v| v.and_then(|v| i32::try_from(v).ok()))
                    .collect::<Vec<_>>(),
            )),
            _ => cast(
                &(Arc::new(TimestampMicrosecondArray::from(values)) as ArrayRef),
                &target,
            )?,
        };
        Ok(ColumnarValue::Array(out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S").unwrap()
    }

    #[test]
    fn boundaries_count_crossings() {
        let (a, b) = (at("2024-12-31 23:59:59"), at("2025-01-01 00:00:00"));
        for unit in [
            "year", "quarter", "month", "day", "hour", "minute", "second",
        ] {
            assert_eq!(boundaries(unit, a, b), Some(1), "{unit}");
        }
        assert_eq!(boundaries("millisecond", a, b), Some(1000));
        assert_eq!(boundaries("month", b, a), Some(-1));
        // 2024-12-29 is a Sunday; 2024-12-30 a Monday.
        assert_eq!(
            boundaries("week", at("2024-12-29 12:00:00"), at("2024-12-30 00:00:00")),
            Some(1)
        );
    }

    #[test]
    fn last_days() {
        let d = NaiveDate::from_ymd_opt(2024, 2, 10).unwrap();
        let ymd = |y, m, d| NaiveDate::from_ymd_opt(y, m, d);
        assert_eq!(last_day("month", d), ymd(2024, 2, 29));
        assert_eq!(last_day("quarter", d), ymd(2024, 3, 31));
        assert_eq!(
            last_day("quarter", ymd(2024, 11, 5).unwrap()),
            ymd(2024, 12, 31)
        );
        assert_eq!(last_day("year", d), ymd(2024, 12, 31));
        assert_eq!(last_day("week", d), ymd(2024, 2, 11));
    }
}
