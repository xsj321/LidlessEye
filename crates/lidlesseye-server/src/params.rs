//! Query-string parsing: time ranges in several formats and label selectors.

use axum::extract::Query;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use lidlesseye_core::selector::Matcher;
use lidlesseye_core::{ProfileType, Selector, parse_duration_ns};

use crate::error::ApiError;

/// Raw query parameters, preserving repeated keys (`match[]=...`).
#[derive(Debug, Default, Clone)]
pub struct Params(pub Vec<(String, String)>);

impl Params {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub fn get_all<'a>(&'a self, key: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.0
            .iter()
            .filter(move |(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    /// The original query string, still percent-encoded, ready to be appended to
    /// a redirect target. Empty when there are no parameters.
    pub fn query_string(&self) -> String {
        if self.0.is_empty() {
            return String::new();
        }
        let body: Vec<String> = self
            .0
            .iter()
            .map(|(k, v)| format!("{}={}", urlencode(k), urlencode(v)))
            .collect();
        format!("?{}", body.join("&"))
    }

    pub fn usize_param(&self, key: &str, default: usize) -> usize {
        self.get(key)
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(default)
    }

    /// `from` / `until` as nanoseconds since the epoch.
    ///
    /// Accepted formats: unix seconds (default), `ms`/`us`/`ns` suffixes,
    /// RFC3339 timestamps, `now`, `now-15m`, `now-2h`.
    pub fn range(&self, now_ns: u64) -> Result<(u64, u64), ApiError> {
        let until = match self.get("until") {
            Some(value) => parse_time_ns(value, now_ns)?,
            None => now_ns,
        };
        let from = match self.get("from") {
            Some(value) => parse_time_ns(value, now_ns)?,
            None => until.saturating_sub(3_600_000_000_000),
        };
        if until <= from {
            return Err(ApiError::bad_request(format!(
                "`until` ({until}) must be greater than `from` ({from})"
            )));
        }
        Ok((from, until))
    }

    pub fn profile_type(&self) -> ProfileType {
        self.get("profile_type")
            .or_else(|| self.get("type"))
            .filter(|s| !s.trim().is_empty())
            .map(ProfileType::new)
            .unwrap_or_else(ProfileType::cpu)
    }

    /// Optional label to split a flamegraph or time series on.
    pub fn group_by(&self) -> Option<String> {
        self.get("group_by")
            .or_else(|| self.get("groupBy"))
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    }

    /// Extra labels supplied as repeated `?label=key=value` parameters.
    pub fn labels(&self) -> std::collections::BTreeMap<String, String> {
        let mut out = std::collections::BTreeMap::new();
        for raw in self.get_all("label") {
            let Some((key, value)) = raw.split_once('=') else {
                continue;
            };
            let key = key.trim();
            if key.is_empty() || key == lidlesseye_core::SERVICE_NAME_LABEL {
                continue;
            }
            out.insert(key.to_string(), value.trim().to_string());
        }
        out
    }

    /// Accepts `selector={service_name="x"}` as well as `service_name=x` and
    /// repeated `match[]` parameters.
    pub fn selector(&self) -> Result<Selector, ApiError> {
        if let Some(raw) = self.get("selector") {
            return Selector::parse(raw).map_err(ApiError::from);
        }
        let mut matchers: Vec<Matcher> = Vec::new();
        for raw in self.get_all("match[]").chain(self.get_all("match")) {
            let parsed = Selector::parse(raw).map_err(ApiError::from)?;
            matchers.extend(parsed.matchers);
        }
        if let Some(service) = self.get("service_name") {
            matchers.push(Matcher::eq("service_name", service));
        }
        if let Some(label) = self.get("label")
            && let Some(value) = self.get("label_value")
        {
            matchers.push(Matcher::eq(label, value));
        }
        Ok(Selector::new(matchers))
    }
}

impl<S> axum::extract::FromRequestParts<S> for Params
where
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &S,
    ) -> Result<Self, Self::Rejection> {
        let Query(pairs) = Query::<Vec<(String, String)>>::from_request_parts(parts, state)
            .await
            .map_err(|err| ApiError::bad_request(format!("invalid query string: {err}")))?;
        Ok(Params(pairs))
    }
}

/// Parse a point in time into nanoseconds since the epoch.
pub fn parse_time_ns(input: &str, now_ns: u64) -> Result<u64, ApiError> {
    let value = input.trim();
    if value.is_empty() {
        return Err(ApiError::bad_request("empty timestamp"));
    }
    if value.eq_ignore_ascii_case("now") {
        return Ok(now_ns);
    }
    if let Some(rest) = value.strip_prefix("now-") {
        let delta = parse_duration_ns(rest)
            .map_err(|err| ApiError::bad_request(format!("invalid relative time: {err}")))?;
        return Ok(now_ns.saturating_sub(delta));
    }
    if let Ok(dt) = OffsetDateTime::parse(value, &Rfc3339) {
        let nanos = dt.unix_timestamp_nanos();
        if nanos < 0 {
            return Err(ApiError::bad_request(
                "timestamps before 1970 are not supported",
            ));
        }
        return u64::try_from(nanos)
            .map_err(|_| ApiError::bad_request("timestamp is outside the supported range"));
    }

    // Numeric value, optionally with an explicit unit.
    let (number, unit) = match value.find(|c: char| c.is_ascii_alphabetic() || c == 'µ') {
        Some(idx) => (&value[..idx], &value[idx..]),
        None => (value, ""),
    };
    let integer = number.parse::<u64>().ok();
    let number: f64 = number
        .parse()
        .map_err(|_| ApiError::bad_request(format!("invalid timestamp `{input}`")))?;
    if number < 0.0 {
        return Err(ApiError::bad_request(
            "timestamps before 1970 are not supported",
        ));
    }
    let multiplier = match unit {
        "ns" => 1,
        "us" | "µs" => 1_000,
        "ms" => 1_000_000,
        "s" => 1_000_000_000,
        // Guess the unit from the magnitude when no suffix was supplied.
        "" => match integer.unwrap_or(number as u64) {
            100_000_000_000_000_000.. => 1,
            100_000_000_000_000.. => 1_000,
            100_000_000_000.. => 1_000_000,
            _ => 1_000_000_000,
        },
        other => {
            return Err(ApiError::bad_request(format!(
                "unsupported time unit `{other}`"
            )));
        }
    };
    let out_of_range = || ApiError::bad_request("timestamp is outside the supported range");
    // Epoch nanoseconds already exceed the exact-integer range of f64.
    if let Some(integer) = integer {
        return integer.checked_mul(multiplier).ok_or_else(out_of_range);
    }
    let nanos = number * multiplier as f64;
    if !nanos.is_finite() || nanos >= u64::MAX as f64 {
        return Err(out_of_range());
    }
    Ok(nanos as u64)
}

/// Percent-encode everything outside the unreserved set. Query values here come
/// from axum, i.e. already decoded, so a redirect has to encode them again —
/// label values routinely contain `=`, `;` and `/`.
fn urlencode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_700_000_000_000_000_000;

    #[test]
    fn parses_unix_seconds() {
        assert_eq!(
            parse_time_ns("1700000000", NOW).unwrap(),
            1_700_000_000_000_000_000
        );
    }

    #[test]
    fn parses_milliseconds() {
        assert_eq!(
            parse_time_ns("1700000000000", NOW).unwrap(),
            1_700_000_000_000_000_000
        );
        assert_eq!(
            parse_time_ns("1700000000000ms", NOW).unwrap(),
            1_700_000_000_000_000_000
        );
    }

    #[test]
    fn integer_timestamps_keep_nanosecond_precision() {
        assert_eq!(
            parse_time_ns("1700000000000000001ns", NOW).unwrap(),
            NOW + 1
        );
        assert_eq!(parse_time_ns("1700000000000000001", NOW).unwrap(), NOW + 1);
        assert_eq!(
            parse_time_ns("1700000000000001µs", NOW).unwrap(),
            NOW + 1_000
        );
        assert!(parse_time_ns("18446744073709551616ns", NOW).is_err());
        assert!(parse_time_ns("18446744073709552us", NOW).is_err());
    }

    #[test]
    fn parses_relative() {
        assert_eq!(parse_time_ns("now", NOW).unwrap(), NOW);
        assert_eq!(
            parse_time_ns("now-1h", NOW).unwrap(),
            NOW - 3_600_000_000_000
        );
    }

    #[test]
    fn parses_rfc3339() {
        assert_eq!(
            parse_time_ns("2023-11-14T22:13:20Z", NOW).unwrap(),
            1_700_000_000_000_000_000
        );
    }

    #[test]
    fn range_defaults_to_one_hour() {
        let p = Params(vec![]);
        let (from, until) = p.range(NOW).unwrap();
        assert_eq!(until, NOW);
        assert_eq!(until - from, 3_600_000_000_000);
        assert!(p.range(NOW).is_ok());
    }

    #[test]
    fn selector_from_params() {
        let p = Params(vec![
            ("service_name".into(), "checkout".into()),
            ("match[]".into(), r#"{pod=~"checkout-*"}"#.into()),
        ]);
        let s = p.selector().unwrap();
        assert_eq!(s.matchers.len(), 2);
        assert_eq!(p.profile_type(), ProfileType::cpu());
    }
}
